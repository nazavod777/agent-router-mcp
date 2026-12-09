# AI Agent Guide — agent-router-mcp

This guide is written for AI coding agents (large or small) that install, configure, or customize `agent-router-mcp` for a user. Every command below matches the real code in this repository. Follow the steps literally.

## 1. How to use this guide

1. Decide which job you are doing (see [`AGENTS.md`](../AGENTS.md)):
   - **Branch A — user setup / customization:** jump directly to the matching playbook in [§4](#4-playbooks-p1p10). Do not edit repo files.
   - **Branch B — changing this repo's code or defaults:** follow the contributor rules in `AGENTS.md`.
2. Every playbook has the same shape: **Goal → Preconditions → Commands → Expected output → Verify → Undo/Stop**. Do the steps in order. If a step's expected output does not match, stop and go to [§5 Troubleshooting](#5-troubleshooting-symptom--cause--fix).
3. Rules that always apply:
   - **STRICT OPT-IN:** never invoke `orch_*` MCP tools (`orch_catalog`, `orch_plan_preview`, `orch_run`, `orch_status`, `orch_logs`, `orch_cancel`, `orch_integrate`) unless the user explicitly asked to use the orchestrator, agent-router, multi-model routing, swarm, or `/orchestrate`. Installing or configuring the project is NOT a request to orchestrate. Only exception: the verification step in P9 may call `orch_catalog` and `orch_plan_preview` when the user explicitly asked you to set up or verify the orchestrator; never call them unasked in ordinary sessions.
   - Talk to the user in the user's language. Keep commands, TOML keys, file paths, and JSON exactly as written here (English, canonical).
   - Never ask for, print, or store CLI credentials. Each CLI logs in by itself; tell the user which login command to run.
   - Never commit or push unless the user asked.

Notation used below:

- `<clone>` = absolute path of the cloned repository (for example `/home/alice/agent-router-mcp`). Get it with `cd <clone> && pwd`.
- `agrmcp` = the `agrmcp` command after `npm link`, or `node <clone>/dist/cli/main.js` without `npm link`. Both behave the same. `agrmcp` is the only CLI binary; the legacy `orch`, `orchestrator-mcp`, and `orchestrate-settings` commands no longer exist.

## 2. Project & runtime file map

Never guess config locations. Run this first and use the printed paths:

```bash
agrmcp config path
# Catalog: <clone>/defaults/catalog.toml
# User config: /home/<user>/.config/orchestrator-mcp/models.toml
# State: /home/<user>/.local/state/orchestrator-mcp
```

| Path | What it is | Edit for personal setup? | Edit for repo PR? |
|---|---|---|---|
| `defaults/catalog.toml` | Built-in catalog: harnesses, models, aliases, presets, `[defaults]` | **NO, never** | Yes (Branch B) |
| User `models.toml` (default `~/.config/orchestrator-mcp/models.toml`; `$XDG_CONFIG_HOME/orchestrator-mcp/models.toml`; or `$ORCH_MODELS_PATH`) | Sparse user overrides; stores only the fields you change; mode `0600` (a POSIX permission: on Windows keep the config and state directories inside your private user profile, because NTFS does not enforce it). Writes take a lock file that protects concurrent `agrmcp` writers (CLI and Settings UI); a manual edit takes no lock and is caught by the revision check just before the atomic rename (`409 Conflict`) | **Yes** — prefer `agrmcp config set` | No (personal, never commit) |
| `models.toml.bak.<timestamp>` (next to the user config) | Automatic backup created by a full reset | Read-only; copy back to restore | No |
| State dir (default `~/.local/state/orchestrator-mcp`; `$XDG_STATE_HOME/orchestrator-mcp`; or `$ORCH_STATE_DIR`) | Persistent runtime state for `runs/` (jobs, logs), `worktrees/`, and `locks/`. Automatic `runs/` pruning preserves active jobs and any run whose worktree still exists, including unmerged worktrees. | No (managed by the server) | No |
| `dist/cli/main.js` | Built CLI entry point (`agrmcp`); MCP server = `node <clone>/dist/cli/main.js mcp` | No — rebuild with `npm run build`; never copy `dist/` elsewhere | No — generated |
| `skills/orchestrate/SKILL.md` | Source of the companion orchestration skill | No | Yes; then run `agrmcp skill install` |
| Installed skill copies (`<cli-config-dir>/skills/orchestrate/SKILL.md`, e.g. `~/.claude/skills/orchestrate/SKILL.md`) | Copies made by `agrmcp skill install` | No — refresh with `agrmcp skill install` | No |
| `src/drivers.ts` | Single source of truth for the 18 `DRIVER_KINDS` and driver metadata | No | Yes |
| `src/config/schema.ts` | TOML schema (Zod): required fields and enums | No | Yes (contract change → Design Gate) |
| `src/config/ids.ts` | The one ID policy for new harness, model, preset, and alias IDs (writer, CLI, Settings UI) | No | Yes (contract change → Design Gate) |
| `src/discovery/`, `src/cli/models-cmd.ts` | Model discovery (offline readers, CLI listing probes, enrichment, preview/apply) and `agrmcp models discover`; never loaded by `agrmcp mcp`, `orch_plan_preview`, or `orch_run` | No | Yes (CLI contract change → Design Gate) |
| `src/roles/registry.ts` | The 25 canonical roles (including `spec_review` and `judge`) | No | Yes |
| `src/mcp/tools.ts` | MCP tool schemas and handlers | No | Yes (contract change → Design Gate) |
| `src/cli/wait-cmd.ts` | Event-driven `agrmcp wait` command | No | Yes (CLI contract change → Design Gate) |
| `src/cli/mcp-cmd.ts`, `src/cli/mcp-install.ts`, `src/cli/mcp-clients.ts` | `agrmcp setup` and `agrmcp mcp install \| status \| uninstall`: per-CLI config paths, formats, and status classification | No | Yes (CLI contract change → Design Gate) |
| `src/planner/preview.ts` | `orch_plan_preview` plan builder and warnings | No | Yes |
| `src/runtime/runner.ts` | Job runner, failover classification, cooldowns | No | Yes |
| `src/planner/workflows.ts` | The 5 declarative workflow templates (`design_consult`, `ultraplan`, `two_stage_review`, `spec_driven`, `tournament`) | No | Yes (contract change → Design Gate) |
| `src/runtime/contracts.ts` | The 5 structured output contracts (`findings`, `verdict`, `patch_report`, `plan`, `judge`) | No | Yes (contract change → Design Gate) |
| `src/runtime/plan-ledger.ts`, `src/runtime/integrate.ts`, `src/runtime/stuck-detector.ts`, `src/runtime/telemetry.ts` | Persistent plan ledger and `plan_progress` / `next_actions`, the `orch_integrate` refinery, semantic stuck-loop detection, and the read-only data behind `agrmcp runs` / `stats` / `worktrees` and the Runs & Plans tab | No | Yes (safety boundary → Design Gate) |
| `src/cli/runs-cmd.ts` | `agrmcp runs`, `agrmcp stats`, `agrmcp worktrees` | No | Yes (CLI contract change → Design Gate) |
| `src/settings-ui/` | Localhost Settings Web UI | No | Yes |
| `docs/examples/*.toml` | Tested example overrides (checked by `tests/unit/docs-examples.test.ts`) | Copy into the user config | Yes (+ test expectation) |

## 3. MCP registration by client

Rules for every client:

- Build first (`npm install && npm run build`, see P1).
- Use the **absolute** node path and the **absolute** path to `<clone>/dist/cli/main.js`. GUI IDEs often do not see nvm/asdf/volta `PATH`, so a bare `node` may fail or pick an old Node.
- The server name is `orchestrator`.
- After registering, restart the client (or reload its MCP servers).

### Recommended: `agrmcp setup` (MCP + skill in one command)

`agrmcp setup` registers the MCP server **and** installs the `orchestrate` skill for each target, then reads both back to verify them. It always writes the absolute `node` path and this build's absolute `dist/cli/main.js`, so a skill can never be installed without its MCP server (and the reverse). Prefer it to the manual recipes below.

```bash
agrmcp setup --target all          # every CLI detected on this machine (`all` never touches CLIs that are not detected)
agrmcp setup --target claude       # one CLI; also comma-separated or repeated: --target claude,codex
agrmcp setup --dry-run --json      # preview: nothing is written; the Verified column shows n/a
agrmcp mcp status --check          # exit code 1 on drift; run it after setup to confirm
```

Targets: `claude`, `codex`, `dsh`, `pi`, `antigravity`, `opencode`, `gemini`, `freehand`, `cursor`, `grok`, `kiro`, `fx`, `muse`, `copilot`, `droid`, `qwen`, `kimi`, `vibe`, or `all`. An explicit target is always honored, even when the CLI is not detected.

`agrmcp setup` prints a table with the columns `Client  MCP  Skill  Verified  Config` (MCP and Skill each show `<status before> -> <action>`); with `--json` it returns `{ command, dry_run, force, node_path, entry_path, ok, targets[] }`. The exit code is `1` when any target failed.

`agrmcp mcp` manages the MCP entry alone:

| Command | What it does |
|---|---|
| `agrmcp mcp install [--target <cli>\|all] [--dry-run] [--force] [--json]` | Adds or repairs the `orchestrator` entry. Idempotent: a `current` entry is left unchanged. Writes atomically, keeps a backup of the previous file, and reads the result back. A `disabled` or `conflict` entry (the name `orchestrator` is used by something else) is skipped unless you pass `--force`, and the command then exits `1` for `conflict`; an `invalid` (unparsable) config is never touched and also exits `1`. Fails with a build hint if `dist/cli/main.js` does not exist |
| `agrmcp mcp status [--target <cli>\|all] [--check] [--json]` | Shows per CLI whether it is detected and the MCP and skill status. `--check` exits `1` on drift: any MCP status other than `current` (`missing`, `stale`, `disabled`, `conflict`, or `invalid`), or a skill that is missing or `outdated`; a disabled, foreign, or invalid MCP registration fails `--check` even when the skill is current. `--json` returns `{ command, node_path, entry_path, drift, targets[] }` |
| `agrmcp mcp uninstall [--target <cli>\|all] [--dry-run] [--force] [--json]` | Removes only the `orchestrator` MCP entry (the installed skill copy stays). An entry that does not look like agent-router-mcp is left alone unless you pass `--force` |

MCP status values: `current` (points at this build's `node` + `main.js`), `missing` (no entry), `stale` (an agent-router-mcp entry that points at another node or build, for example after you moved the clone, or that lacks a key the client requires, such as `persistent: true` for Freehand; `mcp_detail` then names it as `missing or differing required key(s): persistent`), `disabled` (entry present but switched off), `conflict` (a different server already uses the name `orchestrator`, or, for a JSON client that expects a stdio command, the entry carries a non-empty `url`), `invalid` (config cannot be parsed; fix the syntax first). Skill status values: `current`, `outdated`, `missing`.

Config file that `agrmcp mcp` edits for each CLI (override variables in parentheses; JSON and `.jsonc` edits keep comments, key order, and trailing commas untouched, and OpenCode `.jsonc` is supported):

| CLI | Config file |
|---|---|
| `claude` | `~/.claude.json` (`$CLAUDE_CONFIG_DIR/.claude.json`), user scope |
| `codex` | `~/.codex/config.toml` (`$CODEX_HOME`); MCP registration edits the top-level `mcp_servers` table only; a top-level `profile = "<name>"` is honored by CLI limit discovery (`src/config/cli-limits.ts`), not by MCP registration |
| `dsh` | `~/.dsh/cordis.patch.yml` (`$DSH_HOME`), entry id `mcp-orchestrator` |
| `pi` | `~/.pi/agent/mcp.json` (`$PI_CODING_AGENT_DIR`) |
| `antigravity` | `~/.gemini/config/mcp_config.json` (`$GEMINI_HOME` replaces `~/.gemini`); the legacy `~/.gemini/antigravity/mcp_config.json` is used only while the new file does not exist. T3 Code profiles are covered too (`antigravity:t3:<id>`, see "Isolated / ACP host config directories") |
| `opencode` | `~/.config/opencode/opencode.json` or `opencode.jsonc` (`$XDG_CONFIG_HOME`, `$OPENCODE_CONFIG_DIR`; an explicit `$OPENCODE_CONFIG` file wins) |
| `gemini` | `~/.gemini/settings.json` (`$GEMINI_CLI_HOME/.gemini`) |
| `freehand` | `~/.freehand/config.json` (`$FREEHAND_HOME`), entry `mcp_servers.orchestrator` with `persistent: true` (see "Microsoft Freehand" below) |
| `cursor` | `~/.cursor/mcp.json` |
| `grok` | `~/.grok/config.toml` (`$GROK_HOME`) |
| `kiro` | `~/.kiro/settings/mcp.json` |
| `fx` | `~/.fx/mcp.json` (`$FX_HOME`) |
| `muse` | `~/.config/muse/settings.json` (`$XDG_CONFIG_HOME`) |
| `copilot` | `~/.copilot/mcp-config.json` (`$COPILOT_HOME`) |
| `droid` | `~/.factory/mcp.json` |
| `qwen` | `~/.qwen/settings.json` (`$QWEN_HOME`) |
| `kimi` | `~/.kimi-code/mcp.json` (`$KIMI_CODE_HOME`); the legacy `~/.kimi/mcp.json` is used only while `~/.kimi-code` does not exist |
| `vibe` | `~/.vibe/config.toml` (`$VIBE_HOME`) |

### Manual registration

Use the recipes below only when `agrmcp setup` cannot be used (for example an unsupported client, or a host-private config directory handled in the next sections). Get both absolute paths once:

```bash
cd <clone>
NODE_BIN="$(command -v node)"; MAIN_JS="$PWD/dist/cli/main.js"
echo "$NODE_BIN"; echo "$MAIN_JS"      # both must be absolute paths
```

### Claude Code

```bash
claude mcp add -s user orchestrator -- "$(command -v node)" "<clone>/dist/cli/main.js" mcp
claude mcp list                        # expect: orchestrator ... connected
```

Use `-s user` (long form `--scope user`) so the server is available in every project. Without it, `claude mcp add` registers the server only for the current project (local scope) and it is invisible from other directories.

### Codex CLI

```bash
codex mcp add orchestrator -- "$(command -v node)" "<clone>/dist/cli/main.js" mcp
codex mcp list                         # expect: orchestrator
```

### Gemini CLI

```bash
gemini mcp add --scope user orchestrator "$(command -v node)" "<clone>/dist/cli/main.js" mcp
gemini mcp list                        # expect: orchestrator
```

Use `--scope user`; without it Gemini CLI registers the server only for the current project (default scope is `project`). Do not put `--` before the command: `gemini mcp add` then fails with `Not enough non-option arguments`.

### Antigravity (`agy`)

```bash
agy mcp add orchestrator -- "$(command -v node)" "<clone>/dist/cli/main.js" mcp
```

Antigravity stores user-level MCP servers in `~/.gemini/config/mcp_config.json` (legacy location: `~/.gemini/antigravity/mcp_config.json`). `$GEMINI_HOME` replaces `~/.gemini` for Antigravity. `agrmcp mcp install --target antigravity` edits whichever file applies and also every discovered T3 Code profile (see "Isolated / ACP host config directories"); `--target antigravity:primary` repairs only the primary location.

### OpenCode

`opencode mcp add` is interactive. Non-interactive alternative: add this block to `~/.config/opencode/opencode.json` or `opencode.jsonc` (merge with existing keys; replace both paths with the real absolute values):

```json
{
  "mcp": {
    "servers": {
      "orchestrator": {
        "type": "local",
        "command": ["/abs/path/to/node", "/abs/path/to/agent-router-mcp/dist/cli/main.js", "mcp"],
        "enabled": true
      }
    }
  }
}
```

This is the OpenCode V2 layout (`mcp.servers.orchestrator`). OpenCode V1 keeps servers directly under `mcp` (`mcp.orchestrator`, same entry body); `agrmcp mcp install` follows whichever layout your existing file already uses and writes V2 into a new file. `opencode.jsonc` (comments, trailing commas) is read and edited in place without losing the comments.

### Pi

```bash
pi mcp add orchestrator -- "$(command -v node)" "<clone>/dist/cli/main.js" mcp
```

Pi 0.99.0 and newer has a built-in MCP client that reads `~/.pi/agent/mcp.json` (`$PI_CODING_AGENT_DIR/mcp.json`); `agrmcp mcp install --target pi` writes the `mcpServers.orchestrator` entry there.

### DeepSeek Harness (`dsh`)

Add to `~/.dsh/cordis.patch.yml` (replace both paths with real absolute values):

```yaml
- insert:
    - id: mcp-orchestrator
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: orchestrator
        transport: stdio
        command: /abs/path/to/node
        args: [/abs/path/to/agent-router-mcp/dist/cli/main.js, mcp]
```

`agrmcp mcp install --target dsh` writes this same entry (id `mcp-orchestrator`) into `~/.dsh/cordis.patch.yml` and updates it in place on later runs. Verify the merged config: `dsh --profile <profile> --dump-config`.

### Microsoft Freehand (`freehand`)

Recommended: `agrmcp setup --target freehand`. It writes the MCP entry into `$FREEHAND_HOME/config.json` (default `~/.freehand/config.json`) and copies `skills/orchestrate/SKILL.md` to `$FREEHAND_HOME/skills/orchestrate/SKILL.md`, then reads both back. Manual equivalent (merge with existing keys; replace both paths with real absolute values):

```json
{
  "mcp_servers": {
    "orchestrator": {
      "command": "/abs/path/to/node",
      "args": ["/abs/path/to/agent-router-mcp/dist/cli/main.js", "mcp"],
      "persistent": true
    }
  }
}
```

**Why `persistent: true` is required.** Only a `persistent` Freehand MCP server is kept alive behind Freehand's long-lived Unix-socket daemon. The orchestrator keeps async jobs, `orch_status` cursors, and session cooldowns in the memory of one server process, so it must outlive a single tool call and a single Freehand turn. `persistent: true` is a required key: an `orchestrator` entry that lacks it (or sets another value) is reported `stale` with `missing or differing required key(s): persistent`, and `agrmcp setup` / `agrmcp mcp install` force it back to `true` even when you tailored other keys. An entry with a non-empty `url` is a `conflict` (a stdio command is expected); fix it by hand or pass `--force`.

**Freehand daemon timing rule.** The daemon stops after **300 s** idle, and one MCP tool call times out after **120 s** by default. A Freehand session therefore waits on async jobs with `orch_status({ plan_id, until: "any_terminal", wait_ms: 90000 })` (inside the 120 s call timeout) and repeats that call while `next` is returned; it never sits idle for more than 5 minutes in a shell wait (`agrmcp wait`, `sleep`), because the daemon and its in-memory job state would stop meanwhile. The same rule is in `skills/orchestrate/SKILL.md` and the MCP server instructions.

### Generic `mcp.json` (Cursor, VS Code, Windsurf, Zed, JetBrains, Claude Desktop)

Put this into the client's MCP config file (the file name and location depend on the client). **VS Code uses the top-level key `"servers"`, not `"mcpServers"`, and Zed uses `"context_servers"`**; keep the inner object the same. Use the absolute path to `node` (`$(command -v node)`; in Windows PowerShell `(Get-Command node).Source`), never a bare `node`, because GUI clients often miss nvm/asdf `PATH`:

```json
{
  "mcpServers": {
    "orchestrator": {
      "command": "/abs/path/to/node",
      "args": ["/abs/path/to/agent-router-mcp/dist/cli/main.js", "mcp"]
    }
  }
}
```

After `npm link` you may use `"command": "/abs/path/to/agrmcp"` with `"args": ["mcp"]` instead. Existing legacy entries (`orchestrator-mcp`, `orch mcp`) in CLI configs are migrated by `agrmcp setup` without `--force`. Without `npm link`, the direct form is `node /abs/path/to/agent-router-mcp/dist/cli/main.js <subcommand>` (for example `... main.js mcp`, `... main.js doctor`); wherever this guide writes `agrmcp`, either spelling works.

### Isolated / ACP host config directories

Some hosts (T3 Code, Zed ACP agents, IDE extensions) launch the CLI with a **private config directory** instead of your normal one. Then MCP servers and skills you registered in the terminal are invisible inside the host.

| CLI | Private-dir mechanism | Default dir |
|---|---|---|
| Claude Code | `CLAUDE_CONFIG_DIR` env var | `~/.claude` |
| Codex CLI | `CODEX_HOME` env var | `~/.codex` |
| Pi | `PI_CODING_AGENT_DIR` env var | `~/.pi/agent` |
| Gemini CLI | `GEMINI_CLI_HOME` env var (Gemini CLI uses `$GEMINI_CLI_HOME/.gemini`) | `~/.gemini` |
| Antigravity | `GEMINI_HOME` env var, or a T3 Code profile (below) | `~/.gemini` |
| Microsoft Freehand | `FREEHAND_HOME` env var (config `$FREEHAND_HOME/config.json`, skills `$FREEHAND_HOME/skills`) | `~/.freehand` |
| Other CLIs | `FX_HOME` (fx), `QWEN_HOME` (qwen), `KIMI_CODE_HOME` (kimi), plus `DSH_HOME`, `GROK_HOME`, `COPILOT_HOME`, `VIBE_HOME` | `~/.fx`, `~/.qwen`, `~/.kimi-code`, ... |

**T3 Code and Antigravity:** T3 Code keeps one isolated Antigravity profile per provider instance at `<T3_HOME or ~/.t3>/userdata/providers/antigravity/<id>/config/mcp_config.json`. `agrmcp setup`, `agrmcp mcp install | status | uninstall` discover these automatically and list them as `antigravity:t3:<id>` (ids are shown by `agrmcp mcp status`). A profile is skipped when `GEMINI_HOME` already points into it (no duplicate edits), and a profile whose path is a symlink leaving the profile tree is refused (containment guard). Use `--target antigravity:t3:<id>` for one profile, `--target antigravity:primary` for the primary location only (so `--force` can never touch a profile). Other ACP hosts manage their own directory; that location is host-specific, so check the host's settings or docs.

**Diagnose:**

1. In a normal terminal, `claude mcp list` (or `codex mcp list`, ...) shows `orchestrator`.
2. Inside the host, the agent has no `orch_*` tools and no `orchestrate` skill.
3. Find the host's private directory: check the host's settings/docs, or ask the agent running inside the host to print it, for example `echo "$CLAUDE_CONFIG_DIR" "$CODEX_HOME" "$PI_CODING_AGENT_DIR" "$GEMINI_CLI_HOME"`.

**Fix** (replace `<host-dir>` with the private directory found above):

```bash
# Claude Code inside the host
CLAUDE_CONFIG_DIR="<host-dir>" claude mcp add -s user orchestrator -- "$(command -v node)" "<clone>/dist/cli/main.js" mcp
agrmcp skill install --dir "<host-dir>/skills"

# Codex CLI inside the host
CODEX_HOME="<host-dir>" codex mcp add orchestrator -- "$(command -v node)" "<clone>/dist/cli/main.js" mcp
agrmcp skill install --dir "<host-dir>/skills"

# Pi inside the host
PI_CODING_AGENT_DIR="<host-dir>" pi mcp add orchestrator -- "$(command -v node)" "<clone>/dist/cli/main.js" mcp
agrmcp skill install --dir "<host-dir>/skills"

# Gemini CLI inside the host (<host-dir> = the GEMINI_CLI_HOME root; config lives in <host-dir>/.gemini)
GEMINI_CLI_HOME="<host-dir>" gemini mcp add --scope user orchestrator "$(command -v node)" "<clone>/dist/cli/main.js" mcp
agrmcp skill install --dir "<host-dir>/.gemini/skills"
```

`agrmcp skill install --dir <path>` writes `<path>/orchestrate/SKILL.md`, so pass the **skills** directory, not the config root. Alternative: if the env var is set in your shell, `agrmcp skill install --target claude` (or `codex`, `pi`, `freehand`) installs into `$CLAUDE_CONFIG_DIR/skills` (resp. `$CODEX_HOME/skills`, `$PI_CODING_AGENT_DIR/skills`, `$FREEHAND_HOME/skills`) automatically; for Freehand, `FREEHAND_HOME="<host-dir>" agrmcp setup --target freehand` also writes the MCP entry with `persistent: true`. Restart the host afterwards.

## 4. Playbooks (P1–P10)

### P1. Fresh install

**Goal:** a built clone, MCP server registered, skill installed, and both verified.

**Preconditions:** `git`, Node.js **22.12 or newer**, at least one supported coding CLI installed and logged in. Contributors who run the test suite need Node.js `>= 22.12` (or `^24` / `>= 26`), because Vitest 5 requires it; the runtime and `package.json` `engines` also require `>= 22.12.0`.

**Commands:**

```bash
node -v                                   # must print v22.12 or newer; otherwise stop (see §5)
cd <clone>
npm install                               # not `npm ci`: no package-lock.json is committed (generating one needs registry access), so `npm ci` fails with EUSAGE
npm run build                             # creates dist/
npm link                                  # OPTIONAL: installs the single global command `agrmcp`
node "$PWD/dist/cli/main.js" doctor       # or: agrmcp doctor (after npm link)
```

Then register the MCP server **and** install the skill in one step ([§3](#3-mcp-registration-by-client)):

```bash
node "$PWD/dist/cli/main.js" setup --target all      # every CLI detected on this machine
node "$PWD/dist/cli/main.js" setup --target codex    # or one CLI only (an explicit target is always honored)
node "$PWD/dist/cli/main.js" mcp status --check      # exit code 0 = no drift
```

`agrmcp skill install` (= `--target all`: installs the skill only, always into the core CLIs `claude`, `codex`, `dsh`, `pi` (created if needed) plus every other CLI detected on this machine, meaning its binary is on `PATH` or its own config directory is not empty) and `agrmcp mcp install` still exist for installing only the skill or only the MCP entry, but running just one of them is what causes "skill installed, MCP missing" drift, so prefer `setup`.

**Expected output:** `npm run build` exits 0; `doctor` prints a table with `Harness  Driver  Contract  Enabled  Installed  Version  Auth  ...` followed by a `MCP client registrations` table; `setup` prints one row per CLI (`Client  MCP  Skill  Verified  Config`) with `Verified = yes` and exits 0.

**Verify:** `agrmcp mcp status --check` exits 0 and every detected CLI shows MCP `current` and Skill `current`. `setup` reads both back after writing: a target that is not `current` afterwards (for example a disabled `orchestrator` entry left untouched without `--force`) is reported as `verified: false` with an `unverified_reason` (`--json`: `targets[].verified`, `unverified_reason`), and `setup` exits `1` on an error or a `conflict`/`invalid` entry. Then tell the user to restart the MCP client. The client must list 7 tools (`orch_catalog`, `orch_plan_preview`, `orch_run`, `orch_status`, `orch_logs`, `orch_cancel`, `orch_integrate`). Run `agrmcp config show --json` and confirm `"config_warnings": []`.

**Undo/Stop:** remove the registration with `agrmcp mcp uninstall --target <cli>` (add `--dry-run` to preview; the skill copy stays), or by hand (`claude mcp remove orchestrator -s user`, `codex mcp remove orchestrator`, or delete the JSON block); `npm unlink -g agent-router-mcp` if you ran `npm link`.

### P2. Diagnose health with `agrmcp doctor --json`

**Goal:** know which harnesses are usable and why a harness is not used.

**Commands:**

```bash
agrmcp doctor --json
```

**Expected output:** a JSON object with `catalog_path`, `user_config_path`, `state_dir`, `config_warnings`, `config_diagnostics`, `discovery_hints` (omitted if the offline scan failed), `harnesses[]`, `mcp_clients[]`, and `mcp_client_warnings` (plus `stale_cli_links` when old global symlinks exist). Each harness entry has:

| Field | Values | Meaning → next step |
|---|---|---|
| `enabled` | `true` / `false` | `false` = disabled in config → enable with P3 if the user wants it |
| `installed` | `true` / `false` | `false` = binary not found on `PATH` (or at the configured `binary`) → user installs the CLI, or set an absolute `binary` path (P5), or disable the harness (P3) |
| `auth_status` | `ready` / `unauthenticated` / `unknown` | `unauthenticated` → tell the user to run that CLI's own login command in a terminal (for example `claude`, `codex login`, `gemini`). `unknown` = the CLI has no cheap auth probe; it is still usable — a real run will report `AUTH_REQUIRED` if login is missing |
| `contract` | `verified` / `experimental` | `experimental` adapters follow documented CLI contracts but were not captured live; the planner prefers `verified` harnesses during fallback |
| `security_guarantees` | `{ readonly, write }`, each `os_sandbox` / `tool_allowlist` / `unsandboxed` | `unsandboxed` write = no sandbox; prefer worktree isolation or `allow_unsandboxed_write = false` (P4) |
| `concurrency` | `effective_cap`, `global_cap`, `limit_source` (`harness_override` / `cli_config` / `fallback`), `fallback_used`, `native_subagents`, `native_max_depth`, optional `discovered_limit`, `discovered_max_depth`, `config_files`, `warnings` | parallel jobs this harness may run and its native-subagent depth. `fallback_used: true` means the CLI's own config states no limit and `default_harness_concurrency` applies; raise or lower it with P4. The table view prints it as `<cap>/<depth>`, with `~` after the cap when the fallback was used |
| `version`, `note` | strings | read them verbatim; they explain probe problems |
| `ecosystem_envelopes` | `{ readonly, write }`, each `{ instructions, skills, native_subagents, mcp_isolation }` | what a worker keeps from that CLI's own ecosystem per mode (see §5 "Ecosystem envelopes"); the text output prints it as the `Worker ecosystem` table. A wrapper binary shows `unknown` / `unverified` in both modes |

**MCP client registrations.** The text output ends with an `MCP client registrations` table (`Client  MCP  Skill  Config Path`), and `--json` returns the same data as `mcp_clients[]`. It lists every CLI that is detected on this machine or already has an MCP entry or the skill. Each entry has `client`, `label`, `detected`, `detected_by`, `config_path`, `skill_path`, `mcp_status` (`current` / `missing` / `stale` / `disabled` / `conflict` / `invalid`), optional `mcp_detail`, `skill_status` (`current` / `outdated` / `missing`), optional `skill_error`, `relevant`, and `fix_command`. `mcp_client_warnings` has one sentence per CLI whose `mcp_status` is not `current`, so drift such as "skill installed, MCP missing, disabled, or stale" is flagged with the exact fix. Read it as: run the printed `fix_command` (`agrmcp setup --target <cli>` when the skill is also not current, `agrmcp mcp install --target <cli>` when only MCP is, `... --force` for `disabled` or `conflict`; for `invalid`, fix the config syntax first). `agrmcp mcp status --check` gives the same verdict as an exit code.

**Config diagnostics.** `config_diagnostics` (printed as `Warning:` lines) are hints; the config still loads. They name fields the harness's driver never reads (`profile` outside `codex`/`dsh`, `default_upstream_provider` outside `dsh`/`pi`/`freehand`, `cli_provider` outside `dsh`/`pi`/`opencode`/`fx`; `api_base`, `api_key_env`, and `auth_mode` outside `freehand` are not hints but schema errors, so such an entity is quarantined), an `opencode` model without a provider (set `cli_provider` or a `provider/model` `cli_model`), and an enabled harness with a custom wrapper binary that is not usable, quoting the probe note. Remove the field or fix the wrapper, then re-run `agrmcp doctor`.

**Offline discovery hint.** `doctor` also runs the offline layer of model discovery (local CLI config and cache files only; no subprocess, no network) within a 45 ms budget. `discovery_hints` is `{ mode: "offline", unconfigured_models, disabled_models, harnesses[] }`, and the text output prints ``Discovery hint: <N> unconfigured models detected locally — run `agrmcp models discover` to review.`` when `N > 0`. It is only a hint: review and import with P10.

Apart from that, `agrmcp doctor` reports binary and auth health only. Session cooldowns live inside the running MCP server: the `runtime_warning` for an active cooldown is returned by `orch_catalog`, not by `agrmcp doctor` (call `orch_catalog` only under the strict opt-in rule in §1).

**Verify:** `config_warnings` must be `[]`, and `mcp_client_warnings` should be `[]` for every CLI the user relies on.

**Stop:** you NEVER ask for, print, or store credentials. Logging in is always the user's action in their own terminal.

### P3. Enable or disable a harness or model

**Goal:** turn a harness or model on/off without touching the catalog.

**Commands:**

```bash
agrmcp config get harnesses.kiro.enabled          # check current value first
agrmcp config set harnesses.kiro.enabled false    # disable a harness
agrmcp config set models.pi-grok-4.7.enabled false  # disable a model (dots in model IDs are handled)
agrmcp config show --json                         # verify
```

**JSON quoting gotcha:** `agrmcp config set` parses the value as JSON first. `false`, `true`, `600`, `["a","b"]`, `{"k":"v"}` become boolean/number/array/object. A plain word like `medium` stays a string. A **string that looks like a number or boolean** must be JSON-quoted inside shell quotes, otherwise it is stored as a number/boolean: `agrmcp config set harnesses.<id>.profile '"2025"'` stores the string `"2025"`, while `... 2025` stores the number `2025` (and is rejected because `profile` must be a string). Arrays, objects, and quoted strings must be valid JSON or the command fails with `Use valid JSON for arrays, objects, and quoted strings.`

**Validation:** `agrmcp config set` validates the merged result before writing. An invalid change prints `agrmcp: <reason>`, exits non-zero, and writes nothing — read the reason and fix the value.

**Expected output:** `Updated harnesses.kiro.enabled`.

**Verify:** `agrmcp config show --json` → `"config_warnings": []` and the harness appears under `overrides.harnesses`. A disabled harness used by a preset is replaced by an installed, enabled alternative during `orch_plan_preview`.

**Undo:** `agrmcp config reset harnesses.kiro` (or `agrmcp config reset models.<id>`). This removes ALL user overrides on that entity, not only `enabled`. To undo one field only, use `agrmcp config reset harnesses.kiro.enabled` (or `agrmcp config reset models.<id>.enabled`); other overrides on that entity stay (see P7). File-based equivalent: [`docs/examples/models.minimal.toml`](examples/models.minimal.toml).

### P4. Change preset roles, locale (`en`/`ru`), or safety/timeout defaults

**Goal:** change one preset role or a `[defaults]` value.

**Invariant:** for a preset role, `harness` MUST equal `models.<model>.harness`, and `effort` MUST be one of `models.<model>.efforts`. `agrmcp config set` rejects a violation with an error (nothing is written). If you hand-edit `models.toml` instead, the server **quarantines** only the offending entity (your preset override, or the model override that broke a built-in preset): it is left out of the resolved config and listed in `quarantined` and `config_warnings` (`Quarantined presets.<id> from <path>: ... does not match model ...`), while every other override still applies. Fix or reset that entity to bring it back.

**Commands (preset role):**

```bash
agrmcp config get models.gpt-6.2-astra.harness    # -> codex
agrmcp config get models.gpt-6.2-astra.efforts    # -> ["low","medium","high","xhigh","max"]
agrmcp config get presets.balanced.roles.review   # current role
agrmcp config set presets.balanced.roles.review '{"harness":"codex","model":"gpt-6.2-astra","effort":"high"}'
agrmcp config show --json                         # config_warnings must be []
```

Setting the whole role as one JSON object is atomic, so you never pass through an invalid half-changed state. The object must contain valid role fields (`harness`, `model`, `effort`); an empty `{}` is rejected. Changing a single field (`agrmcp config set presets.balanced.roles.quick.effort medium`) is fine only if the result still satisfies the invariant.

File-based equivalent: [`docs/examples/preset-role.toml`](examples/preset-role.toml) changes a different role — `quick` of the `balanced` preset — to `{ harness = "claude", model = "claude-sonnet-5-5", effort = "medium" }`; its CLI equivalent is `agrmcp config set presets.balanced.roles.quick '{"harness":"claude","model":"claude-sonnet-5-5","effort":"medium"}'`.

**Commands (`[defaults]`):**

```bash
agrmcp config set defaults.locale ru                    # "en" (default) or "ru"
agrmcp config set defaults.default_timeout_sec 900       # regular job timeout default
agrmcp config set defaults.high_effort_timeout_sec 1800  # high, xhigh, and max effort default
agrmcp config set defaults.max_timeout_sec 3600          # caps both defaults and explicit job timeouts
agrmcp config set defaults.max_concurrency 8             # cap on running jobs per repository session (default 8)
agrmcp config set defaults.concurrency_scope repo        # "repo" (default), "context", or "global"
agrmcp config set defaults.host_max_concurrency 24       # global ceiling across all sessions, 1..256 (default 24)
agrmcp config set defaults.auto_extend_timeout true      # extend the soft timeout of a job that keeps making progress (default true)
agrmcp config set defaults.idle_timeout_sec 900          # stop a stalled streaming job after this idle time; 0 disables (default 900)
agrmcp config set defaults.timeout_extension_sec 600     # one extension step, 60..3600 (default 600)
agrmcp config set defaults.activity_window_sec 180       # recent output/CPU window that counts as active, 30..1800 (default 180)
agrmcp config set defaults.max_queue_size 32             # queued jobs beyond the cap (default 32)
agrmcp config set defaults.default_harness_concurrency 5 # per-harness cap when the CLI's own config states none (default 5)
agrmcp config set defaults.native_subagents off          # "cli_limit" (default) or "off"
agrmcp config set defaults.native_subagent_depth 2       # 0..3 (default 2)
agrmcp config set defaults.stuck_detection terminate     # "warn" (default), "terminate", or "off": what to do when a job loops
agrmcp config set defaults.allow_integrate_apply true    # false = orch_integrate apply is refused (check/stage/discard still work); default true
agrmcp config set harnesses.codex.max_concurrency 3      # per-harness override (1..64)
agrmcp config set defaults.allow_unsandboxed_write false  # reject unsandboxed writes; planner proposes safe fallbacks
agrmcp config set defaults.mcp_max_wait_sec 0             # 0 = auto; maximum 600 seconds
agrmcp config show --json
```

**Parallelism and native subagents.** The effective per-harness cap is `min(defaults.max_concurrency, harnesses.<id>.max_concurrency ?? limit read from the CLI's own config ?? defaults.default_harness_concurrency)`. The server discovers CLI limits read-only on Linux, macOS, and Windows (`src/config/cli-limits.ts`): Codex `config.toml`, Claude `settings.json` plus managed settings, OpenCode `opencode.json`/`opencode.jsonc`, DSH profiles and `cordis.patch.yml`, and Gemini/Pi `settings.json`. Same-model sharding uses `subtasks[].shards` in `orch_plan_preview`, or several subtasks on one model, up to the harness `effective_cap`. `shards: 1` is the same as omitting `shards` (pass an explicit `isolation: "worktree"` for an isolated single write job); `shards: 2..8` expands into `<id>#1..<id>#N`, `readonly` shards share the tree, and `write` shards are forced into `isolation: "worktree"`. `native_subagents` and `native_subagent_depth` only lower a CLI's own subagent limits for one invocation; user CLI config files are never modified and global `inherit_mcp` is never enabled. The per-invocation clamp (`native_subagents = "off"` and the depth limit) is actively enforced by `claude`, `codex`, `opencode`, and `dsh`; `pi` always starts with `--no-extensions`, and `freehand` has no native subagents at all (`native_subagents: "always_off"`, no CLI config is scanned for limits), so neither gets a warning. Other CLIs (for example `gemini` and the experimental drivers) have no per-run enforcement flag, so they report `unknown` with a warning instead of a false `disabled_by_policy`. Check the result with `agrmcp doctor --json` (`harnesses[].concurrency`), `orch_catalog`, or `plan.concurrency` in `orch_plan_preview`.

**Stuck-loop detection and integration.** `stuck_detection` watches a running job for semantic loops (the same action with the same outcome, the same error again, an A/B/A/B alternation, or turns with no progress). `"warn"` (default) only attaches a `stall_signal` to the job (visible in `orch_status`, `agrmcp runs`, and the Runs & Plans tab); `"terminate"` stops a high-confidence loop and fails the job as `TIMEOUT` with `error.timeout_kind: "loop"` plus a ready `error.resume`; `"off"` disables detection. `allow_integrate_apply = false` makes `orch_integrate(action: "apply")` fail with `SANDBOX_POLICY_VIOLATION`, so a host can check and stage results but never land them in the working tree; the setting is read at call time. Both keys exist only in the schema, so there is nothing to change in `defaults/catalog.toml`. File-based equivalent: [`docs/examples/evolution-defaults.toml`](examples/evolution-defaults.toml) (`stuck_detection = "terminate"`, `allow_integrate_apply = false`).

**Timeouts and concurrency scope.** Callers should omit `timeout_sec`: the server picks the soft timeout by effort (`default_timeout_sec`, or `high_effort_timeout_sec` for `high`/`xhigh`/`max`). With `auto_extend_timeout = true`, a streaming job that produced output or CPU activity within `activity_window_sec` gets its soft deadline moved by `timeout_extension_sec`, repeatedly, up to the hard cap `max_timeout_sec`. A streaming job with no activity for `idle_timeout_sec` is killed early as idle (`0` disables this). A caller passes `strict_timeout: true` only when a hard, exact wall-clock limit is required. `max_concurrency` is counted per `concurrency_scope`: `repo` (one repository; worktrees fold into their main repo, the default), `context` (one `context_id`), or `global` (the whole host). `host_max_concurrency` is the ceiling across all sessions; the effective host cap is `max(host_max_concurrency, max_concurrency)`. `QUEUE_FULL` carries `details.scope` (`session` or `host`), and waiting jobs in `orch_status` show `queue: { position, blocked_by }` plus `session_id`. A task that touches more than 8 files or several subsystems should be sharded into smaller subtasks.

`defaults.mcp_max_wait_sec` caps how long `orch_status` may wait in one MCP call. `0`
selects automatic behavior; the maximum is `600` seconds. `agrmcp wait` defaults to 1800 seconds and
accepts up to 7200 seconds. The environment variable
`ORCH_MCP_MAX_WAIT_MS` sets the corresponding cap in milliseconds.

The server throttles automatic cleanup of old finished jobs in `runs/` using
`defaults.run_retention_days` and `defaults.max_runs_total_mb`. Set either key to `0`
to disable its pruning rule. By default, logs and worktrees live under the persistent
state directory. This keeps them off RAM-backed storage such as a `tmpfs`-mounted `/tmp`.

All `[defaults]` keys are listed in [§6](#6-schema--enum-cheat-sheet).

**Verify:** `"config_warnings": []`.

**Undo:** `agrmcp config reset presets.balanced` or `agrmcp config reset defaults`. Both remove ALL user overrides in that preset or section (every role you changed in `balanced`, every `[defaults]` key). Presets have no per-role reset: to undo one role and keep the others, re-apply the role you want with `agrmcp config set presets.balanced.roles.<role> '{...}'` (copy the built-in value from `defaults/catalog.toml`), or edit `models.toml` by hand.

### P5. Add a custom CLI or wrapper harness + custom model

**Goal:** route through your own wrapper binary or extra CLI profile.

**Template:** [`docs/examples/custom-harness.toml`](examples/custom-harness.toml). Merge its tables into the user config from `agrmcp config path`. Never put personal wrappers into the repo.

**Key rule:** `custom = true` turns OFF inheritance from `defaults/catalog.toml` for that entity, so every required field must be present (list in [§6](#6-schema--enum-cheat-sheet)). `agrmcp config set` validates first and writes nothing on error. In a hand-edited file, a custom entity with a missing or invalid field is **quarantined**: only that entity is dropped and listed in `quarantined` / `config_warnings` (`Quarantined harnesses.<id> from <path>: <reason>`), while all other overrides keep working. Only a file that cannot be parsed at all, or an invalid `[defaults]` value, makes the server fall back to the last valid config.

**IDs:** a new ID starts with a letter or digit and may contain letters, digits, `.`, `_`, `-`, `/`, `:`, `@` (at most 128 characters; no `..`, `//`, or trailing `/`; `__proto__`, `constructor`, `prototype` are reserved). Existing IDs stay editable even if they predate this rule.

**Steps (CLI, no hand-editing):**

1. Pick `driver` from the list in §6 (the CLI family your wrapper speaks). Set `binary` to an **absolute** path.
2. Create the harness with one JSON object (an unknown ID set to a whole object becomes a new entity with `custom = true`):

   ```bash
   agrmcp config set harnesses.my-wrapper '{"driver":"claude","display_name":"Claude (wrapper)","binary":"/usr/local/bin/claude-wrapper"}'
   ```

3. Copy `efforts`, `default_effort`, and `context_window` from the closest built-in model (`agrmcp config get models.claude-sonnet-5-5`), then create the model. For an ID with dots, slashes, or colons use `--section/--id` (or quote it: `models."my-model-1.5"`):

   ```bash
   agrmcp config set --section models --id my-model-1.5 '{"harness":"my-wrapper","cli_model":"claude-sonnet-5-5","display_name":"Sonnet via wrapper","tier":"standard","efforts":["low","medium","high"],"default_effort":"high","cost_tier":"medium","context_window":200000,"checked_at":"2026-11-26"}'
   agrmcp config get --section models --id my-model-1.5 --field provenance   # -> custom
   ```

   `default_effort` must be one of `efforts`; `checked_at` is an ISO date `YYYY-MM-DD` (a bare TOML date works too). `cost_note`, `speed_note`, `strengths`, `weaknesses`, `best_for`, and `avoid_for` default to empty.
4. Optional: a short alias, `agrmcp config set aliases.my-fast my-model-1.5` (undo: `agrmcp config reset aliases.my-fast`). A real model ID always wins over an alias of the same name; such a shadowed alias produces a `config_warnings` entry.

**Optional harness fields:**

- `write_permission_mode` must be one of the driver's modes (§6) for drivers that declare modes; the schema rejects anything else. Accepted is not applied: `codex` (and every driver without a mode list) accepts the field for compatibility but ignores it, and the Settings UI shows a saved value as ignored with a Clear button. Only `claude`, `antigravity`, `gemini`, `droid`, and `qwen` pass it to the CLI.
- `inherit_mcp` has 3 states: leave it unset to follow `defaults.inherit_mcp`, or set `true` / `false`. Built-in harnesses do not pin it. To clear an inherited value on an entity, use `agrmcp config set harnesses.<id>._unset '["inherit_mcp"]'` (any optional field listed in §6 can be cleared this way); the field keeps `field_provenance = "overridden"`, so reset stays available. Never enable `inherit_mcp` just to fix a failing run.
- `mcp_allowlist` (in `[defaults]` and per harness) narrows an enabled `inherit_mcp` to the named MCP servers for `write` runs, for example `agrmcp config set harnesses.codex.inherit_mcp true` plus `agrmcp config set harnesses.codex.mcp_allowlist '["github"]'`. `harnesses.<id>.mcp_allowlist` replaces `defaults.mcp_allowlist` for that harness; clear it with `_unset '["mcp_allowlist"]'`; `[]` loads no server. Details and refusals: §5 "Worker MCP policy".
- MCP isolation depends on the driver (`mcpIsolation` in `src/drivers.ts`, the last column of the README harness table): `flag` and `config` drivers switch user MCP servers off for a run, `none` drivers have no such switch. `cursor` and `copilot` are `none`: `cursor` only warns that servers may stay loaded; `copilot` adds `--disable-builtin-mcps` and `--deny-tool <server>` for every server in `$COPILOT_HOME/mcp-config.json`, and servers added later may remain callable. A readonly Copilot run grants no tool at all (non-interactive mode refuses whatever needs approval) and also passes `--deny-tool write --deny-tool shell`. `opencode` and `dsh` are fail-closed too: OpenCode MCP servers are read from the V1/V2 JSONC configs (global, `$OPENCODE_CONFIG`, and project `.opencode/`), and DSH from `cordis.patch.yml` plus the active profile patches, including any `@deepseek-ai/dsh-mcp-client` plugin; each named server is switched off for the run. When `inherit_mcp` is false (or the Copilot run is readonly) and the MCP config of `copilot` (`mcp-config.json`), `codex` (`config.toml`), `opencode`, or `dsh` exists but cannot be named safely (oversized, not valid JSON/TOML, more than 64 servers, or a server name that is empty, longer than 128 characters or, for Copilot, starts with `-`), the run is refused with `SANDBOX_POLICY_VIOLATION` instead of starting with servers still enabled; a missing file is fine. Repair or remove the file; do not enable `inherit_mcp` to get around it.
- `model_discovery`: `manual`, `native`, or `wrapper` (P10). A custom wrapper or any path-based binary defaults to `manual`, so `agrmcp models discover` never runs it until you opt in.
- Typed endpoint fields `api_base`, `api_key_env`, and `auth_mode` are accepted only on drivers with `usesApiEndpoint` in `src/drivers.ts` (today only `freehand`); on any other driver the schema rejects them. `api_base` is an `https` URL (plain `http` only on `localhost`, `127.0.0.1`, or `[::1]`) without credentials, query, or fragment. `api_key_env` only **names** the environment variable that holds the key (`^[A-Z_][A-Z0-9_]{0,127}$`; reserved names such as `PATH`, `HOME`, `FREEHAND_HOME`, `FREEHAND_AUTH_BASE`, proxy/CA variables, and the prefixes `ORCH_`, `LD_`, `DYLD_`, `PYTHON`, `NODE_`, `LC_` are refused); the key itself never goes into the config. `auth_mode` is `auto` (default), `chatgpt`, `api_key`, `google`, or `none`. For `freehand`, `default_upstream_provider` is `openai-responses` (default), `openai-chat` (needs an `api_base` after endpoint resolution: set on the harness, or inherited natively from `$FREEHAND_HOME/config.json` when that file itself selects `openai-chat`; on Windows WSL2 set `api_base` explicitly on the harness), `anthropic` (needs a key, so `auth_mode = "none"` is refused), or `copilot` (official SDK sign-in: no `api_base`, no `api_key_env`, and `auth_mode` only `auto`). A harness value wins; otherwise the user's own `$FREEHAND_HOME/config.json` `api_base` / `api_key_env` / `auth` are inherited only when the harness uses the same provider as that file, and its `api_key_env` only while the resolved `api_base` is that file's own (a harness pointing at another `api_base` never inherits it). A custom `api_base` without `api_key_env` runs keyless under `auth_mode = "auto"` and never forwards default provider keys (`OPENAI_API_KEY` / `ANTHROPIC_API_KEY`); with `auth_mode = "api_key"` or `provider = "anthropic"` it fails closed with `CONFIG_INVALID`. Set `api_key_env` explicitly whenever a custom gateway requires a key.
- **Stock-binary multi-provider harnesses (no wrapper).** Several harnesses may share the stock `freehand` binary, one per upstream provider: copy [`docs/examples/freehand-multi-provider.toml`](examples/freehand-multi-provider.toml) (ChatGPT login, an Anthropic-compatible endpoint, an OpenAI-compatible Chat Completions endpoint, and local Ollama). Do **not** set `custom = true` on these harnesses: a harness whose `binary` is the driver's own bare name stays a stock binary, keeps the verified envelopes (a wrapper would drop them to `unknown` / `unverified`), and `agrmcp config set harnesses.<new-id> '{"driver":"freehand","display_name":"...","binary":"freehand",...}'` also leaves it unstamped (its provenance still reads `custom`). Model cards that are not in `defaults/catalog.toml` still need `custom = true` and every required field. Export each named key in the shell that starts the MCP server, or run `freehand login` for ChatGPT.
- `profile` is read only by `codex` and `dsh`; `default_upstream_provider` only by `dsh`, `pi`, and `freehand` (Pi also uses it for vendor inference); `cli_provider` (model) only by `dsh`, `pi`, `opencode`, and `fx`. An `opencode` model needs a provider: `cli_provider`, or `cli_model = "provider/model"`. `agrmcp doctor` flags violations as `config_diagnostics`.
- `vendor_family` (model) is optional: without it the planner infers the vendor from the model, harness driver, and upstream provider (aggregators such as Pi included); an unknown vendor never counts as "cross-vendor" for review.

**Verify:**

```bash
agrmcp doctor                    # the new harness row shows Installed = yes; no config_diagnostics for it
agrmcp config show --json        # config_warnings and quarantined must be []
```

**Undo** (for custom entities, reset deletes them). Order matters — delete the custom **model** FIRST, then the custom **harness**:

```bash
agrmcp config reset models.<custom-model>       # 1. delete every custom model that uses the harness
agrmcp config reset harnesses.<custom-harness>  # 2. only now delete the harness
agrmcp config show --json                       # config_warnings must be []
```

Deleting the harness first is rejected while a model still references it (`models.<id>.harness references unknown harness ...`). Also remove any preset role that points at the custom model or harness before deleting them.

### P6. Launch Settings Web UI

**Goal:** let the user edit config visually.

**Commands:**

```bash
agrmcp settings --no-open        # add --port N for a fixed port
```

**Expected output:** `Settings UI: http://127.0.0.1:<port>/...` followed by `Press Ctrl+C to stop`.

The Technical Ledger Settings UI provides operational tables, live harness health and delegation readiness, a master-detail preset-role matrix, a complete grouped `[defaults]` editor, and a read-only **Runs & Plans** tab. In Models, `/` or `Ctrl+K` focuses search; `Alt+1`–`Alt+5` switches tabs; `Ctrl+S` saves an open editor; `Esc` closes a drawer or mobile navigation. Parallelism and native-subagent settings (`default_harness_concurrency`, `native_subagents`, `native_subagent_depth`) appear in the `[defaults]` editor next to the global limits. Dropdowns are custom themed controls, the `[defaults]` editor keeps a persistent Save bar with live status, pages show save-rule cues (switches save immediately; entries save from their editor), and the UI ships its own favicon. See [`DESIGN.md`](../DESIGN.md).

**Runs & Plans tab (read-only):** one dashboard over the same data as `agrmcp runs`, `agrmcp stats`, and `agrmcp worktrees`. **Plans** shows each plan DAG by waves with node state, progress, unintegrated work, and cost. **Runs** is a timeline of recent jobs (status, harness/model, duration, tokens, cost, contract / stall / verification / integration badges) with a log and diff drawer that never edits anything. **Analytics & Worktrees** shows cost and token analytics by harness, model, and role, and the job worktrees with whether they can be cleaned. It fetches nothing until the tab is opened and refreshes while open. It never starts, cancels, integrates, or deletes anything: use the MCP tools or the CLI for that.

Custom harness and model editing in the UI:

- **Harness drawer:** `extra_args` is edited one CLI argument per row (commas, duplicates, and order are kept exactly; `--enabled-tools a,b` stays one argument); `inherit_mcp` is a 3-state select (inherit the global "Inherit MCP servers" default / on / off); `max_concurrency` (1–64); `model_discovery` (default, `manual`, `native`, `wrapper`). Fields the driver never reads are hidden or flagged with a driver-aware warning.
- **Model drawer:** `vendor_family` shows the vendor the planner would infer as a placeholder (`auto: <vendor>`) and can be cleared back to automatic.
- **Quarantine banner:** quarantined user entities are listed at the top with their redacted reason; unrelated edits and saves keep working, and the quarantined entity can be fixed or reset.
- **Discover models:** the button in the Models header (all harnesses, or the harness filter in use) and in every saved harness drawer opens a review drawer. It has a mode selector (`On-demand (CLI + local)` / `Offline (local config only)`), a harness picker (a harness literally named `all` is still addressed correctly), a per-harness diagnostics strip, search plus status (`New`, `Disabled in catalog`, `Already configured`) and provider filters, and checkboxes for up to 50 models. **Import** sends one atomic batch (`POST /api/discover`, then `POST /api/models/import`). If the config changed meanwhile the server answers `409` and the drawer reloads the current config so you can rescan; if the preview expired (after 10 minutes) it answers `410` and asks you to scan again. Nothing is written until you import. Its strict offline nonce Content Security Policy (CSP) requires the per-response nonce on scripts and styles and blocks remote assets.

Give the printed URL to the user exactly as printed. It contains a one-time token that is valid for 5 minutes after start; it binds to `127.0.0.1` only and shuts down after 15 minutes idle (an open tab keeps it alive). The token becomes an `HttpOnly; SameSite=Strict` cookie, the one-time redirect hands the page an origin-bound `X-Orch-Token` only in the URL fragment (`/#t=<token>`; a fragment is never sent over HTTP, and the served HTML never contains the token), the page keeps it in `sessionStorage` (isolated per origin and port) and clears the fragment, so a new tab opened directly on `/` shows a message to open the printed URL again; every `/api/*` call, including `GET /api/state` and `/api/health`, needs the cookie and that header; a browser request with a `Sec-Fetch-Site` other than `same-origin` is refused with `403`. A quarantined config item has its own Reset button in the UI banner. The command blocks until stopped.

**Agents:** prefer `agrmcp config set` for scripted edits; use the Web UI only when the user wants to click.

**Stop:** Ctrl+C (or terminate the process you started).

### P7. Undo or reset safely

**Commands:**

```bash
agrmcp config reset models.<id>          # ALL overrides on one model (custom model: deleted)
agrmcp config reset models.<id>.<field>  # just one model field
agrmcp config reset harnesses.<id>       # ALL overrides on one harness (custom harness: deleted)
agrmcp config reset harnesses.<id>.<field>  # just one harness field
agrmcp config reset aliases.<alias>      # remove your alias override (built-in alias: back to default)
agrmcp config reset presets.balanced     # ALL overrides on one preset, every role (custom preset: deleted)
agrmcp config reset defaults             # whole [defaults] section (also: harnesses | models | presets | aliases)
agrmcp config reset --section models --id <id> [--field <field>]   # same, for IDs with dots, slashes, or colons
```

- Entity resets (`models.<id>`, `harnesses.<id>`, `presets.<id>`) drop every override on that entity, not one field. Models and harnesses support a per-field reset (`models.<id>.<field>`, `harnesses.<id>.<field>`); a reset field also leaves the `_unset` list, so it inherits again. Presets have no per-role reset: re-apply the roles you want to keep with `agrmcp config set`.
- A quarantined entity (it exists only in `models.toml`, not in the resolved config) can still be reset or deleted by its ID, dotted IDs included.
- Custom entities: delete models before the harness they use (see P5); a harness still referenced by a model cannot be deleted.

- Bare `agrmcp config reset` only prints usage (to stderr, exit code 1); it changes nothing. Always pass an explicit target.
- **NEVER** run `agrmcp config reset all` unless the user explicitly asked to wipe every override.
- A full reset saves a backup `models.toml.bak.<timestamp>` next to the user config. To restore, copy that file back over `models.toml`.
- A scoped `agrmcp config reset <target>` parses the existing TOML first, so it fails on a malformed `models.toml`. Fix the syntax or restore a backup first; use `agrmcp config reset all` only if the user asked to wipe everything.

**Verify:** `agrmcp config show --json` → `"config_warnings": []`.

### P8. Update after `git pull`

```bash
cd <clone>
git pull
npm install
npm run build
npm link                               # re-link the current build so `agrmcp` is the only global command
agrmcp setup --target all              # re-point stale MCP entries (legacy `orchestrator-mcp` / `orch mcp` ones are migrated, no --force) and refresh every skill copy
agrmcp mcp status --check              # exit code 0 = no drift
agrmcp config show --json              # config_warnings must be []
```

`agrmcp doctor` warns about stale global symlinks from earlier releases (`orch`, `orchestrator-mcp`, `orchestrate-settings`) that still point into this clone; remove the paths it prints with `rm`, then run `npm unlink -g agent-router-mcp && npm link` so `agrmcp` is the only command.

For isolated hosts with a private config directory, also run `agrmcp skill install --dir <host-dir>/skills` (see §3).

Then tell the user to **restart every MCP client** so it starts the new `dist/` build.

### P9. Full verification

```bash
cd <clone>
npm run build && npm run typecheck && npm test   # all offline; all must pass
agrmcp doctor --json                               # installed / auth_status / contract per harness; mcp_clients[] / mcp_client_warnings
agrmcp mcp status --check                          # exit code 0 = MCP entry and skill current for every detected CLI
agrmcp config show --json                          # "config_warnings": []
agrmcp setup --target all                          # repair MCP entries and refresh skill copies if anything drifted
```

From the MCP client — ONLY when the user explicitly asked to set up or verify the orchestrator, never unasked in ordinary sessions: call `orch_catalog` (brief), then `orch_plan_preview` with one subtask. Expect a `plan_id` and a `markdown_table`.

### P10. Discover and import models automatically

**Goal:** add model cards for models the user's installed CLIs already offer, without typing them in by hand.

**How it works:** discovery only observes until you apply. Layer 1 (offline) reads each CLI's own local config and cache files: regular, size-capped files only (a symlink to a regular file is followed, with the credential file-name deny-list applied to both the link and its target), credential file names denied, allowlisted model fields only; no subprocess and no network. Layer 2 (on demand, the default) also runs a fixed listing command per CLI that starts no LLM session and spends no tokens: `pi --no-extensions --no-mcp --no-approve --offline --list-models` (older Pi: `--no-extensions --no-mcp --list-models`), `opencode models`, `gemini models list --output-format json`, `agy models`, `fx models --json` (after checking the binary is Vercel fx), `grok models`, `cursor-agent models`, `kiro-cli chat --list-models --format json`, `muse exec --list-models`. Except for Pi (whose flags are chosen by version), a listing runs only when the CLI's own `--help` advertises that command or flag (read from its `Commands:` / `Options:` block); otherwise the harness reports `scope_unknown` and nothing is run. Probes run without a shell under an environment allowlist (API keys, tokens, `NODE_OPTIONS`, `LD_*`/`DYLD_*`, proxies dropped; `NO_COLOR=1`), never append `extra_args`, take at most 5 s each and 15 s overall, at most 2 at once, with output caps (512 KiB stdout, 32 KiB stderr), process-tree cleanup, and secret / URL-credential redaction. Drivers without a listing command (`claude`, `codex`, `dsh`, `copilot`, `droid`, `qwen`, `kimi`, `vibe`) are discovered from local files only. `freehand` discovery is **strictly offline in every mode**, whatever `model_discovery` says: it reads `$FREEHAND_HOME/config.json` (the active model and the named connections whose provider and `api_base` route like this harness) and enriches those slugs from `models.json`; it never opens `auth.json` and never runs `freehand models` (that command can sync over the network), and `api_base` values are only compared, never printed; `cursor`, `kiro`, and `muse` have no local source, so `--offline` reports `scope_unknown` for them. Harnesses whose `model_discovery` is `manual` (the default for custom wrappers and path-based binaries) report `manual_only` and are never run; set `model_discovery = "native"` or `"wrapper"` to opt in.

**Commands:**

```bash
agrmcp models discover                          # preview every enabled harness; nothing is written
agrmcp models discover --offline                # Layer 1 only: no CLI is started
agrmcp models discover --harness opencode       # one harness (exact ID; a harness named "all" works too)
agrmcp models discover --all                    # also models from providers the CLI reports as not connected
agrmcp models discover --json                   # machine-readable preview
agrmcp models discover --apply --select <key>[,<key>...] --revision <rev>
agrmcp models discover --apply --all-new --revision <rev>
agrmcp config show --json                       # config_warnings and quarantined must be []
```

Flags: `--harness <id>`, `--offline`, `--all`, `--json`, `--apply`, `--select <key>` (repeatable or comma-separated), `--all-new`, `--revision <rev>`, `--help`. `--select`, `--all-new`, and `--revision` work only with `--apply`; `--apply` needs `--select` or `--all-new` (not both). Pass the same `--harness` / `--offline` / `--all` flags to `--apply` as to the preview, so both see the same candidates.

**Expected output:** a table `Harness  Provider  Model  Status  Proposed ID  Quality  Context  Key`, `Note: <harness>: <code> (...)` lines for diagnostics, `Summary: N model(s): ... new, ... disabled in catalog, ... already configured, ... ambiguous.`, `Revision: <rev>`, and ready `Apply:` command lines. `--apply` prints `Imported N: ...`, `Enabled N: ...`, optional `Skipped (ID already exists): ...`, and a `Next batch:` command when more new models remain.

| Status | Action on apply |
|---|---|
| `new` | imported as a new card (`source = "discovered"`, `metadata_quality = "template"` when copied from one matching built-in card, else `"baseline"`) |
| `disabled_in_catalog` | the one matching disabled card is re-enabled (only via `--select`) |
| `ambiguous` | none: several disabled cards match; enable the right one with P3 |
| `already_configured` | none |

Candidates are ordered actionable-first before the preview cap (1,000 candidates). `--all-new` imports only `new` candidates, at most 50 per call; `--select` accepts at most 50 keys. A key is a content hash, so a stale key fails with `Selection is stale or unknown`; rerun the preview. `--revision` makes `--apply` fail if the config changed since the preview. Imported `discovered` cards that are not `reviewed` may omit `context_window` and `checked_at`; the planner prefers curated or reviewed cards over `template`/`baseline` ones when both fit equally well. After reviewing a card, fill in `context_window` and `checked_at` and then run `agrmcp config set models.<id>.metadata_quality reviewed` (a `reviewed` card must have both). Listing commands above use each driver's default binary name; the configured `binary` is what actually runs.

**Diagnostic codes:** `manual_only`, `scope_unknown`, `binary_missing`, `unsupported_version`, `timeout`, `cancelled`, `busy` (another scan of that harness is running), `output_limit`, `invalid_output`, `source_unreadable`.

**Settings UI:** the same flow is the **Discover models** drawer (P6).

**Undo:** an imported card is a custom model: `agrmcp config reset models.<id>` deletes it; a re-enabled card goes back with `agrmcp config reset models.<id>.enabled`.

## 5. Troubleshooting (Symptom → Cause → Fix)

### Waiting for background jobs

Use `agrmcp wait --job <id> [--job <id> ...] [--until any|all] [--timeout <sec>] [--settle-ms <ms>] [--state-dir <path>]` to wait from a shell. For example: `agrmcp wait --job <id1> --job <id2> --until any`. Positional job IDs and comma-separated `--job` values are also accepted. The defaults are `any`, an 1800-second timeout, and a 1500 ms settle window. The maximum timeout is 7200 seconds. The command watches job state directories with kernel `fs.watch` notifications and a 5-second safety fallback. It returns immediately when the initial snapshot already meets the condition and does not spin the CPU while idle. Output is JSON with `wake_reason` (`terminal`, `all_terminal`, `timeout`, or `cancelled`), `pending_count`, and `jobs`. Exit codes: `0` terminal (`terminal` or `all_terminal`), `2` timeout, `130` cancelled (SIGINT/SIGTERM). In `any` mode, new completions may be coalesced for up to the settle window while jobs remain pending; `all` mode exits as soon as all selected jobs are terminal.

For hosts with asynchronous shell notifications, launch each background job with `orch_run({ ..., async: true })` and run one background `agrmcp wait --job <id1> --job <id2> --until any` (or `node <clone>/dist/cli/main.js wait ...`), then end the turn. On notification, snapshot results with `orch_status({ job_ids: [...] })`, fetch full output or diffs with `orch_logs` as needed, and for each failed job reroute only if `error.safe_to_reroute` is `true` and only as the recovery rules below and in §6 allow (`CONTENT_REFUSAL` keeps its separate limit: at most 1 independent-vendor reroute, no identical retry, no reactive sharding); with `safe_to_reroute: false` stop and report instead. Then wait on remaining IDs. This is the preferred option when the host supports asynchronous shell notifications.

For MCP-only hosts, use `orch_status({ plan_id, until: "any_terminal", wait_ms: 600000 })`; the server automatically calibrates the wait to the host timeout. The MCP client supplies `_meta.progressToken` on the request and receives `notifications/progress` heartbeats from the server. Follow `next.args` (it carries the opaque `cursor`) while `pending_count > 0 || unseen_count > 0`, that is, whenever `next` is returned, including when the byte budget truncated finished jobs. Event delivery wakes the call; close completions may be coalesced for about 1.5 seconds. Use `until: "all_terminal"` only when no work can proceed earlier. Do not use polling loops or shell `sleep`.

**Freehand hosts** are the exception to the 600 000 ms wait: the `orchestrator` server runs behind Freehand's persistent daemon (300 s idle timeout, 120 s default per-call timeout), so call `orch_status({ plan_id, until: "any_terminal", wait_ms: 90000 })` and repeat it while `next` is returned, and never idle over 5 minutes in a shell wait (see §3 "Microsoft Freehand").

**Visible progress narration.** `skills/orchestrate/SKILL.md` §4a and the MCP server `Progress:` instruction require one short message in the user's language in the visible chat channel (never only inside thinking/reasoning, never only after the step finishes) BEFORE every `orch_run` launch or wave and before every blocking `orch_status` hold or background `agrmcp wait`; with the background wait, post it in the same turn before ending the turn. On every wake-up report what finished, any reroute or stall, and what starts next, skipping duplicate lines and never asking for approval. Milestones also cover `auto_advance` wave starts (announce the planned waves before arming it), failovers and repair iterations, and each `orch_integrate` stage.

**Live activity and heartbeats.** While a job runs, each job in `orch_status` carries its own `activity` (each field only when known: `phase`, `turns`, `tool_calls`, `last_tool`, `last_output_ms_ago`) next to a flat per-job `last_output_ms_ago`. `progress_summary` is a different thing: one optional top-level string of the whole response, added only when every job fits and dropped first under tight byte budgets, so never depend on it. Use whichever is present to summarize live progress on wake-ups. With a `_meta.progressToken`, the first `notifications/progress` frame is sent within 1 second on a long hold; heartbeats name up to three running jobs (the rest as `+N more running`, then `M queued`) within a 512-byte cap and at most 180 bytes per job. Every job always shows `harness/model running <elapsed>` and its output age (`output … ago` or `no output yet`); the other fields appear only when they apply: `[subtask_id]` when the job has one and space permits in its segment, the phase when it is not `executing`, turn and tool-call counts when non-zero, a sanitized `last_tool` (with `[started]`, `[error]` or `[unknown]` unless it succeeded) when a streaming adapter observed tool steps, and `stall:<pattern>` when a `stall_signal` is active. The required fields are budgeted first, so an oversized model, tool name or target is clipped instead of pushing them out.

| Symptom | Cause | Fix |
|---|---|---|
| Server works in the terminal but not in a GUI IDE (`spawn node ENOENT`, server "failed") | GUI apps do not load nvm/asdf/volta `PATH` | Register with absolute paths from `command -v node` and `<clone>/dist/cli/main.js` (§3) |
| Syntax errors on start, `engines` warning | Node.js older than 22.12 | Install Node.js 22.12+, rebuild (`npm install && npm run build`), re-register with the new absolute node path |
| `fx` harness shows wrong version or fails probe | Another `fx` (the `antonmedv/fx` JSON viewer) is first on `PATH` | Set `harnesses.fx.binary` to the absolute path of Vercel fx, or disable it (P3) |
| Cursor harness not found / wrong binary | The Cursor CLI may be installed as `agent`, colliding with other `agent` binaries | Set `harnesses.cursor.binary` to the absolute Cursor CLI path; the probe verifies Cursor's version pattern |
| Plan warns `unsandboxed` write | Driver has no sandbox for `write` (most non-`codex`/`dsh` drivers) | Use worktree isolation, choose an `os_sandbox` harness, or set `defaults.allow_unsandboxed_write false`. NEVER weaken sandbox flags to silence it |
| Config change "did nothing" | Hand-edited `models.toml` is invalid. A broken harness, model, preset, or alias is quarantined (only that entity is ignored); a TOML syntax error, unknown top-level section, or invalid `[defaults]` value makes the server ignore the whole user file and use the last valid config; with no earlier valid config in memory (a cold start) every run is refused with `CONFIG_INVALID` until the file is repaired, so a typo can never silently drop a safety setting (`agrmcp config show --json` and `agrmcp doctor --json` report this as `cold_start_fallback: true`) | `agrmcp config show --json` → read `quarantined` and `config_warnings`, fix the file or `agrmcp config reset <target>` |
| `config_warnings` says `Quarantined <section>.<id> from <path>: <reason>` | That one user entity failed validation (missing required field on a custom entity, bad enum, a model or harness it references is missing, a preset role that no longer matches its model) | Fix the field with `agrmcp config set`, or `agrmcp config reset <section>.<id>`; everything else already applies |
| `User alias "<id>" is ignored because a model has the same ID` | Model IDs take precedence over aliases | `agrmcp config reset aliases.<id>` or pick another alias name |
| `agrmcp config set models.<id-with-dots>...` edits the wrong entity or fails | A dotted path cannot tell where an unknown ID with dots ends | Quote it (`'models."<id>".tier'`) or use `--section models --id <id> --field <field>` |
| `agrmcp models discover` shows `manual_only` for a harness | Custom wrapper or path-based `binary`; discovery never runs it unasked | Type the models in by hand (P5), or opt in: `agrmcp config set harnesses.<id>.model_discovery native` (or `wrapper`) |
| `agrmcp models discover --apply` fails with `Config revision conflict. Reload the config and retry the change.` or `Selection is stale or unknown` | The config or the CLI's model list changed since the preview | Run the preview again and use the new `Revision` and keys |
| New behavior or tool fields missing after update | Stale `dist/` or client not restarted | `npm run build`, then restart the MCP client |
| Agent follows old orchestration rules | Stale installed skill copy | `agrmcp setup --target <cli>` (or `agrmcp skill install`; plus `--dir` for isolated hosts) |
| Skill is installed but the `orch_*` tools are missing (or `agrmcp doctor` warns "MCP registration is missing / stale / disabled") | The skill and the MCP entry drifted apart, or the clone moved so the entry points at an old build | `agrmcp mcp status`, then run the `fix_command` it prints (`agrmcp setup --target <cli>`; add `--force` for `disabled` / `conflict`), and restart the client |
| `orch_*` tools or skill missing only inside an IDE/ACP host | Host uses a private config dir | §3 "Isolated / ACP host config directories" |
| Codex on Windows fails with `SANDBOX_UNAVAILABLE` | Codex could not start its OS sandbox (restricted token / ACL setup failed). The harness enters a 600 s cooldown; `safe_to_reroute` is true in `readonly` / `worktree` runs (in `shared` / write runs only when no tool call ran and the working tree stayed unchanged) and `suggested_alternatives` lists other harnesses | Follow `error.details.hints`: avoid OneDrive and UNC (`\\server\share`) paths, keep the project path under 240 characters, keep `TEMP`/`TMP` under `%USERPROFILE%`, and check the user can create restricted tokens and set ACLs there. `agrmcp doctor --json` shows the same advice under `platform_warnings`. Re-route with `exclude_harnesses`; NEVER weaken `-s` / `-a` or other sandbox flags |
| Freehand `readonly` run fails with `SANDBOX_UNAVAILABLE` (or `agrmcp doctor` shows Freehand `readonly` as `unsandboxed`) | No native readonly sandbox passed its self-test: on Linux both `bwrap` (missing, or unprivileged user namespaces restricted) and the Landlock fallback (kernel older than 6.2, Landlock ABI below 3, no seccomp, unsupported CPU architecture) failed; on macOS `/usr/bin/sandbox-exec` (Seatbelt) is missing or its negative-control self-test failed; on Windows WSL2, Freehand inside the WSL2 distribution, or a Linux `bwrap`/Landlock sandbox inside it is missing (`HARNESS_UNAVAILABLE` carries the WSL2 diagnostic). The run fails closed before any credential is touched. (A wrapper binary or `extra_args` also keep `doctor` at an unverified readonly sandbox, and a readonly run with `extra_args` is refused with `SANDBOX_POLICY_VIOLATION`) | Read the `agrmcp doctor` note. On Linux install bubblewrap and allow unprivileged user namespaces (or use a kernel >= 6.2 with Landlock enabled); on Windows install WSL2, Freehand inside the distribution (`freehand login` there) and `bwrap`; remove `extra_args` and use the stock `freehand` binary. Otherwise route readonly work to `codex` / `dsh` (`exclude_harnesses`). NEVER drop isolation flags or wrap `freehand` yourself to get around it (see "Microsoft Freehand" below) |
| Freehand job fails with `AUTH_REQUIRED` mentioning the credential lease or a token refresh against `FREEHAND_AUTH_BASE` | The job's ChatGPT access-token lease expired before the run finished; a worker can never refresh it by design | Retry the job (`retryable: true`, `failure_scope: "job"`): the host takes a fresh lease. If it keeps failing, the user runs `freehand login` in a terminal |
| `agrmcp mcp status` shows Freehand `stale` with `missing or differing required key(s): persistent` | The `mcp_servers.orchestrator` entry lacks `persistent: true` | `agrmcp setup --target freehand` (or `agrmcp mcp install --target freehand`) forces it back; restart Freehand |
| Freehand loses `orch_*` state or a wait call times out | A wait longer than the 120 s per-call timeout, or more than 300 s of idle time that stopped the daemon | Wait with `orch_status({ plan_id, until: "any_terminal", wait_ms: 90000 })` and repeat it; never idle over 5 minutes in a shell wait |
| Claude `readonly` run fails with `AUTH_REQUIRED` although `claude` works in a terminal | `--restricted` hides your shell login. The harness forwards only a strict allowlist of Anthropic / Bedrock / Vertex / Foundry auth and endpoint variables found in the user-level `settings.json` `env` block (names only, never proxy, CA, or custom-header variables). A group gate refuses mixing env-variable auth with file-based auth, and a `settings.json` inside the repo or worktree is rejected | `agrmcp doctor --json` lists `claude_readonly_forwarded_env` (names only). Put the auth variables in the user-level `settings.json`, or run `claude auth login` again (patterns such as `Failed to authenticate: OAuth session expired` map to `AUTH_REQUIRED`). Do not drop `--restricted` or add `extra_args` to get around it |
| Job fails with `RECURSION_BLOCKED` | A worker tried to orchestrate again; `ORCH_DEPTH` exceeded `orch_max_depth` (default 1). The same gate refuses `orch_cancel` and the mutating `orch_integrate` actions (`stage`, `apply`, `discard`) from a nested orchestrator; only `check` still reads | Expected guard. Do the nested work in the worker directly; do not raise `orch_max_depth` unless the user asks |
| `orch_run` fails with `SANDBOX_POLICY_VIOLATION` naming `inherit_mcp` or `mcp_allowlist` | The call tried to widen the configured MCP policy, asked for MCP in `readonly`, named the orchestrator, used a selective allowlist on a driver without `selective_allowlist` support, or `allow_unsandboxed_write = false` forbids MCP in `write` | Remove the MCP arguments (or narrow them to a subset of config), or re-plan onto `codex` / `claude` / `opencode` / `dsh` / `gemini` / `freehand`; never enable `inherit_mcp` globally to get around it. See "Worker MCP policy" below |
| Preview warns `peer_route_skew` or `peer_single_pass` | Peer deliverables were dealt one per model with `override`s, or 3+ peers run once with no review of their own | Drop the per-peer `override`s and declare the peers as `workflow.deliverables` (see "Multi-deliverable workflows" below) |
| Worktree job misses your latest edits or fails on missing deps | By default worktrees branch from `HEAD`; uncommitted edits and gitignored `node_modules` are not copied (only the opt-in `defaults.dirty_worktree_snapshot: true` starts parallel snapshot worktrees from the dirty tree) | Run dependent `write` subtasks sequentially in `shared` mode when they depend on uncommitted edits, let the worker install deps, or list gitignored dependency directories in `defaults.worktree_seed` (for example `["node_modules"]`); never commit/stash for the user |
| `orch_*` call returns `INVALID_INPUT` | A required argument is missing or blank, or a value is out of range (for example `shards` outside 1–8; `shards: 1` is accepted and equals omitting it) | Read `error.details.missing` and `error.details.example`, fix the call, and resend. Unknown argument names appear in `ignored_arguments` with closest-key hints (for example `model` belongs in `override.model`) |
| Job fails with `TIMEOUT` and `has_partial_progress: true` | The worker ran out of time (`error.timeout_kind: "soft"`), stalled (`"idle"`), hit the cap (`"hard"`), or was stopped by stuck-loop detection (`"loop"`, only with `defaults.stuck_detection = "terminate"`) | Check the termination warnings first. `soft`: call `orch_run(error.resume.args)` as given (it includes `plan_id` and `subtask_id` for `require_plan_id = true` deployments), or pass `continue_from_job_id`; a larger `timeout_sec` is allowed. `idle`: check `error.stderr_tail`, auth, and quota, then resume without a larger `timeout_sec`. `hard`: shard into smaller subtasks. `loop`: resume on the same model through `error.resume` but with a narrower prompt that names the loop (`error.details.stall_pattern`); never resume with the unchanged prompt. Read the checkpoint with `orch_logs({ job_id, part: "checkpoint" })`. See "Resuming after a timeout" below |
| Job fails with `QUOTA_EXCEEDED` / `RATE_LIMITED` / `PROVIDER_OVERLOADED` / `AUTH_REQUIRED` / `CLI_NOT_FOUND` | Harness-level failure; session cooldown starts (10 min for quota/auth/not-found, 2 min for rate-limit/overload) | Read `error.raw_error` verbatim. If `safe_to_reroute` is true: drop any stale `override`, re-preview with `exclude_harnesses: ["<harness>"]`, relaunch (max 2 reroutes per subtask). For `MODEL_UNSUPPORTED` use `exclude_models`. After the user fixes the cause, pass `refresh_health: true` to clear cooldowns. If the failure came mid-flight with `error.has_partial_progress: true`, `error.details.partial_checkpoint_job_id` names the job whose work can be carried over: relaunch the reroute with `continue_from_job_id` set to it instead of starting from scratch. A reroute onto a replacement plan only passes the scope check when the original and replacement plans share the same task-scoped `context_id` (scope is `context_id`, else `plan_id`); if the failed job had no `context_id`, inspect `orch_logs({ job_id, part: "checkpoint" })` and pass that context manually |
| `orch_run` returns `DEPENDENCY_PENDING` | A plan node was started before its `depends_on` nodes finished, or an upstream node returned an invalid contract or a blocking verdict (`request_changes` / `block`); `error.details.unmet_dependencies` lists them. Retryable | Finish or repair the listed upstream nodes, then launch again (`orch_run({ plan_id, launch: "ready" })` only starts nodes that are ready) |
| Write job fails with `ARTIFACT_COLLECTION_FAILED` | The finished worktree could not be captured as a commit (for example the directory was swapped or Git failed). Not retryable; `safe_to_reroute` is `false` | Do not reroute or integrate it. Inspect the worktree and `orch_logs`, report to the user, and clean up only after they decide |
| `orch_integrate` returns `INTEGRATION_CONFLICT` | Two candidates (or a candidate and the target) change the same lines; the error names `conflicting_job_id` and `conflicting_paths` | Serialize the conflicting subtasks, narrow their `scope`, or repair one candidate and re-stage; never force it |
| `orch_integrate` apply returns `TARGET_DIRTY` | The target checkout has uncommitted changes at paths the staged result touches (`error.details.dirty_paths`) | Ask the user to commit, stash, or move their own edits; never commit or stash for them. Then run `check` and `apply` again |
| `orch_integrate` apply fails with `SANDBOX_POLICY_VIOLATION` | `defaults.allow_integrate_apply` is `false` | Tell the user; re-enable with `agrmcp config set defaults.allow_integrate_apply true` only if they want to |
| Job fails with `CONTENT_REFUSAL` | The provider's safety classifier refused the content (`failure_scope: "job"`, `retryable: false`, zero cooldown, `retry_same_model: false`) | Option B: no identical retry, no rephrasing, no reactive auto-shard; only if `safe_to_reroute: true`, at most 1 reroute to an independent vendor, then stop and report the verbatim `raw_error` and the `access_programs.cyber` hint (see "Review tiers, verification ownership, and content refusals" below) |
| Review (or `orch_integrate` check/stage/apply) fails with `REVIEW_EXHAUSTED` | The artifact's review lineage is exhausted: its base rounds (`defaults.max_review_rounds = 3`, fast tier 2) are spent without an earned confirmation round, the confirmation round did not approve, or an early stop fired (S1 `no_op_repair`, S2 `stalled`); `details` is the escalation packet (`lineage_id`, `reason`, `rounds_used`, `base_rounds`, `ceiling`, `earned_round`, `blockers_per_round`, `closed_per_round`, `open_blockers`, `last_fingerprint`, `reviewers`, `next_step: "ask_user"`; when a tight byte budget compacted it: `details_truncated: true`, `ledger_path` only when whole, and at minimum the pointer `lineage_id`, `reason`, `ledger_file`, `retrieval: "<plans_dir>/lineage/<ledger_file>"`, `full_packet_path` when offloaded, `next_step`; the exhausting review also carries it in `result.review_exhausted` of `orch_run` and `orch_status`) | Escalate to the user with the open blockers; never auto-approve, and never start a fresh plan, a standalone review or a continuation to get more rounds (the lineage follows the artifact) |

**Delegation stop and timeout rules:** If a plan or run reports `DELEGATION_UNAVAILABLE`, `launchable: false` with `blocked_reason: "DELEGATION_UNAVAILABLE"`, `delegation_status: "exhausted"`, `delegation_state: "exhausted"`, or top-level `delegation.state: "exhausted"`, stop all work immediately. A plan-local `launchable: false` with `blocked_reason: "CAPABILITY_MISMATCH"` and `delegation_status: "available"` is not a hard stop: fix `requires`, the `override` or the staging and preview again. Do not execute blocked subtasks yourself or silently switch delegators. Tell the user which harnesses/models are blocked and include the exact provider errors and recovery options. For `TIMEOUT`, do not fail over; stay on the same harness and model and branch on `error.timeout_kind`: `soft` means retry or continue via `error.resume` (a larger `timeout_sec`, up to `max_timeout_sec`, is allowed); `idle` means the CLI stalled, so check `error.stderr_tail`, auth, and quota and resume without a larger `timeout_sec`; `hard` means the cap was reached, so split the work across subtasks assigned to that same model; `loop` means stuck-loop detection stopped a repeating job, so resume on the same model with a narrower prompt that names the loop, and stop after a second loop. Inter-model task payloads must be in English. Replies to the user remain in the user's language.

### Resuming after a timeout

`claude` streams realtime NDJSON (`--output-format stream-json --verbose`, still with `--no-session-persistence`; `tool_result` bodies are stripped from `stdout.log`). An interrupted, timed-out, or failed job writes a redacted `0600` `checkpoint.json` in its run directory: partial assistant output, a compact tool-activity trail, and the changed files with a bounded diff excerpt (from the job's worktree, or scoped to a shared write). Read it with `orch_logs({ job_id, part: "checkpoint" })`.

A `TIMEOUT` error includes `has_partial_progress` and, when the process tree ended cleanly, a ready `error.resume` call. Check the termination warnings first. If process termination failed (`safe_to_reroute: false` and no `error.resume`), do not resume into the poisoned checkout and do not start another writer there: stop and report to the user, who decides what to keep or revert. Otherwise send `orch_run(error.resume.args)` directly: it carries `continue_from_job_id`, the suggested `timeout_sec`, and `plan_id` + `subtask_id` (required by `require_plan_id = true` deployments). Resuming through `continue_from_job_id`, or by re-running a timed-out `plan_id` + `subtask_id` (it continues automatically; pass `fresh: true` to discard the saved progress and start over), prepends a bounded handoff of up to 16 KB titled "Progress before stop" and reuses a clean worktree. Keep the same harness and model. Branch on `error.timeout_kind`: for `soft` you may raise `timeout_sec` up to `max_timeout_sec`; for `idle` (the CLI stalled) fix the cause first (`error.stderr_tail`, auth, quota) and resume without raising `timeout_sec`; for `hard` (the cap was reached) shard the work into smaller subtasks; for `loop` (stuck-loop detection ended a repeating job) resume with a narrower prompt that names the loop (`error.details.stall_pattern`), never the unchanged one.

### Continuing a job within one user prompt

Workers are stateless by default. To continue work on the same artifact, pass the prior job ID
as `continue_from_job_id` to `orch_run`. For multiple plans within one user prompt, pass the
same optional task-scoped `context_id` to `orch_plan_preview`. Runs inherit it from the plan,
and `orch_run` also accepts it directly. The prior job must be terminal, use the same `cwd`,
and match the same `context_id` if set or the same `plan_id` otherwise. The prior job must have
finished within the last 2 hours. The chain index stays in RAM.

The handoff covers up to four steps and is capped at about 12 KB (16 KB when continuing an interrupted job with a "Progress before stop" section). The server redacts secrets,
wraps it in `<prior_job_context untrusted="true">`, and prepends it to `system_context`.
Prompt excerpts stay in RAM, and continuation keeps no persistent state beyond the normal
per-job run directory (some CLI adapters write a short-lived system-prompt file inside
`runs/<job>/` that is removed when the job finishes).
The handoff works across all 18 CLI drivers, including cross-vendor failover (for example,
Claude to Codex).

A `write` continuation with `isolation: "worktree"` reuses the prior job's worktree, preserving
uncommitted edits, only when the prior job is a `write` job in the same git repo whose worktree
still exists on disk, was not cleaned up, and whose process tree terminated cleanly. If another
active continuation job currently holds that worktree, `orch_run` fails with retryable
`CONCURRENCY_LIMIT`; wait for the holder to finish, then retry.

In a chain that reuses one worktree, the latest job's diff is measured against the original
base commit and already includes every earlier step. Integrate ONLY the latest job's diff
(never apply parent and child diffs both), and clean up ONCE via that latest job after
integration (`orch_cancel({ job_id: <latest>, cleanup_worktree: true })`). Do not clean up the
parent before integrating the child.

To inspect a captured worktree result, first check whether a wake-up triage trigger holds (see the `orch_status` row in section 6) or the write is an unreviewed solo write. Routine reviewed writes rely on the review verdicts, `orch_integrate` check and mechanical verification, with no duplicate host diff read. When a trigger holds, list `orch_logs({ job_id, part: "files" })` first, and fetch bounded `orch_logs({ job_id, part: "diff" })` pages (the diff from the base commit to the captured `worktree.result_commit`, including added files and binary changes) only if the file list leaves the trigger unresolved. For `isolation: "shared"` writes there is no captured worktree summary: treat `git diff --stat` as a size hint only (it misses staged and untracked files): record `git status --short --untracked-files=all`, `git diff --stat` and `git diff --cached --stat` before the run and compare all three afterwards, and never attribute checkout changes to the job without that baseline. In `orch_status`, `worktree.changed_files_count` counts both paths of a rename, because the file list is captured with `--no-renames`, while `worktree.diff_shortstat` is Git's own summary line and counts a Git-detected rename as one file; with `diff.renames=false` the shortstat also counts two. Land it with `orch_integrate` (next section). A worktree with changes, ignored files, or a moved HEAD is kept by a plain cleanup; use `orch_cancel({ job_id, cleanup_worktree: true, force_cleanup: true })` only after you have confirmed that the remaining worktree changes can be discarded.

### Integrating worktree results with `orch_integrate`

A finished `write` job in a worktree has a captured `worktree.result_commit` and `artifact_digest`. `orch_integrate` moves it into your checkout in four explicit actions, never runs project code, and never commits or stashes:

```js
orch_integrate({ action: "check",  plan_id })                          // or job_ids: [...]; read-only: check.ok, check.candidates[], conflicts, dirty target paths
orch_integrate({ action: "stage",  plan_id })                          // composes candidates in a disposable tree -> integration_id, stage.ok, stage.path
// confirm stage.ok, then run the project's build/tests with `stage.path` as the working directory (or a sandboxed `testing` job there)
orch_integrate({ action: "apply",  integration_id, cleanup: true })    // lands UNCOMMITTED changes; refused on TARGET_DIRTY
orch_integrate({ action: "discard", job_ids: ["<loser>"] })           // drop worktrees you will not land (tournament losers)
```

Readiness lives in `check.ok` (true only when every entry in `check.candidates[]` has `ready: true` and there are no conflicts); there is no top-level `ready` field. `apply` needs the `integration_id` from `stage` and is refused when `defaults.allow_integrate_apply = false`. Worker-reported `patch_report.checks_passed` is always `self_reported`; run the real checks yourself before `apply` and again on the real tree afterwards. In a continuation chain, integrate only the latest job. `agrmcp worktrees list` shows leftovers; see "Inspecting runs, plans, cost, and worktrees" below.

### Inspecting runs, plans, cost, and worktrees

Read-only CLI views over the state directory (they read the state directory directly, so the MCP server need not be running; output is secret-redacted):

```bash
agrmcp runs [--plan <id>] [--active] [--plans] [--limit <N>] [--json]   # recent runs (default 20), or plan DAG summaries with --plans
agrmcp stats [--days <N>] [--json]                                       # tokens, cost, outcomes by harness/model/role (default 7 days; 0 = all time)
agrmcp worktrees [list|clean] [--force] [--dry-run] [--json]             # list job worktrees; clean removes finished ones
```

`runs` rows carry badges such as `contract:ok`, `stall:<pattern>`, `verify:<status>`, `integrated` / `unintegrated`. `worktrees clean` never touches queued or running jobs and keeps worktrees that hold captured, not-yet-integrated work unless `--force` is given; preview with `--dry-run`. The same data is shown in the Settings UI **Runs & Plans** tab (P6).

### Execution envelopes, `requires`, and access denials

A `readonly` worker does not see the same machine on every harness. Each driver declares a truthful **execution envelope** per mode (`read_scope`, `shell`, and `verified`: `flags` when a launch flag enforces it, `unverified` otherwise); anything not enforced by a flag is `unknown`, and the planner never routes a declared requirement to an `unknown` envelope.

| Harness (readonly) | `read_scope` | `shell` | Notes |
|---|---|---|---|
| `claude`, `antigravity` | `cwd_only` | `none` | read only inside `cwd`; a Read of `/var/log/...` is refused by the sandbox (`claude --restricted`) |
| `codex`, `dsh` | `host_readable` | `readonly_sandboxed` | OS sandbox: can read host paths and run readonly commands; `host_secrets_readable: true`, so name only the paths the task needs |
| `freehand` (Linux `bwrap`/Landlock, macOS Seatbelt or WSL2 on Windows, verified by `probe()`) | `host_readable` | `readonly_sandboxed` | native OS sandbox, same envelope as `codex`/`dsh`; until `probe()` verifies a sandbox it is `unsupported` / `none` and readonly runs fail closed with `SANDBOX_UNAVAILABLE`; a wrapper binary or any `extra_args` downgrade it to `unknown` / `unverified` |
| `fx` | `unsupported` | `none` | no readonly profile |
| `pi`, `opencode`, `kiro`, `copilot`, `kimi`, `vibe`, `gemini`, `cursor`, `qwen`, `grok`, `muse`, `droid` | `unknown` | `none` or `unknown` | no verified guarantee: never matched against `requires` |

Where to see it: brief `orch_catalog` rows carry a compact `readonly_envelope` (enabled harnesses only, to respect the 8 KB brief budget), `detail: "full"` carries the full `execution_envelopes` table per mode, and every `orch_plan_preview` row carries `execution_envelope` (plus `requires` when set).

**Declaring a requirement.** `subtasks[].requires` (also `workflow.requires` for `design_consult` advisors, `ultraplan` explorers, and the `research_review` researcher only; any other workflow kind rejects it with `INVALID_INPUT` because no node would consume it, even when it is an empty object; and `orch_run.requires` for a direct run) takes `{ read_scope?: "cwd_only" | "host_readable", external_read_paths?: string[], shell?: "none" | "readonly" }`:

```js
orch_plan_preview({ cwd, subtasks: [{
  id: "xorg", title: "Diagnose the display crash", task_type: "root_cause", mode: "readonly",
  requires: { shell: "readonly", external_read_paths: ["/var/log"] },
}] })
```

Rules: refused on `write` mode and on tournaments (`INVALID_INPUT`); `external_read_paths` must be absolute, exist (a missing path only warns), stay inside `ORCH_ALLOWED_ROOTS` after symlink resolution (`SANDBOX_POLICY_VIOLATION` otherwise), and need `cwd` on the preview; paths inside the worker's effective checkout are dropped (for `isolation: "shared"` that is `cwd`, while for an isolated `worktree` or `cwd_from` reader the source checkout is external to the worker's worktree, so paths inside `cwd` are kept and can block `cwd_only` harnesses like `claude`); at most 16 paths. `shell: "none"` is always satisfied. Aliases such as `read_dirs` or `readonly_requirements` are reported in `ignored_arguments` with the right key. A saved plan's `requires` is persisted in the plan ledger, hydrated on `orch_run({ plan_id, subtask_id })` and continuations before the idempotency fingerprint, and cannot be changed or added there (`INVALID_INPUT`: re-preview). Omitting `requires` leaves routing exactly as before.

**`CAPABILITY_MISMATCH`.** Candidates, alternatives, `design_consult` advisors and `error.suggested_alternatives` are filtered by the requirement. When nothing capable is usable (not ready, excluded, or on a session cooldown), or an explicit `override` pins a harness that cannot satisfy it (by envelope, or because it is not installed or authenticated, excluded, or on cooldown), the preview row gets `launchable: false`, `blocked_reason: "CAPABILITY_MISMATCH"` and `missing_capabilities`; the plan reports `delegation_status: "available"` because delegation itself is healthy. This is **not** `DELEGATION_UNAVAILABLE` and not a HARD STOP. A single-subtask preview that fails this way returns an error payload with `plan_id: null` and no saved plan. At run time the same check runs before any slot, worktree or process is created: `orch_run` returns `CAPABILITY_MISMATCH` with `retryable: false`, `failure_scope: "harness"`, `safe_to_reroute: true`, `details.missing` and capability-filtered `suggested_alternatives`; zero processes were started and no cooldown is recorded.

**Fixes for a `cwd_only` model.** Either declare `requires` so a capable harness is chosen, or stage the data: copy the needed files or logs into the working tree, or pass bounded excerpts to the worker through `inputs` (artifacts of an upstream `codex`/`dsh` node, treated as untrusted data). Prompt and acceptance text that names a path outside `cwd` or a host command (`journalctl`, `systemctl`, `ss`, `docker ps`, `git log`) on a `cwd_only` or no-shell readonly row produces a warning-only hint; it never blocks.

**`access_denials` and `remediation` after a run.** `orch_run` and `orch_status` job results may carry `result.access_denials` (up to 8 groups: `kind` = `outside_cwd`, `tool_not_allowed`, `permission_denied`, ...; `tool`; `count`; a redacted `sample_target` cut to 120 characters, taken only from file-tool arguments, never from Bash command bodies) and a short `result.remediation` (at most 2 KB). When the structured outcome is `findings.verdict: "fail"` or `verdict.decision: "request_changes" | "block"` and denials exist, `warnings` includes `verdict_may_reflect_access_block`: the worker may have failed because it could not look. The job status is unchanged and no provider cooldown starts. Path syntax edge cases are rejected up front with `INVALID_INPUT`: relative paths, `~user`, URIs, NUL bytes and environment references (`$VAR`, `%VAR%`); Windows drive and UNC paths are recognized by syntax on any platform, and `ORCH_ALLOWED_ROOTS` is read through the case-insensitive Windows environment lookup. A wrapper harness is treated as `unknown` / `unverified` in both modes (and drops `host_secrets_readable`), because a wrapper may drop the flags the envelope relies on; sandboxed drivers (`codex`, `dsh`) whose `extra_args` alter write-sandbox or approval flags likewise downgrade their `write` envelope to `unknown` / `unverified`. A wrapper is a harness marked `custom`, or one whose binary is anything but the driver's own executable looked up by bare name (the rule `agrmcp doctor` and model discovery use), so a built-in harness with a path override such as `binary = "/opt/bin/codex"` counts too. `agrmcp doctor --json`, `orch_catalog`, `orch_plan_preview` and the run-time gate all report and judge that same downgraded envelope; put the stock-named CLI on `PATH` to get its verified envelope back.

Troubleshooting: *"Claude reports permission denied for /var/log/..."* -> envelope `cwd_only` by design (`--restricted` is never weakened); re-run with `requires: { read_scope: "host_readable" }` on `codex`/`dsh` or stage the file. *"CAPABILITY_MISMATCH for a plan I pinned to claude"* -> drop the `override` or the `requires`. *"CAPABILITY_MISMATCH but codex is installed"* -> check `agrmcp doctor --json` for its `auth_status`; only ready harnesses count.

### Worker MCP policy (`inherit_mcp`, `mcp_allowlist`)

Which MCP servers a worker may load is decided by config and can only be **tightened** per run (`src/adapters/mcp-policy.ts`):

- **Config:** `defaults.inherit_mcp` (default `false`) or `harnesses.<id>.inherit_mcp` switches inheriting the CLI's own MCP servers on; `defaults.mcp_allowlist` or `harnesses.<id>.mcp_allowlist` (the harness value replaces the default; at most 64 names of up to 128 characters, trimmed and deduplicated) then narrows that set to the named servers. Unset allowlist = every configured server except the orchestrator; `[]` = none. Clear an inherited harness value with `_unset = ["mcp_allowlist"]`.
- **Per run (tighten-only):** `orch_run` `inherit_mcp: false` or `mcp_allowlist: []` always switch MCP off. `inherit_mcp: true` only confirms what config enables, and a non-empty `mcp_allowlist` must be a subset of the configured allowlist (or narrow a configured inherit). Anything wider fails closed with `SANDBOX_POLICY_VIOLATION` before a process starts. The same rules apply to every node `launch: "ready"` starts, and a retry with the same `client_request_id` but other MCP arguments is `IDEMPOTENCY_CONFLICT`.
- **Readonly:** never loads MCP, whatever config says, on every driver that enforces MCP isolation (`codex` and `dsh` included); a readonly call with `inherit_mcp: true` or a non-empty `mcp_allowlist` is refused.
- **`allow_unsandboxed_write = false`:** MCP servers run outside the CLI sandbox, so any effective MCP in a `write` run is refused with `SANDBOX_POLICY_VIOLATION`; pass `inherit_mcp: false` (or `mcp_allowlist: []`) or let the owner allow unsandboxed writes.
- **The orchestrator is always excluded:** the agent-router server never loads in a worker, by name (`agent-router`, `agrmcp`, `orchestrator`, and their legacy spellings; case, space, dot, and underscore insensitive) or by an alias whose `command` / `args` / `url` launches it (`agent-router-mcp`, `agrmcp`, `dist/cli/main.js`, `dist/cli/mcp.js`); a definition too deep or large to inspect counts as the orchestrator. Naming it in an allowlist refuses the run with `SANDBOX_POLICY_VIOLATION` (config itself still loads).
- **Selective allowlist support:** only drivers whose `write` ecosystem envelope reports `mcp_isolation: "selective_allowlist"` honor a non-empty allowlist: `codex`, `claude`, `opencode`, `dsh`, `gemini`, and `freehand`. `freehand` writes only the selected servers from `$FREEHAND_HOME/config.json` into the job's generated config and forces each one to `persistent: false`, so no worker server outlives its job (config-level defense-in-depth in an unsandboxed `write` run, not kernel-enforced; use `isolation: "worktree"`); its `readonly` runs load no MCP server. Every other driver (including `qwen`), and any wrapper binary, fails closed with `SANDBOX_POLICY_VIOLATION`; switching MCP off entirely still works there. Allowlisted names the CLI's config does not define only produce a warning. An MCP config that cannot be inspected safely refuses the run instead of loading unknown servers.

### Ecosystem envelopes

Next to the execution envelope, each driver declares per mode (`readonly`, `write`) what a worker keeps from the CLI's own ecosystem; only what the built argv enforces is claimed.

| Field | Values |
|---|---|
| `instructions` (AGENTS.md, CLAUDE.md, GEMINI.md, ...) | `native`, `stripped`, `unknown` |
| `skills` | `native`, `stripped`, `readonly_disabled`, `unknown` |
| `native_subagents` | `enforced_clamp`, `disabled_in_mode`, `always_off`, `unverified` |
| `mcp_isolation` | `enforced` (all servers off), `selective_allowlist`, `unverified` |

| Driver | `readonly` | `write` |
|---|---|---|
| `codex`, `dsh` | `native`, `native`, `enforced_clamp`, `enforced` | `native`, `native`, `enforced_clamp`, `selective_allowlist` |
| `claude` | `native`, `readonly_disabled`, `disabled_in_mode`, `enforced` | `native`, `native`, `enforced_clamp`, `selective_allowlist` |
| `opencode` | `native`, `readonly_disabled`, `enforced_clamp`, `enforced` | `native`, `native`, `enforced_clamp`, `selective_allowlist` |
| `gemini` | `native`, `unknown`, `unverified`, `enforced` | `native`, `unknown`, `unverified`, `selective_allowlist` |
| `freehand` | `native`, `native`, `always_off`, `enforced` | `native`, `native`, `always_off`, `selective_allowlist` |
| `qwen` | `native`, `unknown`, `unverified`, `enforced` | `native`, `unknown`, `unverified`, `enforced` |
| `pi` | `stripped`, `stripped`, `always_off`, `enforced` | `stripped`, `stripped`, `always_off`, `enforced` |
| `copilot` | `native`, `unknown`, `unverified`, `unverified` | `native`, `unknown`, `unverified`, `unverified` |
| `kimi` | `unknown`, `unknown`, `disabled_in_mode`, `unverified` | `unknown`, `unknown`, `unverified`, `unverified` |
| `antigravity`, `cursor`, `grok`, `kiro`, `fx`, `muse`, `droid`, `vibe` | `unknown`, `unknown`, `unverified`, `unverified` | same |

A wrapper binary (a `custom` harness or any non-stock binary) downgrades both modes to `unknown` / `unverified`. `extra_args` can downgrade too: any `extra_args` on `freehand` downgrade both modes (they may re-enable MCP servers, skills, or instructions); `pi` with `--skill` makes `skills` `unknown`; `claude` with `--disable-slash-commands` or `--safe-mode` strips `write` skills, and `--safe-mode` or `--bare` strips `instructions` in both modes. Where to see it: brief `orch_catalog` rows carry `eco`, four letters per mode as `readonly/write` (for example `nrde/nnca` for `claude`), decoded by the page's `eco_legend`; `orch_catalog({ detail: "full" })` rows carry `ecosystem_envelopes` (when a full page cannot fit them, `ecosystem_envelopes_omitted` says to pass `harness: "<id>"`); `agrmcp doctor --json` returns `harnesses[].ecosystem_envelopes`, and the text output prints the `Worker ecosystem` table.

### Microsoft Freehand (`freehand`)

`freehand` is a `verified` driver (`src/adapters/freehand.ts`): prompt on stdin, native effort (`none`, `low`, `medium`, `high`, `xhigh`, `max`), JSON event stream, minimum Freehand `0.1.3`. It needs POSIX bash, so on Windows `agent-router-mcp` bridges through WSL2 (`wsl.exe`, `src/adapters/freehand-wsl.ts`) when WSL2, Freehand and a Linux `bwrap`/Landlock sandbox are installed in the distribution, and otherwise reports `HARNESS_UNAVAILABLE` with an actionable WSL2 diagnostic. Probes are strictly offline: no `freehand check`, no `freehand models`, no token refresh. A worker never sees the user's real `FREEHAND_HOME`; every job gets a private job-local Freehand home with a generated `config.json` (provider, auth, endpoint, selected MCP servers, and trust only for a checkout the user already trusts), a copy of `AGENTS.md` (at most 64 KiB), the user's `skills` directory, and an environment allowlist without credential variables.

- **ChatGPT OAuth credential lease.** For a ChatGPT login the host keeps the access token fresh itself: when less than 30 minutes remain, it refreshes through Freehand's own `Store().access_token()` (which guards `auth.json` with Freehand's `auth.lock`), and refreshes are serialized per real `FREEHAND_HOME` in the server. The job's `auth.json` then holds one account with that access token and a random **sentinel** refresh token, never the real one, and `FREEHAND_AUTH_BASE` in the job points at the disabled `disabled://freehand-lease-refresh-disabled` (an unsupported URL scheme that never opens a connection), so a worker can never reach the refresh endpoint, rotate, or burn the user's refresh token. A lease that expires mid-run fails as retryable `AUTH_REQUIRED` (`failure_scope: "job"`); retry the job. An API-key run gets exactly the one key named by `api_key_env`; leased values are redacted from logs.
- **Cross-OS readonly OS sandbox.** Freehand has no sandbox of its own, so a `readonly` run is wrapped by one of four backends, chosen by `probeFreehandSandbox` in `src/adapters/freehand-sandbox.ts` (Linux: `bwrap` first, then Landlock; macOS: Seatbelt; Windows: WSL2 via `src/adapters/freehand-wsl.ts`). All backends hide the same paths, computed once by `computeFreehandSandboxTopology`. The `bwrap` layout:
  - **Read-only root and fresh `/tmp`:** `/` is mounted read-only and `/tmp` is a fresh empty tmpfs.
  - **Masked credentials and orchestrator data** (an empty tmpfs over each directory): the real Freehand home (`~/.freehand` or `$FREEHAND_HOME`, plus the targets of a symlinked `auth.json` / `config.json`), the orchestrator config directory, the orchestrator state directory (`ORCH_STATE_DIR` or its default) together with the runs directory and every sibling job directory, so other jobs' leased credentials are hidden, the host `TMPDIR` when it lies outside `/tmp`, and `XDG_RUNTIME_DIR`. Only this job's private `fh-home` is bound back, at the isolated sandbox path `/tmp/agrmcp-fh-home` (its generated `config.json` read-only); the working directory is rebound read-only when a mask would hide it.
  - **Synthetic empty `HOME`:** `HOME` points at an empty directory inside that job home (`/tmp/agrmcp-fh-home/home` in the sandbox), so Freehand's `bash -lc` can never reload host `~/.profile` / `~/.bashrc` secrets.
  - **Namespaces:** `--unshare-user --cap-drop ALL --unshare-pid --unshare-ipc --unshare-uts --die-with-parent --new-session`; the job's Freehand home is the only writable host path (the rest of `/tmp` is a throwaway tmpfs).
  - **What it does not hide:** the host network stays available (upstream provider API calls need it), and every read-only host mount outside the masks stays readable, which is why the envelope is `host_readable` (it includes host secrets stored outside the masked directories).
  - **Linux Landlock fallback:** when `bwrap` or unprivileged user namespaces are unavailable (no `bwrap`, AppArmor or a container runtime blocking user namespaces), the probe falls back automatically, with zero extra dependencies, to Landlock ABI >= 3 + `seccomp-bpf` (kernel >= 6.2, `x86_64` / `arm64`). Freehand's own Python interpreter runs an embedded launcher that grants reads on a complement allowlist (everything except the masked paths) and writes only on the job's Freehand home. Known differences from `bwrap`: names inside a masked directory stay listable (contents do not), the host `/proc` is shared, there are no PID/IPC/UTS namespaces (partial signal isolation below ABI 6), and Unix-domain sockets are refused. It needs Freehand to be a Python launcher script.
  - **macOS Seatbelt:** native `/usr/bin/sandbox-exec` (Apple Seatbelt SBPL profile) with zero external dependencies. The readonly guarantee is upgraded only after a negative-control self-test (forbidden reads and writes must really fail, allowed ones must succeed). The job's Freehand home lives in a private per-job runtime directory under the system temporary directory (outside `ORCH_STATE_DIR`, so the profile can deny the whole state directory).
  - **Windows via WSL2:** native `freehand-ai 0.1.3` requires POSIX bash, so on Windows `agent-router-mcp` seamlessly bridges through WSL2 (`wsl.exe -d <distro> --exec python3 ...`, which never goes through the user's login shell) when WSL2, Freehand and a Linux `bwrap`/Landlock sandbox are installed in the distribution. The job home is on a local Linux filesystem of the distribution (ext4, xfs, btrfs, tmpfs, overlay and similar; never `/mnt/c`, 9p, drvfs, FUSE or network mounts), a readonly sandbox hides `/run/WSL` (so a worker cannot start Windows binaries through WSL interop) and the external targets of credential symlinks, credentials are staged from the distribution's own `~/.freehand` over stdin (nothing sensitive is on the command line or in `WSLENV`), and the process group is torn down inside WSL. The Windows drives (`/mnt/*`) stay readable in a readonly run (reported as a warning), and google / copilot authentication is not bridged. When WSL2, Freehand or a sandbox is missing (or the distribution's `~/.freehand/config.json` is invalid), `agrmcp doctor` and `HARNESS_UNAVAILABLE` / `SANDBOX_UNAVAILABLE` carry the actionable diagnostic. A run-time supervisor failure is classed by its stderr prefix: `agrmcp-wsl-sandbox:` is `SANDBOX_UNAVAILABLE`, `agrmcp-wsl-auth:` is `AUTH_REQUIRED` and `agrmcp-wsl-config:` is `CONFIG_INVALID`. A wrapper binary is never bridged.
  - **Hosts:** Linux (`bwrap` or Landlock), macOS (Seatbelt) and Windows (WSL2) once the matching self-test passes; anywhere else, or when every backend fails, `readonly` fails closed with `SANDBOX_UNAVAILABLE`.

  `probe()` self-tests the exact isolation of the chosen backend (for example `bwrap ... -- freehand --version`, cached for 5 minutes per binary) and only then upgrades the static `unsandboxed` readonly guarantee to `os_sandbox` with the `host_readable` + `readonly_sandboxed` envelope (`dynamicReadonlySandbox`); the `doctor` note names the verified backend (for example `Readonly sandbox: Linux bwrap`). The sandbox fails closed with `SANDBOX_UNAVAILABLE` when no backend passes (a launcher failure at run time, whichever backend printed it, maps to the same error with `failure_scope: "harness"`); no isolation flag is ever dropped to make a host work. Readonly runs accept no `extra_args` (`SANDBOX_POLICY_VIOLATION`), and `extra_args` may never repeat a flag the adapter sets itself (`--provider`, `--api-base`, `--api-key-env`, `--model`, `--effort`, `-p`, `--json`, `--continue`, `--resume`, `--fork`, ...).
- **`write` is `unsandboxed`.** A write run has no OS filesystem sandbox: it runs with a job-isolated private `FREEHAND_HOME`, a synthetic empty `HOME` (so login shells cannot load host profile secrets), and a read-only (`0400`) generated `config.json` that lists only the allowlisted non-orchestrator MCP servers. Those are config-level defenses, not a kernel boundary: an unrestricted shell in the worker can still read whatever your user account can read. It always carries the warning `Microsoft Freehand write mode runs without an OS filesystem sandbox (unsandboxed). Prefer isolation='worktree'.` Prefer `isolation: "worktree"`; with `defaults.allow_unsandboxed_write = false` the planner proposes a sandboxed harness instead.
- **MCP and native subagents.** `readonly` loads no MCP server (`mcp_isolation: "enforced"`); `write` loads only the servers allowed by `inherit_mcp` / `mcp_allowlist`, each forced to `persistent: false` per job (`selective_allowlist`). In `write` this allowlisting is config-level defense-in-depth: it controls what the generated, read-only `config.json` declares, but it is not kernel-enforced against an unrestricted shell, so use `isolation: "worktree"` for writes. Freehand has no native subagents (`always_off`).
- **Endpoints and providers.** `default_upstream_provider`, `api_base`, `api_key_env`, and `auth_mode` (P5, §6) become `--provider`, `--api-base`, `--api-key-env`, and the generated `auth`, so one stock binary serves several providers: [`docs/examples/freehand-multi-provider.toml`](examples/freehand-multi-provider.toml). A `cli_model` with a `/` (an OpenRouter-style slug) is passed through unchanged, never split into a provider.

### Multi-deliverable workflows and peer diagnostics

N peer deliverables of one kind (3 monitors, 3 website templates, N modules) are one workflow, not N subtasks dealt one per model. Declare them on any non-tournament workflow kind:

```js
orch_plan_preview({ cwd, workflow: {
  kind: "two_stage_review", author_task_type: "ui_design", subject: "Landing templates",
  deliverables: [
    { id: "t_saas", title: "SaaS landing", scope: ["templates/saas/**"] },
    { id: "t_shop", title: "Shop landing", scope: ["templates/shop/**"] },
  ],
  layout: "per_deliverable", coherence: true } })
```

- **`deliverables`:** 2..6 entries `{ id, title, prompt?, scope?, acceptance? }`. `id` is 1..32 letters, digits, `_`, or `-` starting with a letter or digit, unique, and not `coherence`. `prompt` is combined with `author_prompt`, `scope` replaces `workflow.scope`, and `acceptance` adds to `workflow.acceptance` for that deliverable. Setting a routing key (`override`, `harness`, `model`, or `effort`) on a deliverable is `INVALID_INPUT`: peers share one role routing. Any other unrecognized deliverable key is stripped and reported in `ignored_arguments` (for example `workflow.deliverables[0].scopes (did you mean "scope"?)`), the same soft-input handling as every other MCP tool argument. A `tournament` refuses `deliverables`.
- **`layout`:** `per_deliverable` (default; aliases `separate`, `per_item`) expands one full pipeline per deliverable with namespaced `<id>.<stage>` node IDs, write nodes in their own worktrees, and the same model per role for every deliverable; generated reviews prefer a vendor none of their producers use. `unified` (aliases `combined`, `single`) runs one pipeline whose stages cover all deliverables together.
- **`coherence`:** adds a final readonly `coherence` node (`second_opinion` role, `output: "verdict"`) that depends on every pipeline's terminal nodes and receives both each deliverable's output (writer diffs and `patch_report`s, or `plan` results) and the terminal verdicts. Default `true` for `per_deliverable`, `false` for `unified`. `layout` and `coherence` without `deliverables` are `INVALID_INPUT`.
- **`research_review`:** readonly `research` (`output: "plan"`) -> `verify` (`second_opinion`, `output: "verdict"`), for research and other non-coding deliverables; `workflow.requires` reaches the researcher.
- **`visual_review`:** `two_stage_review` and `spec_driven` only (`INVALID_INPUT` elsewhere): adds a readonly `ui_review` stage on the author's worktree; default `true` when `author_task_type` is `ui`, `ui_design`, or `frontend`.
- **`explorer_roles`:** `ultraplan` only: 2..3 distinct readonly roles (for example `research`, `architecture`, `root_cause`) replacing the default explorers; a mismatching `explorers` count is `INVALID_INPUT`.
- **`auto_advance`** keeps its 16-subtask cap after expansion; for a large deliverables plan the error suggests `layout: "unified"`, a leaner kind, or `auto_advance: false`.

The preview also flags hand-written peers (shards, tournaments, workflow nodes, and design-consult advisors are exempt): **`peer_route_skew`** when concurrent subtasks of one role run on different models only because of explicit `override`s, and **`peer_single_pass`** when 3+ concurrent same-role, same-mode peers each run once with no review of their own while one node fans them in, or while they are writers dealt across several models. Both are plan warnings that never block (the affected rows are tagged in `markdown_table`); fix them by dropping the per-peer overrides and declaring the peers as `workflow.deliverables`. `shards` remain only for disjoint slices of one artifact.

### Review tiers, verification ownership, and content refusals (v0.4.0)

The same rules live in `skills/orchestrate/SKILL.md` (§2b, §4, §5, §6, §7) and the MCP server instructions; `tests/unit/v040-protocol-consistency.test.ts` keeps the three aligned.

- **Risk tiers (`workflow.tier`) and `review_mode`.** `fast` (local reversible change): 1 author + 1 fresh cross-vendor reviewer that checks spec and code together (`review_mode: "unified"`), max 1 repair. `standard` (bounded multi-file change): author -> `spec_review` and `code_review` in parallel (`review_mode: "parallel"`) on the same immutable artifact, so code defects surface in the first review wave. `high_stakes` (public contracts, safety/sandbox/auth, persistence, concurrency, irreversible changes): design consult + separate `spec_review` and `code_review` (`review_mode: "sequential"` where the code review depends on the spec decision).
- **`subtasks[].complexity`:** `fast` | `standard` | `deep` picks the effort tier; the `review`, `spec_review`, `security`, and `judge` roles are strictly exempt from down-tiering.
- **Review rounds.** Round 1 review must be exhaustive; consolidate every blocking `must_fix` into one repair; later rounds are a delta re-review scoped to the repair diff and the open `must_fix` ledger, while every stale required review still runs against the current artifact. Ceiling-4 convergence: base 3 review rounds per artifact lineage (`defaults.max_review_rounds = 3`; fast tier hard 2 with no bonus), plus at most +1 earned confirmation round (absolute ceiling 4) by one unified cross-vendor delta reviewer, granted only when round K shrinks strictly to 1-2 grounded non-high blockers with at least 1 closed, at most 1 new, no block decision, valid verdicts and a changed repair digest; any non-approve confirmation ends in `REVIEW_EXHAUSTED` (`confirmation_failed`). Early stops: S1 `no_op_repair` (the repair left the reviewed artifact unchanged) and S2 `stalled` (round n >= 3 with zero blockers closed in 2 consecutive rounds) return `REVIEW_EXHAUSTED` at once. `REVIEW_EXHAUSTED` carries a structured escalation packet (`details`: `lineage_id`, `reason`, `rounds_used`, `base_rounds`, `ceiling`, `earned_round`, `blockers_per_round`, `closed_per_round`, `open_blockers`, `last_fingerprint`, `reviewers`, `next_step: "ask_user"`): escalate to the user with the open blockers and never auto-approve. Under a tight byte budget `orch_run`, `orch_integrate` and `orch_status` still return a typed `REVIEW_EXHAUSTED` (a compact packet with `details_truncated: true`, `ledger_path` only when whole; at minimum the canonical pointer: `lineage_id`, `reason`, `ledger_file`, `retrieval: "<plans_dir>/lineage/<ledger_file>"`, `full_packet_path` when the complete packet was offloaded, and `next_step: "ask_user"`, never `ledger_path` on the minimal reply; every pointer path is whole or absent, never clipped). The review whose outcome exhausted its lineage carries the packet, or under a tight budget that pointer, in `result.review_exhausted`, so the exhaustion packet is retrievable from `orch_status` as well as `orch_run` and `orch_integrate`. Critical/high always block (nits go in advisories); durable repo-scoped lineage tracking spans fresh plans, standalone reviews and continuations (`continue_from_job_id` never resets rounds), and `orch_integrate` check, stage and apply refuse candidates of exhausted lineages (discard keeps them exhausted; a successful apply closes the applied lineage).
- **Wave 1 R >= 2 delta convergence.** On an R >= 2 review of a tracked lineage the server injects a compact `<delta_review_packet>` into the reviewer's prompt: the true inter-round diff (`prev_round_tree -> curr_tree`), the full open-blocker checklist, closed IDs, and R >= 2 rules superseding the Round-1 exhaustive guidance. Attestation-based closure: a prior open blocker closes ONLY when listed in `closed[]`; an omitted prior blocker stays open and vetoes `approve` (no silent closure by omission). Right-sized R >= 2 delta review: R1 stays deep and exhaustive; R >= 2 uses ONE unified cross-vendor delta reviewer (`buildUnifiedDeltaReviewSubtask`, `delta_review: true`), right-sized to `effort: "medium"` on the same deep cross-vendor model unless an explicit effort (`override.effort`, or `effort` on `orch_run`) overrides it. Repairs between waves are a class-wide repair sweep (`buildRepairBrief`): group open blockers by bug class / invariant and fix EVERY sibling call-site (one shared helper over N branch patches), and run `typecheck` and targeted tests BEFORE every review wave, with a negative control for each new regression test.
- **Review lineages and P11 fingerprints.** Lineages live in `<plans dir>/lineage/<repo key>.json` (one store per repository, shared by its worktrees) and outlive plan expiry. A shared-checkout write records `result.touched_paths` and a bounded, redacted before→after `result.diff_excerpt` (also its `part: "diff"` artifact, so a delta reviewer reading `inputs: [{ from: <writer>, part: "diff" }]` sees the real change). Its approval binds to the versioned scoped fingerprint `s1:<sha256>` over the sorted (path, blob OID or absent) pairs of its touched paths and `scope`: an unrelated edit elsewhere in the checkout keeps the approval, an in-scope edit makes it stale. An empty or unreadable set falls back to the whole-tree fingerprint, and legacy unprefixed fingerprints compare exactly as before. A valid verdict also reports `result.approval_evidence` (`verified` when `verification.executed` is non-empty, `unverified` when `verification.not_run` is non-empty, else `unspecified`).
- **Single-owner verification.** Write workers run only targeted checks for the touched files, once; never the full multi-browser or full-repo regression matrix, and never spawn internal review subagents (external review belongs to the orchestrator; `native_subagents: "off"` clamps it on enforcing drivers (`claude`, `codex`, `opencode`, `dsh`); unknown drivers report a warning). The host, or a sandboxed `testing` job, owns full integrated verification at `stage.path` and after `apply`.
- **Post-verdict host edit.** A post-verdict host edit invalidates that approval: run a delta re-review of the edit before finishing or landing.
- **Advisor quorum (non-blocking).** For 3-advisor readonly waves, `orch_status({ plan_id, until: "quorum" })` wakes once `min_completed` advisors from the required independent non-host vendor families completed. Never cancel the straggler: read its findings before integrating or finalizing.
- **Prospective slicing.** A large readonly review (`>=3` scope paths across `>=2` subsystems, or `>8` paths) gets a content-agnostic `suggested_slicing` advisory: up to 3 disjoint slices plus a mandatory `<id>.invariants` cross-slice verdict node. It is triggered only by scope geometry, never by security keywords or refusal history.
- **Option B for `CONTENT_REFUSAL` (`failure_scope: "job"`, `retryable: false`, zero cooldown, `retry_same_model: false`).** The provider's safety classifier refused the content. Never retry the identical prompt on the same model, never rephrase to work around the classifier, and never reactively auto-shard (reactive sharding only with explicit user authorization). Follow `error.remediation`: only if `safe_to_reroute: true`, at most 1 reroute to an independent vendor (neither the refusing vendor nor any author vendor, `suggested_alternatives[0]`), which overrides the general "max 2 reroutes" rule; then stop and report the verbatim `raw_error` and the `access_programs.cyber` hint. Every reroute, including `CONTENT_REFUSAL`, requires `safe_to_reroute: true`: after a failed process-tree termination or from a possibly modified checkout, stop and report instead. `NON_ZERO_EXIT` never covers a content refusal.
- **Dirty trees.** By default, run dependent `write` subtasks sequentially in `shared` mode when they depend on uncommitted edits. `defaults.dirty_worktree_snapshot` is opt-in (default `false`); with `dirty_worktree_snapshot: true`, parallel snapshot worktrees start from the dirty tree and keep a retained undo ref; otherwise worktrees branch from `HEAD`. `defaults.worktree_seed` (`string[]`, default `[]`) lists gitignored dependency directories such as `node_modules` to seed into worktrees via CoW reflink (or a readonly symlink only; never hardlinks; never captured in commits).

### Honest limits of errors and redaction

`orch_status` clips `error.raw_error` to 1,500 bytes (and `stderr_tail` to 1,000); call `orch_logs` (`part: "stderr"` or `"stdout"`) for the full saved output. Literal environment-value redaction scrubs the values of environment variables whose names contain `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, or `CREDENTIAL` only when the value is at least 8 characters long; shorter secrets are not matched by value.

## 6. Schema & enum cheat-sheet

Source of truth: [`src/drivers.ts`](../src/drivers.ts) and [`src/config/schema.ts`](../src/config/schema.ts). `schema_version = 1` is the only valid value.

**`driver`** (18 values): `claude`, `codex`, `dsh`, `pi`, `antigravity`, `opencode`, `gemini`, `freehand`, `cursor`, `grok`, `kiro`, `fx`, `muse`, `copilot`, `droid`, `qwen`, `kimi`, `vibe`.

**`write_permission_mode`** per driver (only these drivers accept it):

| Driver | Allowed values |
|---|---|
| `claude` | `acceptEdits`, `auto` |
| `antigravity` | `accept-edits`, `auto` |
| `gemini` | `auto_edit`, `yolo` |
| `droid` | `low`, `medium`, `high` |
| `qwen` | `auto-edit`, `yolo` |

The schema rejects any other value for these drivers; for every other driver (for example `codex`) the field is accepted but never applied. `antigravity` also accepts the legacy spelling `acceptEdits` and maps it to `accept-edits` (the UI does not offer it).

**Driver capabilities** (which optional fields an adapter actually reads; `agrmcp doctor` reports the rest in `config_diagnostics`):

| Field | Read by drivers |
|---|---|
| Harness `profile` | `codex`, `dsh` |
| Harness `default_upstream_provider` | `dsh`, `pi`, `freehand` |
| Harness `api_base`, `api_key_env`, `auth_mode` (`usesApiEndpoint`; rejected by the schema on every other driver) | `freehand` |
| Model `cli_provider` | `dsh`, `pi`, `opencode`, `fx` |
| Provider required (`cli_provider`, or `provider/model` in `cli_model`) | `opencode` |

**Freehand endpoint fields** (validated in `src/config/schema.ts`):

| Field | Valid values |
|---|---|
| `default_upstream_provider` (`freehand`) | `openai-responses` (default), `openai-chat` (requires `api_base` after resolution: on the harness, or from an `openai-chat` `$FREEHAND_HOME/config.json`; explicit on Windows WSL2), `anthropic` (not with `auth_mode = "none"`), `copilot` (no `api_base`, no `api_key_env`, `auth_mode` only `auto`) |
| `api_base` | `https://...` URL, or `http://` on `localhost` / `127.0.0.1` / `[::1]`; no user info, query, or fragment; 1–2048 characters |
| `api_key_env` | environment variable **name** matching `^[A-Z_][A-Z0-9_]{0,127}$`; reserved names (`PATH`, `HOME`, `SHELL`, `USER`, `TMPDIR`, `FREEHAND_HOME`, `FREEHAND_AUTH_BASE`, proxy and CA variables, ...) and the prefixes `ORCH_`, `LD_`, `DYLD_`, `PYTHON`, `NODE_`, `LC_` are refused |
| `auth_mode` | `auto` (default), `chatgpt`, `api_key`, `google`, `none` |

**Harness `model_discovery`:** `manual`, `native`, `wrapper` (unset = `native` for a built-in driver binary looked up by bare name, `manual` for a custom or path-based binary).
**Harness `inherit_mcp`:** unset (follow `defaults.inherit_mcp`), `true`, `false`. A per-run `orch_run` `inherit_mcp` can only tighten them: `false` always wins, `true` is refused with `SANDBOX_POLICY_VIOLATION` when config resolves to `false`.
**Harness `mcp_allowlist`:** unset (follow `defaults.mcp_allowlist`), or a list of at most 64 MCP server names (1–128 characters, trimmed, deduplicated); `[]` loads none. Effective only with `inherit_mcp` on, in `write` mode, on `codex`, `claude`, `opencode`, `dsh`, `gemini`, `freehand`; a per-run `mcp_allowlist` must be a subset (§5 "Worker MCP policy").
**Ecosystem envelope fields (per mode):** `instructions` `native` / `stripped` / `unknown`; `skills` `native` / `stripped` / `readonly_disabled` / `unknown`; `native_subagents` `enforced_clamp` / `disabled_in_mode` / `always_off` / `unverified`; `mcp_isolation` `enforced` / `selective_allowlist` / `unverified`.
**Model `source`:** `catalog`, `manual`, `discovered`. **Model `metadata_quality`:** `curated`, `template`, `baseline`, `reviewed` (unset counts as `curated`).
**Entity IDs (new):** start with a letter or digit, then letters, digits, `.`, `_`, `:`, `@`, `-`, `/`; at most 128 characters; no `..`, `//`, or trailing `/`; `__proto__`, `constructor`, `prototype` are reserved. Source: [`src/config/ids.ts`](../src/config/ids.ts).
**`_unset` (user file only):** a list of optional fields to clear on one entity, so an inherited value is removed. Harness: `profile`, `default_upstream_provider`, `write_permission_mode`, `inherit_mcp`, `mcp_allowlist`, `extra_args`, `max_concurrency`, `model_discovery`, `api_base`, `api_key_env`, `auth_mode`. Model: `cli_model`, `cli_provider`, `vendor_family`, `context_window`, `checked_at`, `source`, `metadata_quality`, `discovered_at`, `template_id`.
**Model `tier`:** `deep`, `standard`, `light`, `specialist`.
**Model `cost_tier`:** `low`, `medium`, `high`, `premium`.
**`defaults.locale`:** `en` (default), `ru`.
**Preset role:** `{ harness, model, effort }` — all three strings, all required.
**`orch_plan_preview` `intent`:** `general` (default), `design_consult` (cross-vendor advisors; pass `host_vendor`, for example `anthropic`, `openai`, `google`).

**Required fields when `custom = true`:**

| Entity | Required | Optional |
|---|---|---|
| Harness | `driver`, `display_name` (non-empty), `binary` (non-empty) | `enabled` (default `true`), `profile`, `default_upstream_provider`, `write_permission_mode`, `inherit_mcp` (unset = inherit), `mcp_allowlist` (unset = inherit), `extra_args`, `max_concurrency` (`1`–`64`; per-harness parallel job cap), `model_discovery`, `api_base`, `api_key_env`, `auth_mode` (`usesApiEndpoint` drivers only) |
| Model | `harness`, `display_name`, `tier`, `efforts` (non-empty), `default_effort` (must be in `efforts`), `cost_tier`, `context_window` (positive integer) and `checked_at` (`YYYY-MM-DD`; a TOML date also works) — these two may be omitted only on a `source = "discovered"` card whose `metadata_quality` is not `reviewed` | `enabled`, `cli_model` (defaults to the model id), `cli_provider`, `vendor_family` (1–64 characters; inferred when unset), `cost_note` and `speed_note` (default `""`), `strengths`, `weaknesses`, `best_for`, `avoid_for` (default `[]`), `source`, `metadata_quality`, `discovered_at` (ISO date or date-time), `template_id` |
| Preset | `description`, `roles` | `enabled` |
| Alias | a non-empty model ID string (`[aliases] <alias> = "<model-id>"`) | — |

`agrmcp config show --json` returns `quarantined: [{ section, id, reason }]` (`section` is `harnesses`, `models`, `presets`, or `aliases`) for user entities that failed validation and were left out; each one also has a `config_warnings` entry.

**`[defaults]` keys and built-in schema defaults:**

| Key | Type | Default |
|---|---|---|
| `locale` | `en` / `ru` | `en` |
| `stale_after_days` | positive integer | `90` |
| `max_concurrency` | positive integer (cap on running jobs per `concurrency_scope`, by default per repository session) | `8` |
| `concurrency_scope` | `repo` / `context` / `global` (what `max_concurrency` is counted per) | `repo` |
| `host_max_concurrency` | integer `1`–`256` (global ceiling on running jobs across all sessions; effective cap is `max(host_max_concurrency, max_concurrency)`) | `24` |
| `max_queue_size` | integer >= 0 | `32` |
| `default_harness_concurrency` | integer `1`–`64` (parallel jobs per harness when neither `harnesses.<id>.max_concurrency` nor the CLI's own config states a limit) | `5` |
| `native_subagents` | `cli_limit` / `off` (`off` disables a CLI's own subagents per job) | `cli_limit` |
| `native_subagent_depth` | integer `0`–`3` (deepest native subagent nesting; a lower limit in the CLI's own config wins) | `2` |
| `default_timeout_sec` | positive integer (<= `max_timeout_sec`) | `900` |
| `high_effort_timeout_sec` | positive integer (<= `max_timeout_sec`) | `1800` |
| `mcp_max_wait_sec` | integer from `0` (auto) through `600` | `0` |
| `max_timeout_sec` | positive integer | `3600` |
| `auto_extend_timeout` | boolean (extend the soft timeout of a streaming job that keeps making real progress, up to `max_timeout_sec`) | `true` |
| `idle_timeout_sec` | integer from `0` (disable idle detection) through `86400` (a streaming job idle for this long is killed) | `900` |
| `timeout_extension_sec` | integer `60`–`3600` (how far one activity-based extension moves the soft deadline) | `600` |
| `activity_window_sec` | integer `30`–`1800` (output or CPU within this window counts as active) | `180` |
| `stuck_detection` | `warn` / `terminate` / `off` (`warn` only reports a repeating job via `stall_signal`; `terminate` stops a high-confidence loop as `TIMEOUT` with `timeout_kind: "loop"`; `off` disables detection) | `warn` |
| `allow_integrate_apply` | boolean (`false` makes `orch_integrate` `apply` fail with `SANDBOX_POLICY_VIOLATION`; `check`, `stage`, and `discard` still work) | `true` |
| `max_review_rounds` (v0.4.0) | positive integer (base review rounds per artifact lineage, never above the Ceiling-4 rule: fast tier hard 2, at most +1 earned confirmation round up to 4; then `REVIEW_EXHAUSTED`, never auto-approve) | `3` |
| `dirty_worktree_snapshot` (v0.4.0) | boolean (opt-in: parallel snapshot worktrees from a dirty tree with a retained undo ref; `false` keeps the sequential `shared` rule and `HEAD`-based worktrees) | `false` |
| `worktree_seed` (v0.4.0) | `string[]` (gitignored dependency directories such as `node_modules` seeded into worktrees via CoW reflink, or a readonly symlink only; never hardlinks; never captured in commits) | `[]` |
| `max_mcp_output_bytes` | positive integer | `24000` (`orch_catalog` never exceeds 8 000 bytes brief or 24 000 bytes full, whatever this is set to) |
| `max_log_bytes_per_job` | positive integer | `10485760` |
| `run_retention_days` | integer from `0` (disable age pruning) through `365` | `7` |
| `max_runs_total_mb` | integer from `0` (disable size-cap pruning) through `102400` | `512` |
| `orch_max_depth` | integer >= 0 | `1` |
| `inherit_mcp` | boolean | `false` |
| `mcp_allowlist` | list of MCP server names (at most 64; narrows `inherit_mcp` for `write` runs; `[]` = none) | unset |
| `require_plan_id` | boolean | `false` |
| `allow_unsandboxed_write` | boolean | `true` |

`inherit_mcp`, `require_plan_id`, and `allow_unsandboxed_write` are also set in `defaults/catalog.toml` (as are `stale_after_days`, `max_concurrency`, `max_queue_size`, `default_timeout_sec`, `max_timeout_sec`, `max_mcp_output_bytes`, `max_log_bytes_per_job`, and `orch_max_depth`). Only the newer keys `locale`, `high_effort_timeout_sec`, `mcp_max_wait_sec`, `run_retention_days`, `max_runs_total_mb`, `default_harness_concurrency`, `native_subagents`, `native_subagent_depth`, `concurrency_scope`, `host_max_concurrency`, `auto_extend_timeout`, `idle_timeout_sec`, `timeout_extension_sec`, `activity_window_sec`, `stuck_detection`, `allow_integrate_apply`, and `mcp_allowlist` exist only in the schema. A `default_timeout_sec` or `high_effort_timeout_sec` above `max_timeout_sec` still loads, with a `config_warnings` entry, and jobs are capped at `max_timeout_sec` at runtime. The same applies, with a `config_warnings` entry, to `host_max_concurrency` below `max_concurrency` (the host cap is raised to `max_concurrency`), `idle_timeout_sec` (when above `0`) above `max_timeout_sec`, and `timeout_extension_sec` above `max_timeout_sec`. The effective per-harness cap is `min(max_concurrency, harness override ?? limit found in the CLI's own config ?? default_harness_concurrency)`; `agrmcp doctor` and `orch_catalog` show it per harness. CLI configs are read-only and only an allowlist of limit keys is parsed, never credential files. Native subagents are only ever lowered for a job (per-invocation flags or env), never raised, and no user config file is modified.

These are the schema defaults; `defaults/catalog.toml` may set different values for the keys it contains. Always check the effective value with `agrmcp config get defaults.<key>`.

### MCP tools, `orch_logs` parts, and error codes

Source of truth: [`src/mcp/tools.ts`](../src/mcp/tools.ts) and [`src/types.ts`](../src/types.ts). The server exposes 7 tools (`orch_catalog`, `orch_plan_preview`, `orch_run`, `orch_status`, `orch_logs`, `orch_cancel`, `orch_integrate`); `tools/list` publishes clean, flat Draft-7 JSON Schema.

| Tool | Notable arguments |
|---|---|
| `orch_catalog` | `detail` (`brief` / `full`), `search`, `task_type`, `preset`, `harness`, `tier`, `include_unavailable`, `refresh_health`, `limit` (1–100), `offset`, `include_preset_roles`; `detail: "full"` shows full model cards, per-harness `concurrency`, and `ecosystem_envelopes`, while full preset role maps need `preset: "<id>"` or `include_preset_roles: true`; brief rows carry the compact `eco` code decoded by `eco_legend` |
| `orch_plan_preview` | `subtasks` (required unless `workflow` is given; each `{ id, task_type, title?, mode?, isolation?, shards?, override?, depends_on?, scope?, acceptance?, output?, inputs?, cwd_from?, prompt?, candidates?, diversity?, judge_permutations?, requires? }`; `shards` 1–8, where `1` equals omitting it and `2..8` expands into `<id>#1..<id>#N` with write shards forced into worktrees; `candidates` 2..4 expands into a Best-of-N tournament `<id>@1..N` plus a blind judge `<id>.judge`), `workflow` (`{ kind, subject?, scope?, acceptance?, author_task_type?, author_prompt?, explorers?, explorer_roles?, visual_review?, candidates?, diversity?, judge_permutations?, requires?, deliverables?, layout?, coherence? }`; `kind` is one of `design_consult`, `ultraplan`, `two_stage_review`, `spec_driven`, `tournament`, `research_review`; `workflow.requires` applies only to `design_consult`, `ultraplan`, and `research_review` and is rejected on other kinds; `deliverables` (2..6 `{ id, title, prompt?, scope?, acceptance? }`) with `layout` (`per_deliverable` / `unified`) and `coherence` expand peer deliverables, see §5), `auto_advance` (opt-in, at most 16 subtasks after expansion), `preset`, `cwd`, `exclude_harnesses`, `exclude_models`, `locale`, `host_vendor`, `intent`, `context_id`, `refresh_health`; returns `plan.concurrency`, the DAG `waves`, and `scope_overlap`, `peer_route_skew`, and `peer_single_pass` warnings |
| `orch_run` | `plan_id` + `subtask_id` (hydrate harness, model, effort, mode, isolation, `cwd`), `prompt`, `continue_from_job_id`, `fresh`, `context_id`, `client_request_id`, `async`, `wait_ms`, `timeout_sec` (omit it; the server chooses), `strict_timeout` (`true` = no activity-based extension, an exact wall-clock limit), `inherit_mcp` and `mcp_allowlist` (tighten-only against config; `write` only for a non-empty allowlist), `launch` (`"ready"` starts every ready node of `plan_id` in one call and reports `launched` / `skipped`), `requires` (readonly only; cannot differ from the saved plan item), `output` / `scope` / `acceptance` / `cwd_from` overrides; on continuation a deterministic default prompt is used |
| `orch_status` | `job_ids` (alias `job_id`), `plan_id`, `wait_ms`, `until` (`any_change` / `any_terminal` / `all_terminal` / `quorum` (v0.4.0, non-blocking advisor quorum)), `cursor`, `since_version`; with `plan_id` it also returns `plan_progress` (`waves`, `ready`, `blocked`, `failed_blocking`, `unintegrated`, `unverified`, `stalled_jobs`, `stale_reviews`) and `next_actions` (ready-made `orch_run` / `orch_integrate` calls), computed on read from the persistent plan ledger; jobs expose `contract_kind`, `result.structured`, `stall_signal`, `verification`, `judge_label_map` for tournaments, per-job live `activity` (each field present only when known: `phase`, `turns`, `tool_calls`, `last_tool`, `last_output_ms_ago`) plus a flat per-job `last_output_ms_ago` beside it, and an optional top-level `progress_summary` (budget-gated, dropped first); completed `worktree` write rows may also carry optional `worktree.changed_files_count` (live `changed_files.length`; a rename counts both paths; `0` for an empty capture) and `worktree.diff_shortstat` (the validated Git summary line, e.g. `2 files changed, 5 insertions(+)`, omitted when empty, malformed, redacted or over 96 bytes) |
| `orch_logs` | `job_id`, `part`, `offset_bytes`, `limit_bytes` |
| `orch_cancel` | `job_id`, or `plan_id` (cancels the plan's active jobs and pauses `auto_advance`), plus `cleanup_worktree`, `force_cleanup`; refused with `RECURSION_BLOCKED` at the depth limit |
| `orch_integrate` | `action` (required: `check` / `stage` / `apply` / `discard`), `plan_id` or `job_ids` (alias `job_id`) or `integration_id`, `target_cwd`, `cleanup`; `apply` requires the `integration_id` from `stage` and never commits; refused when `defaults.allow_integrate_apply = false`; `stage`, `apply`, and `discard` are refused with `RECURSION_BLOCKED` at the depth limit |

**Lenient input (all 7 tools):** `null` optional fields, numeric and boolean strings (`"600"`, `"true"`, `"false"`, `"yes"`, `"no"`), singleton or comma-separated strings for list fields, and enum aliases are accepted. Unknown argument names are returned in `ignored_arguments` with closest-key hints. `orch_run` fills `cwd` from `plan_id` or `continue_from_job_id`. Missing or blank required arguments return a structured `INVALID_INPUT` error with `details.missing` and `details.example` (not an opaque `-32602`).

**`orch_logs` `part` (`LogPart`):** `summary` (default), `stdout`, `stderr`, `diff`, `files`, `checkpoint`.

Under a tight response limit, `orch_status` prioritizes each job's contract decision and tournament label map before its summary and log path. Follow the returned cursor to see omitted jobs. If a minimal job row exceeds `max_mcp_output_bytes`, `orch_status` returns an error without advancing the cursor. Truncated plan progress can use `stale_review_count` when the stale review IDs exceed the limit. The optional `worktree.changed_files_count` and `worktree.diff_shortstat` are added only on completed `write` rows with `isolation: "worktree"`, `artifact_status: "complete"` and a captured file list, and only after the baseline page (rows, cursor, `next`, `plan_progress`) is fixed: if both do not fit, only the count is tried, then neither. Absent means unknown (shared, readonly, failed, running or incomplete rows, or byte pressure), never zero changes. They need no extra git call. Wake-up triage starts only when a trigger holds, not on every write (triggers: count 0 or no `result_commit`, unexpectedly large diff, non-empty `scope_violations`, `patch_report.files_changed` contradiction, contract/safety/persistence/concurrency edits, ambiguous requirements, an unreviewed solo write, or a failure that may have left edits): then list `orch_logs({ job_id, part: "files" })` first and stop there if the file list resolves the trigger; escalate to bounded `part: "diff"` pages or independent review only if the file list leaves the trigger unresolved. For `isolation: "shared"` writes (no captured summary), treat `git diff --stat` as a size hint only and compare `git status --short --untracked-files=all`, `git diff --stat` and `git diff --cached --stat` against a pre-run baseline (it covers tracked, staged and untracked changes); without a baseline, do not attribute checkout changes to the worker. Keep `auto_advance` off when host triage must gate the next wave. Two intent checks happen at different times: before launch, check that `acceptance` covers the user's original request, constraints and deliverables; before integration, confirm that the reviewer approvals cover the user's original request and the current artifact.

**`error.timeout_kind`:** `soft`, `idle`, `hard`, `loop`. `loop` is raised only by `defaults.stuck_detection = "terminate"`; like the others it keeps the checkpoint and carries `error.resume`, never fails over, and never starts a cooldown. A retryable mid-flight failure (`PROVIDER_OVERLOADED`, `RATE_LIMITED`, `QUOTA_EXCEEDED`) after real work sets `error.has_partial_progress` and `error.details.partial_checkpoint_job_id`.

**Output contracts (`output`):** `findings` (`items[]`, `verdict`: `pass` / `concerns` / `fail`), `verdict` (`decision`: `approve` / `request_changes` / `block`, `must_fix[]`, optional `spec_gaps`, `extra_scope`), `patch_report` (`files_changed`, `checks_run`, `checks_passed`, `open_issues`; `verification_source` is always forced to `self_reported`), `plan` (`steps[]`, `risks`, `rejected_options`), and `judge` (`winner` label or `"none"`, `ranking`, `per_candidate` scores, `graft_notes`). A worker ends its answer with one fenced `orch_result` JSON block, validated server-side as `result.contract` = `valid` / `invalid` / `missing`; an invalid contract does not fail the job and returns a ready `contract_repair` call. Adapters with native schema flags (Codex `--output-schema`) receive the schema directly. Source: [`src/runtime/contracts.ts`](../src/runtime/contracts.ts).

**Workflow `kind`:** `design_consult`, `ultraplan`, `two_stage_review`, `spec_driven`, `tournament`, `research_review` (source: [`src/planner/workflows.ts`](../src/planner/workflows.ts)). **Workflow `layout`:** `per_deliverable` (default), `unified`. **`coherence`:** boolean (default `true` for `per_deliverable`, `false` for `unified`). **`visual_review`:** boolean (`two_stage_review` / `spec_driven`). **`explorer_roles`:** 2..3 readonly role IDs (`ultraplan`). **Peer warnings:** `peer_route_skew`, `peer_single_pass`.

**v0.4.0 protocol fields and error codes** (rules: §5 "Review tiers, verification ownership, and content refusals"):

| Field or code | Values | Meaning |
|---|---|---|
| `workflow.tier` | `fast` / `standard` / `high_stakes` | Risk-based review workflow |
| `review_mode` | `parallel` / `sequential` / `unified` | `spec_review` + `code_review` side by side, one after the other (where the code review depends on the spec decision), or one combined reviewer |
| `subtasks[].complexity` | `fast` / `standard` / `deep` | Effort tier hint; `review`, `spec_review`, `security`, `judge` never down-tier |
| `subtasks[].delta_review` | boolean (non-boolean is `INVALID_INPUT`) | R >= 2 delta re-review: a readonly subtask without `override.effort` runs `high`/`xhigh` at `medium` on the same model; unset keeps Round 1 untouched |
| `orch_status` `until: "quorum"` | with `min_completed` | Wakes once enough advisors from the required independent non-host vendor families completed; never cancel the straggler |
| `suggested_slicing` | preview advisory | Up to 3 disjoint slices + a mandatory `<id>.invariants` node; triggered only by scope geometry |
| `defaults.max_review_rounds` | positive integer, default `3` | Base review rounds per artifact lineage (fast tier hard 2; at most +1 earned confirmation round, absolute ceiling 4) |
| `defaults.dirty_worktree_snapshot` | boolean, default `false` | Opt-in parallel snapshot worktrees from a dirty tree; by default worktrees branch from `HEAD` |
| `defaults.worktree_seed` | `string[]`, default `[]` | Gitignored dependency directories (for example `node_modules`) seeded via CoW reflink or a readonly symlink only; never hardlinks; never captured in commits |
| `timeout.max_extensions` | integer >= 0 | Per-job cap on activity-based timeout extensions, beside `extensions_used` |
| `CONTENT_REFUSAL` | `failure_scope: "job"`, `retryable: false`, zero cooldown, `retry_same_model: false` | Option B: no identical retry, no rephrasing, no reactive auto-shard; only if `safe_to_reroute: true`, at most 1 independent-vendor reroute, then stop with the verbatim `raw_error` and the `access_programs.cyber` hint |
| `REVIEW_EXHAUSTED` | error code, `details` = escalation packet (`lineage_id`, `reason`: `budget_exhausted` / `no_op_repair` / `stalled` / `confirmation_failed`, `rounds_used`, `base_rounds`, `ceiling`, `earned_round`, `blockers_per_round`, `closed_per_round`, `open_blockers`, `last_fingerprint`, `reviewers`, `next_step: "ask_user"`; compacted: `details_truncated: true` and the whole pointer `lineage_id`, `reason`, `ledger_file`, `retrieval`, `full_packet_path` when offloaded) | The artifact's review lineage is exhausted with blocking `must_fix` open (also refused by `orch_integrate` check/stage/apply; the exhausting review carries the packet in `result.review_exhausted`, retrievable from `orch_status` and `orch_run`); escalate, never auto-approve |

**`error.code` (`ErrorCode`):** `CLI_NOT_FOUND`, `AUTH_REQUIRED`, `QUOTA_EXCEEDED`, `RATE_LIMITED`, `PROVIDER_OVERLOADED`, `RECURSION_BLOCKED`, `CONCURRENCY_LIMIT`, `QUEUE_FULL`, `INVALID_CWD`, `MODEL_UNSUPPORTED`, `HARNESS_UNAVAILABLE`, `DELEGATION_UNAVAILABLE`, `CAPABILITY_MISMATCH`, `SANDBOX_POLICY_VIOLATION`, `SANDBOX_UNAVAILABLE`, `PROMPT_TOO_LARGE`, `PLAN_REQUIRED`, `PLAN_NOT_FOUND`, `INVALID_INPUT`, `IDEMPOTENCY_CONFLICT`, `TIMEOUT`, `NON_ZERO_EXIT`, `PARSE_ERROR`, `WORKTREE_ERROR`, `ARTIFACT_COLLECTION_FAILED`, `DEPENDENCY_PENDING`, `INTEGRATION_CONFLICT`, `TARGET_DIRTY`, `CANCELLED`, `INTERNAL_ERROR`. `DEPENDENCY_PENDING` (retryable) means an upstream plan node is unfinished, invalid, or blocking; `ARTIFACT_COLLECTION_FAILED` means a finished write worktree could not be captured (not retryable, never rerouted); `INTEGRATION_CONFLICT` and `TARGET_DIRTY` come from `orch_integrate` (conflicting candidates, or uncommitted target changes at staged paths). `CAPABILITY_MISMATCH` means the chosen harness's execution envelope cannot satisfy the run's `requires` (plan-local at preview, a zero-spawn refusal at run time; never a HARD STOP). `QUEUE_FULL` and `CONCURRENCY_LIMIT` are local capacity limits: wait for running jobs or lower the parallelism instead of rerouting. `SANDBOX_UNAVAILABLE` means the harness could not start its OS sandbox (typically Codex on Windows, or a Freehand `readonly` run without a working native sandbox: Linux `bwrap` or Landlock + seccomp, macOS Seatbelt `sandbox-exec`, or on Windows a `bwrap`/Landlock sandbox inside WSL2); it is harness-scoped, starts a 600 s cooldown, and carries `details.hints` (see §5). v0.4.0 adds `CONTENT_REFUSAL` and `REVIEW_EXHAUSTED` (table above).

`ORCH_MCP_MAX_WAIT_MS` sets the MCP wait cap in milliseconds. The server automatically calibrates each wait to the host timeout; the maximum is 600 seconds.
