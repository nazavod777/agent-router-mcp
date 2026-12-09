# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.0] - 2026-12-09

First-class Microsoft Freehand support with native readonly OS sandboxes on Linux, macOS, and Windows WSL2, durable review lineage convergence, inter-round delta review packets, and right-sized delta reviews.

### Added

- **Microsoft Freehand Driver (`driver = "freehand"`, `freehand-ai >= 0.1.3`)**: 18th built-in CLI driver (`verified` contract) with NDJSON streaming, native effort mapping, typed harness endpoint fields (`api_base`, `api_key_env`, `auth_mode`, `default_upstream_provider` across `openai-responses`, `openai-chat`, `anthropic`, `copilot`), stock-binary multi-provider harnesses without `custom = true`, host-side ChatGPT OAuth token leasing with job-budget-aligned refresh (`expectedRunSec`, `FREEHAND_AUTH_BASE = disabled://freehand-lease-refresh-disabled`, deterministic sentinel refresh token, per-home lock), strictly offline discovery (`$FREEHAND_HOME/config.json` and `models.json`, never reading `auth.json`), MCP client registration (`agrmcp setup --target freehand` with `persistent: true`, strict JSON, and Python-truthy `url` conflict handling), Settings UI endpoint controls, built-in catalog cards (`freehand-gpt-6.2-sol`, `freehand-gpt-6.1-terra` — 18 harnesses and 45 models total), and example config [`docs/examples/freehand-multi-provider.toml`](docs/examples/freehand-multi-provider.toml).
- **Cross-OS Native Readonly Sandboxes for Freehand (Linux, macOS, Windows WSL2)**:
  - **Linux Tier 1 (`bwrap`)**: bubblewrap mount/user/PID/IPC/UTS namespaces with read-only root, masked private/temp/config/state directories, symlinked credential target masking, git worktree `gitdir`/`commondir` pointer validation, and live functional self-test.
  - **Linux Tier 2 (`Landlock ABI >= 3 + seccomp-bpf`)**: zero-dependency Python `ctypes` fallback for hosts without `bwrap` or unprivileged user namespaces, enforcing complement read-allowlist, writable-only job home, blocked metadata/bypass syscalls, blocked `AF_UNIX` sockets, and `pidfd_send_signal` / signal guards below ABI 6 with live kernel self-test.
  - **macOS (`Seatbelt /usr/bin/sandbox-exec`)**: deny-default parameterized SBPL profile (`-D` parameters, no raw path interpolation), private runtime root outside `ORCH_STATE_DIR` with `lstat` + UID ownership checks, outbound loopback TCP denial unless `api_base` is loopback, and unsandboxed negative-control + sandboxed enforcement self-test.
  - **Windows (`WSL2 Bridge`)**: seamless offline WSL2 discovery (`wsl.exe` resolved via `%SystemRoot%\System32\wsl.exe`, UTF-16LE/BE/UTF-8 & localized column decoding, WSL1 and helper-distro exclusion), stdin-framed `WSL_BOOTSTRAP_LOADER` supervisor (never putting prompts, secrets, or large scripts on `CreateProcess` argv), local-Linux-filesystem-only job homes (refusing `/mnt/*`, 9p, drvfs, FUSE, network mounts), `/run/WSL` interop masking, symlink-safe cleanup, chunk-boundary-safe in-WSL stdout/stderr secret redaction, and separated `agrmcp-wsl-sandbox:` / `auth:` / `config:` diagnostics.
- **Durable Review Lineage Convergence (`LineageLedger`, Ceiling-4, Early Stops S1/S2)**: per-artifact durable lineage ledger (`src/runtime/lineage-ledger.ts`) surviving restarts and plan boundaries with `defaults.max_review_rounds` base rounds plus at most one earned cross-vendor confirmation round (absolute ceiling 4), `no_op_repair` (S1) and `stalled` (S2) early stops, lossless scoped `s1:` artifact fingerprinting, fail-closed `orch_integrate` gating (for both planned and standalone worktree candidates, including earned confirmation round 4 satisfaction across multi-peer review nodes), and crash-recoverable pending lineage closures.
- **VerdictSchema v2 & Pure Convergence Contracts**: canonical finding IDs (`finding_id`), `provenance` (`regression` | `preexisting` | `repair_introduced`), `closed[]` attestation, `[A1..An]` structured acceptance tracking, and round-aware normalization (`min(round)` for mixed R1+R2 reviews).
- **Inter-Round Delta Review Packets & Attestation-Based Closure (`src/runtime/delta-packet.ts`)**: round ≥ 2 reviews receive a scoped `<delta_review_packet>` built from real Git `tree` objects (`prev_round_tree..curr_tree`, validated with `cat-file -t` and restricted by lineage/cwd pathspecs), fail-closed attested closure (unattested prior blockers stay open and veto `approve` end-to-end across `LineageLedger`, `JobRecord`, `structured.json`, `PlanLedger`, and `orch_integrate`), multi-line unified-diff secret redaction (`redactUnifiedDiffSecrets`), abort-signal propagation, and compact budget degradation without losing `UNAVAILABLE` / `TRUNCATED` notices.
- **Right-Sized Delta Reviews (`subtasks[].delta_review`) & Class-Wide Repair Brief (`buildRepairBrief`)**: strict JSON boolean `subtasks[].delta_review` right-sizes unpinned readonly R ≥ 2 reviews from `high`/`xhigh` to `medium` on the same deep model while persisting `effort_pinned` and `base_effort` (restoring `base_effort` at runtime whenever any held lineage is on round 1 or 0 lineages resolve); `buildUnifiedDeltaReviewSubtask` and `buildRepairBrief` (grouping blockers by raw unclipped invariant key with budget-isolated `closedIds`) exported cleanly without ESM import cycles.
- **Runtime, Adapter & Role Hardening**: improved deadline timers, polling/stall vetoes, worktree GC, orphaned `plans/.fingerprint-surfaces` pruning, `PlanLedger` crash-recovery reservation release, dual-flag Codex unknown-version subagent clamp (`agents.enabled=false` + `features.multi_agent=false`), Claude/Codex streaming and error parsing improvements, and expanded role aliases.
- **Expanded Offline Test Suite**: grown to **93 files and 6,111 tests** (+1,459 tests over `v0.4.1`'s 4,652 in 85 files), including live Linux `bwrap` and Landlock+seccomp kernel checks, macOS Seatbelt enforcement tests, and Windows WSL2 unit coverage in CI.

### Security

- Custom Freehand `api_base` endpoints without an explicit `api_key_env` never receive default provider keys (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`): `auth_mode = "auto"` runs strictly keyless (and `api_key` / `anthropic` fail closed with `CONFIG_INVALID`), and `api_key_env` is never inherited from `$FREEHAND_HOME/config.json` across a different `api_base`. Set `api_key_env` explicitly whenever a custom gateway requires an API key.
- Windows WSL2 invocations resolve `wsl.exe` from `%SystemRoot%\System32\wsl.exe` instead of bare `wsl.exe` so an untrusted working directory cannot hijack process spawn, and redact all in-WSL staged API keys, leased ChatGPT access tokens, and lease sentinels inside the WSL relay before forwarding stdout/stderr to Windows.
- Landlock seccomp filters (both native Linux and WSL2) block `pidfd_send_signal` (syscall 424) below ABI 6, closing `/proc/<pid>` directory-fd signaling alongside `pidfd_open`.

### Fixed

- Deferred `structured.json` persistence until after lineage settlement and added `unrecordReviewOutcome` rollback on finalize `EIO`, preventing stale `"approve"` artifacts on disk or ghost approvals deadlocking retries (`final_verdict`); `job-store.ts` also skips `offloadStructured` when `lineage_settlement === "incomplete"`.
- Vetoed reviewers re-run on the same artifact version now receive a non-destructive M15 `final_verdict` refusal instead of exhausting the lineage with S1 `no_op_repair`.
- Shared ordinal aliases (`F1`) can no longer close or shadow distinct blockers within or across lineages, while canonical `finding_id`s shared across multiple lineages close cleanly in all holding lineages.
- Readonly `base_ref` reviews bind to `base_ref^{tree}` rather than the dirty shared checkout; `markLineageClosed` preserves live `integration_claims`; `reconcilePendingClosures` promotes crashed landed `apply` stages from `staged` to `applied` across `JobRecord`, `PlanLedger`, and lineages.
- Anchored `bwrap` / user-namespace failure matching in `probe-utils.ts` to start-of-line launcher output so mid-sentence prose mentioning user namespaces never triggers false `SANDBOX_UNAVAILABLE` harness cooldowns.
- Fixed Settings UI driver switching to clear `default_upstream_provider` symmetrically when switching to or from `freehand`, and Freehand offline discovery to skip connections with unrecognized provider names instead of attributing them to `openai-responses`.

## [0.4.1] - 2026-12-01

Git 2.53+/2.56+ compatibility and CI reliability patch; the offline suite now has **85 files and 4,652 tests** (+1 over `v0.4.0`).

### Fixed

- `validateCwd` treats a broken `.git` gitfile (`gitdir: /nonexistent/place`), which Git 2.56+ reports with exit 128, as a non-repository instead of failing with `INVALID_CWD`; a "dubious ownership" refusal still fails closed.
- `snapshotTree` refuses to publish over a symbolic ref at `refs/orch/snapshots/<id>` on every Git version (Git 2.53+ rejects a dangling symref itself, older Git overwrote it).
- Loaded-runner CI reliability: longer timeouts for multi-subprocess runtime-control and worktree-continuation tests, retrying temp-directory cleanup, and a best-of-three steady-state sample for the unchanged 45 ms offline-hint budget.

## [0.4.0] - 2026-12-01

Strict `CONTENT_REFUSAL` handling with prospective review slicing, workflow review modes and risk-tier floors, subtask complexity routing, opt-in dirty worktree snapshots with snapshot-aware integration, dependency seeding, review-round caps, quorum waits, progress-gated deadline extensions, and Codex hardening.

### Added

- **Strict `CONTENT_REFUSAL` Handling & Prospective Review Slicing (Option B)**: first-class `CONTENT_REFUSAL` failure class (classified ahead of `MODEL_UNSUPPORTED`) with zero harness cooldown and `retry_same_model: false`; `remediation: "reroute_independent_once"` allows one atomic, ledger-locked reroute to an independent vendor that excludes the refusing vendor and the actual reviewed-artifact author vendor(s), failing closed on stale bindings and deleted metadata (otherwise `remediation: "stop"`). No reactive auto-sharding; instead `orch_plan_preview` emits deterministic, content-agnostic plan-time `suggested_slicing` (up to 3 disjoint slices plus a `<id>.invariants` node) for wide review scopes.
- **Workflow Review Modes, Risk-Tier Floor & Subtask Complexity Routing**: `workflow.review_mode` (`sequential` | `parallel` | `unified`) and `workflow.tier` (`fast` | `standard` | `high_stakes`; default modes `unified` / `parallel` / `sequential`) with a server-computed minimum tier floor for critical paths and subtrees (`src/mcp/**`, `src/types.ts`, `src/config/schema.ts`, `src/runtime/runner.ts`, `src/runtime/integrate.ts`, `src/runtime/guard.ts`, `src/runtime/plan-ledger.ts`, `src/drivers.ts`, …) that keeps the sequential spec gate on `high_stakes`; `subtasks[].complexity` (`fast` | `standard` | `deep`) shifts effort by default, may also change the model when `effort_tiers` is configured, and never applies to the `review`, `spec_review`, `security`, and `judge` roles; `evidence_only_inputs` separates evidence verdict edges from approval gates through `auto_advance`; built-in `DEFAULT_MODEL_LATENCY` merged with an optional `[latency]` config table emits a warn-only `wave_floor_p50` (shed under tight compact budgets), plus warn-only preview hints.
- **Opt-In Dirty Worktree Snapshots, Snapshot-Aware `orch_integrate` & Dependency Seeding**: `defaults.dirty_worktree_snapshot` (default `false`) starts worktree jobs from a `snapshotTree` commit of the dirty working state with byte-preserving Git settings, private temporary object-directory staging, racy-git index timestamp preservation, and fail-closed checks for recursive submodules and filter/encoding attributes (invariants I1–I6). `orch_integrate` re-snapshots under `withRepoLock` against TOCTOU races, detects dirty overlap by blob equality, and retains `refs/orch/undo/<id>` with symlink-safe `--no-deref` retention pruning and a persisted repo registry (honoring `run_retention_days = 0`). Opt-in `defaults.worktree_seed` (default `[]`) seeds gitignored dependency directories (reflink-only for `write`, symlink allowed for `readonly`, never hardlinks) with canonical source re-verification, exclude-file isolation, and a per-worktree `CARGO_TARGET_DIR`.
- **Runtime Controls, Quorum Waits, Review Cap & Telemetry**: `defaults.max_review_rounds` (default 3) with `REVIEW_EXHAUSTED`, fail-closed artifact-fingerprint binding, and compact-budget preservation; `until: "quorum"` in `orch_status` and `agrmcp wait --until quorum` with verified readonly membership, host-vendor exclusion, and straggler grace; progress-gated write deadline extensions (`defaults.max_extensions`, default 2) with per-path in-scope mtime checks, a deadline-probe skip for non-extendable jobs, and warn-only `budget_pressure`; per-job `phase_timings` and post-reroute `selection_source`; per-subtask `native_subagents`, propagated to shards and tournament candidates with ecosystem-enforcement warnings.
- **Codex Hardening & Tier-1 Protocol Alignment**: Codex receives `agents.enabled=false` when `native_subagents = "off"`; the exact `[features].multi_agent` deprecation notice is filtered out of transient/fatal error classification and reported as a warning; `agrmcp doctor` prints a version-aware migration hint for legacy `[features].multi_agent`; `skills/orchestrate/SKILL.md`, MCP server instructions, and `docs/AI_AGENT_GUIDE.md` share synchronized protocol rules (batch waits, single-owner verification, delta-review scoping).
- **Expanded Offline Test Suite**: grown to **85 files and 4,651 tests** (+495 tests over `v0.3.1`'s 4,156 in 80 files; +543 over `v0.3.0`'s 4,108).

### Fixed

- Provider content refusals are classified as `CONTENT_REFUSAL` before `MODEL_UNSUPPORTED`, so they no longer trigger a model cooldown or same-model retries; reroutes after a refusal can no longer land on the refusing vendor or an author vendor.
- Codex's `[features].multi_agent` deprecation notice is no longer misread as a transient or fatal error.
- An independent reviewer search skips a ready candidate that cannot honour the requested effort and keeps looking, instead of ending on an unusable route.
- A synchronous `client_request_id` duplicate no longer holds the request gate while it waits for the job, so a concurrent `async: true` duplicate returns the `job_id` at once.
- `agrmcp wait --until quorum` confirms the exit against a fresh metadata read and never falls back to a stale terminal snapshot when a job's `meta.json` is missing or unparsable; the confirmation reads every job into a private snapshot (never skipped because a concurrent poll just cached it) and decides from that snapshot alone.
- A ready preset model that cannot honour an explicit `override.effort` (for example a default-only model asked for `high`) no longer fails with `MODEL_UNSUPPORTED` while another ready model supports the effort; the planner selects that model and notes why.
- Write-progress detection lists changed paths by name from `git status` (scope-limited when even that overflows) instead of a full `git diff`, keeps the 128 MiB fingerprint budget strict (symbolic links included: no `readlink` once it is spent), narrows an overflowing listing by the static directory prefixes of the scope (brace globs such as `src/runtime/*.{ts,js}` stay exact through `matchesScope`), skips out-of-scope paths before they spend it, and never reads a signature change between different hashing algorithms as an edit.

## [0.3.1] - 2026-11-30

### Added

- **Host Oversight & `orch_status` Write Diff Summary (Minimal Option C)**: completed worktree `write` rows with `artifact_status: "complete"` optionally include `jobs[].worktree.changed_files_count` from live `changed_files.length` and `jobs[].worktree.diff_shortstat`, the validated ASCII final summary line of redacted `diff_stat` (at most 96 bytes; omitted for empty, malformed, or redacted captures). This adds no Git subprocesses or persistence schema changes; `BASELINE_FIRST` pagination preserves row selection, `cursor`, `next`, `plan_progress`, and `progress_summary`.
- Updated `skills/orchestrate/SKILL.md`, MCP server instructions, and `docs/AI_AGENT_GUIDE.md` with host intent-alignment checks before launch and integration against the original request and current artifact, plus low-token, trigger-gated wake-up triage: inspect `part: "files"` first and escalate to bounded `part: "diff"` or independent review only when unresolved. Guidance covers Git rename count nuances, the `auto_advance` caveat, and `shared`-write baselines using `git status --short --untracked-files=all`, `git diff --stat`, and `git diff --cached --stat`.

### Fixed

- Fixed the macOS `PATH_MAX` (1,024-byte `ENAMETOOLONG`) failure in `tests/unit/catalog-budget.test.ts` by keeping the real config file at a short path and reporting synthetic long paths through a `ConfigManager` proxy (`abef59a`).

## [0.3.0] - 2026-11-30

Execution envelopes and capability routing, tighten-only worker MCP policy with selective allowlists, worker ecosystem envelopes, multi-deliverable workflows with planner peer diagnostics, and MCP isolation hardening.

### Added

- **Execution Envelopes & Capability Routing**: truthful per-harness readonly execution envelopes (`read_scope`, `shell`), `subtasks[].requires` (`read_scope`, `external_read_paths`, `shell`), plan-local `CAPABILITY_MISMATCH` refusals before spawn (distinct from `DELEGATION_UNAVAILABLE`), and typed `access_denials` + `remediation` reporting.
- **Tighten-Only Worker MCP Policy & Selective Allowlist**: config-level `defaults.mcp_allowlist` and `harnesses.<id>.mcp_allowlist`, tighten-only per-run `inherit_mcp` / `mcp_allowlist` (widening fails with `SANDBOX_POLICY_VIOLATION`), selective `write`-mode enforcement across `codex`, `claude`, `opencode`, `dsh`, and `gemini` (fail-closed elsewhere and when `allow_unsandboxed_write = false`), and unconditional exclusion of the `agent-router` server by name or alias on enforced drivers.
- **Worker Ecosystem Envelopes**: truthful per-driver, per-mode `ecosystem_envelopes` (`instructions`, `skills`, `native_subagents`, `mcp_isolation`) surfaced in `orch_catalog` (compact `eco` codes + `detail: "full"`) and `agrmcp doctor` (JSON + text table), with wrapper-binary and flag-level downgrades.
- **Multi-Deliverable Workflows & Planner Peer Diagnostics**: declarative `workflow.deliverables` (2..6 peer items) with `layout: "per_deliverable" | "unified"`, cross-vendor `coherence` review with fair per-deliverable + terminal-verdict `<upstream_artifacts>` budgeting, new readonly `research_review` template, auto-enabled `visual_review` (`ui_review`) for UI roles, `explorer_roles` for `ultraplan`, per-edge `reviewIndependence`, and exact polynomial Dilworth/Konig + Hopcroft-Karp peer warnings (`peer_route_skew`, `peer_single_pass`).
- **Expanded Offline Test Suite**: grown to **80 files and 4,108 tests** (+731 tests over `v0.2.0`).

### Fixed

- Closed recursion depth gates on public mutating `orch_integrate` actions (`stage`, `apply`, `discard`) and `orch_cancel` (`RECURSION_BLOCKED`).
- Hardened readonly and selective MCP isolation across Codex (user, profile, standalone `$CODEX_HOME/<profile>.config.toml`, and trusted project `.codex/config.toml` layers including git worktrees) and DSH (bundle manifests, `--patch` ordering, URL-semantic native `cordis:include` resolution with per-tree ID isolation, group `config` replacement and composed `--dump-default-config` fail-closed handling), plus Claude, OpenCode, Gemini, and Copilot config layers.
- Rewrote multi-deliverable decomposition rules and synchronized `skills/orchestrate/SKILL.md`, `src/mcp/server.ts`, `docs/AI_AGENT_GUIDE.md`, `AGENTS.md`, and `README.md` / `README.ru.md` / `README.zh.md`.

## [0.2.0] - 2026-11-29

Persistent Plan DAGs, Worktree Refinery, Best-of-N tournaments, run observability, live progress visibility, and macOS process-tree hardening.

### Added

- **Persistent Plan DAGs & Ledger**: `orch_plan_preview` persists versioned plan graphs (`depends_on`, `allow_partial_failure`, `skip_on_upstream_failure`, `max_retries`, `expected_output`) to `ORCH_STATE_DIR/plans/` with `plan_ref` / `plan_id` validation, automatic topological scheduling, dependency context handoff, and atomic cross-process file locking.
- **Structured Output Contracts**: five built-in output schemas (`review_v1`, `design_consult_v1`, `patch_summary_v1`, `research_v1`, `test_report_v1`) validated via Zod with strict repair prompts, `expected_output` enforcement, and `orch_status` structured contract reporting.
- **Declarative Workflow Templates**: five built-in templates (`two_stage_review`, `fan_out_synthesize`, `plan_implement_review`, `best_of_n`, `spec_driven`) selectable in `orch_plan_preview` (`workflow`, `workflow_params`) with role-aware model routing and cross-vendor review guarantees.
- **Worktree Refinery (`orch_integrate`)**: seventh MCP tool (`check`, `merge`, `discard`) that validates dependency readiness, runs optional verification commands inside an isolated worktree, checks clean mergeability, applies patches safely, and cleans up integrated worktrees.
- **Blind Best-of-N Tournaments**: parallel multi-candidate execution with anonymized diffs (`candidate_a`, `candidate_b`, …) handed to a cross-vendor judge using `review_v1`.
- **Stuck-Loop Detector**: catches repetitive tool/output loops early and surfaces structured `STUCK_LOOP` failure reasons instead of burning timeouts.
- **Run Observability & Telemetry**: `agrmcp runs`, `agrmcp stats`, and `agrmcp worktrees [list|clean]` CLI commands, persistent per-run telemetry and token/cost accounting, and a read-only **Runs & Plans** tab in the Settings UI with DAG graph view, run timeline, log/diff drawer, cost analytics, and worktree inspection.
- **Live Worker Activity & Progress Visibility**: O(1) `ProgressTracker` with sanitized `current_step`, `JobPhase`, `getJobActivity()`, enriched `orch_status` (`activity`, `progress_summary`), dual-cap `describeProgress` formatting, early 1 s progress heartbeat, and pre-step visible narration guidance in `skills/orchestrate/SKILL.md` (`§4a`) and MCP server instructions.
- **Expanded Offline Test Suite**: grown to **62 files and 3,377 tests** (+692 tests over `v0.1.1`), covering Plan DAGs, contracts, workflow templates, Worktree Refinery, stuck-loop detection, CLI observability, Settings UI Runs & Plans, live progress visibility, and macOS/Windows process-tree edge cases.

### Fixed

- **macOS (`darwin`) process-tree termination**: replaced blocking `spawnSync("/bin/ps")` inside the polling loop with non-blocking asynchronous `execFile("/bin/ps", ["-axEww", "-o", "pid=,stat=,pgid=,command="])`, preventing `libuv` event-loop starvation during `SIGCHLD` zombie reaping on loaded macOS runners; added zombie-aware snapshot parsing, identity-verified escapee tracking across `SIGTERM`/`SIGKILL` with delivery-time `ESRCH` reconciliation, and a Darwin-scoped `DARWIN_KILL_WAIT_MS` (2,500 ms) while keeping Linux/Windows `KILL_WAIT_MS` at 1,000 ms.
- Adapter hardening across Claude, Codex, DSH, OpenCode, Pi, and vendor CLIs for structured streaming activity extraction and clean termination handoffs.

## [0.1.1] - 2026-11-28

Windows and cross-platform hardening release.

### Added

- Windows hardening: hidden headless spawns (`windowsHide: true`, no `detached` console flash) and `terminateWindowsTree`, which runs `taskkill` and then verifies through the Windows process table that no descendant survived.
- Antigravity `GEMINI_HOME` override and automatic discovery of T3 Code isolated profiles (`antigravity:t3:<id>`; `--target antigravity:primary` for primary-only repairs), with deduplication and symlink containment guards.
- Codex `SANDBOX_UNAVAILABLE` detection on Windows with 600 s harness cooldown, `details.hints`, and `agrmcp doctor` `platform_warnings` and `claude_readonly_forwarded_env`.
- Claude `readonly` (`--restricted`) forwarding of a strict allowlist of user-level `settings.json` auth/endpoint variables (group gate, repo/worktree rejection; proxy/CA/custom-header variables never forwarded).
- Expanded `AUTH_PATTERNS` / `FAILURE_CLASSES` (for example `Failed to authenticate: OAuth session expired`).
- Env-dir and config parity for OpenCode (explicit `OPENCODE_CONFIG`), DSH, Gemini (`GEMINI_CLI_HOME`), Pi, fx (`FX_HOME`), Qwen (`QWEN_HOME`), Kimi (`KIMI_CODE_HOME`), Codex top-level `profile`, and CLI limit discovery.
- Offline test suite grown to 52 files and 2,685 tests, including Windows process-tree, sandbox, env-case, and T3 profile coverage.

### Fixed

- Settings UI `argvEditor` now preserves whitespace inside arguments.
- Streaming and chunk-boundary secret redaction in Claude readonly output buffers.
- Windows environment-variable case handling across probes, adapters, and CLI limit discovery.

### Security

- OpenCode (V1/V2 JSONC, including `.opencode/`) and DSH (`cordis.patch.yml`, active profile patches, `@deepseek-ai/dsh-mcp-client` plugins) join `copilot` and `codex` in fail-closed MCP isolation.
- Claude `--restricted` stays intact: auth forwarding is allowlist-only, user-level only, and never reads project files.
- Codex Windows sandbox failures are reported, never worked around by weakening sandbox flags.

## [0.1.0] - 2026-11-27

First open-source release.

### Added

- Standalone `stdio` MCP server with six tools: `orch_catalog`, `orch_plan_preview`, `orch_run`, `orch_status`, `orch_logs`, and `orch_cancel`, with lenient input validation and structured `INVALID_INPUT` errors.
- 17 built-in CLI harness drivers (`claude`, `codex`, `dsh`, `pi`, `antigravity`, `opencode`, `gemini`, `cursor`, `grok`, `kiro`, `fx`, `muse`, `copilot`, `droid`, `qwen`, `kimi`, `vibe`) with per-driver sandbox guarantees and a `verified` / `experimental` contract level.
- Built-in two-layer TOML catalog: 43 models across 12 labs, 24 aliases, 23 canonical roles, and 8 presets, plus sparse user overrides with per-entity quarantine and fail-closed cold-start behavior (`CONFIG_INVALID`).
- Server-side plan validation with cross-vendor review warnings, a multi-model Design Gate (`intent: "design_consult"`), and strict opt-in for orchestration.
- Git worktree isolation for parallel `write` subtasks, same-model sharding, per-session concurrency, and non-blocking per-harness scheduling.
- Verbatim error reporting (`raw_error`), classified failure codes, `safe_to_reroute`, role-aware `suggested_alternatives`, session cooldowns, and automatic failover.
- Activity-aware timeouts, redacted `checkpoint.json` files, and progress-preserving retries with `error.resume`.
- Event-driven waiting through `orch_status` cursors and the `agrmcp wait` command (exit codes `0` terminal, `2` timeout, `130` cancelled).
- Unified `agrmcp` CLI: `mcp`, `setup`, `mcp install | status | uninstall`, `settings`, `doctor`, `models discover`, `wait`, `config`, and `skill`, with verified one-command setup for every detected CLI and drift detection.
- Automatic model discovery from local CLI config files and zero-token listing commands, with reviewable imports.
- Localhost Technical Ledger Settings UI with origin-bound request tokens, a strict nonce CSP, and EN / RU locales.
- Companion cross-CLI `orchestrate` skill, `AGENTS.md`, and an AI agent guide with setup playbooks.
- English, Russian, and Chinese READMEs.
- Offline test suite (47 files, 2,150 tests) and GitHub Actions CI for Linux, macOS, and Windows.
- npm package metadata, a clean build that removes stale `dist/` files, and a published file list limited to `dist/`, `defaults/`, `skills/`, `README.md`, and `LICENSE`.

### Security

- Argv-only process spawning, process-tree cleanup, `ORCH_DEPTH` anti-recursion, secret redaction, and worktree git-filter isolation.
- Settings UI: loopback-only binding, `Host` validation, one-time bootstrap token with a 5-minute TTL, `HttpOnly; SameSite=Strict` cookie, `Sec-Fetch-Site: same-origin`, and an `X-Orch-Token` required on all `/api/*` calls.
- Zero telemetry: no outbound network requests from the router itself.

[Unreleased]: https://github.com/nazavod777/agent-router-mcp/compare/v0.5.0...HEAD
[0.5.0]: https://github.com/nazavod777/agent-router-mcp/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/nazavod777/agent-router-mcp/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/nazavod777/agent-router-mcp/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/nazavod777/agent-router-mcp/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/nazavod777/agent-router-mcp/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/nazavod777/agent-router-mcp/compare/v0.1.1...v0.2.0
[0.1.1]: https://github.com/nazavod777/agent-router-mcp/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/nazavod777/agent-router-mcp/releases/tag/v0.1.0
