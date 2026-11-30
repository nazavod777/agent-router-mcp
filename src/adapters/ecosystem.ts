import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { outputModeFor, withInlineSystemContext, writePromptFile } from "./parsers.js";
import { adapterError, BoundedLines, isExplicitEffort, isObject, mapEffortWith, readOptionalConfigText, tryParseJson } from "./probe-utils.js";
import { createAssistantEventParser, ExperimentalAdapter } from "./vendor-clis.js";
import type { AdapterStreamParser, BuildInvocationInput, StreamParserOptions } from "./types.js";
import type { EcosystemEnvelope, ExecutionEnvelope, RunMode, StructuredError } from "../types.js";
import { isOrchestratorMcpServer, mcpPolicyViolation, mcpRunPolicy, type ConfiguredMcpServer } from "./mcp-policy.js";

const MAX_COPILOT_MCP_CONFIG_BYTES = 1024 * 1024;
const MAX_DENIED_MCP_SERVERS = 64;
const MAX_MCP_SERVER_NAME_CHARS = 128;

/**
 * Names of the MCP servers in the user's Copilot config (`$COPILOT_HOME/mcp-config.json`, default `~/.copilot`), to be
 * denied one by one. A missing file means no servers. A file that exists but cannot be read safely (not a regular file,
 * oversized, unreadable, invalid JSON), or that holds servers that cannot be denied by name (more than the cap, empty,
 * overlong or dash-prefixed names, which Copilot would read as another flag), fails closed with an explicit refusal:
 * silently running with some servers callable would break the isolation the run asked for.
 */
export async function readCopilotMcpServerNames(env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  return (await readCopilotMcpServers(env)).map((server) => server.name);
}

/**
 * The servers of the user's Copilot config with their definitions, under the same fail-closed rules as
 * `readCopilotMcpServerNames`. `inherit` reads them to deny the orchestrator itself in a run that otherwise keeps MCP.
 */
export async function readCopilotMcpServers(env: NodeJS.ProcessEnv = process.env, purpose: "off" | "inherit" = "off"): Promise<ConfiguredMcpServer[]> {
  const path = join(env.COPILOT_HOME || join(homedir(), ".copilot"), "mcp-config.json");
  const refuse = (reason: string) => adapterError("SANDBOX_POLICY_VIOLATION",
    (purpose === "off"
      ? `MCP servers must be denied for this Copilot run (inherit_mcp is false or the run is readonly), but ${path} ${reason}, ` +
        "so its servers cannot all be denied by name. "
      : `inherit_mcp is true, but ${path} ${reason}, so an agent-router MCP server in it cannot be denied. `) +
    `Repair the file (valid JSON, at most ${MAX_DENIED_MCP_SERVERS} servers, names of 1-${MAX_MCP_SERVER_NAME_CHARS} characters not starting with "-") ` +
    (purpose === "off" ? "or remove it." : "or set inherit_mcp = false for this harness or run."), false);
  let text: string | undefined;
  try {
    text = await readOptionalConfigText(path, MAX_COPILOT_MCP_CONFIG_BYTES);
  } catch (error) {
    throw refuse(`could not be read safely (${error instanceof Error ? error.message : "unknown error"})`);
  }
  if (text === undefined) return [];
  return copilotMcpServersOf(text, refuse);
}

/** The servers of one Copilot MCP config document (`mcpServers`, or `servers`), refused through `refuse` when unsafe to name. */
function copilotMcpServersOf(text: string, refuse: (reason: string) => StructuredError): ConfiguredMcpServer[] {
  const config = tryParseJson(text);
  if (!isObject(config)) throw refuse("is not a valid JSON object");
  const servers = config.mcpServers ?? config.servers;
  if (servers === undefined) return [];
  if (!isObject(servers)) throw refuse("has a servers entry that is not an object");
  const names = Object.keys(servers);
  if (names.length > MAX_DENIED_MCP_SERVERS) throw refuse(`defines ${names.length} MCP servers`);
  if (names.some((name) => name === "" || name.length > MAX_MCP_SERVER_NAME_CHARS || name.startsWith("-"))) {
    throw refuse("has an MCP server whose name is empty, too long or starts with a dash");
  }
  return names.map((name) => ({ name, definition: servers[name] }));
}

/** Copilot's `--additional-mcp-config <json>`: a JSON string, or `@<path>` for a JSON file; it may be repeated. */
const ADDITIONAL_MCP_CONFIG_FLAG = "--additional-mcp-config";
const MAX_ADDITIONAL_MCP_CONFIGS = 16;

/** The values of every `--additional-mcp-config` in `args` (`--flag value` or `--flag=value`); undefined for a flag with no value. */
function additionalMcpConfigValues(args: readonly string[]): Array<string | undefined> {
  const values: Array<string | undefined> = [];
  args.forEach((arg, index) => {
    if (arg === ADDITIONAL_MCP_CONFIG_FLAG) values.push(args[index + 1]);
    else if (arg.startsWith(`${ADDITIONAL_MCP_CONFIG_FLAG}=`)) values.push(arg.slice(ADDITIONAL_MCP_CONFIG_FLAG.length + 1));
  });
  return values;
}

function refuseAdditionalMcpConfig(source: string, reason: string): StructuredError {
  return mcpPolicyViolation(
    `inherit_mcp is true, but the Copilot extra_args ${ADDITIONAL_MCP_CONFIG_FLAG} ${source} ${reason}, so an agent-router MCP server ` +
    `in it cannot be excluded. Repair it (valid JSON, at most ${MAX_DENIED_MCP_SERVERS} servers, names of 1-${MAX_MCP_SERVER_NAME_CHARS} ` +
    `characters not starting with "-") or remove ${ADDITIONAL_MCP_CONFIG_FLAG} from extra_args.`,
  );
}

/**
 * The servers one `--additional-mcp-config` value adds: inline JSON, or `@<path>` read from a file (relative to the run's
 * working directory). A missing value or file, an unreadable or invalid document refuses the run. Inline JSON is never
 * quoted: it may carry credentials.
 */
async function readAdditionalMcpConfig(value: string | undefined, cwd: string): Promise<{ source: string; servers: ConfiguredMcpServer[] }> {
  if (value === undefined || value.startsWith("-")) throw refuseAdditionalMcpConfig("argument", "has no value");
  if (!value.startsWith("@")) {
    const source = "inline JSON value";
    return { source, servers: copilotMcpServersOf(value, (reason) => refuseAdditionalMcpConfig(source, reason)) };
  }
  const path = resolve(cwd, value.slice(1));
  const source = `file ${path}`;
  let text: string | undefined;
  try {
    text = await readOptionalConfigText(path, MAX_COPILOT_MCP_CONFIG_BYTES);
  } catch (error) {
    throw refuseAdditionalMcpConfig(source, `could not be read safely (${error instanceof Error ? error.message : "unknown error"})`);
  }
  if (text === undefined) throw refuseAdditionalMcpConfig(source, "does not exist");
  return { source, servers: copilotMcpServersOf(text, (reason) => refuseAdditionalMcpConfig(source, reason)) };
}

/**
 * Inherit mode: every `--additional-mcp-config` in extra_args starts its servers next to the user's config, and Copilot
 * cannot keep one from starting, so a run whose additional config defines the orchestrator, or cannot be verified, is refused.
 */
async function assertAdditionalMcpConfigsExcludeOrchestrator(args: readonly string[], cwd: string): Promise<void> {
  const values = additionalMcpConfigValues(args);
  if (values.length > MAX_ADDITIONAL_MCP_CONFIGS) {
    throw refuseAdditionalMcpConfig("argument", `is given ${values.length} times (at most ${MAX_ADDITIONAL_MCP_CONFIGS})`);
  }
  for (const value of values) {
    const { source, servers } = await readAdditionalMcpConfig(value, cwd);
    const orchestrator = servers.filter((server) => isOrchestratorMcpServer(server.name, server.definition)).map((server) => server.name);
    if (orchestrator.length > 0) {
      throw mcpPolicyViolation(
        `inherit_mcp is true, but the Copilot extra_args ${ADDITIONAL_MCP_CONFIG_FLAG} ${source} defines the agent-router orchestrator ` +
        `(${orchestrator.map((name) => JSON.stringify(name)).join(", ")}), and Copilot CLI has no flag that keeps a configured MCP server ` +
        `from starting; a worker may never load it. Remove that server, or ${ADDITIONAL_MCP_CONFIG_FLAG} from extra_args.`,
        { servers: orchestrator },
      );
    }
  }
}

/**
 * Copilot cannot keep a configured MCP server from starting (`--deny-tool` only hides its tools), so in every mode a user
 * config that defines the orchestrator itself refuses the run (SANDBOX_POLICY_VIOLATION).
 */
function assertCopilotConfigExcludesOrchestrator(servers: readonly ConfiguredMcpServer[], context: string, remedy: string): void {
  const orchestrator = servers.filter((server) => isOrchestratorMcpServer(server.name, server.definition)).map((server) => server.name);
  if (orchestrator.length === 0) return;
  throw mcpPolicyViolation(
    `${context}, but the Copilot MCP config defines the agent-router orchestrator (${orchestrator.map((name) => JSON.stringify(name)).join(", ")}), ` +
    "and Copilot CLI has no flag that keeps a configured MCP server from starting; a worker may never load it. " + remedy,
    { servers: orchestrator },
  );
}

export class CopilotAdapter extends ExperimentalAdapter {
  readonly driver = "copilot" as const;
  override readonly executionEnvelopes: Record<RunMode, ExecutionEnvelope> = {
    readonly: { read_scope: "unknown", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  };
  /**
   * Instructions load as usual. MCP: Copilot has no flag that switches user-configured servers off, only
   * `--disable-builtin-mcps` (its own servers) and `--deny-tool <server>`, which denies the tools of the servers the user's
   * config names when the run starts (an unreadable config refuses the run). Servers added elsewhere or later may stay
   * callable, so MCP isolation is `unverified`; there is no way to keep only some servers.
   */
  override readonly ecosystemEnvelopes: Record<RunMode, EcosystemEnvelope> = {
    readonly: { instructions: "native", skills: "unknown", native_subagents: "unverified", mcp_isolation: "unverified" },
    write: { instructions: "native", skills: "unknown", native_subagents: "unverified", mcp_isolation: "unverified" },
  };

  async buildInvocation(input: BuildInvocationInput) {
    const prompt = this.argvPrompt(input);
    // Anything that grants tools or paths widens a readonly run; --yolo also drops the approvals of a write run.
    this.assertExtraArgs(input,
      /^(--yolo|--allow-all|--allow-all-tools|--allow-all-paths|--allow-all-urls|--allow-tool|--add-dir|--additional-mcp-config)(=|$)/,
      /^(--yolo|--allow-all)(=|$)/);
    const result = this.invocation(input, ["--output-format", "json", "-s"]);
    if (input.model.cli_model !== "default") result.args.push("--model", input.model.cli_model);
    const extra = input.harness.extra_args ?? [];
    if (input.mode === "readonly") {
      // No blanket allow-all and no `--allow-tool`: nothing is granted, so in non-interactive mode (`-p`) Copilot refuses
      // every tool that needs approval instead of asking, and writing and shell are denied explicitly as well (a deny
      // always wins over an allow, even one added later through `extra_args`).
      result.args.push("--deny-tool", "write", "--deny-tool", "shell");
    } else {
      result.args.push("--allow-all-tools");
      this.warnUnsandboxed(result);
    }
    if (!input.inheritMcp || input.mode === "readonly") {
      // Servers an additional config adds are not in the user's config, so they could not be denied by name below.
      const additional = extra.find((arg) => arg === ADDITIONAL_MCP_CONFIG_FLAG || arg.startsWith(`${ADDITIONAL_MCP_CONFIG_FLAG}=`));
      if (additional !== undefined) {
        throw mcpPolicyViolation(
          `Copilot extra_args contains ${ADDITIONAL_MCP_CONFIG_FLAG}, which starts MCP servers this run cannot deny; ` +
          "it is refused while inherit_mcp is false. Remove it, or set inherit_mcp = true for this harness or run.",
        );
      }
      result.args.push("--disable-builtin-mcps");
      // `--deny-tool mcp` only matches a server literally named "mcp"; the user's servers are denied by their own names.
      // A config that cannot be read or named safely refuses the run (see `readCopilotMcpServerNames`) instead of
      // leaving servers callable without saying so. Denying tools does not stop a server process from starting, so a
      // config that defines the orchestrator itself refuses the run here too.
      const servers = await readCopilotMcpServers(input.env ?? process.env);
      assertCopilotConfigExcludesOrchestrator(servers, "MCP is off for this run (readonly, or inherit_mcp is false)",
        "Remove the server from the Copilot config.");
      for (const server of servers) result.args.push("--deny-tool", server.name);
      result.warnings.push("Copilot CLI has no flag that disables user-configured MCP servers; they are denied by name from the user's config, and servers added later may remain callable.");
    } else if (mcpRunPolicy(input).kind === "inherit") {
      // A worker never loads the orchestrator itself. Copilot cannot keep a configured server from starting (`--deny-tool`
      // only hides its tools), so a run that would start it is refused.
      assertCopilotConfigExcludesOrchestrator(await readCopilotMcpServers(input.env ?? process.env, "inherit"), "inherit_mcp is true",
        "Set inherit_mcp = false for this harness or run, or remove the server from the Copilot config.");
      await assertAdditionalMcpConfigsExcludeOrchestrator(extra, input.cwd);
    }
    result.args.push(...extra, `-p=${prompt}`);
    return this.finalize(result);
  }

  override createStreamParser(options?: StreamParserOptions): AdapterStreamParser {
    const events = createAssistantEventParser(this.label, options);
    let firstLine = true;
    let pretty: BoundedLines | undefined;
    return {
      checkpoint: () => events.checkpoint(),
      progressEvents: () => events.progressEvents(),
      liveProgress: () => events.liveProgress(),
      pushLine(line) {
        if (!line.trim()) return;
        if (firstLine && line.trim() === "{") pretty = new BoundedLines();
        firstLine = false;
        if (pretty) pretty.push(line);
        else events.pushLine(line);
      },
      finish(input) {
        if (pretty) {
          const buffered = pretty.text();
          const whole = pretty.overflowed ? undefined : tryParseJson(buffered);
          if (isObject(whole)) events.pushLine(JSON.stringify(whole));
          else for (const line of buffered.split("\n")) events.pushLine(line);
        }
        return events.finish(input);
      },
    };
  }
}

export class DroidAdapter extends ExperimentalAdapter {
  readonly driver = "droid" as const;
  override readonly executionEnvelopes: Record<RunMode, ExecutionEnvelope> = {
    readonly: { read_scope: "unknown", shell: "unknown", verified: "unverified" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  };
  protected override readonly authEnv = ["FACTORY_API_KEY"];

  override mapEffort(effort: string) {
    return mapEffortWith({ off: "off", none: "off", minimal: "low", "extra-high": "high", xhigh: "high", max: "high" }, effort);
  }

  async buildInvocation(input: BuildInvocationInput) {
    this.assertExtraArgs(input, /^(--auto|--skip-permissions-unsafe)(=|$)/, /^--skip-permissions-unsafe(=|$)/);
    const result = this.invocation(input, ["exec", "--output-format", "json"]);
    if (input.model.cli_model !== "default") result.args.push("-m", input.model.cli_model);
    if (isExplicitEffort(result.nativeEffort)) result.args.push("--reasoning-effort", result.nativeEffort);
    const extra = input.harness.extra_args ?? [];
    if (input.mode === "write") {
      result.args.push("--auto", input.harness.write_permission_mode ?? "medium");
      this.warnUnsandboxed(result);
    }
    const file = await writePromptFile(input.jobDir, "droid-prompt.txt", withInlineSystemContext(input.prompt, input.systemContext).text);
    result.tempFiles.push(file);
    result.args.push("-f", file, ...extra);
    return this.finalize(result);
  }
}

// Kimi imports built-in tools by qualified name. allowed_tools also limits the visible tool names.
const KIMI_READONLY_AGENT = `version: 1
agent:
  extend: default
  name: orch-readonly
  tools:
    - kimi_cli.tools.file:ReadFile
    - kimi_cli.tools.file:Glob
    - kimi_cli.tools.file:Grep
  allowed_tools: [ReadFile, Glob, Grep]
  subagents: {}
`;

export class KimiAdapter extends ExperimentalAdapter {
  readonly driver = "kimi" as const;
  override readonly executionEnvelopes: Record<RunMode, ExecutionEnvelope> = {
    readonly: { read_scope: "unknown", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  };
  protected override readonly authEnv = ["MOONSHOT_API_KEY", "KIMI_API_KEY"];
  /** The readonly agent file declares `subagents: {}`, so a readonly run has no native subagents; nothing else is enforced. */
  override readonly ecosystemEnvelopes: Record<RunMode, EcosystemEnvelope> = {
    readonly: { instructions: "unknown", skills: "unknown", native_subagents: "disabled_in_mode", mcp_isolation: "unverified" },
    write: { instructions: "unknown", skills: "unknown", native_subagents: "unverified", mcp_isolation: "unverified" },
  };

  async buildInvocation(input: BuildInvocationInput) {
    const prompt = this.argvPrompt(input);
    this.assertExtraArgs(input, /^(--agent-file|--agent|--yolo|--auto)(=|$)/);
    const result = this.invocation(input, ["--print", "--output-format", "stream-json"]);
    if (input.model.cli_model !== "default") result.args.push("--model", input.model.cli_model);
    const extra = input.harness.extra_args ?? [];
    if (input.mode === "readonly") {
      const file = await writePromptFile(input.jobDir, "kimi-readonly-agent.yaml", KIMI_READONLY_AGENT);
      result.tempFiles.push(file);
      result.args.push("--agent-file", file);
    } else {
      this.warnUnsandboxed(result);
    }
    result.args.push(...extra, `--prompt=${prompt}`);
    // stream-json emits incremental events: silence means a stall, unlike buffered output (extra_args may change the format).
    result.outputMode = outputModeFor(result.args, ["--output-format"], "stream-json");
    return this.finalize(result);
  }

  override createStreamParser(options?: StreamParserOptions) { return createAssistantEventParser(this.label, options); }
}

export class VibeAdapter extends ExperimentalAdapter {
  readonly driver = "vibe" as const;
  override readonly executionEnvelopes: Record<RunMode, ExecutionEnvelope> = {
    readonly: { read_scope: "unknown", shell: "none", verified: "flags" },
    write: { read_scope: "unknown", shell: "unsandboxed", verified: "unverified" },
  };
  protected override readonly authEnv = ["MISTRAL_API_KEY"];

  async buildInvocation(input: BuildInvocationInput) {
    const prompt = this.argvPrompt(input);
    this.assertExtraArgs(input, /^(--auto-approve|--enabled-tools|--agent)(=|$)/);
    const result = this.invocation(input, ["--output", "json"]);
    if (input.model.cli_model !== "default") result.args.push("--model", input.model.cli_model);
    const extra = input.harness.extra_args ?? [];
    if (input.mode === "readonly") {
      result.args.push("--enabled-tools", "read_file,grep,list_dir");
    } else {
      result.args.push("--auto-approve");
      this.warnUnsandboxed(result);
    }
    result.args.push(...extra, `--prompt=${prompt}`);
    return this.finalize(result);
  }
}
