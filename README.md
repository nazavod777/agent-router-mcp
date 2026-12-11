<div align="center">

<img src="assets/hero.svg" width="800" alt="Terminal: agrmcp doctor checks CLIs, orch_plan_preview builds a validated routing table, the agent launches 3 parallel orch_run calls, orch_status reports 3/3 completed"><br><br>

<img src="assets/b-harnesses.svg" height="28" alt="18 CLI harnesses"> <img src="assets/b-clients.svg" height="28" alt="IDEs &amp; standalone CLIs"> <img src="assets/b-claude.svg" height="28" alt="Claude Code"> <img src="assets/b-codex.svg" height="28" alt="Codex CLI"> <img src="assets/b-dsh.svg" height="28" alt="DSH"> <img src="assets/b-pi.svg" height="28" alt="Pi"><br>
<img src="assets/b-nodejs.svg" height="28" alt="Node.js 22.12+"> <img src="assets/b-mcp.svg" height="28" alt="MCP stdio"> <img src="assets/b-worktree.svg" height="28" alt="git worktree"> <img src="assets/b-webui.svg" height="28" alt="local Web UI"> <img src="assets/b-license.svg" height="28" alt="MIT"><br><br>

<a href="README.md">🇬🇧 English</a> · <a href="README.ru.md">🇷🇺 Русский</a> · <a href="README.zh.md">🇨🇳 中文</a>

</div>

# 🧭 agent-router-mcp

> **Universal local MCP model orchestrator for any IDE or standalone CLI** — connect from any MCP client (VS Code, Cursor, Windsurf, Zed, JetBrains, Claude Desktop, Antigravity, or terminal CLIs) and route subtasks across **18 coding CLI harnesses**: <img src="assets/c-claude.svg" height="20" align="absmiddle" alt="Claude Code"> <img src="assets/c-codex.svg" height="20" align="absmiddle" alt="Codex CLI"> <img src="assets/c-dsh.svg" height="20" align="absmiddle" alt="DSH"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> <img src="assets/c-antigravity.svg" height="20" align="absmiddle" alt="Antigravity"> <img src="assets/c-opencode.svg" height="20" align="absmiddle" alt="OpenCode"> <img src="assets/c-gemini.svg" height="20" align="absmiddle" alt="Gemini"> **Microsoft Freehand** <img src="assets/c-cursor.svg" height="20" align="absmiddle" alt="Cursor CLI"> <img src="assets/c-grok.svg" height="20" align="absmiddle" alt="Grok Build"> <img src="assets/c-kiro.svg" height="20" align="absmiddle" alt="Kiro CLI"> <img src="assets/c-fx.svg" height="20" align="absmiddle" alt="Vercel fx"> <img src="assets/c-muse.svg" height="20" align="absmiddle" alt="Muse Code"> <img src="assets/c-copilot.svg" height="20" align="absmiddle" alt="Copilot CLI"> <img src="assets/c-droid.svg" height="20" align="absmiddle" alt="Droid"> <img src="assets/c-qwen.svg" height="20" align="absmiddle" alt="Qwen Code"> <img src="assets/c-kimi.svg" height="20" align="absmiddle" alt="Kimi CLI"> <img src="assets/c-vibe.svg" height="20" align="absmiddle" alt="Mistral Vibe"> with autonomous plan-validated execution, git worktree isolation, and a local visual Settings UI.

`agent-router-mcp` is a standalone, client-agnostic `stdio` MCP server — it is **not tied to any specific IDE or UI wrapper**. It pairs a curated two-layer TOML catalog (**18 harnesses, 45 models across 12 labs, 24 aliases, 25 canonical roles**, read as one live model pool) with a companion cross-CLI skill. Instead of cramming an entire task into one model or spawning silent subagents, your host IDE or CLI reads that pool, picks the routes, and builds one validated routing table — model, effort, mode, isolation, cost, sandbox guarantee, and blind-spot warnings — and launches the subtasks in parallel right away, without interrupting you for confirmation. It pauses only when you explicitly ask for a plan or dry-run first.

> [!NOTE]
> `agent-router-mcp` makes **no outbound network requests** itself and never patches your CLIs. It spawns the local CLI binaries you already installed and logged into, inheriting your existing environment, proxies, and custom CA certificates. Custom harnesses and extra profiles are added locally via `agrmcp settings` or `~/.config/orchestrator-mcp/models.toml`.

> [!TIP]
> **Let your coding agent do the setup.** Any AI coding agent (Claude Code, Codex, Gemini, Cursor, and others) can install, configure, or customize this project for you: point it at [`AGENTS.md`](AGENTS.md) and [`docs/AI_AGENT_GUIDE.md`](docs/AI_AGENT_GUIDE.md) — they contain step-by-step playbooks with exact commands and checks.

## ✨ Features

| Feature | What it means |
|---|---|
| 🧩 **18 built-in CLI harnesses** | `claude`, `codex`, `dsh`, `pi`, `antigravity`, `opencode`, `gemini`, `freehand` (Microsoft Freehand), `cursor`, `grok`, `kiro`, `fx`, `muse`, `copilot`, `droid`, `qwen`, `kimi`, and `vibe` — plus local custom harnesses via config |
| 🔍 **Automatic model discovery** | `agrmcp models discover` (and **Discover models** in Settings UI) lists the models your installed CLIs already know — offline from their own config/cache files, or on demand with zero-token CLI listing commands — and imports the ones you pick as reviewable cards; `agrmcp doctor` prints an offline hint when unconfigured models are found |
| 🚀 **One-command setup** | `agrmcp setup --target all` registers the MCP server **and** installs the `orchestrate` skill for every CLI detected on this machine, then reads both back to verify them; `agrmcp mcp install \| status \| uninstall` manages MCP entries alone, and `agrmcp doctor` flags drift such as "skill installed, MCP missing" |
| 🔌 **Works from any IDE or CLI** | Standard `stdio` MCP server — plug into VS Code, Cursor, Windsurf, Zed, JetBrains, Claude Desktop, or standalone terminal CLIs |
| ⚡ **Autonomous plan-validated execution** | `orch_plan_preview` builds and validates the plan (cross-vendor review, worktree isolation, sandbox checks); the agent then launches parallel `orch_run` calls immediately, with no confirmation prompts |
| 🔒 **Strict opt-in only** | the orchestrator never fires on its own — `orch_*` tools run only when you explicitly ask to orchestrate (orchestrator, multi-model routing, swarm, `/orchestrate`); once you ask, it runs autonomously without launch-confirmation prompts |
| 🏎️ **Fast MCP ergonomics** | built-in MCP server `instructions`, compact `orch_catalog` (`detail: "brief"` by default), `orch_run` parameter hydration from `plan_id` + `subtask_id`, and event-driven `orch_status` waits with cursor continuation and progress |
| 🔁 **Verbatim errors & smart failover** | failed jobs keep the exact redacted provider error (`raw_error`), a classified `code` (`QUOTA_EXCEEDED`, `RATE_LIMITED`, `PROVIDER_OVERLOADED`, `AUTH_REQUIRED`, `MODEL_UNSUPPORTED`, `CONTENT_REFUSAL`, `REVIEW_EXHAUSTED`, `PROMPT_TOO_LARGE`, …), `failure_scope`, a verified `safe_to_reroute` flag, and role-aware `suggested_alternatives`; the agent reroutes autonomously and reports it; `CONTENT_REFUSAL` starts no cooldown and allows at most 1 reroute to an independent vendor |
| 🛰️ **Execution envelopes & capability routing** | every harness declares a truthful readonly envelope (`read_scope`, `shell`): `claude`/`antigravity` read only inside `cwd` with no shell, `codex`/`dsh` read host paths with an OS-sandboxed readonly shell, and so does `freehand` once its native sandbox is verified (Linux `bwrap` or Landlock, macOS Seatbelt, WSL2 on Windows; it fails closed otherwise); `subtasks[].requires` (`read_scope`, `external_read_paths`, `shell`) routes only to capable harnesses, an unsatisfiable run is refused before any spawn with `CAPABILITY_MISMATCH` (never `DELEGATION_UNAVAILABLE`), and runs report typed `access_denials` with `remediation` |
| 🧷 **Tighten-only worker MCP & ecosystem envelopes** | on drivers with enforced MCP isolation, workers load no MCP server unless config enables it (`inherit_mcp`), `readonly` loads no MCP, and the agent-router server itself is always excluded (drivers and wrapper binaries without CLI-level enforcement report `mcp_isolation: "unverified"`); `mcp_allowlist` (in `[defaults]` or per harness) narrows that to named servers in `write` runs on `codex`, `claude`, `opencode`, `dsh`, `gemini`, and `freehand` (other drivers fail closed); per-run `inherit_mcp` / `mcp_allowlist` can only tighten config (`SANDBOX_POLICY_VIOLATION` otherwise); `ecosystem_envelopes` in `orch_catalog` and `agrmcp doctor` show per driver and mode whether a worker keeps its `instructions`, `skills`, `native_subagents`, and `mcp_isolation`; drivers without a per-run MCP disable flag (such as `antigravity`) warn in `readonly` and rely on the `ORCH_DEPTH` recursion gate |
| 🔗 **Opt-in portable continuation & auto-pruned runs** | Workers are stateless by default. Set `continue_from_job_id` and, optionally, `context_id` to carry a handoff of up to about 12 KB across all 18 CLIs, including cross-vendor failover, with no persistent state beyond the normal per-job run directory. Automatic retention pruning cleans up old finished runs in `runs/`. |
| ⚡ **Parallelism, sharding & native subagents** | global defaults `max_concurrency = 8` per repository session (`concurrency_scope`) / `host_max_concurrency = 24` / `max_queue_size = 32`; per-harness caps discovered from each CLI's own config (Linux, macOS, Windows); same-model sharding with `subtasks[].shards` (1–8); non-blocking per-harness scheduling; controlled native CLI subagents that are only ever lowered per invocation |
| ♻️ **Progress-preserving retries** | interrupted, timed-out, or failed jobs persist a redacted `checkpoint.json` (partial output, tool trail, changed files, bounded diff); `TIMEOUT` errors carry `has_partial_progress` and a ready `error.resume` call, and the retry resumes with a bounded "Progress before stop" handoff |
| 🕸️ **Plan DAG & output contracts** | `depends_on`, `scope`, and `acceptance` turn a plan into waves that `orch_run({ plan_id, launch: "ready" })` launches in one call; the preview warns on `scope_overlap` and finished writers report `scope_violations`; 5 built-in output contracts (`findings`, `verdict`, `patch_report`, `plan`, `judge`) are validated server-side (Codex also gets native `--output-schema`), upstream artifacts flow through `inputs` as untrusted data, and `patch_report` is always `self_reported` |
| 📒 **Persistent plan ledger & watchdog** | every plan is stored on disk; `orch_status({ plan_id })` computes `plan_progress` (`waves`, `ready`, `blocked`, `unintegrated`, `unverified`, `stalled_jobs`) and ready-made `next_actions` on read, so a restarted server or a new session picks up where it stopped; opt-in `auto_advance` (at most 16 subtasks) never crosses `orch_integrate` |
| 🧯 **Plan budgets, circuit breaker & verified apply** | durable per-plan caps (`defaults.max_jobs_per_plan`, `max_wall_clock_sec_per_plan`, best-effort `max_cost_usd_per_plan` with `cost_coverage`; all off by default) that a plan's `budget` can only tighten: at `plan_wind_down_ratio` (default 90%) no new nodes start while started work finishes, at 100% the plan stops with `BUDGET_EXHAUSTED`; `kill_after_consecutive_failures` halts a failing plan with `PLAN_HALTED`; `orch_integrate` `record_verification` binds a real check result to the exact staged commit, and opt-in `defaults.require_verified_apply` refuses `apply` without it (`VERIFICATION_REQUIRED`) |
| 🧭 **Preset-free model pool & unified admission** | `orch_catalog` returns the whole ready pool as a compact columnar `pool: { cols, rows }` (shared strings interned in `dict`), narrowed by `roles` + `top` or expanded to rich cards (`description`, `role_fit`, `capabilities`, `modalities`, `effort_profile`, `benchmarks`, `price`, `speed_tier`, `freshness`, `avoid_roles`); the host orchestrator then picks routes in `orch_plan_preview` itself (per-subtask `model` / `harness` / `effort`, plan-level `routes` per role, tournament `candidate_routes`) and anything it omits falls back to deterministic pool ranking (`role_fit`, `[roles.<role>].prefer_models`, vendor independence, freshness, cost, speed, `effort_profile`; never `max` implicitly); every route (explicit, `route`, `pool`, `reroute`) passes ONE admission gate: role quality floors (`defaults.enforce_role_floors`, on by default; verdict roles need a verified `medium`+ effort, and an unranked effort such as `"default"` fails unless `effort_profile.rank` maps it), per-model `avoid_roles`, and optional operator ceilings (`max_cost_tier`, `max_effort`, `allowed_models`, `allowed_vendors`); a ready host harness is a normal worker, and host-vendor avoidance applies only to independent advisors, quorum, and author-vs-reviewer pairs |
| 🪪 **Role personas & preferences** | built-in `<role_brief>` charters for all 25 roles, optional operator persona files (`[roles.<role>]`, 4 KiB, never repo-local), `prefer_models` per role, and `skill_hints` (only for native-skill harnesses, else `skill_hint_unavailable`); blind judges stay neutral |
| 🔀 **Node reroute, optional skip & checkout quarantine** | `orch_run({ plan_id, subtask_id, reroute: true })` replaces one failed or unavailable node's route in place (omit `model` to take the next eligible pool model), bounded by the durable per-node `defaults.max_node_reroutes` (default 4); never after `TIMEOUT`; `subtasks[].optional` plus `orch_cancel({ plan_id, subtask_id, skip: true, reason })` durably skips an idle optional readonly leaf; an unconfirmed process-tree termination durably quarantines the checkout (`CHECKOUT_QUARANTINED`) until the local operator runs `agrmcp worktrees quarantine clear`; plan `integration_gates` and server-verified tournament winners are enforced on `check`, `stage`, and `apply` (retryable `DEPENDENCY_PENDING` while a required review or a non-tournament judge is pending, declined, or stale; `INTEGRATION_GATE_BLOCKED` for a gate missing from the plan, an unidentifiable candidate, or an unreadable plan ledger; non-retryable `TOURNAMENT_NOT_WINNER` for a non-winning candidate, including while the deciding judge has no resolved winner or its choice is stale) |
| 🧬 **Declarative workflows & Best-of-N tournaments** | 6 templates — `design_consult`, `ultraplan`, `two_stage_review` (spec review, then quality review), `spec_driven`, `tournament`, `research_review` — expand into ordinary inspectable nodes; `workflow.deliverables` runs 2..6 peer deliverables through one uniform pipeline each (`layout: "per_deliverable"`) or one shared pipeline (`"unified"`) with a cross-deliverable `coherence` review, instead of dealing them one per model (the preview warns `peer_route_skew` / `peer_single_pass`); `candidates: 2..4` runs competing write attempts in separate worktrees, optional `angles` give each candidate its own starting approach (hidden from the judge), and a blind judge compares anonymized `A`/`B`/`C`/`D` patches (it may answer `none`) |
| 🎚️ **Review modes, risk tiers & quorum waits** | `workflow.review_mode` (`sequential`, `parallel`, `unified`) and `workflow.tier` (`fast`, `standard`, `high_stakes`) with a server-computed minimum tier for critical paths; `subtasks[].complexity` (`fast`, `standard`, `deep`) shifts effort by default and may also switch the model when `effort_tiers` is configured, and never for the `review`, `spec_review`, `security`, and `judge` roles; durable per-lineage review rounds (`defaults.max_review_rounds = 3` base + at most 1 earned cross-vendor confirmation round, absolute ceiling 4, plus `no_op_repair` / `stalled` early stops) stop with `REVIEW_EXHAUSTED` (escalate, never auto-approve); round ≥ 2 delta reviews get scoped inter-round `<delta_review_packet>` diffs with fail-closed attested closure and right-sized `effort: "medium"` (`subtasks[].delta_review`); wide review scopes get plan-time `suggested_slicing`; `until: "quorum"` (`orch_status`, `agrmcp wait --until quorum`) wakes once enough independent readonly advisors finished and never cancels stragglers |
| 🏭 **Worktree integration (`orch_integrate`)** | `check → stage → apply \| discard` lands finished worktree jobs from a binary- and untracked-complete `result_commit`: it verifies in a staged tree, applies only uncommitted changes onto clean target paths, and never commits or stashes (`defaults.allow_integrate_apply` can forbid `apply`); opt-in `defaults.dirty_worktree_snapshot` starts worktrees from a snapshot of a dirty checkout (re-checked at integration, undo kept as `refs/orch/undo/<id>`), and opt-in `defaults.worktree_seed` seeds gitignored dependency directories such as `node_modules` (reflink or readonly symlink, never hardlinks) |
| 🌀 **Semantic stuck-loop detection** | `defaults.stuck_detection` (`warn` by default, `terminate`, `off`) spots repeated actions, repeated errors, A/B loops, and monologues without progress; `warn` adds a `stall_signal`, `terminate` ends the job as `TIMEOUT` with `timeout_kind: "loop"` and a ready `error.resume`; retryable mid-flight failures expose `has_partial_progress` and `partial_checkpoint_job_id` so a reroute keeps the work |
| 📣 **Visible progress & live activity** | the skill (§4a) and the server `Progress:` instruction make the agent announce, in the visible chat channel and never only in hidden thinking, what it launches or waits for before every launch/wait and report each milestone on wake-up; `orch_status` jobs carry per-job live `activity` (`phase`, `turns`, `tool_calls`, `last_tool`, `last_output_ms_ago`) and a flat `last_output_ms_ago`, the response may add an optional top-level `progress_summary` (budget-gated, dropped first), and long holds send early `notifications/progress` heartbeats; jobs also report `phase_timings`, `selection_source`, and warn-only `budget_pressure` |
| 📊 **Run observability** | `agrmcp runs`, `agrmcp stats`, and `agrmcp worktrees [list\|clean]` show runs, plan summaries, token and cost totals, and leftover worktrees; `agrmcp runs timeline <plan_id>` replays one plan's control decisions from its append-only journal; the Settings UI **Runs & Plans** tab shows plan DAGs, a run timeline with a log and diff drawer, cost and token analytics, and worktrees |
| 🧾 **Lenient MCP input** | all 7 tools accept `null` optionals, numeric/boolean strings, singleton or comma-separated lists, and aliases; unknown arguments come back in `ignored_arguments` with closest-key hints; missing required arguments return structured `INVALID_INPUT` with `details.missing` and `details.example` |
| 🌐 **English default, Russian opt-in** | catalog, planner, skill, and Settings UI default to English; Russian via `locale: "ru"` (or `[defaults] locale = "ru"`) and the persistent **EN / RU** switcher in Settings UI |
| 🌿 **Git worktree isolation** | parallel `write` subtasks run in dedicated worktrees under `ORCH_STATE_DIR` and never collide in your working tree |
| 🧠 **Anti-hype default catalog** | 45 models from 12 labs and 25 roles with honest weaknesses, cross-vendor review, automatic uninstalled-CLI fallback, and zero `max` effort traps |
| 🎛️ **Technical Ledger Settings UI** | zero-dependency visual editor (`agrmcp settings`) with operational tables, live harness health and delegation readiness, a deprecation banner for legacy preset keys (the Presets tab is retired), a grouped `[defaults]` editor (routing policy, plan budgets, role personas, and the v0.4.0 CLI-only defaults `max_review_rounds`, `dirty_worktree_snapshot`, `worktree_seed`, and `require_verified_apply` are not in the editor: set them via `agrmcp config set` or `models.toml`), a model-discovery review drawer, driver-aware harness and model fields, custom themed dropdowns, a persistent Save bar with status, save-rule cues, a favicon, `/` search, a read-only **Runs & Plans** tab, and a strict offline nonce CSP |
| 🛡️ **Guarded execution** | argv-only spawn (no shell), `ORCH_DEPTH` anti-recursion, binary identity checks (`fx`/`agent`), `readonly` enforcement, process-group & grandchild cleanup, secret redaction, and bounded outputs |
| 🧪 **Offline test suite** | 6,812 tests across 104 files covering all 18 drivers, Windows process-tree / sandbox / env-case / T3 Code profile cases, mock-CLI integration, preset-free model-pool ranking / unified route admission / role floors / legacy-preset shim, node-level caller reroute & optional skip, durable checkout quarantine, integration gate manifests & tournament winner checks, Plan DAG / workflows / contracts / Best-of-N / stuck detection / Worktree integration, durable per-lineage convergence & delta-review packets, `agrmcp setup` / `agrmcp mcp` config editors, per-session concurrency and activity-aware timeouts, Web UI security & Runs dashboard, catalog budgeting, docs TOML examples, `agrmcp wait` / `runs` / `stats` / `worktrees`, CLI limit discovery, model discovery, config quarantine, checkpoints, lenient MCP input, `CONTENT_REFUSAL` rerouting, review modes and tiers, dirty-tree snapshots, quorum waits, plan budgets / circuit breaker / verification evidence / plan timelines, and real `stdio` MCP protocol smoke checks |

## 🎯 What it solves

Routing complex engineering work across specialized coding CLIs without losing control over cost, sandboxing, or file edits:

<div align="center">
<img src="assets/before-after.svg" width="720" alt="Without agent-router-mcp: one model does everything with blind spots, high cost, and colliding edits. With agent-router-mcp: one validated plan routes each subtask to the right CLI and model in isolated worktrees.">
<br><sub>Illustration of the workflow and outcome, not a literal screenshot.</sub>
</div>

| ✅ Solves | ❌ Does not |
|---|---|
| picking the right model, CLI, and effort per role with transparent cost/weakness notes | act as an LLM API gateway or proxy — you still use your own local CLIs and logins |
| isolating parallel `write` subagents in separate git worktrees | commit, stash, or merge behind your back — `orch_integrate` lands worktree results only on an explicit `apply`, as uncommitted changes on clean paths, after the host agent has verified them |
| preventing same-vendor blind spots with automatic cross-vendor review warnings | override a CLI's upstream rate limits, subscriptions, or provider outages — it reroutes around them instead |
| visual catalog tuning without touching repo defaults (sparse user overrides + reset) | force a validated plan on every run by default — the skill always previews first, but the server enforces a valid `plan_id` on `orch_run` only when `require_plan_id = true` (`false` by default) |
| recovering from quota, rate-limit, overload, and auth failures by rerouting to a healthy harness, with the verbatim error preserved | fall back silently — every reroute is explicit, plan-validated, and reported with the original `raw_error` |

## 🚀 Installation

Build the package once, then run `agrmcp setup` to register the `stdio` MCP server and install the companion skill in the CLIs you use, or register the server by hand with the recipes below. Replace `/abs/path/to/agent-router-mcp` with the absolute path to your clone.

<table>
<tr><td width="260"><img src="assets/c-nodejs.svg" height="20" align="absmiddle" alt="Node.js"> <img src="assets/c-npm.svg" height="20" align="absmiddle" alt="npm"><br><sub>Build TypeScript &amp; optional global bin link</sub></td><td>

```bash
git clone https://github.com/nazavod777/agent-router-mcp.git && cd agent-router-mcp
npm install
npm run build        # compiles TypeScript to dist/ and bundles Settings UI
npm link             # optional: installs the single global command `agrmcp`
```

</td></tr>
<tr><td width="260"><img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="One-command setup"><br><sub><b>Recommended:</b> register MCP + install skill in one step, verified per CLI</sub></td><td>

```bash
agrmcp setup --target all     # every CLI detected on this machine (or: --target claude, --target gemini, ...)
agrmcp setup --dry-run        # preview only; --force overwrites a disabled or foreign "orchestrator" entry
agrmcp mcp status --check     # exit code 1 on drift (for example skill installed but MCP missing)
```

</td></tr>
<tr><td width="260"><img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="Any MCP IDE"><br><sub>Manual: any IDE / MCP client (VS Code, Cursor, Windsurf, Zed, JetBrains, Claude Desktop)</sub></td><td>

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

</td></tr>
<tr><td width="260"><img src="assets/c-claude.svg" height="20" align="absmiddle" alt="Claude Code"><br><sub>Manual: Claude Code (<code>-s user</code> = all projects; without it only the current project)</sub></td><td>

```bash
claude mcp add -s user orchestrator -- "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
```

</td></tr>
<tr><td width="260"><img src="assets/c-codex.svg" height="20" align="absmiddle" alt="Codex CLI"><br><sub>Manual: Codex CLI</sub></td><td>

```bash
codex mcp add orchestrator -- "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
```

</td></tr>
<tr><td width="260"><img src="assets/c-antigravity.svg" height="20" align="absmiddle" alt="Antigravity"> <img src="assets/c-gemini.svg" height="20" align="absmiddle" alt="Gemini"><br><sub>Manual: Antigravity or Gemini CLI (<code>--scope user</code> = all projects)</sub></td><td>

```bash
# Antigravity reads ~/.gemini/config/mcp_config.json (legacy: ~/.gemini/antigravity/mcp_config.json; GEMINI_HOME overrides ~/.gemini)
# `agrmcp setup` also finds T3 Code isolated profiles (antigravity:t3:<id>); --target antigravity:primary repairs only the primary one
agy mcp add orchestrator -- "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
gemini mcp add --scope user orchestrator "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
```

</td></tr>
<tr><td width="260"><img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> <img src="assets/c-opencode.svg" height="20" align="absmiddle" alt="OpenCode"><br><sub>Manual: Pi or OpenCode</sub></td><td>

```bash
# Pi >= 0.99.0 has a built-in MCP client that reads ~/.pi/agent/mcp.json
pi mcp add orchestrator -- "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
# OpenCode: interactive, or edit opencode.json / opencode.jsonc (comments allowed):
#   V2 -> "mcp": { "servers": { "orchestrator": ... } }    V1 -> "mcp": { "orchestrator": ... }
opencode mcp add
```

</td></tr>
<tr><td width="260"><img src="assets/c-dsh.svg" height="20" align="absmiddle" alt="DSH"><br><sub>Manual: add to ~/.dsh/cordis.patch.yml</sub></td><td>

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

</td></tr>
<tr><td width="260"><img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="Microsoft Freehand"><br><sub>Microsoft Freehand: <code>$FREEHAND_HOME/config.json</code> (default <code>~/.freehand</code>); <code>persistent: true</code> is required</sub></td><td>

```bash
agrmcp setup --target freehand   # mcp_servers.orchestrator with "persistent": true + skill in $FREEHAND_HOME/skills/
# Manual: "mcp_servers": { "orchestrator": { "command": "/abs/path/to/node",
#   "args": ["/abs/path/to/agent-router-mcp/dist/cli/main.js", "mcp"], "persistent": true } }
# Freehand daemon: 300 s idle timeout, 120 s per-call timeout -> wait with orch_status({ ..., wait_ms: 90000 })
```

</td></tr>
<tr><td width="260"><img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="Skill"><br><sub>Manage MCP entries, skill &amp; verify CLIs</sub></td><td>

```bash
agrmcp mcp install [--target <cli>|all] [--dry-run] [--force] [--json]  # MCP entry only
agrmcp mcp status [--target <cli>|all] [--check] [--json]               # missing / current / stale / disabled / conflict / invalid
agrmcp mcp uninstall [--target <cli>|all] [--dry-run] [--force]         # remove only the orchestrator entry
agrmcp skill install                 # skill only: 4 core CLIs + every other detected CLI
agrmcp skill install --target gemini # skill into one specific CLI
agrmcp doctor                        # 18 harnesses + "MCP client registrations" table
```

</td></tr>
</table>

> [!TIP]
> `agrmcp setup` and `agrmcp mcp install` always write the absolute `node` path and this build's `dist/cli/main.js` (atomic write with a backup of the previous file), and `--target all` selects only the CLIs detected on this machine; `agrmcp mcp status` reports `stale` when an entry points at another build. Writing an entry by hand? Use the absolute path to `node` (`$(command -v node)`; in Windows PowerShell `(Get-Command node).Source`) as the `command` in GUI clients, because they often miss nvm/asdf `PATH` and never rely on a bare `node`; VS Code uses the top-level key `"servers"` and Zed uses `"context_servers"` instead of `"mcpServers"`. Without `npm link`, wherever this README writes `agrmcp`, run `node "/abs/path/to/agent-router-mcp/dist/cli/main.js"` instead (for example `node "/abs/path/to/agent-router-mcp/dist/cli/main.js" doctor`). After `npm link`, you can pass `agrmcp mcp` directly instead of `node "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp`. Upgrading from an older release? Legacy `orchestrator-mcp` / `orch mcp` entries in existing CLI configs are migrated automatically by `agrmcp setup` (no `--force` needed), and `agrmcp doctor` flags stale global `orch` / `orchestrator-mcp` / `orchestrate-settings` symlinks so you can remove them. To upgrade: `git pull && npm install && npm run build && npm link`, then `agrmcp setup --target all && agrmcp mcp status --check`, and remove any symlinks flagged by `agrmcp doctor`. For `dsh`, verify the merged config with `dsh --profile <profile> --dump-config`. `agrmcp skill install --target all` (also the default without `--target`) installs the skill only and never touches MCP entries: it always writes the 4 core skill directories (`claude`, `codex`, `dsh`, `pi`), creating them if needed, plus every other supported CLI detected on this machine (its binary is on `PATH`, or its own config directory is not empty), so CLIs you do not have get no empty folders in `$HOME`. Run `agrmcp setup` to get the MCP entry and the skill together.

### 📋 Requirements

- <img src="assets/c-nodejs.svg" height="20" align="absmiddle" alt="Node.js"> **22.12+** and <img src="assets/c-npm.svg" height="20" align="absmiddle" alt="npm"> (TypeScript 5.9, ESM); contributors running the tests need Node.js `>= 22.12` (or `^24` / `>= 26`) for Vitest 5
- <img src="assets/c-git.svg" height="20" align="absmiddle" alt="Git"> required for `write` subtasks using isolated `worktree` mode
- At least one installed & authenticated coding CLI from the 18 supported harnesses below
- <img src="assets/c-linux.svg" height="20" align="absmiddle" alt="Linux"> primary verified OS (full `/proc` + `ORCH_JOB_CHAIN` grandchild reaping); <img src="assets/c-macos.svg" height="20" align="absmiddle" alt="macOS"> uses POSIX process groups and <img src="assets/c-windows.svg" height="20" align="absmiddle" alt="Windows"> uses `taskkill /T` instead of process groups (see [Limitations](#%EF%B8%8F-limitations))

## 🔌 Supported harnesses (18 built-in drivers)

Single source of truth: [`src/drivers.ts`](src/drivers.ts). All 18 harnesses are enabled by default in [`defaults/catalog.toml`](defaults/catalog.toml); uninstalled CLIs are skipped cleanly during `orch_plan_preview` auto-routing when an installed replacement exists.

| Harness | Binary | Contract | Readonly | Write | Prompt | Effort | MCP isolation |
|---|---|---|---|---|---|---|---|
| <img src="assets/c-claude.svg" height="20" align="absmiddle" alt="Claude Code"> `claude` | `claude` | `verified` | `tool_allowlist` | `tool_allowlist` | stdin | native | flag |
| <img src="assets/c-codex.svg" height="20" align="absmiddle" alt="Codex CLI"> `codex` | `codex` | `verified` | `os_sandbox` | `os_sandbox` | stdin | native | config |
| <img src="assets/c-dsh.svg" height="20" align="absmiddle" alt="DSH"> `dsh` | `dsh` | `verified` | `os_sandbox` | `os_sandbox` | stdin | native | config |
| <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> `pi` | `pi` | `verified` | `tool_allowlist` | `unsandboxed` | stdin | native | flag |
| <img src="assets/c-antigravity.svg" height="20" align="absmiddle" alt="Antigravity"> `antigravity` | `agy` | `verified` | `tool_allowlist` | `unsandboxed` | argv | native | none |
| <img src="assets/c-opencode.svg" height="20" align="absmiddle" alt="OpenCode"> `opencode` | `opencode` | `verified` | `tool_allowlist` | `unsandboxed` | stdin | variant | config |
| <img src="assets/c-gemini.svg" height="20" align="absmiddle" alt="Gemini"> `gemini` | `gemini` | `verified` | `tool_allowlist` | `unsandboxed` | stdin | none | flag |
| Microsoft Freehand `freehand` | `freehand` | `verified` | `os_sandbox` *(Linux `bwrap`/Landlock, macOS Seatbelt, Windows WSL2)* | `unsandboxed` | stdin | native | config |
| <img src="assets/c-cursor.svg" height="20" align="absmiddle" alt="Cursor CLI"> `cursor` | `cursor-agent` | `experimental` | `tool_allowlist` | `unsandboxed` | argv | none | none |
| <img src="assets/c-grok.svg" height="20" align="absmiddle" alt="Grok Build"> `grok` | `grok` | `experimental` | `tool_allowlist` | `unsandboxed` | argv | none | none |
| <img src="assets/c-kiro.svg" height="20" align="absmiddle" alt="Kiro CLI"> `kiro` | `kiro-cli` | `experimental` | `tool_allowlist` | `unsandboxed` | argv | none | none |
| <img src="assets/c-fx.svg" height="20" align="absmiddle" alt="Vercel fx"> `fx` | `fx` | `experimental` | `unsandboxed` *(blocked)* | `unsandboxed` | argv | native | none |
| <img src="assets/c-muse.svg" height="20" align="absmiddle" alt="Muse Code"> `muse` | `muse` | `experimental` | `tool_allowlist` | `unsandboxed` | 0600 file | none | none |
| <img src="assets/c-copilot.svg" height="20" align="absmiddle" alt="Copilot CLI"> `copilot` | `copilot` | `experimental` | `tool_allowlist` | `unsandboxed` | argv | none | none |
| <img src="assets/c-droid.svg" height="20" align="absmiddle" alt="Droid"> `droid` | `droid` | `experimental` | `tool_allowlist` | `unsandboxed` | 0600 file | native | none |
| <img src="assets/c-qwen.svg" height="20" align="absmiddle" alt="Qwen Code"> `qwen` | `qwen` | `experimental` | `tool_allowlist` | `unsandboxed` | stdin | none | flag |
| <img src="assets/c-kimi.svg" height="20" align="absmiddle" alt="Kimi CLI"> `kimi` | `kimi` | `experimental` | `tool_allowlist` | `unsandboxed` | argv | none | none |
| <img src="assets/c-vibe.svg" height="20" align="absmiddle" alt="Mistral Vibe"> `vibe` | `vibe` | `experimental` | `tool_allowlist` | `unsandboxed` | argv | none | none |

> [!IMPORTANT]
> **`verified`** means flags, output format, and probes were verified directly against the live CLI binary on Linux. **`experimental`** means the adapter follows documented CLI contracts and offline mock tests; `orch_plan_preview` flags it clearly and prefers `verified` harnesses during automatic fallback. 8 drivers are `verified` (`claude`, `codex`, `dsh`, `pi`, `antigravity`, `opencode`, `gemini`, `freehand`) and 10 are `experimental`. `fx` cannot currently guarantee readonly mode, so `readonly` tasks on `fx` are rejected upfront with `SANDBOX_POLICY_VIOLATION`. `freehand` claims its readonly `os_sandbox` only after `agrmcp doctor` / the probe has self-tested a native sandbox: Linux `bwrap` (with an automatic fallback to Landlock + `seccomp-bpf` when `bwrap` or unprivileged user namespaces are unavailable), macOS Seatbelt (`/usr/bin/sandbox-exec`), or, on Windows, WSL2; without a verified sandbox its `readonly` runs fail closed with `SANDBOX_UNAVAILABLE`. Its `write` mode is `unsandboxed` (prefer `isolation: "worktree"`), and it needs POSIX bash (bridged through WSL2 on Windows).

## ⚙️ How it works

```mermaid
flowchart LR
    U([👤 You]) --> H["🧠 Host CLI<br/>+ SKILL.md"]
    H --> P["🗺️ orch_plan_preview<br/>validated plan + warnings"]
    C["📚 orch_catalog<br/>brief by default"] -. "only for custom picks" .-> P
    P -- "auto-fix warnings" --> P
    P --> R["⚡ orch_run × N<br/>parallel, hydrated from plan_id"]
    R --> S["📡 orch_status<br/>until: any_terminal"]
    S -. "failure: raw_error +<br/>exclude_harnesses" .-> P
    S --> I["✅ Verify real checks,<br/>then orch_integrate<br/>check → stage → apply"]
```

The full workflow is encoded in [`skills/orchestrate/SKILL.md`](skills/orchestrate/SKILL.md):

1. **Autonomous judgment** — the agent decides from the actual task and the live MCP capabilities whether to work solo or delegate, how to split the work, and which roles and workflows fit; no fixed count of subtasks, files, or advisors decides it. Hard invariants always hold: strict opt-in, no commits or stashes, no weakened sandboxes, and no critical role routed below its quality floor just to add a vendor. The host does not pre-read large files — workers read them directly.
2. **`orch_catalog` → `orch_plan_preview`** — the agent reads the live model pool (`orch_catalog`, brief by default: `pool: { cols, rows }`, narrowed with `roles` + `top`, or rich cards via `models` / `detail: "full"`), then calls `orch_plan_preview` and picks the routes itself (per-subtask `model` / `harness` / `effort`, plan-level `routes` per role, tournament `candidate_routes`); omitted routes fall back to deterministic pool ranking. The preview decomposes the request into subtasks and returns exact model, effort, `readonly`/`write` mode, worktree isolation, relative cost, sandbox guarantee, and warnings (stale cards, `max` effort cost, unsandboxed write, experimental driver, cross-vendor self-review, role-floor and operator-policy refusals). The retired `preset` argument is accepted and ignored (`LEGACY_PRESET_ARGUMENT_IGNORED`).
3. **Act on diagnostics** — the agent reads the preview's warnings and `alternatives` (self-review, missing/unauthenticated harnesses, unsandboxed writes, cost, role-floor diagnostics), re-previews only when a change improves the plan, treats `override` as an explicit exception, and reports what changed.
4. **Autonomous launch** — all independent subtasks start in one turn via parallel `orch_run({ plan_id, subtask_id, prompt, cwd, async: true, client_request_id })`; harness, model, effort, mode, and isolation are hydrated from the saved plan. No confirmation prompts — the agent pauses only if you explicitly asked for a plan, dry-run, or cost estimate first.
5. **Efficient waiting** — Prefer `agrmcp wait --job <id> [--job <id> ...]` when the host supports asynchronous shell notifications: launch async `orch_run` jobs and one background wait, then resume on its notification. Otherwise call `orch_status({ plan_id, wait_ms: 600000, until: "any_terminal" })`; the server calibrates the wait to the host timeout, sends `notifications/progress` when supported, and returns an opaque `cursor` in `next.args`; the MCP client supplies `_meta.progressToken` and receives the server's `notifications/progress` heartbeats. Follow `next.args` while `pending_count > 0 || unseen_count > 0`, that is, whenever `next` is returned (including when finished jobs were truncated). Event delivery wakes the call; close completions may be coalesced for about 1.5 seconds. Both approaches avoid polling loops; `orch_logs` and `orch_cancel` cover output and cancellation.
6. **Verbatim failures & smart rerouting** — a failed job returns its exact `raw_error`, `code`, `failure_scope`, `safe_to_reroute`, and `suggested_alternatives`; the agent reroutes just that node with `orch_run({ plan_id, subtask_id, reroute: true })` (bounded by `defaults.max_node_reroutes`, never for `TIMEOUT`) without asking — details below.
7. **Verification & integration** — the host agent reads results, runs your project's real checks (a worker's `patch_report.checks_passed` is only `self_reported`), lands worktree results with `orch_integrate` (`check` → `stage` → verify the staged tree → `apply`, never committing or stashing), removes worktrees only after integration succeeds, and reports the final routing table, including any failover chain.

**Strict opt-in and the multi-model Design Gate:** the skill and the MCP server instructions only enter orchestration when you explicitly ask for it. Before a major change to an external contract, a safety/sandbox boundary, a persistence schema, or failover/concurrency semantics, the agent can first consult readonly advisors from other vendors (it picks how many and which perspectives by the decision's stakes) with the full sequence `orch_plan_preview({ intent: "design_consult", host_vendor?, ... })` → launch the advisors with `orch_run` → wait with `orch_status({ plan_id, until: "all_terminal" })` → synthesize their answers and record the decision before writing code. Local, reversible fixes skip this step.

### 🔁 Verbatim errors & smart failover

When a job fails or times out, `orch_status` and `orch_run` return a structured `error` instead of a vague "failed":

| Field | Meaning |
|---|---|
| `code` | classified cause: `QUOTA_EXCEEDED`, `RATE_LIMITED`, `PROVIDER_OVERLOADED`, `AUTH_REQUIRED`, `MODEL_UNSUPPORTED`, `CONTENT_REFUSAL`, `CLI_NOT_FOUND`, `HARNESS_UNAVAILABLE`, `PROMPT_TOO_LARGE`, `TIMEOUT`, `NON_ZERO_EXIT`, `PARSE_ERROR`, `CAPABILITY_MISMATCH`, `DEPENDENCY_PENDING`, `ARTIFACT_COLLECTION_FAILED`, `INTEGRATION_CONFLICT`, `TARGET_DIRTY`, `REVIEW_EXHAUSTED`, … |
| `raw_error` / `stderr_tail` | the exact CLI/provider error, secret-redacted but never stripped from `orch_status`; `orch_status` clips `raw_error` to 1,500 bytes (use `orch_logs` for the full saved output) |
| `failure_scope` | `harness` (whole account or CLI: quota, auth, rate limit, overload), `model` (only that model), or `job` (this run only) |
| `safe_to_reroute` | `true` when a rerun cannot overwrite partial edits and no process may still be running: normally `true` for `readonly` and `worktree`, but a failed process-tree termination returns `false` even there; for `shared` writes, verified by comparing git tree status before and after the job |
| `suggested_alternatives` | ranked role-matched replacements on healthy harnesses (never for `TIMEOUT`); harness-scope errors exclude the failed harness, and sandbox rules and cross-vendor review stay intact |

**Session cooldowns:** a harness failing with `QUOTA_EXCEEDED`, `AUTH_REQUIRED`, or `CLI_NOT_FOUND` cools down for 10 min; `RATE_LIMITED` or `PROVIDER_OVERLOADED` for 2 min; a model failing with `MODEL_UNSUPPORTED` for 10 min; `CONTENT_REFUSAL` (a provider content classifier refused the prompt) starts no cooldown. During a cooldown, `orch_plan_preview` steers away from the degraded harness or model with a warning; the cooldown clears on the next success or with `refresh_health: true`. You can also exclude explicitly with `exclude_harnesses` and `exclude_models`:

```js
orch_plan_preview({ cwd, subtasks, exclude_harnesses: ["codex"] })  // after QUOTA_EXCEEDED on codex
```

The companion skill uses these fields to recover autonomously (node-level `reroute: true`, at most `defaults.max_node_reroutes` per node, default 4, then `REROUTE_LIMIT_EXCEEDED`; refused with `REROUTE_NOT_ALLOWED` after `TIMEOUT`; for `CONTENT_REFUSAL` at most 1, to a vendor that is neither the refusing vendor nor an author vendor, never the identical prompt on the same model, and never reactive sharding). It always checks for `safe_to_reroute: true` before rerouting, even in `readonly` and `worktree`, because a failed process-tree termination returns `safe_to_reroute: false` there too. With `safe_to_reroute: false` it stops that subtask and reports to the user: it never reroutes to another harness and never launches a second concurrent writer on the same checkout, because after an unconfirmed process-tree termination the old process may still be writing; the final report lists every failover chain with the original `raw_error`.

**Hard stop and timeout:** stop all work and tell the user when `DELEGATION_UNAVAILABLE` is returned, a plan reports `launchable: false` with `blocked_reason: "DELEGATION_UNAVAILABLE"` or `delegation_status: "exhausted"`, or `delegation_state` is `exhausted`; do not run blocked subtasks yourself or switch delegators. A plan-local `launchable: false` with `blocked_reason: "CAPABILITY_MISMATCH"` (and `delegation_status: "available"`) is not a hard stop: fix `requires`, the `override` or the staging and preview again. For `TIMEOUT`, check the termination warnings first: if process termination failed (`safe_to_reroute: false`, no `error.resume`), do not blindly resume into a poisoned checkout; otherwise send `orch_run(error.resume.args)` as given (it includes `plan_id` and `subtask_id` for `require_plan_id = true` deployments) on the same model, and branch on `error.timeout_kind`: `soft` allows a larger `timeout_sec`, `idle` (the CLI stalled) means check `error.stderr_tail`, auth, and quota and resume without raising `timeout_sec`, `hard` (the cap was reached) means split the work on that model, and `loop` (stuck-loop detection stopped a repeating job) means resume on the same model with a narrower prompt that names the loop. Inter-model payloads must be in English; reply to the user in their language.

Job timeouts default to 900 seconds, or 1800 seconds at `high`, `xhigh`, and `max` effort; omit `timeout_sec` and let the server choose. **Activity-aware anti-timeout:** with `auto_extend_timeout = true` (default), a streaming job that produced output, stderr, or CPU activity within the last `activity_window_sec = 180` seconds gets its soft deadline moved by `timeout_extension_sec = 600` seconds, repeatedly, up to the 3600-second `max_timeout_sec` cap (a `write` job at most `max_extensions = 2` times, and only while it keeps changing files in its `scope`); a streaming job with no activity for `idle_timeout_sec = 900` seconds is stopped early as idle (`0` disables idle detection); and `strict_timeout: true` turns extension off for a hard wall-clock limit.

### 🛰️ Execution envelopes & `requires`

A `readonly` worker does not see the same machine on every harness. Each driver declares what a readonly run can read and execute; only what a launch flag enforces is claimed, everything else is `unknown` and is never routed to by a declared requirement.

| Harness (readonly) | `read_scope` | `shell` |
|---|---|---|
| `claude`, `antigravity` | `cwd_only` | `none` |
| `codex`, `dsh` | `host_readable` (includes host secrets) | `readonly_sandboxed` |
| `freehand` (Linux `bwrap`/Landlock, macOS Seatbelt or WSL2 on Windows, self-test passed; otherwise readonly fails closed with `SANDBOX_UNAVAILABLE`) | `host_readable` (includes host secrets) | `readonly_sandboxed` |
| other drivers, wrappers (`custom`, or any binary other than the stock name, e.g. a path override) | `unknown` (`fx`: `unsupported`) | `none` / `unknown` |

Brief `orch_catalog` rows carry a compact `readonly_envelope`, `detail: "full"` carries `execution_envelopes` per mode, and `orch_plan_preview` rows carry `execution_envelope` and `requires`. Declare what the task needs, for example `requires: { shell: "readonly", external_read_paths: ["/var/log"] }` (readonly only; paths must be absolute and inside `ORCH_ALLOWED_ROOTS`); omitting `requires` keeps routing unchanged.

**Microsoft Freehand envelopes:** `readonly` runs inside a Linux `bwrap` OS sandbox, falling back automatically (zero extra dependencies) to Landlock ABI ≥ 3 + `seccomp-bpf` with a complement read allowlist (kernel ≥ 6.2, `x86_64`/`arm64`) when `bwrap` or unprivileged user namespaces are unavailable, or inside the native macOS `/usr/bin/sandbox-exec` (Apple Seatbelt SBPL, zero external dependencies, upgraded only after a negative-control self-test), or inside WSL2 on Windows (see the end of this paragraph); the `bwrap` layout (read-only root `/`, fresh `/tmp`, masked real Freehand home (`~/.freehand` / `$FREEHAND_HOME` plus symlinked auth/config targets), masked orchestrator config directory, masked orchestrator state (`ORCH_STATE_DIR`) and sibling run directories (only this job's private `fh-home` is exposed, at an isolated sandbox path), masked host `TMPDIR` outside `/tmp`, a synthetic empty `HOME` so `bash -lc` cannot reload host `~/.profile` / `~/.bashrc` secrets, and user/PID/IPC/UTS namespaces with all capabilities dropped; host network and read-only host mounts stay available, so it is `host_readable` + `readonly_sandboxed` only after the self-test), `write` is `unsandboxed` (a job-private `FREEHAND_HOME`, a synthetic empty `HOME`, and a read-only `0400` generated `config.json`; prefer `isolation: "worktree"`); the ecosystem envelope keeps `instructions` and `skills` `native`, `native_subagents` is `always_off`, and `mcp_isolation` is `enforced` in `readonly` and `selective_allowlist` in `write` (each allowed server runs with `persistent: false` per job; in `write` this is config-level defense-in-depth, not kernel-enforced against an unrestricted shell). Native `freehand-ai 0.1.3` requires POSIX bash, so on Windows `agent-router-mcp` bridges through WSL2 (`wsl.exe`) when WSL2, Freehand and a Linux `bwrap`/Landlock sandbox are installed in the distribution (ext4 job home, stdin-staged credentials, in-WSL process-group teardown); otherwise `doctor` and `HARNESS_UNAVAILABLE` report actionable WSL2 diagnostics. A wrapper binary or any `extra_args` downgrade both envelopes to `unknown` / `unverified`.

| Situation | Result |
|---|---|
| a pinned harness or every ready harness cannot satisfy `requires` | the preview row is `launchable: false` with a plan-local `blocked_reason: "CAPABILITY_MISMATCH"`; `delegation_status` stays `available`, so this is not a HARD STOP |
| `orch_run` with an unsatisfiable `requires` | `CAPABILITY_MISMATCH` (`retryable: false`, `safe_to_reroute: true`, capability-filtered `suggested_alternatives`) before any slot, worktree, or process: zero spawns, no cooldown |
| a `cwd_only` model must see host data | stage copies inside `cwd`, or pass excerpts through `inputs` from a `codex`/`dsh` node |
| a prompt names `/var/log/...` or `journalctl` on a `cwd_only`/no-shell row | warning-only hint, never a block |
| a worker was refused a tool call | `result.access_denials` (typed groups, redacted samples) and `result.remediation`; a `fail` verdict next to denials adds `verdict_may_reflect_access_block` and never changes the status or starts a cooldown |

### ⚡ Parallelism, sharding & native subagents

- **Global limits (per-session concurrency):** `max_concurrency = 8` running jobs per session, where `concurrency_scope` chooses what a session is: `repo` (default; one repository, worktrees fold into their main repo), `context` (one `context_id`), or `global` (the whole host). `host_max_concurrency = 24` is the ceiling across all sessions (effective cap `max(host_max_concurrency, max_concurrency)`), and `max_queue_size = 32` queued jobs by default; `QUEUE_FULL` carries `details.scope` (`session` or `host`); `orch_max_depth` stays `1`.
- **CLI limit discovery:** `src/config/cli-limits.ts` reads the real concurrency and depth settings from your local CLI configs on Linux, macOS, and Windows: Codex `config.toml`, Claude `settings.json` plus managed settings, OpenCode `opencode.json`/`opencode.jsonc`, DSH profiles and `cordis.patch.yml`, and Gemini/Pi `settings.json`. Only when a CLI states no limit does the harness fall back to `default_harness_concurrency = 5`; `harnesses.<id>.max_concurrency` overrides both. The effective per-harness cap is `min(max_concurrency, override ?? CLI limit ?? default_harness_concurrency)`.
- **Same-model sharding:** split one subtask with `subtasks[].shards`, or plan several subtasks on one model, up to that harness's `effective_cap`. `shards: 1` is the same as omitting `shards` (pass an explicit `isolation: "worktree"` for an isolated single write job); `shards: 2..8` expands into `<id>#1..<id>#N` and forces `isolation: "worktree"` for writes. `readonly` shards share the working tree. Scheduling is non-blocking per harness, so a saturated harness never holds back an idle one.
- **Controlled native subagents:** `native_subagents` (`"cli_limit"` or `"off"`, default `"cli_limit"`) and `native_subagent_depth` (0–3, default `2`) can only lower a CLI's own subagent limits for one invocation. The clamp is actively enforced by `claude`, `codex`, `opencode`, and `dsh` (`pi` already disables extensions via `--no-extensions`, and `freehand` has no native subagents: `always_off`); other CLIs (for example `gemini` and the experimental drivers) have no per-run enforcement flag and report `unknown` with a warning. User CLI config files are never modified, and global `inherit_mcp` is never enabled.
- **Where to see it:** `orch_catalog` (per harness), `orch_plan_preview` (`plan.concurrency`), and `agrmcp doctor` (`--json` and the table).

### ♻️ Progress-preserving retries

- **Streaming Claude output:** `claude` runs with `--output-format stream-json --verbose` (still with `--no-session-persistence`), so partial progress is visible in real time; `tool_result` bodies are stripped from `stdout.log`.
- **Checkpoint:** an interrupted, timed-out, or failed job writes a redacted `0600` `checkpoint.json` with the partial assistant output, a compact tool-activity trail, and the changed files plus a bounded diff excerpt (from the job's worktree, or scoped to a shared write). Read it with `orch_logs({ job_id, part: "checkpoint" })`.
- **Resume:** `TIMEOUT` errors include `has_partial_progress` and, when the process tree ended cleanly, a ready `error.resume` call (use `error.resume.args` as given; check the termination warnings first). Continuing through `continue_from_job_id` (or automatically, when you re-run a timed-out `plan_id` + `subtask_id`; pass `fresh: true` to opt out) prepends a bounded handoff of up to 16 KB titled "Progress before stop" and reuses a clean worktree, so the retry picks up where the worker stopped.

### 🕸️ Plan DAG, contracts & workflows

A plan is more than a flat list: subtasks can depend on each other, declare what they may touch, and return results a machine can check.

- **Plan DAG:** `depends_on`, `scope` (repo-relative paths or globs), and `acceptance` (observable done conditions) on any subtask. The planner derives execution **waves**; `orch_run({ plan_id, launch: "ready" })` starts every node whose prerequisites are complete (and reports `launched` / `skipped`), and starting a node early fails with retryable `DEPENDENCY_PENDING`. The preview warns with `scope_overlap` when parallel writers in one wave declare overlapping scopes, and a finished writer reports `scope_violations` for changed files outside its `scope`.
- **5 output contracts:** `output` is `findings`, `verdict`, `patch_report`, `plan`, or `judge`. A worker ends with one fenced `orch_result` JSON block that the server redacts and validates (`result.contract` is `valid`, `invalid`, or `missing`; the parsed object is `result.structured`); an invalid contract never fails the job and returns a ready `contract_repair` call. Codex receives the schema natively through `--output-schema`. `patch_report.verification_source` is **always** `self_reported`: a worker's "tests passed" is a claim, never verification.
- **Artifact inputs:** `inputs: [{ from, part }]` (`structured`, `summary`, or `diff`) hands an upstream result to a later node inside `<upstream_artifacts untrusted="true">`, and `cwd_from` runs a `readonly` reviewer inside an author's finished worktree. This is how a fresh cross-vendor review sees the work without the author's prose, unlike `continue_from_job_id`, which is not meant for independent reviews.
- **Persistent plan ledger & watchdog:** every plan is saved to disk. `orch_status({ plan_id })` computes `plan_progress` (`waves`, `ready`, `blocked`, `failed_blocking`, `unintegrated`, `unverified`, `stalled_jobs`) and ready-made `next_actions` on read, so a restarted server or a new session continues from the real state. Opt-in `auto_advance: true` (at most 16 subtasks after expansion, a stored `prompt` on every node) launches the next wave itself, passes a `verdict` node only on `approve`, caps reroutes, and **never crosses `orch_integrate`**; `orch_cancel({ plan_id })` pauses it.
- **Plan budgets & circuit breaker:** `orch_plan_preview({ budget: { max_jobs?, max_wall_clock_sec?, max_output_tokens?, max_cost_usd?, wind_down_ratio? }, kill_after_consecutive_failures? })` stores per-plan limits on the ledger; they can only tighten the operator's `defaults.max_jobs_per_plan`, `max_wall_clock_sec_per_plan`, `max_cost_usd_per_plan`, `plan_wind_down_ratio`, and `max_consecutive_plan_failures` (all off by default; wider is `SANDBOX_POLICY_VIOLATION`; `budget.wind_down_ratio` is always tighten-only against `plan_wind_down_ratio`, even with no cap active). `plan_progress.budget` reports `state` (`ok` / `wind_down` / `exhausted`), `cost_coverage` (`complete` / `partial` / `none`, since USD cost is only what the CLIs report), and `token_coverage` (the same for output tokens). At the wind-down ratio (default 0.9) `launch: "ready"` and `auto_advance` skip new unstarted nodes (`budget_wind_down`) while repairs and continuations finish; at 100% the plan refuses new work with `BUDGET_EXHAUSTED`, and N consecutive job failures (throttling and cancellations excluded) halt it with `PLAN_HALTED` (`plan_progress.halted`). Both are non-retryable, pause `auto_advance`, ask the user, and still allow `orch_integrate` and `orch_cancel`.
- **Review modes, tiers & complexity:** `workflow.review_mode` runs `spec_review` and `code_review` one after the other (`sequential`), side by side on the same artifact (`parallel`), or as one combined reviewer (`unified`); `workflow.tier` picks the default mode (`fast` → `unified`, `standard` → `parallel`, `high_stakes` → `sequential`), and the server raises the tier to a minimum for critical paths such as `src/mcp/**`, `src/types.ts`, `src/config/schema.ts`, and `src/runtime/runner.ts`. An explicit `workflow.tier` below that server-computed minimum is rejected with `INVALID_INPUT`. `subtasks[].complexity` (`fast`, `standard`, `deep`) lowers or raises effort and, when `effort_tiers` is configured, may change both model and effort; it never applies to judging roles. Each artifact lineage gets `defaults.max_review_rounds = 3` base review rounds plus at most one earned cross-vendor confirmation round (absolute ceiling 4), with `no_op_repair` and `stalled` early stops; once exhausted the server returns `REVIEW_EXHAUSTED` and refuses integration instead of approving. Round ≥ 2 delta reviews receive a scoped inter-round `<delta_review_packet>` with fail-closed attested closure and automatic `effort: "medium"` right-sizing (`subtasks[].delta_review`) on the same deep model unless pinned. For wide review scopes the preview adds `suggested_slicing` (up to 3 disjoint slices plus an `<id>.invariants` node) before anything runs.

| Workflow `kind` | Expands into |
|---|---|
| `design_consult` | `architecture` + `second_opinion` advisors (`output: "plan"`) with cross-vendor checks |
| `ultraplan` | 2–3 parallel `readonly` explorers (`explorer_roles` picks their roles) → a `second_opinion` critic synthesis |
| `two_stage_review` | `author` (worktree) → `spec_review` (requirements, no scope creep) → `code_review` (quality, defects, regressions), plus `ui_review` with `visual_review` (default for UI authors) |
| `spec_driven` | specification → critique → implementation (worktree) → `spec_review` → `code_review` |
| `tournament` | Best-of-N: `candidates: 2..4` write attempts plus a blind `judge` |
| `research_review` | `readonly` `research` → independent `verify` (`second_opinion` verdict); nothing writes |

Pass `workflow: { kind, subject?, scope?, acceptance?, ... }` to `orch_plan_preview`; extra `subtasks` may depend on the generated nodes. **Best-of-N tournaments** (`candidates: 2..4`, `diversity: "vendor"` by default, optional `judge_permutations: 2`) are for high-uncertainty work, because cost scales by `N×`. The blind judge sees only anonymized `A`/`B`/`C`/`D` patches plus objective check signals, never harness or model names, and may answer `winner: "none"`; `orch_status` returns the `judge_label_map` so you can map labels back to jobs. Optional `angles` (one per candidate, at most 300 characters each) give every candidate a different starting approach to avoid clone convergence; they reach only the candidate prompts, never the judge (raw angle text is also scrubbed from its evidence, though a judge may still infer an approach from code structure). During plan wind-down an unstarted blind judge is skipped (`budget_wind_down`) until the user decides.

**Multi-deliverable plans:** N peer deliverables of one kind (3 monitors, 3 website templates, N modules) are one workflow, never N subtasks dealt one per model. `workflow.deliverables: [{ id, title, prompt?, scope?, acceptance? }]` (2..6, no per-deliverable `override` or `model`) runs with `layout: "per_deliverable"` (default: namespaced `<id>.<stage>` pipelines, the same model per role for every deliverable, a cross-vendor review for each) or `"unified"` (one pipeline over all of them), and `coherence` (default on for `per_deliverable`) appends a readonly `coherence` verdict that receives every deliverable output and final verdict. `shards` stay for disjoint slices of one artifact. The preview warns `peer_route_skew` when overrides send same-role peers to different models and `peer_single_pass` when 3+ peers each run once with no review of their own.

### 🏭 Worktree integration (`orch_integrate`)

A finished `write` job in a worktree is captured as one `result_commit` (binary and untracked files included) with an `artifact_digest`. `orch_integrate` then lands it in four explicit steps and never runs project code, commits, or stashes:

```js
orch_integrate({ action: "check",   plan_id })                        // read-only: check.ok, check.candidates[], conflicts, dirty target paths
orch_integrate({ action: "stage",   plan_id })                        // compose candidates in a disposable tree -> integration_id, stage.ok, stage.path
// confirm stage.ok, then verify the staged tree (stage.path): run the project's real checks there, or in a sandboxed `testing` job
orch_integrate({ action: "record_verification", integration_id, status: "passed", check_id: "npm-test" })  // bind the result to this exact tree
orch_integrate({ action: "apply",   integration_id, cleanup: true })  // lands UNCOMMITTED changes, only on clean target paths
orch_integrate({ action: "discard", job_ids: ["<loser>"] })           // drop worktrees you will not land (tournament losers)
```

`apply` fails with `TARGET_DIRTY` when your checkout has local changes at the touched paths, `INTEGRATION_CONFLICT` names conflicting candidates, and `defaults.allow_integrate_apply = false` makes `apply` fail with `SANDBOX_POLICY_VIOLATION` while `check`, `stage`, and `discard` keep working. `record_verification` (on an `integration_id`, or on candidate `job_ids` before a tournament is judged) stores a check result bound to the exact `candidate_sha` and `artifact_digest`; the server derives its source (`host`, or `delegated_sandbox` through a `source_job_id` that ran in that tree) and never accepts `self_reported`, and with opt-in `defaults.require_verified_apply = true` `apply` fails with `VERIFICATION_REQUIRED` until a matching passing record exists. With opt-in `defaults.dirty_worktree_snapshot = true`, a worktree job in a dirty checkout starts from a snapshot of the working state instead of `HEAD`; `orch_integrate` re-snapshots under the repo lock, compares dirty paths by content, and keeps an undo ref `refs/orch/undo/<id>`. Opt-in `defaults.worktree_seed` (default `[]`) seeds the listed gitignored dependency directories into new worktrees. The skill requires verification before completion: checks run by the host or a sandboxed job count, a worker's own `checks_passed` does not, and a failed check allows at most 1–2 bounded repair iterations that stop as soon as the artifact digest is unchanged with the same error.

### 🌀 Stuck-loop detection & partial-progress failover

- **Semantic stuck signals:** `defaults.stuck_detection` is `"warn"` (default), `"terminate"`, or `"off"`. The detector flags repeated action/outcome pairs, repeated errors, A/B alternation, and monologues without progress. `warn` attaches a `stall_signal` (visible in `orch_status`, `agrmcp runs`, and the Settings UI); `terminate` ends a high-confidence loop as `TIMEOUT` with `error.timeout_kind: "loop"`, keeps the checkpoint, and returns a ready `error.resume`: the agent resumes on the **same** model with a narrower prompt and never fails over.
- **Partial-progress failover:** when a retryable mid-flight failure (`PROVIDER_OVERLOADED`, `RATE_LIMITED`, `QUOTA_EXCEEDED`) arrives after real work, `error.has_partial_progress` is `true` and `error.details.partial_checkpoint_job_id` names the job; the reroute passes it as `continue_from_job_id`, so the replacement harness resumes from the saved work instead of starting over. Failover onto a replacement plan requires the same task-scoped `context_id` on the original and replacement plans (otherwise the continuation scope check fails); if the failed job had no `context_id`, hand the work over manually from `orch_logs({ job_id, part: "checkpoint" })`.

### 📣 Visible progress & live activity

- **Pre-step narration:** `skills/orchestrate/SKILL.md` §4a ("Visible progress narration") and the MCP server `Progress:` instruction require one short message in the user's language in the visible chat channel, never only inside thinking/reasoning, BEFORE every `orch_run` launch or wave and before every `orch_status` hold or background `agrmcp wait`, then a report on each wake-up: what finished, any reroute or stall, and what starts next. Updates never ask for approval, skip duplicates, and cover wave starts (including `auto_advance` waves), failovers and repairs, and `orch_integrate` stages.
- **Live worker activity:** each running job in `orch_status` carries its own `activity` (each field only when known: `phase`, `turns`, `tool_calls`, `last_tool`, `last_output_ms_ago`) next to a flat per-job `last_output_ms_ago`. `progress_summary` is separate: one optional top-level string of the whole response, added only when every job fits and dropped first under tight byte budgets. With a `_meta.progressToken`, the first `notifications/progress` frame arrives within 1 second on a long hold; heartbeats name up to three running jobs (the rest as `+N more running`, then `M queued`) within a 512-byte cap and at most 180 bytes per job. Every job always shows `harness/model running <elapsed>` and its output age (`output … ago` or `no output yet`); the other fields appear only when they apply: `[subtask_id]` when the job has one and space permits in its segment, the phase when it is not `executing`, turn and tool-call counts when non-zero, a sanitized `last_tool` (with `[started]`, `[error]` or `[unknown]` unless it succeeded) when a streaming adapter observed tool steps, and `stall:<pattern>` when a `stall_signal` is active. The required fields are budgeted first, so an oversized model, tool name or target is clipped instead of pushing them out.

## 🎛️ Visual Settings UI

Run `agrmcp settings [--no-open] [--port N]` to open the local Technical Ledger workbench. It runs on Node `http` and bundles all assets for offline use.

| Tab | What you manage |
|---|---|
| 🤖 **Models** | Search with `/` or `Ctrl+K`; filter by harness/tier; edit model details (including `vendor_family`, with the inferred vendor shown as a hint); reset one field or the full model; add custom models; **Discover models** to review and import models your CLIs report |
| 🔌 **Harnesses** | Operational tables with live harness health and delegation readiness; inspect install, version, auth, contract, and sandbox guarantees; add custom harnesses; edit `extra_args` one argument per row, 3-state `inherit_mcp`, `max_concurrency`, and `model_discovery`; fields the driver does not read are hidden or flagged |
| 🛡️ **Limits & Security** | Grouped `[defaults]` editor with validation and per-field reset; routing policy (`enforce_role_floors`, `max_effort`, `max_cost_tier`, `allowed_models`, `allowed_vendors`, `max_node_reroutes`), plan budgets, role personas, and the v0.4.0 CLI-only defaults (`max_review_rounds`, `dirty_worktree_snapshot`, `worktree_seed`, `require_verified_apply`) are configured via `agrmcp config set` or `models.toml`, not in the editor |
| 📈 **Runs & Plans** | Read-only dashboard: **Plans** (plan DAG by waves with progress and unintegrated work), **Runs** (timeline of recent jobs with a log and diff drawer), and **Analytics & Worktrees** (cost and token analytics by harness, model, and role; job worktrees and whether `agrmcp worktrees clean` may remove them); nothing is fetched until the tab is opened |

Dropdowns are custom themed controls, the `[defaults]` editor keeps a persistent Save bar with live status, pages show save-rule cues (switches save immediately; entries save from their editor), and the UI ships its own favicon. The interface is in English by default; the persistent **EN / RU** switcher in the sidebar turns on Russian and remembers your choice. A strict offline nonce Content Security Policy (CSP) authorizes only scripts and styles carrying the per-response nonce and blocks remote assets. Keyboard shortcuts: `/` or `Ctrl+K` focuses model search; `Alt+1`–`Alt+4` switches tabs; `Ctrl+S` saves the open editor; `Esc` closes a drawer or mobile navigation.

Configuration uses a **two-layer sparse override model**:

1. **Built-in catalog** — [`defaults/catalog.toml`](defaults/catalog.toml), updated with the package and never edited by hand.
2. **User overrides** — `~/.config/orchestrator-mcp/models.toml` (or `$XDG_CONFIG_HOME/orchestrator-mcp/models.toml`), written with mode `0600` and storing **only deltas** from defaults. When a built-in default later updates, the UI highlights **"default updated"** next to your override.

All writes use file locks and revision checks (returning `409 Conflict` instead of clobbering concurrent edits). A corrupted user file never breaks the MCP server: if one harness, model, role, or alias override is malformed or conflicts with the rest, only that entity is **quarantined** (listed in `quarantined` and `config_warnings` with a redacted reason, and shown as a banner in the UI) while every other override still applies and stays editable; only a file that cannot be parsed at all (TOML syntax, an unknown top-level section) or an invalid `[defaults]` value falls back to the last valid config or the built-in catalog with a warning. Full reset always saves a timestamped backup `models.toml.bak.<timestamp>`.

**Fail-closed cold start (`cold_start_fallback`):** if `models.toml` is broken when the MCP server starts, and there is no earlier valid config in memory, the server reports `cold_start_fallback: true` and refuses to run jobs with `CONFIG_INVALID` instead of running with weakened defaults; repair the file (`agrmcp config show --json` shows `config_warnings`) or reset it, and runs resume. Each quarantined item has its own **Reset** button in the UI banner (`agrmcp config reset <target>` in the shell). **Lock scope:** the lock file protects concurrent `agrmcp` writers (CLI and Settings UI); a manual edit in your editor takes no lock and is caught by the revision check made just before the atomic rename, which then returns `409 Conflict`. **Windows:** `0600` is a POSIX permission; on Windows keep the config and state directories inside your private user profile (for example under `%USERPROFILE%` or `%LOCALAPPDATA%`), not in a shared folder, because NTFS does not enforce `0600`.

### Custom harnesses and models

Add local wrapper binaries or extra profiles on top of any of the 18 drivers via **Harnesses → + Add harness** and **Models → + Add model** in `agrmcp settings` (or directly in `~/.config/orchestrator-mcp/models.toml` with `custom = true` on wrapper or custom-path harnesses and on new model cards; a stock-binary multi-provider harness omits it, see below), or tweak individual settings from the terminal:

```bash
# cap the effort the router may pick or accept (operator routing policy)
agrmcp config set defaults.max_effort xhigh

# disable a model you do not have; the pool falls back across the catalog
agrmcp config set models.pi-grok-4.7.enabled false

# IDs with dots, slashes, or colons: quote the ID segment, or use --section/--id/--field
agrmcp config get 'models."pi-grok-4.7".tier'
agrmcp config set --section models --id pi-grok-4.7 --field enabled true

# a short alias for a model ID, and a single-field harness reset
agrmcp config set aliases.fast claude-haiku-5-5
agrmcp config reset harnesses.codex.max_concurrency
```

- **IDs:** new harness, model, and alias IDs start with a letter or digit and may contain letters, digits, `.`, `_`, `-`, `/`, `:`, and `@` (at most 128 characters; no `..`, `//`, or trailing `/`). Setting an unknown ID to a whole JSON object creates a new custom entity.
- **Aliases:** `agrmcp config set aliases.<alias> <model-id>` and `agrmcp config reset aliases.<alias>`; a real model ID always wins over an alias of the same name (a shadowed alias gets a warning).
- **`inherit_mcp` has 3 states on a harness:** unset (follow `defaults.inherit_mcp`), `true`, or `false`. Built-in harnesses no longer pin `false`, so changing `defaults.inherit_mcp` reaches them. To clear an inherited optional field, use `_unset`, for example `agrmcp config set harnesses.<id>._unset '["inherit_mcp"]'`.
- **`model_discovery`** on a harness: `native` (the CLI lists its own models), `wrapper` (a wrapper script may be asked to list them), or `manual` (never probed). Default: `native` for built-in binaries, `manual` for custom wrappers and path-based binaries.
- **Driver-aware checks:** `agrmcp doctor` warns about fields a driver never reads (for example `profile` outside `codex`/`dsh`) and about OpenCode models without a provider (`cli_provider` or a `provider/model` `cli_model`). Vendor inference for cross-vendor review understands aggregator CLIs (including Pi's `default_upstream_provider`), and the planner prefers curated or reviewed cards over auto-generated ones when both fit equally well.
- **Typed endpoint fields & stock-binary multi-provider harnesses:** drivers with `usesApiEndpoint` (today `freehand`) read `api_base` (`https`, or `http` on loopback only), `api_key_env` (only the **name** of the variable holding the key; the key never goes into the config), and `auth_mode` (`auto`, `chatgpt`, `api_key`, `google`, `none`) next to `default_upstream_provider` (`openai-responses`, `openai-chat`, `anthropic`, `copilot`); other drivers reject these fields. One stock `freehand` binary can serve several providers without a wrapper script: see [`docs/examples/freehand-multi-provider.toml`](docs/examples/freehand-multi-provider.toml). Such stock-binary multi-provider harnesses omit `custom = true`, so they keep their verified envelopes; wrapper or custom-path binaries and new model cards use `custom = true`.

### Automatic model discovery

```bash
agrmcp models discover                      # preview: every enabled harness, CLIs + local files; nothing is written
agrmcp models discover --offline            # local config/cache files only; no CLI is started
agrmcp models discover --harness opencode --json
agrmcp models discover --apply --select <key>[,<key>...] --revision <rev>
agrmcp models discover --apply --all-new --revision <rev>   # every new model, at most 50 per call
```

- **Offline layer:** reads each CLI's own local config and cache files (allowlisted model fields only, never credential files); no subprocess and no network. `agrmcp doctor` runs it within a 45 ms budget and prints `Discovery hint: N unconfigured models detected locally` (`discovery_hints` in `--json`). `freehand` is discovered strictly offline in every mode: only `$FREEHAND_HOME/config.json` and `models.json` are read, never `auth.json`, and `freehand models` is never run.
- **On-demand layer:** runs fixed listing commands that start no LLM session and spend no tokens (for example `opencode models`, `pi --no-extensions --no-mcp --no-approve --offline --list-models`, `gemini models list` only when `gemini --help` advertises it), with an allowlisted environment, 5 s per probe, 15 s overall, at most 2 probes at once, bounded output, process-tree cleanup, and redaction of secrets and URL credentials. `extra_args` are never appended.
- **Review:** candidates are `new` (imported as a new card), `disabled_in_catalog` (selecting it re-enables the one existing disabled card), `ambiguous` (several disabled cards match; nothing is changed), or `already_configured`, actionable ones first. `--all-new` imports only `new` models; use `--select` (not combinable with `--all-new`) to re-enable a disabled card. Imported cards are marked `source = "discovered"` with `metadata_quality = "template"` (copied from a matching built-in card) or `"baseline"` (generic card to review). `--revision` makes `--apply` fail if the config changed since the preview. `--all` also lists models from providers a CLI reports as not connected.

In **Settings UI**, **Discover models** (Models header, and each saved harness drawer) opens a review drawer with an On-demand / Offline mode switch, a harness picker, per-harness diagnostics, search and status/provider filters, and checkboxes for up to 50 models, imported in one atomic batch.

## 🧠 Default catalog

Built-in model cards are verified as of `2026-11-25` (`checked_at`). After `stale_after_days = 90`, plan previews flag aging cards automatically.

### 45 models across 12 labs & 18 harnesses

| Lab / Platform | Harnesses | Models |
|---|---|---|
| Anthropic | <img src="assets/c-claude.svg" height="20" align="absmiddle" alt="Claude Code"> | `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-2`, `claude-haiku-5-5` |
| OpenAI | <img src="assets/c-codex.svg" height="20" align="absmiddle" alt="Codex CLI"> Microsoft Freehand | `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna`, `freehand-gpt-6.2-sol`, `freehand-gpt-6.1-terra` |
| Google Gemini | <img src="assets/c-antigravity.svg" height="20" align="absmiddle" alt="Antigravity"> <img src="assets/c-gemini.svg" height="20" align="absmiddle" alt="Gemini"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `agy-gemini-4-neon`, `agy-gemini-4-argon`, `agy-gemini-3.8-flash`, `gemini-cli-4-argon`, `gemini-cli-3.8-flash`, `pi-gemini-4-argon` |
| DeepSeek | <img src="assets/c-dsh.svg" height="20" align="absmiddle" alt="DSH"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `deepseek-flash` (V4.1 Flash 1017), `deepseek-v4-pro`, `pi-deepseek-v4.1-flash`, `pi-deepseek-v4-pro` |
| Zhipu GLM | <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `pi-glm-5.3`, `pi-glm-5.3-flash`, `pi-glm-5.3-highspeed` |
| Moonshot Kimi | <img src="assets/c-kimi.svg" height="20" align="absmiddle" alt="Kimi CLI"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `kimi-cli-k3.1-pro`, `pi-kimi-k3.1-pro`, `pi-kimi-k2.7-code`, `pi-kimi-k3` |
| Alibaba Qwen | <img src="assets/c-qwen.svg" height="20" align="absmiddle" alt="Qwen Code"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `qwen-cli-3.8-max`, `pi-qwen4-max`, `pi-qwen3.8-max`, `pi-qwen3.8-flash` |
| MiniMax | <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `pi-minimax-m3.1-flash`, `pi-minimax-m3` |
| Xiaomi MiMo | <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `pi-mimo-v2.6-pro`, `pi-mimo-v2.6-flash` |
| xAI Grok | <img src="assets/c-grok.svg" height="20" align="absmiddle" alt="Grok Build"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `grok-build-4.7`, `pi-grok-4.7` |
| Meta / Mistral | <img src="assets/c-muse.svg" height="20" align="absmiddle" alt="Muse Code"> <img src="assets/c-vibe.svg" height="20" align="absmiddle" alt="Mistral Vibe"> | `muse-spark-1.3`, `vibe-devstral` |
| Multi-provider CLIs | <img src="assets/c-opencode.svg" height="20" align="absmiddle" alt="OpenCode"> <img src="assets/c-cursor.svg" height="20" align="absmiddle" alt="Cursor CLI"> <img src="assets/c-kiro.svg" height="20" align="absmiddle" alt="Kiro CLI"> <img src="assets/c-fx.svg" height="20" align="absmiddle" alt="Vercel fx"> <img src="assets/c-copilot.svg" height="20" align="absmiddle" alt="Copilot CLI"> <img src="assets/c-droid.svg" height="20" align="absmiddle" alt="Droid"> | `opencode-default`, `cursor-auto`, `kiro-default`, `fx-default`, `copilot-default`, `droid-default` |

24 short aliases (such as `gpt-sol`, `claude-fable`, `agy-neon`, `grok-build`, `muse-spark`, `kimi-k3.1-pro`) map cleanly to full catalog IDs. Every card documents both strengths and **honest weaknesses**.

### Why these defaults — anti-hype principles

- **`max` effort trap:** `max` routinely burns multiples more tokens with minimal gain over `high`/`xhigh` (e.g., Opus 5.5 at ~173K output tokens/task, Sonnet 5.5 at ~$10/task). **Automatic pool picks never choose `max` by default** (cards mark it `avoid`) — you can still pick it explicitly and see the warning in preview.
- **Harness matters as much as weights:** models are rated inside the CLI harness that runs them. Grok 4.7 scores 37.6% on Terminal-Bench 4 in native Grok Build (`grok-build-4.7`) vs 24–29% in neutral harnesses (`pi-grok-4.7`), whose card rates it only for fast `low`-effort readonly recon.
- **Real terminal evals over saturated leaderboards:** calibrated on independent agentic suites (Vals & Snorkel Terminal-Bench, SWE-Atlas, FrontierSWE) — showing DeepSeek V4.1 Flash beating older V4 Pro, and GPT-6.2 Sol matching Astra's terminal reliability at ~¼ the cost.
- **Known blind spots are baked in:** Sol loses accuracy on codebase Q&A (−14 pts on SWE-Atlas-QnA) so it is kept off `codebase_qa`/`research`; Fable 5.2 misses nitpicks on code review so it stays off `review`; Gemini 4 Argon's lowest hallucination rate (4.3%) puts it on research and visual review.
- **Cross-vendor review:** code written by Claude is reviewed by Codex and vice versa — explicit `vendor_family` + dynamic inference catches same-vendor self-review even across different harnesses (e.g., `antigravity` + `gemini` + `pi-gemini` are all `google`).

### 25 canonical roles

Source of truth: [`src/roles/registry.ts`](src/roles/registry.ts). Each role defines a default mode (`readonly` or `write`) that can still be overridden per subtask in the plan.

| Default mode | Roles |
|---|---|
| 🔎 `readonly` (15) | `architecture`, `research`, `codebase_qa`, `repo_recon`, `ui_review`, `root_cause`, `review`, `second_opinion`, `spec_review`, `judge`, `security`, `test_strategy`, `performance`, `data_sql`, `long_context` |
| ✏️ `write` (10) | `implementation`, `frontend`, `ui`, `ui_design`, `deep_refactor`, `debugging`, `testing`, `devops`, `writing`, `quick` |

`spec_review` (requirements compliance with no unrequested scope creep) and `judge` (blind comparison of anonymized candidate patches) are the two newest roles; they power the two-stage review and tournament workflows.

### Live model pool & routing policy

There are no presets: the host orchestrator reads the live pool and picks routes, and the server admits or refuses each one.

| Surface | What it does |
|---|---|
| `orch_catalog` (brief) | Returns the full ready pool as `pool: { cols, rows }` with a shared `dict`, plus `harnesses`, `available_roles`, and `role_floors`; `roles` + `top` keep the best models per role, `models` / `detail: "full"` return rich cards |
| Route choice | Per-subtask `model` / `harness` / `effort`, plan-level `routes: { <role>: { model, harness?, effort? } }` (peers of `workflow.deliverables` share one route), tournament `candidate_routes` |
| Pool ranking | What the orchestrator omits is picked deterministically by `role_fit`, `[roles.<role>].prefer_models`, vendor independence, freshness, cost, speed, and `effort_profile`; never `max` or an `avoid` effort implicitly |
| Admission gate | Role floors (`defaults.enforce_role_floors`, default `true`, verified `medium`+ effort for verdict roles), `avoid_roles`, and the operator ceilings `max_cost_tier`, `max_effort`, `allowed_models`, `allowed_vendors` apply to every route source (only an unchanged legacy preset route in a pre-0.6.0 saved plan stays role-floor exempt) |
| Node control | `reroute: true` (bounded by `max_node_reroutes`), optional leaves with `skip: true`, durable checkout quarantine, `integration_gates` and tournament winner verification |

Verdict roles (`review`, `spec_review`, `security`, `judge`) have a quality floor (`role_floors` in `orch_catalog`): a route below it, or to a model whose `[models.<id>].avoid_roles` lists the role, is refused with `CAPABILITY_MISMATCH` in the preview and again before any spawn at runtime (role-bound `orch_run`, saved routes, `auto_advance`, and every reroute); set `defaults.enforce_role_floors = false` to only warn. An effort the server cannot rank (for example `"default"`) fails a verdict floor unless the card maps it with `effort_profile.<effort>.rank`. Brief `orch_catalog` rows show each model's vendor, `avoid` roles, and usable efforts. When a `design_consult` has no ready, floor-compliant independent replacement, its vendor warnings carry `alternatives: []` and the stronger route is kept. Example: [`docs/examples/pool-routing.toml`](docs/examples/pool-routing.toml) (card metadata, operator policy, role `prefer_models`, personas).

**Upgrading an older config:** a `models.toml` that still has `[presets.*]`, `defaults.default_preset`, or `defaults.auto_presets` loads without `CONFIG_INVALID`; `agrmcp config show --json` reports `config_deprecations: [{ code: "LEGACY_PRESETS_IGNORED" }]` with empty `config_warnings`, unrelated writes preserve those tables, and `agrmcp config reset legacy-presets` removes them.

> [!IMPORTANT]
> Several Pi-hosted models run `write` mode `unsandboxed`. Set `allow_unsandboxed_write = false` to reject unsandboxed writes completely — `orch_plan_preview` will automatically propose safe fallbacks on OS-sandboxed harnesses such as `dsh`.

## 🧰 MCP tools & CLI

### MCP tools (`stdio`)

| Tool | Purpose |
|---|---|
| `orch_catalog` | Compact catalog by default (`detail: "brief"`): harnesses, roles, and the ready model pool as a columnar `pool: { cols, rows }` with an interned `dict`; `roles` + `top` narrow it to the best models per role, `models` returns rich cards (`description`, `role_fit`, `avoid_roles`, `effort_profile`), and `detail: "full"` adds full model cards and per-harness `concurrency`. Brief rows carry a compact `eco` code (decoded by `eco_legend`), and `detail: "full"` adds per-mode `ecosystem_envelopes`. Each harness also reports its effective parallel cap and native-subagent depth. |
| `orch_plan_preview` | Build a validated routing plan (`plan_id`) with effort, isolation, cost estimate, sandbox guarantees, auto-fallback for missing CLIs, warnings, and a `markdown_table`; `locale: "ru"` for a Russian table; `exclude_harnesses` / `exclude_models` steer around failed or unwanted harnesses and models (session cooldowns apply automatically); `intent: "design_consult"` with optional `host_vendor` warns unless advisors come from other vendors — the multi-model **Design Gate** before contract, safety, schema, or failover changes. An optional `context_id` scopes continuation to one user prompt and is inherited by runs from the plan. Routes come from the caller: per-subtask `model` / `harness` / `effort`, plan-level `routes: { <role>: { model, harness?, effort? } }`, and tournament `candidate_routes`; anything omitted is picked from the pool, and each route is admitted or refused with `CAPABILITY_MISMATCH` (`selection_source` is `override`, `route`, `pool`, or `reroute`; the retired `preset` argument is ignored with `LEGACY_PRESET_ARGUMENT_IGNORED`). `subtasks[].optional: true` marks an independent readonly leaf the caller may skip. `subtasks[].shards` (`1` equals omitting it; `2..8` splits a subtask into same-model shards) and `plan.concurrency` reports global and per-harness caps. Subtasks may declare `depends_on`, `scope`, `acceptance`, `output`, `inputs`, `cwd_from`, and `prompt`, forming a validated DAG (waves, `scope_overlap` warnings); `workflow: { kind }` expands `design_consult`, `ultraplan`, `two_stage_review`, `spec_driven`, `tournament`, or `research_review`, and `workflow.deliverables` (with `layout` and `coherence`) expands peer deliverables (`peer_route_skew` / `peer_single_pass` warn when peers are dealt across models); `candidates: 2..4` plans a Best-of-N tournament with a blind judge (optional `angles` per candidate); `auto_advance: true` opts into bounded server-side wave launching (at most 16 subtasks); `budget` and `kill_after_consecutive_failures` set tighten-only plan limits. |
| `orch_run` | Execute a planned subtask (`sync` or `async`) with idempotent `client_request_id`; `plan_id` + `subtask_id` hydrate harness, model, effort, mode, and isolation automatically. Optional `continue_from_job_id` resumes work from a prior job within the same scope: the prior job must be finished, in the same `cwd`, within the last 2 hours, and share `context_id` (or `plan_id` if none). This call also accepts `context_id`. `fresh: true` discards saved progress of an earlier timed-out attempt. `cwd` is hydrated from `plan_id` or `continue_from_job_id`, and a continuation gets a deterministic default prompt. `inherit_mcp` and `mcp_allowlist` can only tighten the configured MCP policy. `launch: "ready"` starts every ready node of a plan in one batch (`launched` / `skipped`), and a node whose dependencies are unfinished fails with retryable `DEPENDENCY_PENDING`. `reroute: true` (with `plan_id`, `subtask_id`, `client_request_id`, and an optional `model` / `harness` / `effort`) moves one failed node to another admitted route, bounded by `defaults.max_node_reroutes` (`REROUTE_LIMIT_EXCEEDED`, `REROUTE_NOT_ALLOWED`); a quarantined checkout refuses shared writes with `CHECKOUT_QUARANTINED`. |
| `orch_status` | Event-driven wait (up to 600 seconds) or snapshot of jobs by ID or `plan_id`; `until: "any_terminal"`, `"all_terminal"`, `"any_change"`, or `"quorum"` (readonly advisors: `min_completed`, `straggler_grace_sec`, `required_vendors`, `host_vendor`); opaque `cursor` continuation via `next.args` while `pending_count > 0 \|\| unseen_count > 0`; the client supplies `_meta.progressToken` and receives `notifications/progress` when supported; failures carry `raw_error`, `code`, `failure_scope`, `safe_to_reroute`, and `suggested_alternatives`; with `plan_id` it also returns `plan_progress` (`waves`, `ready`, `blocked`, `unintegrated`, `unverified`, `stalled_jobs`, plus `budget` and `halted` when they apply) and ready-made `next_actions`, and jobs carry `stall_signal`, structured contract results, `judge_label_map`, per-job live `activity` plus a flat per-job `last_output_ms_ago` beside it, and an optional top-level `progress_summary` (dropped first under tight budgets) |
| `orch_logs` | Read bounded output for a job: `part` is `summary`, `stdout`, `stderr`, `diff`, `files`, or `checkpoint` (partial output, tool trail, changed files after an interrupted job) |
| `orch_cancel` | Terminate a running job, its process group, and escaped grandchildren; with `plan_id` it cancels the plan's active jobs and pauses its `auto_advance`; `plan_id` + `subtask_id` + `skip: true` + `reason` marks an idle optional node `skipped` (`NODE_SKIPPED` on a relaunch, `SKIP_NOT_ALLOWED` otherwise) |
| `orch_integrate` | Worktree integration: `action: "check"` (read-only readiness, conflicts, dirty target paths), `"stage"` (compose candidates in a disposable tree → `integration_id`), `"apply"` (land the staged result as uncommitted changes, only on clean target paths, never committing or stashing; needs `integration_id`; refused when `defaults.allow_integrate_apply = false`), or `"discard"` (drop worktrees you will not land), or `"record_verification"` (attach `status`, `check_id`, and optional `exit_code`, `summary`, `candidate_sha`, `source_job_id` to an `integration_id` or candidate `job_ids`); select by `plan_id`, `job_ids`, or `integration_id`; `cleanup: true` removes integrated worktrees. A plan's `integration_gates` manifest (required reviews and judges per writer, tournament group) and tournament winner verification are enforced on `check`, `stage`, and `apply`. Errors: `INTEGRATION_CONFLICT`, `TARGET_DIRTY`, `VERIFICATION_REQUIRED`, `DEPENDENCY_PENDING`, `INTEGRATION_GATE_BLOCKED`, `TOURNAMENT_NOT_WINNER`, `CHECKOUT_QUARANTINED` |

**Lenient input:** all 7 tools accept `null` optional fields, numeric and boolean strings (`"600"`, `"true"`, `"false"`, `"yes"`, `"no"`), singleton or comma-separated strings for list fields, and an `orch_status` `job_id` alias. Unknown argument names are reported in `ignored_arguments` with closest-key hints. Missing or blank required arguments return a structured `INVALID_INPUT` error with `details.missing` and `details.example` instead of an opaque `-32602`. `tools/list` still publishes clean, flat Draft-7 JSON Schema.

### CLI commands

| Command | Purpose |
|---|---|
| `agrmcp mcp` | Start the `stdio` MCP server |
| `agrmcp setup [--target <cli>\|all] [--dry-run] [--force] [--json]` | One-command setup: registers the MCP server **and** installs the `orchestrate` skill for each target (`all` = CLIs detected on this machine), then reads both back; a target that is not `current` afterwards (for example a disabled entry left untouched) is reported as `verified: false` with an `unverified_reason`; exit code `1` if any target fails (error, `conflict`, or `invalid` entry) |
| `agrmcp mcp install\|status\|uninstall [--target <cli>\|all] [--dry-run] [--force] [--check] [--json]` | Manage the MCP entry alone in the 18 CLI configs (Freehand: `mcp_servers.orchestrator` must keep `persistent: true`, otherwise it is `stale`); `status --check` exits `1` on drift: any MCP status other than `current` (missing, stale, disabled, conflicting, or invalid entry), or a missing or outdated skill, even when the skill is current; `--force` overwrites a disabled or foreign `orchestrator` entry |
| `agrmcp settings [--no-open] [--port N]` | Launch the local Settings Web UI in your browser |
| `agrmcp doctor [--json]` | Probe all 18 harnesses (max 4 concurrent), showing version, auth, contract, sandbox guarantees, parallel/depth limits discovered from each CLI's own config, and config health (driver-aware `config_diagnostics`, custom-wrapper warnings, and an offline `discovery_hints` count of unconfigured models); also prints the `MCP client registrations` table (`mcp_clients[]` in `--json`) and warns on drift, for example a CLI with the skill installed while its MCP entry is missing, disabled, or stale |
| `agrmcp models discover [--harness <id>] [--offline] [--all] [--json]` | Preview models the installed CLIs report or keep in their own config (nothing is written); add `--apply --select <key>[,<key>...]` or `--apply --all-new` (at most 50 per call) and `--revision <rev>` to import them |
| `agrmcp wait --job <id> [--job <id> ...] [--until any\|all\|quorum] [--timeout <sec>] [--settle-ms <ms>] [--state-dir <path>]` | Event-driven wait using kernel `fs.watch` and a 5-second safety fallback; accepts positional IDs or comma-separated `--job` values; `quorum` (readonly jobs only; `--min-completed`, `--straggler-grace-sec`, `--vendor`, `--host-vendor`) keeps waiting for the jobs still running until the straggler grace period expires, then exits with code `0` once the quorum is confirmed against a fresh read, and never cancels stragglers; defaults to `any`, 1800 seconds (maximum 7200), and a 1500 ms settle window; exit code `0` terminal (`any`, `all`, or a confirmed `quorum`), `2` timeout, `130` cancelled (SIGINT/SIGTERM) |
| `agrmcp config path\|show\|get\|set\|reset` | Inspect, modify, or reset sparse user configuration from the shell; dotted paths may quote an ID (`models."<id>".tier`), or use `--section <defaults\|harnesses\|models\|aliases\|roles> --id <id> [--field <field>]`; `reset` accepts `aliases`, `aliases.<id>`, `models.<id>.<field>`, `harnesses.<id>.<field>`, `roles.<role>`, and `legacy-presets` (drops dead `[presets.*]`, `default_preset`, and `auto_presets` left by older configs) |
| `agrmcp skill print\|path\|install [--target <cli>\|all] [--dir <path>]` | Print or install `skills/orchestrate/SKILL.md` into supported CLI skill directories |
| `agrmcp runs [--plan <id>] [--active] [--plans] [--limit <N>] [--json]` | List recent runs (newest first, default 20) or, with `--plans`, plan DAG summaries (waves, progress, unintegrated work, cost) |
| `agrmcp runs timeline <plan_id> [--limit <N>] [--json]` | One plan's ordered control decisions (admissions, finishes, denials, reroutes, wind-down, halts, verification, integration) with reported cost and `cost_coverage`, read from its bounded `0600` event journal or rebuilt from plan and job records for older plans |
| `agrmcp stats [--days <N>] [--json]` | Token, cost, and outcome totals with breakdowns by harness, model, and role (default 7 days; `0` = all time) |
| `agrmcp worktrees [list\|clean] [--force] [--dry-run] [--json]` | List job worktrees or clean finished ones; never touches queued or running jobs; `--force` also discards worktrees holding captured work that was not integrated |
| `agrmcp worktrees quarantine [list\|clear --cwd <path> [--expect-job <id>] [--force]]` | Show or clear durable checkout quarantines set when a writer's process tree could not be confirmed stopped; only the local operator clears one, after confirming no old process still runs (`--force` clears even if the recorded process looks alive) |

## 🔐 Security model

- **`os_sandbox`** (`codex`, `dsh`; `freehand` in `readonly` after its native sandbox self-test: Linux `bwrap`/Landlock, macOS Seatbelt, WSL2 on Windows) — filesystem/execution restricted by an OS sandbox.
- **`tool_allowlist`** (e.g., `claude`, `pi`/`antigravity`/`opencode`/`gemini`/`cursor`/`grok`/`kiro`/`muse`/`copilot`/`droid`/`qwen`/`kimi`/`vibe` in `readonly`) — CLI restricts available tools (such as `OPENCODE_CONFIG_CONTENT` v2 deny-all + `read/grep/glob/list`, private 0600 `kimi` readonly agent file, `--mode plan`, `--approval-mode plan`, `--no-mcp`), without an OS kernel sandbox.
- **`unsandboxed`** — no sandbox; flagged in plan preview, rejected unconditionally in `readonly` mode (`fx`), and blockable in `write` mode via `allow_unsandboxed_write = false`.

### Execution & Web UI defenses

- 🔁 **Anti-recursion:** child processes inherit `ORCH_DEPTH` and `ORCH_JOB_ID`; exceeding `orch_max_depth` (default `1`) fails immediately with `RECURSION_BLOCKED`; the same gate refuses `orch_cancel` and the mutating `orch_integrate` actions (`stage`, `apply`, `discard`) of a nested orchestrator.
- 🧷 **Worker MCP isolation:** on drivers with enforced MCP isolation (`codex` and `dsh` included), `readonly` runs load no MCP server; `write` runs load only what the `inherit_mcp` / `mcp_allowlist` config allows (per-run arguments only tighten it; selective allowlists work on `codex`, `claude`, `opencode`, `dsh`, `gemini`, and `freehand` (each server forced to `persistent: false` per job; for the unsandboxed `freehand` `write` this is config-level defense-in-depth, not kernel-enforced, so use `isolation: "worktree"`) and fail closed elsewhere and under `allow_unsandboxed_write = false`); and a worker never loads the agent-router server, by name or by alias. Drivers and wrapper binaries without CLI-level enforcement report `mcp_isolation: "unverified"` in `ecosystem_envelopes` instead; drivers without a per-run MCP disable flag (such as `antigravity`, driver `mcp_isolation: "none"`) warn in `readonly` and rely on the `ORCH_DEPTH` recursion gate (`RECURSION_BLOCKED`).
- 🪪 **Binary identity & argv guards:** probes verify `fx` against `antonmedv/fx` JSON viewer collisions and verify generic `agent` against Cursor's version pattern; argv-based drivers enforce a 100 KiB limit (`PROMPT_TOO_LARGE`) and reject `extra_args` that would weaken `readonly` mode (`SANDBOX_POLICY_VIOLATION`).
- ⚙️ **Process tree cleanup:** every CLI spawns directly via argv (never through a shell) in its own process group. On POSIX, cancellation, timeout, and normal exit clean up the group (`SIGTERM` → `SIGKILL`); Linux additionally reaps escaped grandchildren via `/proc` matching `ORCH_JOB_ID` / `ORCH_JOB_CHAIN`, and macOS relies on POSIX process groups. On Windows, CLIs start hidden and headless (`windowsHide: true`, no `detached` console flash) and termination uses `taskkill /T` (then `/T /F`, with a `process.kill(pid)` fallback when `taskkill` is unavailable) followed by a descendant check against the Windows process table, rather than process groups. Codex on Windows that cannot start its OS sandbox fails with `SANDBOX_UNAVAILABLE`; sandbox flags are never weakened.
- 🌿 **Path & plan confinement:** worktrees live under `ORCH_STATE_DIR`; working directories are checked against `ORCH_ALLOWED_ROOTS`; strict `require_plan_id` (`false` by default) verifies that execution parameters and config revision match a valid `orch_plan_preview` row.
- 🌐 **Hardened localhost Web UI:** binds strictly to `127.0.0.1` on an ephemeral port with strict `Host` validation (anti-DNS-rebinding); exchanges a one-time URL token (valid for 5 minutes after start) for an `HttpOnly; SameSite=Strict` cookie; hands an origin-bound `X-Orch-Token` to the page only through the URL fragment of the one-time redirect (`/#t=<token>`, never sent over HTTP and never present in the served HTML; the page keeps it in per-origin, per-port `sessionStorage` and clears the fragment at once) and requires it, together with the cookie, on **every** `/api/*` call, reads such as `GET /api/state` and `/api/health` included; refuses any browser request whose `Sec-Fetch-Site` is not `same-origin`; additionally enforces exact `Origin` + `Content-Type: application/json` + 256 KiB cap on writes, plus a nonce CSP and zero CORS; shuts down after 15 min idle (kept alive by open-tab heartbeat).
- 🕶️ **Secret redaction:** values of env vars containing `KEY`, `TOKEN`, `SECRET`, `PASSWORD`, or `CREDENTIAL`, plus `Bearer` tokens and `Authorization` headers, are scrubbed from logs, summaries, diffs, and error responses; literal environment-value redaction matches secret values of at least 8 characters. User config, prompt files, and backups are written with mode `0600`.
- 🛰️ **Proxy & CA passthrough:** child CLIs inherit `HTTPS_PROXY`, `NO_PROXY`, `SSL_CERT_FILE`, and `NODE_EXTRA_CA_CERTS`.
- 🔑 **Freehand credential lease:** a Freehand worker never sees your real `FREEHAND_HOME`. For a ChatGPT login the host refreshes the access token itself (serialized per Freehand home, under Freehand's `auth.lock`) and gives each job a private `auth.json` with that token and a random sentinel refresh token, while `FREEHAND_AUTH_BASE` is set to `disabled://freehand-lease-refresh-disabled` (a URL scheme Python refuses before any DNS lookup, socket, or proxy), so a worker can never rotate or burn your refresh token; an expired lease fails as retryable `AUTH_REQUIRED`. An API-key job gets only the one key named by `api_key_env`.
- 🔍 **Read-only model discovery:** offline readers open only regular, size-capped files (a symlink is followed only to a regular file, and credential file names are denied for both the link and its target) and copy allowlisted model fields only; listing probes run without a shell under an environment allowlist (API keys, tokens, `NODE_OPTIONS`, `LD_*`/`DYLD_*`, and proxy variables are dropped), are reaped as a process tree, and have secrets and URL credentials scrubbed from their output. Discovery never runs inside `agrmcp mcp`, `orch_plan_preview`, or `orch_run`.
- 🏭 **Integration guard:** `orch_integrate` runs Git with hooks, `fsmonitor`, external diff/merge drivers, and submodule recursion switched off and never executes project code; `apply` lands only uncommitted changes on clean target paths and is refused with `SANDBOX_POLICY_VIOLATION` when `defaults.allow_integrate_apply = false`, or with `VERIFICATION_REQUIRED` under opt-in `defaults.require_verified_apply` until a passing verification matches the staged commit. Worker contracts are redacted and validated server-side, and `patch_report` is always `self_reported`.

## 🔧 Configuration

| Environment variable | Default | Purpose |
|---|---|---|
| `ORCH_MODELS_PATH` | `~/.config/orchestrator-mcp/models.toml` | Custom path for sparse user overrides |
| `ORCH_STATE_DIR` | `~/.local/state/orchestrator-mcp` | Runtime state: jobs, bounded logs, git worktrees, lock files |
| `ORCH_MAX_DEPTH` | `1` (from `[defaults]`) | Nested orchestration depth limit; the environment can only tighten the configured `orch_max_depth`, never raise it |
| `ORCH_MCP_MAX_WAIT_MS` | from `[defaults].mcp_max_wait_sec` | Maximum `orch_status` wait in milliseconds; `defaults.mcp_max_wait_sec` defaults to `0` (auto), maximum `600` seconds |
| `ORCH_ALLOWED_ROOTS` | *(unrestricted)* | Directory allowlist for subtask workspaces, separated by the platform path delimiter (`:` on POSIX, `;` on Windows) |

Under `[defaults]`, `run_retention_days` sets the age limit (default 7 days) and `max_runs_total_mb` sets the total size cap (default 512 MiB). Set either to `0` to disable its pruning rule. Automatic cleanup in `runs/` preserves active jobs and any run whose worktree still exists. `stuck_detection` (`warn` by default, `terminate`, or `off`) controls semantic loop detection, and `allow_integrate_apply` (default `true`) lets `orch_integrate` `apply` land verified patches in your working tree; set it to `false` to keep check, stage, and discard only. v0.4.0 adds `max_review_rounds` (default `3`), `max_extensions` (default `2`), `dirty_worktree_snapshot` (default `false`), and `worktree_seed` (default `[]`). Swarm controls add `require_verified_apply` (default `false`), `max_jobs_per_plan`, `max_wall_clock_sec_per_plan`, `max_cost_usd_per_plan` (default `0` = off), `plan_wind_down_ratio` (default `0.9`), and `max_consecutive_plan_failures` (default `0` = off).

## ⚠️ Limitations

- 🧪 **Experimental adapters (10 drivers):** `cursor`, `grok`, `kiro`, `fx`, `muse`, `copilot`, `droid`, `qwen`, `kimi`, and `vibe` were tested offline against documented CLI contracts and mock fixtures, not yet captured live on this host; the other 8 drivers are `verified`. `aider`, `amp`, and `goose` are deferred pending a future bidirectional ACP driver.
- 🔒 **Unsandboxed write & readonly blocks:** only `codex` and `dsh` provide `os_sandbox` writes; `claude` uses `tool_allowlist`; other CLIs run `write` unsandboxed (use `isolation: "worktree"` or `allow_unsandboxed_write = false`). `fx` rejects `readonly` until a verified readonly profile exists. `freehand` gets an OS sandbox only for `readonly`, and only after a native self-test passes: Linux `bwrap` (or Landlock + `seccomp-bpf` when `bwrap` is unavailable) or macOS Seatbelt (otherwise `SANDBOX_UNAVAILABLE`); its `write` is `unsandboxed`, and it does not run natively on Windows (Freehand 0.1.3 requires POSIX bash, so it is bridged through WSL2 when WSL2, Freehand and a Linux sandbox are installed).
- 📏 **Argv prompt limit:** CLIs that accept prompts only via argv (`antigravity`, `cursor`, `grok`, `kiro`, `fx`, `copilot`, `kimi`, `vibe`) enforce a 100 KiB cap (`PROMPT_TOO_LARGE`) to stay below Linux `MAX_ARG_STRLEN`; use stdin/file drivers (`claude`, `codex`, `dsh`, `pi`, `opencode`, `gemini`, `freehand`, `qwen`, `muse`, `droid`) for massive prompts.
- 🔁 **Failover limits:** cooldowns last only for the current MCP server session; unclassified failures surface as `NON_ZERO_EXIT` / `PARSE_ERROR` with the verbatim `raw_error` for the agent to judge. If every harness fails, the HARD STOP rule applies: stop all main work, preserve dirty edits and worktrees, and notify the user with every blocked harness, the verbatim errors, and recovery options.
- <img src="assets/c-git.svg" height="20" align="absmiddle" alt="Git"> Isolated write worktrees branch from `HEAD` by default — uncommitted edits in your parent checkout are not copied into child worktrees unless you opt in with `defaults.dirty_worktree_snapshot = true`.
- <img src="assets/c-macos.svg" height="20" align="absmiddle" alt="macOS"> <img src="assets/c-windows.svg" height="20" align="absmiddle" alt="Windows"> `/proc` + `ORCH_JOB_CHAIN` reaping of detached grandchildren is Linux-only; macOS relies on POSIX process groups, and Windows uses `taskkill /T` (then `/T /F`, with a `process.kill(pid)` fallback) plus post-exit descendant verification rather than process groups. Claude `readonly` (`--restricted`) forwards only a strict allowlist of auth/endpoint variables from user-level `settings.json` (never project files, proxy/CA/custom-header variables), and `--restricted` is never weakened.

## ✅ Test status

All tests run completely offline using deterministic mock CLI binaries (no network or live API credits required):

```bash
npm run build && npm run typecheck && npm test
```

| Suite | Scope |
|---|---|
| 🧪 **Unit tests** | Layered TOML resolver with per-entity quarantine, schema & atomic writer, entity ID policy, 25-role registry, vendor inference, planner fallback & readonly guard, runner policy checks, CLI limit discovery, model discovery readers/probes/enrichment and `agrmcp models`, checkpoints, lenient MCP input, MCP/skill config editors, concurrency scopes, deadline timers |
| 🔌 **Multi-harness adapter suite** | All 18 built-in drivers: invocation flags, `readonlyForbiddenArgs`, `PROMPT_TOO_LARGE`, `fx`/`agent` identity probes, JSON/NDJSON parsers |
| 🔒 **Settings UI security** | Host header rebinding, one-time token → cookie, Origin/CSRF/Content-Type/size cap, 409 conflicts, dynamic `supported_drivers`, reset backups, discovery preview/import with 409 conflict and 410 expiry recovery |
| 📡 **MCP stdio smoke** | Real JSON-RPC `stdio` server spawn, `tools/list`, 18-harness `orch_catalog` pagination under 24 KB, `orch_plan_preview`, `orch_run` → `orch_status` |

The offline suite contains **6,812 tests across 104 files**, including Windows process-tree, sandbox, env-case, and T3 Code profile coverage.

## 🗂️ Layout

| | Path | Contents |
|:---:|---|---|
| 🔌 | `src/drivers.ts` | Single source of truth for all 18 `DRIVER_KINDS` and metadata |
| 📚 | `defaults/catalog.toml` | Built-in catalog: 18 harnesses, 45 models, 24 aliases |
| 🧭 | `skills/orchestrate/SKILL.md` | Cross-CLI fast autonomous orchestration protocol |
| 🧩 | `src/adapters/` | 18 CLI adapters (`claude`, `codex`, `dsh`, `pi`, `antigravity`, `opencode`, `gemini`/`qwen`, `freehand` with its `bwrap`/Landlock/Seatbelt/WSL2 sandboxes and credential lease, `vendor-clis`, `ecosystem`), shared parsers, bounded probe pool |
| ⚙️ | `src/config/` | Layered sparse TOML resolver with per-entity quarantine, Zod schemas, shared entity ID policy (`ids.ts`), atomic locked writer, cross-platform CLI limit discovery |
| 🔍 | `src/discovery/` | Model discovery: offline local readers, zero-token CLI listing probes, sanitizer, enrichment into reviewable candidates, preview/apply service |
| 🗺️ | `src/planner/` & `src/roles/` | 25-role registry, 6 declarative workflow templates, model-pool ranking, the unified route admission gate, cross-vendor review guard, plan DAG preview builder |
| 🛡️ | `src/runtime/` | Runner, worktree manager, job store, concurrency resolver, checkpoints, output contracts, plan ledger, lineage ledger, delta-review packets, `orch_integrate` Worktree integration, stuck-loop detector, run telemetry, process-tree reaper, redaction |
| <img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="MCP"> | `src/mcp/` & `src/cli/` | `stdio` MCP server, 7 tool handlers, the unified `agrmcp` CLI, `agrmcp setup` / `agrmcp mcp` installer, `agrmcp models discover`, `agrmcp runs` / `stats` / `worktrees`, lenient input validation |
| 🎛️ | `src/settings-ui/` | Hardened localhost HTTP server & zero-dep HTML/JS visual editor, including the read-only Runs & Plans tab |
| 🎨 | [`DESIGN.md`](DESIGN.md) | Settings UI visual design tokens, layout, and interaction contract |
| 🧪 | `tests/` | 6,812 offline tests across 104 files (unit, DAG/workflows/contracts/lineage-convergence/delta-packet/integration/stuck-detector, `agrmcp wait`/`runs`/`stats`/`worktrees`, docs examples, adapters, model discovery, UI security & dashboard, MCP smoke) |
| 🎨 | `assets/` | README SVGs |
| 🤖 | `AGENTS.md` | Short instructions for AI coding agents: which job they are doing, hard guardrails, quick playbooks |
| 🤖 | `CLAUDE.md` | Points Claude Code at `AGENTS.md` |
| 📖 | `docs/` | `AI_AGENT_GUIDE.md` (step-by-step playbooks P1–P10, troubleshooting, schema cheat-sheet) and tested `examples/*.toml` configs (including the stock-binary `freehand-multi-provider.toml`) |

## 🤝 Credits

| Role | Who |
|---|---|
| 👤 **Author & maintainer** | [**nazavod777**](https://github.com/nazavod777) |
| 🤖 **Built with AI tools** | <img src="assets/c-claude.svg" height="20" align="absmiddle" alt="Claude Code"> (Anthropic) · <img src="assets/c-codex.svg" height="20" align="absmiddle" alt="Codex CLI"> (OpenAI) · <img src="assets/c-gemini.svg" height="20" align="absmiddle" alt="Gemini"> (Google) · <img src="assets/c-t3code.svg" height="20" align="absmiddle" alt="T3 Code"> (terminal) |

The AI tools above were used as development assistants — thanks to their teams. Design decisions, review and responsibility for the code stay with the author.

## 📄 License

[MIT](LICENSE)

---

<div align="center"><sub>Like the project? Support the author ☕</sub></div>

<div align="center">

<a href="https://nazavod.dev"><img src="assets/site.svg" height="28" alt="nazavod.dev"></a> <a href="https://t.me/bio_nazavod"><img src="assets/telegram.svg" height="28" alt="Telegram"></a> <a href="https://github.com/nazavod777"><img src="assets/github.svg" height="28" alt="GitHub"></a> <a href="https://x.com/nazavod777"><img src="assets/x.svg" height="28" alt="X"></a> <a href="https://antidrain.me"><img src="assets/antidrain.svg" height="28" alt="AntiDrain"></a>

<br><br>
<a href="https://nazavod.dev/coffee/"><img src="assets/coffee.svg" width="300" height="54" alt="Buy me a coffee"></a>

</div>
