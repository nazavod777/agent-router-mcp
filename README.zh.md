<div align="center">

<img src="assets/hero.svg" width="800" alt="终端演示：agrmcp doctor 检查 CLI，orch_plan_preview 生成经过校验的路由表，智能体立即并行发起 3 个 orch_run，orch_status 报告 3/3 completed"><br><br>

<img src="assets/b-harnesses.svg" height="28" alt="18 个 CLI Harness"> <img src="assets/b-clients.svg" height="28" alt="适配任意 IDE 与独立 CLI"> <img src="assets/b-claude.svg" height="28" alt="Claude Code"> <img src="assets/b-codex.svg" height="28" alt="Codex CLI"> <img src="assets/b-dsh.svg" height="28" alt="DSH"> <img src="assets/b-pi.svg" height="28" alt="Pi"><br>
<img src="assets/b-nodejs.svg" height="28" alt="Node.js 22.12+"> <img src="assets/b-mcp.svg" height="28" alt="MCP stdio"> <img src="assets/b-worktree.svg" height="28" alt="git worktree"> <img src="assets/b-webui.svg" height="28" alt="local Web UI"> <img src="assets/b-license.svg" height="28" alt="MIT"><br><br>

<a href="README.md">🇬🇧 English</a> · <a href="README.ru.md">🇷🇺 Русский</a> · <a href="README.zh.md">🇨🇳 中文</a>

</div>

# 🧭 agent-router-mcp

> **面向任意 IDE 与独立 CLI 的通用本地 MCP 模型编排器** —— 可接入任何支持 MCP 的客户端（VS Code、Cursor、Windsurf、Zed、JetBrains、Claude Desktop、Antigravity 或终端 CLI），在 **18 个主流编程 CLI Harness** 之间按角色路由子任务：<img src="assets/c-claude.svg" height="20" align="absmiddle" alt="Claude Code"> <img src="assets/c-codex.svg" height="20" align="absmiddle" alt="Codex CLI"> <img src="assets/c-dsh.svg" height="20" align="absmiddle" alt="DSH"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> <img src="assets/c-antigravity.svg" height="20" align="absmiddle" alt="Antigravity"> <img src="assets/c-opencode.svg" height="20" align="absmiddle" alt="OpenCode"> <img src="assets/c-gemini.svg" height="20" align="absmiddle" alt="Gemini"> **Microsoft Freehand** <img src="assets/c-cursor.svg" height="20" align="absmiddle" alt="Cursor CLI"> <img src="assets/c-grok.svg" height="20" align="absmiddle" alt="Grok Build"> <img src="assets/c-kiro.svg" height="20" align="absmiddle" alt="Kiro CLI"> <img src="assets/c-fx.svg" height="20" align="absmiddle" alt="Vercel fx"> <img src="assets/c-muse.svg" height="20" align="absmiddle" alt="Muse Code"> <img src="assets/c-copilot.svg" height="20" align="absmiddle" alt="Copilot CLI"> <img src="assets/c-droid.svg" height="20" align="absmiddle" alt="Droid"> <img src="assets/c-qwen.svg" height="20" align="absmiddle" alt="Qwen Code"> <img src="assets/c-kimi.svg" height="20" align="absmiddle" alt="Kimi CLI"> <img src="assets/c-vibe.svg" height="20" align="absmiddle" alt="Mistral Vibe">，具备基于已校验计划的自主执行、git worktree 隔离与本地可视化设置界面。

`agent-router-mcp` 是完全独立的 `stdio` MCP 服务器，**不绑定任何特定 IDE 或前端界面**。它将精心校准的双层 TOML 模型目录（**18 个 harness、来自 12 家实验室的 45 款模型、24 个别名、25 个标准角色**，作为一个实时模型池读取）与跨 CLI 技能相结合。你的 IDE 或终端 CLI 不再把整项任务硬塞进单一模型，也不会静默派生子智能体；它先读取该模型池、自行选择路由，再生成一张经过校验的路由计划表 —— 模型、effort、读写模式、隔离方式、成本、沙箱保障与盲区提示 —— 随后立即并行启动子任务，不会打断你索要确认。只有当你明确要求先看计划或先做演练时才会暂停。

> [!NOTE]
> `agent-router-mcp` 本身**不发起任何外网请求**，也不会修改你的 CLI 二进制文件。它只调用你本机已安装并登录的 CLI，自动继承现有环境变量、代理设置和自定义 CA 证书。自定义 harness 与额外配置均可在本地通过 `agrmcp settings` 或 `~/.config/orchestrator-mcp/models.toml` 添加。

> [!TIP]
> **让你的编程智能体来完成配置。** 任何 AI 编程智能体（Claude Code、Codex、Gemini、Cursor 等）都可以替你安装、配置或定制本项目：只需让它阅读 [`AGENTS.md`](AGENTS.md) 和 [`docs/AI_AGENT_GUIDE.md`](docs/AI_AGENT_GUIDE.md) —— 其中包含带精确命令与校验步骤的分步操作手册。

## ✨ 特性

| 特性 | 说明 |
|---|---|
| 🧩 **18 个内置 CLI Harness** | `claude`、`codex`、`dsh`、`pi`、`antigravity`、`opencode`、`gemini`、`freehand`（Microsoft Freehand）、`cursor`、`grok`、`kiro`、`fx`、`muse`、`copilot`、`droid`、`qwen`、`kimi`、`vibe`，并支持本地自定义 harness |
| 🔍 **自动发现模型** | `agrmcp models discover`（以及设置界面中的 **发现模型**）列出已安装 CLI 已知的模型——可离线读取其自身的配置/缓存文件，或通过零 token 消耗的 CLI 列表命令按需获取——并将你选择的模型以可审查卡片的形式导入；发现未配置的模型时，`agrmcp doctor` 会输出离线提示 |
| 🚀 **一条命令完成配置** | `agrmcp setup --target all` 为本机检测到的每个 CLI 注册 MCP 服务器**并**安装 `orchestrate` 技能，随后回读两者进行校验；`agrmcp mcp install \| status \| uninstall` 只管理 MCP 条目，`agrmcp doctor` 会标出“技能已安装、MCP 缺失”这类不一致 |
| 🔌 **适配任意 IDE 与独立 CLI** | 标准 `stdio` MCP 服务器 —— 可接入 VS Code、Cursor、Windsurf、Zed、JetBrains、Claude Desktop 或任意独立终端 CLI |
| ⚡ **基于已校验计划的自主执行** | `orch_plan_preview` 构建并校验计划（跨厂商评审、worktree 隔离、沙箱检查）；随后智能体立即并行调用 `orch_run`，全程无需确认提示 |
| 🔒 **严格按需启用** | 编排器绝不会自行启动 —— 只有当你明确要求编排（编排器、多模型路由、swarm、`/orchestrate`）时才会调用 `orch_*` 工具；一旦提出要求，便自主运行，不再弹出启动确认 |
| 🏎️ **高效的 MCP 交互** | 内置 MCP 服务器 `instructions`、默认精简的 `orch_catalog`（默认 `detail: "brief"`）、根据 `plan_id` + `subtask_id` 自动补全 `orch_run` 参数，以及支持游标续读和进度通知的事件驱动 `orch_status` 等待 |
| 🔁 **原样错误与智能故障转移** | 失败任务保留经脱敏的原始提供方错误（`raw_error`）、分类 `code`（`QUOTA_EXCEEDED`、`RATE_LIMITED`、`PROVIDER_OVERLOADED`、`AUTH_REQUIRED`、`MODEL_UNSUPPORTED`、`CONTENT_REFUSAL`、`REVIEW_EXHAUSTED`、`PROMPT_TOO_LARGE` 等）、`failure_scope`、经校验的 `safe_to_reroute` 标志以及按角色匹配的 `suggested_alternatives`；智能体自主改道并在汇报中说明；`CONTENT_REFUSAL` 不触发冷却，且最多改道 1 次到独立厂商 |
| 🛰️ **执行信封与能力路由** | 每个 harness 如实声明只读信封（`read_scope`、`shell`）：`claude`/`antigravity` 只能读取 `cwd` 内部且没有 shell，`codex`/`dsh` 可读取主机路径并拥有受操作系统沙箱保护的只读 shell，`freehand` 在其原生沙箱通过验证后同样如此（Linux 的 `bwrap` 或 Landlock、macOS 的 Seatbelt、Windows 上的 WSL2；否则直接拒绝运行）；`subtasks[].requires`（`read_scope`、`external_read_paths`、`shell`）只会路由到满足条件的 harness，无法满足的运行会在任何进程启动之前以 `CAPABILITY_MISMATCH` 拒绝（而不是 `DELEGATION_UNAVAILABLE`），运行结果会给出带 `remediation` 的类型化 `access_denials` |
| 🧷 **仅可收紧的执行者 MCP 与生态信封** | 在强制 MCP 隔离的驱动上，除非配置启用（`inherit_mcp`），执行者不加载任何 MCP 服务器，`readonly` 不加载 MCP，agent-router 服务器本身始终被排除（没有 CLI 级强制隔离的驱动与包装程序报告 `mcp_isolation: "unverified"`）；`mcp_allowlist`（位于 `[defaults]` 或单个 harness）在 `codex`、`claude`、`opencode`、`dsh`、`gemini`、`freehand` 的 `write` 运行中把范围收窄到指定服务器（其他驱动一律拒绝）；单次运行的 `inherit_mcp` / `mcp_allowlist` 只能收紧配置（否则返回 `SANDBOX_POLICY_VIOLATION`）；`orch_catalog` 与 `agrmcp doctor` 中的 `ecosystem_envelopes` 按驱动和模式展示执行者是否保留 `instructions`、`skills`、`native_subagents` 与 `mcp_isolation`；没有单次运行 MCP 禁用参数的驱动（如 `antigravity`）在 `readonly` 中发出告警，并依赖 `ORCH_DEPTH` 递归门控 |
| 🔗 **显式续接任务与自动清理运行记录** | 执行者默认无状态。显式传入 `continue_from_job_id` 以及可选的 `context_id` 可在全部 18 个 CLI 之间传递最多约 12 KB 的上下文，跨厂商故障转移时也适用，除常规的单任务运行目录外不保留任何持久状态。`runs/` 中较旧的已结束运行记录会按保留规则自动清理。 |
| ⚡ **并行、分片与原生子代理** | 全局默认 `max_concurrency = 8`（按仓库会话计，见 `concurrency_scope`）/ `host_max_concurrency = 24` / `max_queue_size = 32`；按 harness 的并发上限从各 CLI 自身配置中读取（Linux、macOS、Windows）；通过 `subtasks[].shards`（1–8）在同一模型上分片；按 harness 非阻塞调度；受控的 CLI 原生子代理，每次调用只会被调低 |
| ♻️ **保留进度的重试** | 被中断、超时或失败的任务会保存已脱敏的 `checkpoint.json`（部分输出、工具轨迹、变更文件、有界 diff）；`TIMEOUT` 错误带有 `has_partial_progress` 与现成的 `error.resume` 调用，重试时会携带有界的 “Progress before stop” 交接继续执行 |
| 🕸️ **计划 DAG 与输出契约** | `depends_on`、`scope`、`acceptance` 将计划变成多个批次（wave），`orch_run({ plan_id, launch: "ready" })` 一次调用即可启动所有就绪节点；预览会对 `scope_overlap` 发出告警，已完成的写入者会报告 `scope_violations`；5 种内置输出契约（`findings`、`verdict`、`patch_report`、`plan`、`judge`）由服务器校验（Codex 另有原生 `--output-schema`），上游产物通过 `inputs` 作为不可信数据传递，且 `patch_report` 始终为 `self_reported` |
| 📒 **持久化计划账本与看门狗** | 每个计划都保存在磁盘上；`orch_status({ plan_id })` 在读取时计算 `plan_progress`（`waves`、`ready`、`blocked`、`unintegrated`、`unverified`、`stalled_jobs`）与现成的 `next_actions`，因此重启后的服务器或新会话都能从真实状态继续；可选的 `auto_advance`（最多 16 个子任务）绝不会越过 `orch_integrate` |
| 🧯 **计划预算、熔断器与经验证的 apply** | 持久化的单计划上限（`defaults.max_jobs_per_plan`、`max_wall_clock_sec_per_plan`、尽力而为的 `max_cost_usd_per_plan` 并附带 `cost_coverage`；默认全部关闭），计划的 `budget` 只能收紧它们：达到 `plan_wind_down_ratio`（默认 90%）后不再启动新节点，已开始的工作继续完成；达到 100% 时计划以 `BUDGET_EXHAUSTED` 停止；`kill_after_consecutive_failures` 以 `PLAN_HALTED` 停止持续失败的计划；`orch_integrate` 的 `record_verification` 把真实检查结果绑定到确切的暂存提交，可选的 `defaults.require_verified_apply` 在没有该记录时拒绝 `apply`（`VERIFICATION_REQUIRED`） |
| 🧭 **无预设模型池与统一准入网关** | `orch_catalog` 以紧凑的列式 `pool: { cols, rows }` 返回整个就绪模型池（共享字符串收录在 `dict` 中），可用 `roles` + `top` 收窄，或展开为丰富卡片（`description`、`role_fit`、`capabilities`、`modalities`、`effort_profile`、`benchmarks`、`price`、`speed_tier`、`freshness`、`avoid_roles`）；宿主编排器在 `orch_plan_preview` 中自行选择路由（每个子任务的 `model` / `harness` / `effort`、按角色的计划级 `routes`、锦标赛的 `candidate_routes`），未指定的部分由确定性的模型池排序补全（`role_fit`、`[roles.<role>].prefer_models`、厂商独立性、新鲜度、成本、速度、`effort_profile`；绝不隐式选择 `max`）；每条路由（显式、`route`、`pool`、`reroute`）都要通过同一个准入网关：角色质量下限（`defaults.enforce_role_floors`，默认开启；裁决类角色需要经核实的 `medium` 及以上 effort，`"default"` 这类无法排序的 effort 会失败，除非 `effort_profile.rank` 做了映射）、模型级 `avoid_roles`，以及可选的运维方上限（`max_cost_tier`、`max_effort`、`allowed_models`、`allowed_vendors`）；就绪的宿主 harness 是普通执行者，回避宿主厂商只适用于独立顾问、法定数与作者–评审者配对 |
| 🪪 **角色人格与偏好** | 全部 25 个角色内置 `<role_brief>` 章程，可选的运维方人格文件（`[roles.<role>]`，4 KiB，绝不来自仓库）、每个角色的 `prefer_models`，以及 `skill_hints`（仅限原生支持技能的 harness，否则为 `skill_hint_unavailable`）；盲评裁判保持中立 |
| 🔀 **节点改道、可选跳过与检出隔离** | `orch_run({ plan_id, subtask_id, reroute: true })` 就地替换单个失败或不可用节点的路由（省略 `model` 则取模型池中下一个合格模型），受每节点持久计数 `defaults.max_node_reroutes`（默认 4）约束；`TIMEOUT` 之后绝不改道；`subtasks[].optional` 加 `orch_cancel({ plan_id, subtask_id, skip: true, reason })` 可持久跳过空闲的可选只读叶子节点；进程树终止未获确认时会持久隔离该检出（`CHECKOUT_QUARANTINED`），直到本地运维方运行 `agrmcp worktrees quarantine clear`；计划的 `integration_gates` 与服务器核验的锦标赛胜者会在 `check`、`stage` 和 `apply` 上强制执行（所需评审或非锦标赛裁判待定、被拒或已过期时返回可重试的 `DEPENDENCY_PENDING`；计划中缺失的关卡、无法识别的候选或无法读取的计划账本返回 `INTEGRATION_GATE_BLOCKED`；非胜出候选返回不可重试的 `TOURNAMENT_NOT_WINNER`，包括决定性裁判尚未得出胜者或其选择已过期的情况） |
| 🧬 **声明式工作流与 Best-of-N 锦标赛** | 6 个模板 —— `design_consult`、`ultraplan`、`two_stage_review`（先审规格符合度，再审代码质量）、`spec_driven`、`tournament`、`research_review` —— 会展开为普通且可检查的节点；`workflow.deliverables` 让 2..6 个同类交付物各自走一条统一的流水线（`layout: "per_deliverable"`）或共用一条流水线（`"unified"`），并以跨交付物的 `coherence` 审查收尾，而不是按模型逐个分发（预览会告警 `peer_route_skew` / `peer_single_pass`）；`candidates: 2..4` 在各自独立的 worktree 中运行相互竞争的写入尝试，可选的 `angles` 为每个候选指定各自的起始思路（对裁判隐藏），盲评裁判比较匿名化的 `A`/`B`/`C`/`D` 补丁（可以回答 `none`） |
| 🎚️ **审查模式、风险等级与法定数等待** | `workflow.review_mode`（`sequential`、`parallel`、`unified`）与 `workflow.tier`（`fast`、`standard`、`high_stakes`），服务器会为关键路径计算最低等级；`subtasks[].complexity`（`fast`、`standard`、`deep`）默认只调整推理强度，配置了 `effort_tiers` 时还可能切换模型，且绝不作用于 `review`、`spec_review`、`security`、`judge` 角色；持久化按产物谱系计轮（`defaults.max_review_rounds = 3` 基础轮 + 最多 1 轮赢取的跨厂商确认轮，绝对上限 4，并带 `no_op_repair` / `stalled` 早停），超出时以 `REVIEW_EXHAUSTED` 停止（上报用户，绝不自动批准）；第 2 轮及之后的增量审查会注入按范围过滤的轮间 `<delta_review_packet>`、fail-closed 显式关闭核验与同模型 `effort: "medium"` 降档（`subtasks[].delta_review`）；范围较宽的审查会在规划阶段得到 `suggested_slicing`；`until: "quorum"`（`orch_status`、`agrmcp wait --until quorum`）在足够多的独立 readonly 顾问完成后唤醒，且绝不取消落后者 |
| 🏭 **Worktree integration（`orch_integrate`）** | `check → stage → apply \| discard` 基于覆盖二进制与未跟踪文件的 `result_commit` 合入已完成的 worktree 任务：先在暂存树中验证，仅以未提交改动的形式应用到干净的目标路径，绝不提交或 stash（`defaults.allow_integrate_apply` 可禁止 `apply`）；可选的 `defaults.dirty_worktree_snapshot` 让 worktree 从脏检出的快照启动（集成时重新校验，撤销点保存为 `refs/orch/undo/<id>`），可选的 `defaults.worktree_seed` 为 worktree 预置被 git 忽略的依赖目录（如 `node_modules`；使用 reflink 或 readonly 符号链接，绝不使用 hardlinks） |
| 🌀 **语义级卡死循环检测** | `defaults.stuck_detection`（默认 `warn`，另有 `terminate`、`off`）可识别重复动作、重复错误、A/B 往复循环以及无进展的自言自语；`warn` 附加 `stall_signal`，`terminate` 将任务以 `TIMEOUT` 与 `timeout_kind: "loop"` 结束并附带现成的 `error.resume`；可重试的运行中失败会带有 `has_partial_progress` 与 `partial_checkpoint_job_id`，使改派保留已完成的工作 |
| 📣 **可见进度与实时活动** | 技能（§4a）与服务器 `Progress:` 指令要求智能体在每次启动或等待之前，在可见的聊天通道（而不是仅在隐藏的思考中）说明将要启动或等待的内容，并在每次唤醒时汇报各个阶段；`orch_status` 中的每个任务带有各自的实时 `activity`（`phase`、`turns`、`tool_calls`、`last_tool`、`last_output_ms_ago`）和扁平的 `last_output_ms_ago`，响应还可能附带可选的顶层 `progress_summary`（受预算限制，最先被丢弃），长时间等待会提前发送 `notifications/progress` 心跳；任务还会报告 `phase_timings`、`selection_source` 以及仅告警的 `budget_pressure` |
| 📊 **运行可观测性** | `agrmcp runs`、`agrmcp stats` 与 `agrmcp worktrees [list\|clean]` 可查看运行记录、计划摘要、token 与成本汇总以及遗留的 worktree；`agrmcp runs timeline <plan_id>` 从只追加的日志中回放单个计划的控制决策；设置界面的 **Runs & Plans** 标签页展示计划 DAG、带日志与 diff 抽屉的运行时间线、成本与 token 分析以及 worktree |
| 🧾 **宽松的 MCP 入参校验** | 全部 7 个工具都接受可选字段为 `null`、字符串形式的数字/布尔值、单值或逗号分隔的列表以及别名；未知参数会连同最接近的键名提示一起在 `ignored_arguments` 中返回；缺少必填参数时返回结构化的 `INVALID_INPUT`，附带 `details.missing` 与 `details.example` |
| 🌐 **默认英文，可选俄文** | 目录、规划器、技能与设置界面默认使用英文；通过 `locale: "ru"`（或 `[defaults] locale = "ru"`）以及设置界面中可持久保存的 **EN / RU** 切换器启用俄文 |
| 🌿 **Git worktree 隔离** | 并行 `write` 子任务在 `ORCH_STATE_DIR` 下的独立 worktree 中运行，互不覆盖工作区改动 |
| 🧠 **反炒作默认目录** | 12 家实验室 45 款模型与 25 个角色，写明真实短板、跨厂商评审机制、未安装 CLI 自动回退并避开 `max` 陷阱 |
| 🎛️ **Technical Ledger 本地设置界面** | 零依赖本地 Web 编辑器（`agrmcp settings`），提供运维表格、实时 harness 健康状态与委派就绪情况、旧版预设键弃用提示横幅（预设标签页已移除）、按组展示的 `[defaults]` 编辑器（路由策略、计划预算、角色人设以及 v0.4.0 的 CLI-only 默认项 `max_review_rounds`、`dirty_worktree_snapshot`、`worktree_seed`、`require_verified_apply` 不在编辑器中：请通过 `agrmcp config set` 或 `models.toml` 配置）、模型发现审查抽屉、感知驱动的 harness 与模型字段、自定义主题下拉菜单、带状态的常驻保存栏、保存规则提示、favicon 图标、`/` 搜索、只读的 **Runs & Plans** 标签页及严格的离线 nonce CSP |
| 🛡️ **受控安全执行** | 纯 argv 启动（无 shell）、`ORCH_DEPTH` 防递归、二进制身份校验（`fx`/`agent`）、严格 `readonly` 校验、进程组与孙进程回收、密钥脱敏以及输出上限保护 |
| 🧪 **全离线测试套件** | 104 个测试文件共 6,812 项测试，覆盖全部 18 个驱动、Windows 进程树 / 沙箱 / 环境变量大小写 / T3 Code 配置档案、模拟 CLI 集成、无预设模型池排序 / 统一路由准入 / 角色质量下限 / 旧版预设兼容垫片、节点级重选与可选跳过、持久化工作区隔离、集成闸门清单与锦标赛胜者校验、计划 DAG / 工作流模板 / 输出契约 / Best-of-N / 死循环检测 / Worktree integration、持久化谱系收敛账本与增量审查数据包、`agrmcp setup` / `agrmcp mcp` 配置编辑器、按会话并发与基于活动的超时、Web UI 安全与运行面板、目录字节预算、文档 TOML 示例、`agrmcp wait` / `runs` / `stats` / `worktrees`、CLI 限制发现、模型发现、配置隔离、检查点、宽松的 MCP 入参校验、`CONTENT_REFUSAL` 改道、审查模式与等级、脏工作树快照、法定数等待、计划预算 / 熔断器 / 验证证据 / 计划时间线与真实 `stdio` MCP 冒烟检查 |

## 🎯 解决什么问题

在多个专用编程 CLI 之间拆分复杂工程任务，同时牢牢掌控成本、沙箱边界与文件修改：

<div align="center">
<img src="assets/before-after.svg" width="720" alt="使用前：单一模型包办一切，存在盲区、高成本与文件冲突。使用后：一份经过校验的计划将各子任务精准路由到合适 CLI 与模型，并在独立 worktree 中运行。">
<br><sub>工作流与效果示意图，并非真实截图。</sub>
</div>

| ✅ 解决 | ❌ 不解决 |
|---|---|
| 按角色匹配最合适的模型、CLI 与 effort，透明展示成本与已知短板 | 不充当 LLM API 网关或代理 —— 仍需使用你自己的本地 CLI 与登录态 |
| 用独立 git worktree 隔离并行 `write` 子智能体 | 不会在背后提交、stash 或合并 —— `orch_integrate` 仅在显式 `apply` 时、在主智能体验证之后，以未提交改动的形式合入干净路径上的 worktree 结果 |
| 用自动跨厂商评审告警避免同厂商模型盲区 | 无法绕过上游 CLI 的速率限制、订阅配额或服务故障 —— 只会绕开它们改道执行 |
| 不改动仓库默认目录即可可视化微调配置（稀疏用户覆盖 + 一键重置） | 默认不会强制每次运行都使用已校验计划 —— 技能始终先预览，但只有设置 `require_plan_id = true`（默认 `false`）时，服务器才会强制 `orch_run` 携带有效的 `plan_id` |
| 在配额耗尽、速率限制、服务过载或登录失效时改道到健康的 harness，并保留原样错误 | 不会静默回退 —— 每次改道都显式进行、经过计划校验，并附原始 `raw_error` 汇报 |

## 🚀 安装

先构建一次项目，再运行 `agrmcp setup`，一步注册 `stdio` MCP 服务器并为你使用的 CLI 安装配套技能；也可按下方配方手动注册服务器。请将下方命令中的 `/abs/path/to/agent-router-mcp` 替换为仓库的绝对路径。

<table>
<tr><td width="260"><img src="assets/c-nodejs.svg" height="20" align="absmiddle" alt="Node.js"> <img src="assets/c-npm.svg" height="20" align="absmiddle" alt="npm"><br><sub>编译 TypeScript 与可选全局命令链接</sub></td><td>

```bash
git clone https://github.com/nazavod777/agent-router-mcp.git && cd agent-router-mcp
npm install
npm run build        # 将 TypeScript 编译到 dist/ 并打包设置界面
npm link             # 可选：全局安装唯一的命令 `agrmcp`
```

</td></tr>
<tr><td width="260"><img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="一条命令完成配置"><br><sub><b>推荐：</b>一步完成 MCP 注册 + 技能安装，并按 CLI 逐一校验</sub></td><td>

```bash
agrmcp setup --target all     # 本机检测到的全部 CLI（或：--target claude、--target gemini 等）
agrmcp setup --dry-run        # 仅预览；--force 会覆盖已禁用或他人的 "orchestrator" 条目
agrmcp mcp status --check     # 出现不一致时退出码为 1（例如已装技能但缺少 MCP）
```

</td></tr>
<tr><td width="260"><img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="任意 MCP IDE"><br><sub>手动：任意 IDE / MCP 客户端（VS Code、Cursor、Windsurf、Zed、JetBrains、Claude Desktop）</sub></td><td>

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
<tr><td width="260"><img src="assets/c-claude.svg" height="20" align="absmiddle" alt="Claude Code"><br><sub>手动：Claude Code（<code>-s user</code> = 所有项目；省略则仅当前项目）</sub></td><td>

```bash
claude mcp add -s user orchestrator -- "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
```

</td></tr>
<tr><td width="260"><img src="assets/c-codex.svg" height="20" align="absmiddle" alt="Codex CLI"><br><sub>手动：Codex CLI</sub></td><td>

```bash
codex mcp add orchestrator -- "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
```

</td></tr>
<tr><td width="260"><img src="assets/c-antigravity.svg" height="20" align="absmiddle" alt="Antigravity"> <img src="assets/c-gemini.svg" height="20" align="absmiddle" alt="Gemini"><br><sub>手动：Antigravity 或 Gemini CLI（<code>--scope user</code> = 所有项目）</sub></td><td>

```bash
# Antigravity 读取 ~/.gemini/config/mcp_config.json（旧路径：~/.gemini/antigravity/mcp_config.json；GEMINI_HOME 可覆盖 ~/.gemini）
# `agrmcp setup` 还会发现 T3 Code 隔离配置档案（antigravity:t3:<id>）；--target antigravity:primary 仅修复主配置
agy mcp add orchestrator -- "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
gemini mcp add --scope user orchestrator "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
```

</td></tr>
<tr><td width="260"><img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> <img src="assets/c-opencode.svg" height="20" align="absmiddle" alt="OpenCode"><br><sub>手动：Pi 或 OpenCode</sub></td><td>

```bash
# Pi >= 0.99.0 内置 MCP 客户端，读取 ~/.pi/agent/mcp.json
pi mcp add orchestrator -- "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
# OpenCode：交互式添加，或编辑 opencode.json / opencode.jsonc（允许注释）：
#   V2 -> "mcp": { "servers": { "orchestrator": ... } }    V1 -> "mcp": { "orchestrator": ... }
opencode mcp add
```

</td></tr>
<tr><td width="260"><img src="assets/c-dsh.svg" height="20" align="absmiddle" alt="DSH"><br><sub>手动：添加到 ~/.dsh/cordis.patch.yml</sub></td><td>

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
<tr><td width="260"><img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="Microsoft Freehand"><br><sub>Microsoft Freehand：<code>$FREEHAND_HOME/config.json</code>（默认 <code>~/.freehand</code>）；必须设置 <code>persistent: true</code></sub></td><td>

```bash
agrmcp setup --target freehand   # 写入带 "persistent": true 的 mcp_servers.orchestrator，并把技能装到 $FREEHAND_HOME/skills/
# 手动："mcp_servers": { "orchestrator": { "command": "/abs/path/to/node",
#   "args": ["/abs/path/to/agent-router-mcp/dist/cli/main.js", "mcp"], "persistent": true } }
# Freehand 守护进程：空闲 300 秒超时，单次调用 120 秒超时 -> 用 orch_status({ ..., wait_ms: 90000 }) 等待
```

</td></tr>
<tr><td width="260"><img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="Skill"><br><sub>管理 MCP 条目、技能并检测 CLI</sub></td><td>

```bash
agrmcp mcp install [--target <cli>|all] [--dry-run] [--force] [--json]  # 仅 MCP 条目
agrmcp mcp status [--target <cli>|all] [--check] [--json]               # missing / current / stale / disabled / conflict / invalid
agrmcp mcp uninstall [--target <cli>|all] [--dry-run] [--force]         # 仅移除 orchestrator 条目
agrmcp skill install                 # 仅技能：4 个核心 CLI 及本机检测到的其他 CLI
agrmcp skill install --target gemini # 仅安装技能到指定 CLI
agrmcp doctor                        # 18 个 harness + “MCP client registrations”表
```

</td></tr>
</table>

> [!TIP]
> `agrmcp setup` 与 `agrmcp mcp install` 始终写入 `node` 的绝对路径以及当前构建的 `dist/cli/main.js`（原子写入，并备份原文件），`--target all` 只选择本机检测到的 CLI；若条目指向其他构建，`agrmcp mcp status` 会报告 `stale`。要手动写入条目？在 GUI 客户端中请把 `command` 写成 `node` 的绝对路径（`$(command -v node)`；Windows PowerShell 中为 `(Get-Command node).Source`），因为它们常常读不到 nvm/asdf 的 `PATH`，切勿依赖裸 `node`；VS Code 使用顶层键 `"servers"`，Zed 使用 `"context_servers"`，而不是 `"mcpServers"`。未执行 `npm link` 时，本 README 中凡是写 `agrmcp` 的地方，都改用 `node "/abs/path/to/agent-router-mcp/dist/cli/main.js"`（例如 `node "/abs/path/to/agent-router-mcp/dist/cli/main.js" doctor`）。执行 `npm link` 后，可以直接使用 `agrmcp mcp` 替代 `node "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp`。从旧版本升级？现有 CLI 配置中旧的 `orchestrator-mcp` / `orch mcp` 条目会由 `agrmcp setup` 自动迁移（无需 `--force`），`agrmcp doctor` 会标出过期的全局 `orch` / `orchestrator-mcp` / `orchestrate-settings` 符号链接，请将其删除。升级步骤：`git pull && npm install && npm run build && npm link`，然后执行 `agrmcp setup --target all && agrmcp mcp status --check`，并删除 `agrmcp doctor` 标出的符号链接。对于 `dsh`，可用 `dsh --profile <配置名> --dump-config` 检查合并结果。`agrmcp skill install --target all`（不带 `--target` 时同样是默认行为）只安装技能，不会改动任何 MCP 条目：它总会写入 4 个核心目录（`claude`、`codex`、`dsh`、`pi`，必要时创建），以及本机检测到的其他受支持 CLI（其可执行文件在 `PATH` 中，或其自身配置目录非空），因此未安装的 CLI 不会在 `$HOME` 里留下空目录。若要同时得到 MCP 条目和技能，请运行 `agrmcp setup`。

### 📋 环境要求

- <img src="assets/c-nodejs.svg" height="20" align="absmiddle" alt="Node.js"> **22.12+** 与 <img src="assets/c-npm.svg" height="20" align="absmiddle" alt="npm">（TypeScript 5.9，ESM）；贡献者运行测试需要 Node.js `>= 22.12`（或 `^24` / `>= 26`），因为 Vitest 5 有此要求
- <img src="assets/c-git.svg" height="20" align="absmiddle" alt="Git"> 用于以隔离 `worktree` 模式运行 `write` 子任务
- 至少安装并登录下方 18 个受支持编程 CLI 中的一个
- <img src="assets/c-linux.svg" height="20" align="absmiddle" alt="Linux"> 主要验证系统（支持基于 `/proc` + `ORCH_JOB_CHAIN` 的孙进程彻底回收）；<img src="assets/c-macos.svg" height="20" align="absmiddle" alt="macOS"> 使用 POSIX 进程组，<img src="assets/c-windows.svg" height="20" align="absmiddle" alt="Windows"> 使用 `taskkill /T` 而非进程组（见[限制](#%EF%B8%8F-限制)）

## 🔌 支持的 Harness（18 个内置驱动）

权威定义见 [`src/drivers.ts`](src/drivers.ts)。18 个 harness 在 [`defaults/catalog.toml`](defaults/catalog.toml) 中均默认启用；当存在已安装的替代项时，`orch_plan_preview` 会自动跳过未安装的 CLI。

| Harness | 二进制名 | 契约状态 | Readonly | Write | Prompt 传递 | Effort | MCP 隔离 |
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
| <img src="assets/c-fx.svg" height="20" align="absmiddle" alt="Vercel fx"> `fx` | `fx` | `experimental` | `unsandboxed` *(禁用)* | `unsandboxed` | argv | native | none |
| <img src="assets/c-muse.svg" height="20" align="absmiddle" alt="Muse Code"> `muse` | `muse` | `experimental` | `tool_allowlist` | `unsandboxed` | 0600 文件 | none | none |
| <img src="assets/c-copilot.svg" height="20" align="absmiddle" alt="Copilot CLI"> `copilot` | `copilot` | `experimental` | `tool_allowlist` | `unsandboxed` | argv | none | none |
| <img src="assets/c-droid.svg" height="20" align="absmiddle" alt="Droid"> `droid` | `droid` | `experimental` | `tool_allowlist` | `unsandboxed` | 0600 文件 | native | none |
| <img src="assets/c-qwen.svg" height="20" align="absmiddle" alt="Qwen Code"> `qwen` | `qwen` | `experimental` | `tool_allowlist` | `unsandboxed` | stdin | none | flag |
| <img src="assets/c-kimi.svg" height="20" align="absmiddle" alt="Kimi CLI"> `kimi` | `kimi` | `experimental` | `tool_allowlist` | `unsandboxed` | argv | none | none |
| <img src="assets/c-vibe.svg" height="20" align="absmiddle" alt="Mistral Vibe"> `vibe` | `vibe` | `experimental` | `tool_allowlist` | `unsandboxed` | argv | none | none |

> [!IMPORTANT]
> **`verified`** 表示参数、输出格式与探测命令均已在 Linux 上对着真实 CLI 实测通过。**`experimental`** 表示依据官方文档与离线模拟夹具实现；`orch_plan_preview` 会清晰提示，并在自动回退时优先选择 `verified` 驱动。共有 8 个 `verified` 驱动（`claude`、`codex`、`dsh`、`pi`、`antigravity`、`opencode`、`gemini`、`freehand`）和 10 个 `experimental` 驱动。由于 `fx` 尚无经验证的只读策略，所有 `fx` 的 `readonly` 任务都会在启动前被 `SANDBOX_POLICY_VIOLATION` 拦截。`freehand` 只有在 `agrmcp doctor` / 探测对原生沙箱完成自检后才声明只读 `os_sandbox`：Linux 的 `bwrap`（当 `bwrap` 或非特权用户命名空间不可用时自动回退到 Landlock + `seccomp-bpf`）、macOS 的 Seatbelt（`/usr/bin/sandbox-exec`），或在 Windows 上通过 WSL2；没有经过验证的沙箱时，其 `readonly` 运行会以 `SANDBOX_UNAVAILABLE` 直接拒绝。其 `write` 模式为 `unsandboxed`（建议使用 `isolation: "worktree"`），并且需要 POSIX bash（Windows 上通过 WSL2 桥接）。

## ⚙️ 工作原理

```mermaid
flowchart LR
    U([👤 用户]) --> H["🧠 主 CLI<br/>+ SKILL.md"]
    H --> P["🗺️ orch_plan_preview<br/>已校验计划 + 告警"]
    C["📚 orch_catalog<br/>默认精简"] -. "仅用于手动选型" .-> P
    P -- "自动修正告警" --> P
    P --> R["⚡ orch_run × N<br/>并行，参数取自 plan_id"]
    R --> S["📡 orch_status<br/>until: any_terminal"]
    S -. "失败：raw_error +<br/>exclude_harnesses" .-> P
    S --> I["✅ 运行真实检查，<br/>再 orch_integrate<br/>check → stage → apply"]
```

完整协作流程定义在 [`skills/orchestrate/SKILL.md`](skills/orchestrate/SKILL.md)：

1. **自主判断** —— 智能体根据实际任务与实时 MCP 能力自行决定独立完成还是委派、如何拆分工作以及适合哪些角色与工作流；不由任何固定的子任务、文件或顾问数量决定。硬性不变量始终有效：严格按需启用、绝不提交或 stash、绝不削弱沙箱，也绝不为了多一个厂商而把关键角色路由到其质量下限以下。主智能体不会预先读取大文件，由执行者直接读取。
2. **`orch_catalog` → `orch_plan_preview`** —— 智能体先读取实时模型池（`orch_catalog`，默认简要：`pool: { cols, rows }`，可用 `roles` + `top` 收窄，或通过 `models` / `detail: "full"` 获取丰富卡片），再调用 `orch_plan_preview` 并自行选择路由（每个子任务的 `model` / `harness` / `effort`、按角色的计划级 `routes`、锦标赛的 `candidate_routes`）；未指定的路由由确定性的模型池排序补全。预览拆分子任务并生成计划：模型、effort、`readonly`/`write` 模式、隔离方式、相对成本、沙箱保障与告警（卡片过期、`max` 高成本、无沙箱写入、实验性驱动、同厂商自审、角色下限与运维方策略拒绝）。已淘汰的 `preset` 参数会被接受但忽略（`LEGACY_PRESET_ARGUMENT_IGNORED`）。
3. **依据诊断行动** —— 智能体阅读预览告警与 `alternatives`（同厂商自审、缺失或未登录的 harness、无沙箱写入、成本、角色质量下限诊断），仅在改动能改进计划时重新预览，把 `override` 视为明确的例外，并在汇报中说明改动。
4. **自主启动** —— 在同一轮中通过并行 `orch_run({ plan_id, subtask_id, prompt, cwd, async: true, client_request_id })` 启动全部独立子任务；harness、模型、effort、模式与隔离方式从已保存的计划中自动补全。不会索要确认 —— 仅当你明确要求先看计划、演练或成本估算时才暂停。
5. **高效等待** —— 主机支持异步 Shell 通知时，优先使用 `agrmcp wait --job <id> [--job <id> ...]`：启动异步 `orch_run` 任务和一条后台等待命令，收到通知后继续。否则调用 `orch_status({ plan_id, wait_ms: 600000, until: "any_terminal" })`；服务器会根据主机超时自动调整等待时间，支持时发送 `notifications/progress`，并在 `next.args` 中返回不透明的 `cursor`；MCP 客户端提供 `_meta.progressToken`，并接收服务器发出的 `notifications/progress` 心跳。只要返回了 `next`（包括已完成任务被截断时），即当 `pending_count > 0 || unseen_count > 0` 时，就按 `next.args` 继续调用。完成事件会唤醒调用；时间接近的完成可能合并约 1.5 秒。两种方式都不需要轮询循环；用 `orch_logs` 查看输出，用 `orch_cancel` 取消任务。
6. **原样错误与智能改道** —— 失败任务返回原样 `raw_error`、`code`、`failure_scope`、`safe_to_reroute` 与 `suggested_alternatives`；智能体通过 `orch_run({ plan_id, subtask_id, reroute: true })` 仅为该节点改道（受 `defaults.max_node_reroutes` 约束，`TIMEOUT` 绝不改道），无需确认 —— 详见下文。
7. **验证与集成** —— 主智能体读取结果，运行项目真实检查（执行者的 `patch_report.checks_passed` 仅为 `self_reported`），通过 `orch_integrate` 合入 worktree 结果（`check` → `stage` → 验证暂存树 → `apply`，绝不提交或 stash），集成成功后才清理 worktree，并给出包含故障转移链的最终路由表。

**严格按需启用与多模型 Design Gate：** 技能与 MCP 服务器指令只有在你明确提出时才会进入编排流程。在对外部契约、安全/沙箱边界、持久化结构或故障转移/并发语义做重大修改之前，智能体可以先按完整流程咨询来自其他厂商的只读顾问（人数与视角按决策的风险自行选择）：`orch_plan_preview({ intent: "design_consult", host_vendor?, ... })` → 用 `orch_run` 启动顾问 → 用 `orch_status({ plan_id, until: "all_terminal" })` 等待全部结束 → 在编写代码前综合其意见并记录决策。局部、可回退的修复跳过此步骤。

### 🔁 原样错误与智能故障转移

任务失败或超时后，`orch_status` 与 `orch_run` 返回结构化的 `error`，而不是笼统的 “failed”：

| 字段 | 含义 |
|---|---|
| `code` | 分类后的原因：`QUOTA_EXCEEDED`、`RATE_LIMITED`、`PROVIDER_OVERLOADED`、`AUTH_REQUIRED`、`MODEL_UNSUPPORTED`、`CONTENT_REFUSAL`、`CLI_NOT_FOUND`、`HARNESS_UNAVAILABLE`、`PROMPT_TOO_LARGE`、`TIMEOUT`、`NON_ZERO_EXIT`、`PARSE_ERROR`、`CAPABILITY_MISMATCH`、`DEPENDENCY_PENDING`、`ARTIFACT_COLLECTION_FAILED`、`INTEGRATION_CONFLICT`、`TARGET_DIRTY`、`REVIEW_EXHAUSTED` 等 |
| `raw_error` / `stderr_tail` | CLI 或提供方的原样错误，已脱敏，但在 `orch_status` 中绝不会被省略；`orch_status` 会把 `raw_error` 截断到 1,500 字节（完整的已保存输出请用 `orch_logs`） |
| `failure_scope` | `harness`（整个账号或 CLI：配额、登录、速率限制、过载）、`model`（仅该模型）或 `job`（仅本次运行） |
| `safe_to_reroute` | 重跑不会覆盖部分改动、且没有进程可能仍在运行时为 `true`：`readonly` 与 `worktree` 通常为 `true`，但进程树终止失败时在这里也会返回 `false`；`shared` 写入通过对比任务前后的 git 工作树状态来校验 |
| `suggested_alternatives` | 在健康 harness 上按角色匹配并排序的替代方案（`TIMEOUT` 不提供）；harness 级错误会排除失败的 harness，同时保持沙箱规则与跨厂商评审 |

**会话冷却：** harness 因 `QUOTA_EXCEEDED`、`AUTH_REQUIRED` 或 `CLI_NOT_FOUND` 失败时冷却 10 分钟；因 `RATE_LIMITED` 或 `PROVIDER_OVERLOADED` 失败时冷却 2 分钟；模型因 `MODEL_UNSUPPORTED` 失败时冷却 10 分钟；`CONTENT_REFUSAL`（提供方内容分类器拒绝了提示词）不触发冷却。冷却期间 `orch_plan_preview` 会带告警地避开降级的 harness 或模型；下次成功或传入 `refresh_health: true` 时解除。也可以通过 `exclude_harnesses` 与 `exclude_models` 显式排除：

```js
orch_plan_preview({ cwd, subtasks, exclude_harnesses: ["codex"] })  // codex 出现 QUOTA_EXCEEDED 之后
```

配套技能依据这些字段自主恢复（每个子任务最多改道 2 次；`CONTENT_REFUSAL` 最多 1 次，且只改道到既不是拒绝方厂商、也不是作者厂商的厂商，绝不在同一模型上重试相同提示词，也绝不被动分片）。改道前总会先确认 `safe_to_reroute: true`，即使在 `readonly` 与 `worktree` 中也是如此，因为进程树终止失败时在这里也会返回 `safe_to_reroute: false`。当 `safe_to_reroute: false` 时，会停止该子任务并向用户汇报：绝不改道到其他 harness，也绝不在同一检出中启动第二个并发写入者，因为进程树终止未得到确认时旧进程可能仍在写入；最终汇报会列出每条故障转移链及原始 `raw_error`。

**必须停止的情况与超时规则：** 返回 `DELEGATION_UNAVAILABLE`、计划报告 `launchable: false` 且 `blocked_reason: "DELEGATION_UNAVAILABLE"` 或 `delegation_status: "exhausted"`，或 `delegation_state` 为 `exhausted` 时，立即停止并告知用户；不要自行执行受阻子任务，也不要暗中更换委派方。仅限计划内的 `launchable: false` 且 `blocked_reason: "CAPABILITY_MISMATCH"`（`delegation_status: "available"`）不是必须停止的情况：请修正 `requires`、`override` 或数据准备后重新 preview。遇到 `TIMEOUT`，先检查进程终止告警：若进程终止失败（`safe_to_reroute: false` 且没有 `error.resume`），不要盲目续跑进已被污染的检出目录；否则原样发送 `orch_run(error.resume.args)`（其中含 `plan_id` 与 `subtask_id`，供 `require_plan_id = true` 的部署使用），在同一模型上续跑，并按 `error.timeout_kind` 处理：`soft` 允许增大 `timeout_sec`；`idle`（CLI 卡住）需先检查 `error.stderr_tail`、认证与配额，且续跑时不要增大 `timeout_sec`；`hard`（已达上限）则在同一模型上拆分工作；`loop`（卡死循环检测中止了重复执行的任务）则用点明该循环的更窄提示在同一模型上续跑。模型间传递的内容必须使用英文；回复用户时使用用户的语言。

任务超时默认为 900 秒，`high`、`xhigh` 和 `max` 推理强度下默认为 1800 秒；请省略 `timeout_sec`，由服务器自行选择。**基于活动的防超时：**`auto_extend_timeout = true`（默认）时，若流式任务在最近 `activity_window_sec = 180` 秒内有输出、stderr 或 CPU 活动，其软截止时间会被顺延 `timeout_extension_sec = 600` 秒，可反复顺延，直至 `max_timeout_sec` 的 3600 秒上限（`write` 任务最多顺延 `max_extensions = 2` 次，且仅在其持续修改 `scope` 内文件时顺延）；流式任务若持续 `idle_timeout_sec = 900` 秒无活动，则因空闲被提前终止（`0` 表示关闭空闲检测）；`strict_timeout: true` 会关闭延长，用于严格的墙钟时限。

### 🛰️ 执行信封与 `requires`

`readonly` 工作进程在不同 harness 上看到的并不是同一台机器。每个驱动声明只读运行能读取和执行什么；只声明启动参数能够强制保证的内容，其余一律为 `unknown`，已声明的需求永远不会被路由到这类 harness。

| Harness（readonly） | `read_scope` | `shell` |
|---|---|---|
| `claude`、`antigravity` | `cwd_only` | `none` |
| `codex`、`dsh` | `host_readable`（包含主机机密） | `readonly_sandboxed` |
| `freehand`（Linux 的 `bwrap`/Landlock、macOS 的 Seatbelt 或 Windows 上的 WSL2，自检通过；否则只读运行以 `SANDBOX_UNAVAILABLE` 拒绝） | `host_readable`（包含主机机密） | `readonly_sandboxed` |
| 其他驱动、包装器（`custom`，或任何非标准名称的二进制，例如通过路径指定） | `unknown`（`fx`：`unsupported`） | `none` / `unknown` |

简要的 `orch_catalog` 行带有紧凑的 `readonly_envelope`，`detail: "full"` 按模式给出 `execution_envelopes`，`orch_plan_preview` 的行带有 `execution_envelope` 与 `requires`。按任务需要声明，例如 `requires: { shell: "readonly", external_read_paths: ["/var/log"] }`（仅限 readonly；路径必须是绝对路径且位于 `ORCH_ALLOWED_ROOTS` 之内）；不写 `requires` 时路由保持不变。

**Microsoft Freehand 信封：** `readonly` 运行在 Linux `bwrap` 操作系统沙箱中；当 `bwrap` 或非特权用户命名空间不可用时，自动（无需额外依赖）回退到 Landlock ABI ≥ 3 + `seccomp-bpf` 与互补读取白名单（内核 ≥ 6.2，`x86_64`/`arm64`）；在 macOS 上使用原生 `/usr/bin/sandbox-exec`（Apple Seatbelt SBPL，无外部依赖，仅在通过负向对照自检后才升级）；在 Windows 上通过 WSL2（见本段末尾）。`bwrap` 布局（只读根目录 `/`、全新的 `/tmp`，被屏蔽的有：真实的 Freehand 主目录（`~/.freehand` / `$FREEHAND_HOME` 以及符号链接的 auth/config 目标）、编排器配置目录、编排器状态（`ORCH_STATE_DIR`）与同级运行目录（只暴露本任务私有的 `fh-home`，位于沙箱内隔离路径）、位于 `/tmp` 之外的主机 `TMPDIR`、合成的空 `HOME`（使 `bash -lc` 无法重新加载主机 `~/.profile` / `~/.bashrc` 中的机密），以及丢弃全部 capabilities 的 user/PID/IPC/UTS 命名空间；主机网络与只读的主机挂载仍可访问，因此只有自检通过后才是 `host_readable` + `readonly_sandboxed`），`write` 为 `unsandboxed`（任务私有的 `FREEHAND_HOME`、合成的空 `HOME`，以及只读 `0400` 的生成 `config.json`；建议使用 `isolation: "worktree"`）；生态信封中 `instructions` 与 `skills` 保持 `native`，`native_subagents` 为 `always_off`，`mcp_isolation` 在 `readonly` 中为 `enforced`、在 `write` 中为 `selective_allowlist`（每个允许的服务器在每个任务中以 `persistent: false` 运行；在 `write` 中这只是配置层面的纵深防御，并非内核对不受限 shell 的强制约束）。原生 `freehand-ai 0.1.3` 需要 POSIX bash，因此在 Windows 上，当发行版中已安装 WSL2、Freehand 与 Linux `bwrap`/Landlock 沙箱时，`agent-router-mcp` 会通过 WSL2（`wsl.exe`）桥接运行（任务主目录位于 ext4、凭据经 stdin 暂存、在 WSL 内终止进程组）；否则 `doctor` 与 `HARNESS_UNAVAILABLE` 会给出可操作的 WSL2 诊断。包装程序或任何 `extra_args` 都会把两种信封降级为 `unknown` / `unverified`。

| 情形 | 结果 |
|---|---|
| 被固定的 harness 或所有就绪 harness 都无法满足 `requires` | 预览行为 `launchable: false`，带计划内的 `blocked_reason: "CAPABILITY_MISMATCH"`；`delegation_status` 仍为 `available`，这不是 HARD STOP |
| `orch_run` 带有无法满足的 `requires` | 在任何槽位、worktree 或进程之前返回 `CAPABILITY_MISMATCH`（`retryable: false`、`safe_to_reroute: true`、按能力过滤的 `suggested_alternatives`）：零次启动，不触发冷却 |
| `cwd_only` 模型必须看到主机数据 | 把副本放进 `cwd` 内，或通过 `inputs` 传递来自 `codex`/`dsh` 节点的摘录 |
| 提示词在 `cwd_only`/无 shell 的行上提到 `/var/log/...` 或 `journalctl` | 仅警告提示，不会阻止 |
| 工作进程的工具调用被拒绝 | `result.access_denials`（类型化分组、已脱敏样本）与 `result.remediation`；`fail` 裁决伴随拒绝时会加上 `verdict_may_reflect_access_block`，且不改变状态、不触发冷却 |

### ⚡ 并行、分片与原生子代理

- **全局上限（按会话并发）：** 每个会话默认 `max_concurrency = 8` 个并行运行任务，由 `concurrency_scope` 决定“会话”的含义：`repo`（默认；一个仓库，worktree 归入其主仓库）、`context`（一个 `context_id`）或 `global`（整台主机）。`host_max_concurrency = 24` 是所有会话合计的上限（实际上限为 `max(host_max_concurrency, max_concurrency)`），另有默认 `max_queue_size = 32` 个排队任务；`QUEUE_FULL` 携带 `details.scope`（`session` 或 `host`）；`orch_max_depth` 仍为 `1`。
- **CLI 限制发现：** `src/config/cli-limits.ts` 在 Linux、macOS 与 Windows 上从本地 CLI 配置中读取真实的并发与深度设置：Codex `config.toml`、Claude `settings.json` 及托管设置、OpenCode `opencode.json`/`opencode.jsonc`、DSH 配置与 `cordis.patch.yml`，以及 Gemini/Pi `settings.json`。只有 CLI 未声明任何限制时，harness 才回退到 `default_harness_concurrency = 5`；`harnesses.<id>.max_concurrency` 可覆盖两者。每个 harness 的有效上限为 `min(max_concurrency, 覆盖值 ?? CLI 限制 ?? default_harness_concurrency)`。
- **同模型分片：** 用 `subtasks[].shards` 拆分一个子任务，或在同一模型上规划多个子任务，数量不超过该 harness 的 `effective_cap`。`shards: 1` 等同于省略 `shards`（需要隔离的单个写入任务时请显式传入 `isolation: "worktree"`）；`shards: 2..8` 会展开为 `<id>#1..<id>#N`，并对写入强制使用 `isolation: "worktree"`。`readonly` 分片共享工作树。调度按 harness 非阻塞，已饱和的 harness 不会拖住空闲的 harness。
- **受控的原生子代理：** `native_subagents`（`"cli_limit"` 或 `"off"`，默认 `"cli_limit"`）与 `native_subagent_depth`（0–3，默认 `2`）在单次调用中只会调低 CLI 自身的子代理限制。该限制由 `claude`、`codex`、`opencode` 与 `dsh` 实际强制执行（`pi` 已通过 `--no-extensions` 禁用扩展，`freehand` 没有原生子代理：`always_off`）；其他 CLI（例如 `gemini` 与实验性驱动）没有单次运行的强制开关，会报告 `unknown` 并附带告警。不会修改用户的 CLI 配置文件，也不会开启全局 `inherit_mcp`。
- **查看位置：** `orch_catalog`（按 harness）、`orch_plan_preview`（`plan.concurrency`）与 `agrmcp doctor`（`--json` 及表格）。

### ♻️ 保留进度的重试

- **Claude 流式输出：** `claude` 以 `--output-format stream-json --verbose` 运行（仍保留 `--no-session-persistence`），因此可实时看到部分进度；`tool_result` 内容会从 `stdout.log` 中剥离。
- **检查点：** 被中断、超时或失败的任务会写入已脱敏、权限为 `0600` 的 `checkpoint.json`，内含助手的部分输出、精简的工具活动轨迹，以及变更文件与有界 diff 摘录（来自任务的 worktree，或限定在共享写入范围内）。可通过 `orch_logs({ job_id, part: "checkpoint" })` 读取。
- **续跑：** `TIMEOUT` 错误包含 `has_partial_progress`，并在进程树干净结束时附带现成的 `error.resume` 调用（原样使用 `error.resume.args`；先检查进程终止告警）。通过 `continue_from_job_id` 续接（或在重新运行已超时的 `plan_id` + `subtask_id` 时自动续接；传入 `fresh: true` 可退出）时，会在提示前附加最多 16 KB、标题为 “Progress before stop” 的有界交接内容，并复用干净的 worktree，使重试从执行者停下的位置继续。

### 🕸️ 计划 DAG、输出契约与工作流

计划不只是扁平列表：子任务之间可以有依赖，可以声明允许改动的范围，并返回可被机器校验的结果。

- **计划 DAG：** 任意子任务都可设置 `depends_on`、`scope`（相对仓库的路径或 glob）与 `acceptance`（可观察的完成条件）。规划器会推导出执行**批次（wave）**；`orch_run({ plan_id, launch: "ready" })` 会启动所有前置条件已满足的节点（并返回 `launched` / `skipped`），过早启动某节点会返回可重试的 `DEPENDENCY_PENDING`。当同一批次内并行写入者声明的 `scope` 重叠时，预览会给出 `scope_overlap` 告警；写入者完成后，会就其 `scope` 之外的变更文件报告 `scope_violations`。
- **5 种输出契约：** `output` 取 `findings`、`verdict`、`patch_report`、`plan` 或 `judge`。执行者以一个带围栏的 `orch_result` JSON 代码块结束回答，服务器会对其脱敏并校验（`result.contract` 为 `valid`、`invalid` 或 `missing`；解析后的对象为 `result.structured`）；契约无效不会让任务失败，而是返回现成的 `contract_repair` 调用。Codex 通过 `--output-schema` 原生接收该 schema。`patch_report.verification_source` **始终**为 `self_reported`：执行者声称的“测试通过”只是自述，不算验证。
- **产物输入：** `inputs: [{ from, part }]`（`structured`、`summary` 或 `diff`）把上游结果放进 `<upstream_artifacts untrusted="true">` 交给后续节点，`cwd_from` 则让 `readonly` 评审者在作者已完成的 worktree 中运行。这样全新的跨厂商评审看不到作者的自述，只看工作成果 —— 这与不适合独立评审的 `continue_from_job_id` 不同。
- **持久化计划账本与看门狗：** 每个计划都会保存到磁盘。`orch_status({ plan_id })` 在读取时计算 `plan_progress`（`waves`、`ready`、`blocked`、`failed_blocking`、`unintegrated`、`unverified`、`stalled_jobs`）与现成的 `next_actions`，因此重启后的服务器或新会话都能从真实状态继续。可选的 `auto_advance: true`（展开后最多 16 个子任务，每个节点需存有 `prompt`）会自行启动下一批次，仅当 `verdict` 节点为 `approve` 才会继续，限制改派次数，并且**绝不会越过 `orch_integrate`**；`orch_cancel({ plan_id })` 可将其暂停。
- **计划预算与熔断器：** `orch_plan_preview({ budget: { max_jobs?, max_wall_clock_sec?, max_output_tokens?, max_cost_usd?, wind_down_ratio? }, kill_after_consecutive_failures? })` 把单计划上限保存到账本中；它们只能收紧运维方的 `defaults.max_jobs_per_plan`、`max_wall_clock_sec_per_plan`、`max_cost_usd_per_plan`、`plan_wind_down_ratio` 与 `max_consecutive_plan_failures`（默认全部关闭；放宽会得到 `SANDBOX_POLICY_VIOLATION`；`budget.wind_down_ratio` 始终只能收紧 `plan_wind_down_ratio`，即使没有启用任何上限）。`plan_progress.budget` 报告 `state`（`ok` / `wind_down` / `exhausted`）、`cost_coverage`（`complete` / `partial` / `none`，因为美元成本只来自 CLI 的上报）与 `token_coverage`（输出 token 的同类覆盖度）。达到收尾比例（默认 0.9）后，`launch: "ready"` 与 `auto_advance` 跳过尚未开始的新节点（`budget_wind_down`），修复与续接仍会完成；达到 100% 时计划以 `BUDGET_EXHAUSTED` 拒绝新工作，连续 N 个任务失败（不含限流与取消）则以 `PLAN_HALTED` 停止计划（`plan_progress.halted`）。两者都不可重试、会暂停 `auto_advance`、需要用户决定，并且仍允许 `orch_integrate` 与 `orch_cancel`。
- **审查模式、等级与复杂度：** `workflow.review_mode` 让 `spec_review` 与 `code_review` 依次运行（`sequential`）、在同一产物上并行运行（`parallel`），或合并为一个审查者（`unified`）；`workflow.tier` 决定默认模式（`fast` → `unified`、`standard` → `parallel`、`high_stakes` → `sequential`），服务器还会为 `src/mcp/**`、`src/types.ts`、`src/config/schema.ts`、`src/runtime/runner.ts` 等关键路径把等级提升到最低要求。显式指定的 `workflow.tier` 若低于服务器计算出的该最低要求，会被以 `INVALID_INPUT` 拒绝。`subtasks[].complexity`（`fast`、`standard`、`deep`）会降低或提高推理强度；配置了 `effort_tiers` 时，还可能同时改变模型与推理强度；它绝不作用于评审类角色。每个产物谱系拥有 `defaults.max_review_rounds = 3` 轮基础审查，外加最多 1 轮赢取的跨厂商确认轮（绝对上限 4），并带 `no_op_repair` 与 `stalled` 早停；耗尽后服务器返回 `REVIEW_EXHAUSTED` 并拒绝集成，而不是自动批准。第 2 轮及之后的增量审查会自动注入按范围过滤的轮间 `<delta_review_packet>`、执行 fail-closed 显式关闭核验，并在未显式固定强度时于同一深度模型上自动降档至 `effort: "medium"`（`subtasks[].delta_review`）。对于范围较宽的审查，预览会在运行前给出 `suggested_slicing`（最多 3 个互不重叠的切片，外加一个 `<id>.invariants` 节点）。

| 工作流 `kind` | 展开为 |
|---|---|
| `design_consult` | `architecture` + `second_opinion` 顾问（`output: "plan"`），带跨厂商检查 |
| `ultraplan` | 2–3 个并行 `readonly` 探索者（`explorer_roles` 可指定其角色）→ `second_opinion` 评论综合 |
| `two_stage_review` | `author`（worktree）→ `spec_review`（需求符合度，无范围蔓延）→ `code_review`（质量、缺陷、回归），启用 `visual_review` 时追加 `ui_review`（UI 作者默认启用） |
| `spec_driven` | 规格 → 评审规格 → 实现（worktree）→ `spec_review` → `code_review` |
| `tournament` | Best-of-N：`candidates: 2..4` 个写入尝试加一个盲评 `judge` |
| `research_review` | `readonly` 的 `research` → 独立的 `verify`（`second_opinion` 裁决）；不写入任何内容 |

向 `orch_plan_preview` 传入 `workflow: { kind, subject?, scope?, acceptance?, ... }`；额外的 `subtasks` 可以依赖生成的节点。**Best-of-N 锦标赛**（`candidates: 2..4`，默认 `diversity: "vendor"`，可选 `judge_permutations: 2`）适用于高不确定性任务，因为成本会按 `N×` 增长。盲评裁判只看到匿名化的 `A`/`B`/`C`/`D` 补丁与客观检查信号，看不到 harness 或模型名称，并且可以给出 `winner: "none"`；`orch_status` 会返回 `judge_label_map`，用于把标签映射回任务。可选的 `angles`（每个候选一条，每条最多 300 个字符）让每个候选从不同的思路出发，避免收敛成克隆；它们只进入候选的提示词，绝不会交给裁判（原始角度文本也会从裁判的证据中清除，但裁判仍可能从代码结构推断出思路）。计划收尾期间，尚未开始的盲评裁判会被跳过（`budget_wind_down`），直到用户做出决定。

**多交付物计划：** 同类的 N 个交付物（3 台显示器、3 个网站模板、N 个模块）是一个工作流，而不是按模型逐个分发的 N 个子任务。`workflow.deliverables: [{ id, title, prompt?, scope?, acceptance? }]`（2..6 个，单个交付物不得设置 `override` 或 `model`）配合 `layout: "per_deliverable"`（默认：带命名空间的 `<id>.<stage>` 流水线，所有交付物的每个角色使用同一模型，并各自接受跨厂商审查）或 `"unified"`（一条流水线覆盖全部）运行，`coherence`（`per_deliverable` 默认开启）会追加一个 `readonly` 的 `coherence` 裁决节点，接收每个交付物的产出与最终裁决。`shards` 仅用于同一产物中互不重叠的切片。当 override 把同角色的同类子任务分到不同模型时，预览告警 `peer_route_skew`；当 3 个及以上同类子任务各只运行一次且没有自己的审查时，告警 `peer_single_pass`。

### 🏭 Worktree integration（`orch_integrate`）

worktree 中已完成的 `write` 任务会被捕获为一个 `result_commit`（含二进制与未跟踪文件）以及 `artifact_digest`。`orch_integrate` 通过四个显式步骤将其落地，绝不运行项目代码、提交或 stash：

```js
orch_integrate({ action: "check",   plan_id })                        // 只读：check.ok、check.candidates[]、冲突、目标路径是否有本地改动
orch_integrate({ action: "stage",   plan_id })                        // 在一次性树中合成候选 -> integration_id、stage.ok、stage.path
// 确认 stage.ok 后验证暂存树（stage.path）：在其中运行项目的真实检查，或使用沙箱 `testing` 任务
orch_integrate({ action: "record_verification", integration_id, status: "passed", check_id: "npm-test" })  // 把结果绑定到这棵确切的树
orch_integrate({ action: "apply",   integration_id, cleanup: true })  // 落地未提交改动，仅限干净的目标路径
orch_integrate({ action: "discard", job_ids: ["<loser>"] })           // 丢弃不再落地的 worktree（锦标赛落败者）
```

`apply` 在你的检出目录于相关路径上有本地改动时返回 `TARGET_DIRTY`，`INTEGRATION_CONFLICT` 会指出相互冲突的候选；`defaults.allow_integrate_apply = false` 时 `apply` 会以 `SANDBOX_POLICY_VIOLATION` 失败，而 `check`、`stage`、`discard` 仍可使用。`record_verification`（作用于 `integration_id`，或在锦标赛评判前作用于候选的 `job_ids`）保存绑定到确切 `candidate_sha` 与 `artifact_digest` 的检查结果；来源由服务器推导（`host`，或通过在该树中运行过的 `source_job_id` 得到 `delegated_sandbox`），绝不接受 `self_reported`；启用可选的 `defaults.require_verified_apply = true` 后，在存在匹配的通过记录之前，`apply` 会以 `VERIFICATION_REQUIRED` 失败。启用可选的 `defaults.dirty_worktree_snapshot = true` 后，脏检出中的 worktree 任务会从工作状态的快照（而不是 `HEAD`）启动；`orch_integrate` 会在仓库锁下重新生成快照、按内容比较脏路径，并保留撤销引用 `refs/orch/undo/<id>`。可选的 `defaults.worktree_seed`（默认 `[]`）会把列出的被 git 忽略的依赖目录预置到新 worktree 中。技能要求先验证再宣告完成：主机或沙箱任务运行的检查算数，执行者自己报告的 `checks_passed` 不算数；检查失败时最多进行 1–2 轮有界修复迭代，一旦 `artifact_digest` 不变且错误相同就立即停止。

### 🌀 卡死循环检测与保留进度的故障转移

- **语义级卡死信号：** `defaults.stuck_detection` 取 `"warn"`（默认）、`"terminate"` 或 `"off"`。检测器会识别重复的“动作—结果”对、重复错误、A/B 往复以及无进展的自言自语。`warn` 附加 `stall_signal`（在 `orch_status`、`agrmcp runs` 与设置界面中可见）；`terminate` 把高置信度的循环以 `TIMEOUT` 和 `error.timeout_kind: "loop"` 结束，保留检查点并返回现成的 `error.resume`：智能体在**同一**模型上用更窄的提示续跑，绝不改派到其他模型。
- **保留进度的故障转移：** 当可重试的运行中失败（`PROVIDER_OVERLOADED`、`RATE_LIMITED`、`QUOTA_EXCEEDED`）发生在已有实际工作之后时，`error.has_partial_progress` 为 `true`，`error.details.partial_checkpoint_job_id` 指明该任务；改派时把它作为 `continue_from_job_id` 传入，替换的 harness 就从已保存的工作继续，而不是从头开始。故障转移到替换计划时，原计划与替换计划必须使用同一个任务级 `context_id`（否则续接范围校验会失败）；若失败任务没有 `context_id`，请通过 `orch_logs({ job_id, part: "checkpoint" })` 手动交接。

### 📣 可见进度与实时活动

- **步骤前播报：** `skills/orchestrate/SKILL.md` §4a（“Visible progress narration”）与 MCP 服务器的 `Progress:` 指令要求：在每次 `orch_run` 启动或波次之前、以及每次 `orch_status` 等待或后台 `agrmcp wait` 之前，用用户的语言在可见的聊天通道发出一条简短消息，而不是仅放在思考/reasoning 中；每次唤醒后再汇报：什么已完成、是否发生改派或卡住、接下来启动什么。这些消息不会请求批准，会跳过重复内容，并涵盖波次启动（包括 `auto_advance` 波次）、故障转移与修复，以及 `orch_integrate` 各阶段。
- **实时执行者活动：** `orch_status` 中每个运行中的任务带有各自的 `activity`（各字段仅在已知时出现：`phase`、`turns`、`tool_calls`、`last_tool`、`last_output_ms_ago`），旁边还有扁平的单任务 `last_output_ms_ago`。`progress_summary` 则不同：它是整个响应的一个可选顶层字符串，仅在所有任务都放得下时添加，字节预算紧张时最先被丢弃。提供 `_meta.progressToken` 时，长时间等待的第一个 `notifications/progress` 帧会在 1 秒内到达；心跳最多点名三个运行中的任务（其余以 `+N more running` 表示，随后是 `M queued`），总长不超过 512 字节，每个任务不超过 180 字节。每个任务始终显示 `harness/model running <elapsed>` 与输出时间（`output … ago` 或 `no output yet`）；其余字段仅在适用时出现：任务有 `[subtask_id]` 且其片段空间允许时显示它；阶段不是 `executing` 时显示阶段；轮次与工具调用计数非零时显示计数；流式适配器观察到工具步骤时显示经过清理的 `last_tool`（未成功时附带 `[started]`、`[error]` 或 `[unknown]`）；`stall_signal` 生效时显示 `stall:<pattern>`。必填字段会优先预留字节，因此过长的模型名、工具名或目标会被截断，而不会把它们挤出去。

## 🎛️ 可视化设置界面

运行 `agrmcp settings [--no-open] [--port N]` 即可打开本机的 Technical Ledger 工作台。它使用 Node `http`，所有资源均随应用提供，可离线使用。

| 标签页 | 管理内容 |
|---|---|
| 🤖 **模型** | 按 `/` 或 `Ctrl+K` 搜索，按 harness/档位筛选，编辑模型信息（包括 `vendor_family`，并在提示中显示推断出的厂商），重置单项或整张卡片，添加自定义模型；**发现模型** 用于审查并导入 CLI 报告的模型 |
| 🔌 **Harness** | 运维表格显示实时 harness 健康状态与委派就绪情况；查看安装、版本、认证、契约和沙箱保证，并添加自定义 harness；逐行编辑 `extra_args`（每行一个参数）、三态 `inherit_mcp`、`max_concurrency` 与 `model_discovery`；驱动不读取的字段会被隐藏或标记 |
| 🛡️ **限额与安全** | 按组展示的 `[defaults]` 编辑器，支持校验值与逐项重置；路由策略（`enforce_role_floors`、`max_effort`、`max_cost_tier`、`allowed_models`、`allowed_vendors`、`max_node_reroutes`）、计划预算、角色人设以及 v0.4.0 的 CLI-only 默认项（`max_review_rounds`、`dirty_worktree_snapshot`、`worktree_seed`、`require_verified_apply`）通过 `agrmcp config set` 或 `models.toml` 配置，不在编辑器中 |
| 📈 **Runs & Plans** | 只读仪表盘：**Plans**（按批次展示的计划 DAG，含进度与未合入工作）、**Runs**（近期任务时间线，带日志与 diff 抽屉）、**Analytics & Worktrees**（按 harness、模型与角色统计的成本与 token 分析；任务 worktree 及其能否被 `agrmcp worktrees clean` 清理）；打开该标签页前不会请求任何数据 |

下拉菜单为自定义主题控件，`[defaults]` 编辑器带有常驻保存栏与实时状态，页面提供保存规则提示（开关立即保存；条目在其编辑器中保存），界面自带 favicon 图标。界面默认使用英文；侧栏中的 **EN / RU** 切换器可启用俄文并记住选择。快捷键：`/` 或 `Ctrl+K` 聚焦模型搜索；`Alt+1`–`Alt+4` 切换标签页；`Ctrl+S` 保存打开的编辑器；`Esc` 关闭抽屉或移动导航。严格的离线内容安全策略（CSP）只允许携带当前响应 nonce 的脚本和样式，并阻止远程资源。

配置采用**双层稀疏覆盖模型**：

1. **内置目录** —— [`defaults/catalog.toml`](defaults/catalog.toml)，随包升级，无需手动修改。
2. **用户覆盖层** —— `~/.config/orchestrator-mcp/models.toml`（或 `$XDG_CONFIG_HOME/orchestrator-mcp/models.toml`），权限 `0600`，**仅保存与默认值的差异**。未来内置卡片更新时，界面会在你的覆盖项旁标注 **“默认值已更新”**。

所有写入都经过文件锁与版本号校验（并发冲突返回 `409 Conflict`，不会静默覆盖他人修改）。用户配置文件损坏时，MCP 服务器不会崩溃：若某个 harness、模型、角色或别名的覆盖项格式错误或与其他配置冲突，则仅该对象进入隔离（在 `quarantined` 与 `config_warnings` 中列出、附经脱敏的原因，并在 UI 中以横幅显示），其余覆盖项照常生效且仍可编辑；只有完全无法解析的文件（TOML 语法错误、未知的顶层段）或 `[defaults]` 中的非法值，才会回退到最近一次有效配置或内置目录并给出告警。全量重置前总会先保存带时间戳的备份 `models.toml.bak.<timestamp>`。

**冷启动失败即关闭（`cold_start_fallback`）：** 若 MCP 服务器启动时 `models.toml` 已损坏，且内存中没有更早的有效配置，服务器会报告 `cold_start_fallback: true`，并以 `CONFIG_INVALID` 拒绝运行任务，而不是以被削弱的默认值继续运行；请修复该文件（`agrmcp config show --json` 会显示 `config_warnings`）或将其重置，随后即可恢复运行。UI 横幅中每个被隔离的对象都有各自的 **Reset** 按钮（终端中使用 `agrmcp config reset <目标>`）。**锁的范围：** 锁文件保护的是多个 `agrmcp` 写入方（CLI 与设置界面）的并发写入；在编辑器中手动修改不会获取锁，而是由原子重命名之前的版本号校验发现，并返回 `409 Conflict`。**Windows：** `0600` 是 POSIX 权限；在 Windows 上，请把配置目录与状态目录放在当前用户的私有配置文件夹内（例如 `%USERPROFILE%` 或 `%LOCALAPPDATA%` 下），不要放在共享文件夹中，因为 NTFS 并不强制执行 `0600`。

### 自定义 Harness 与模型

如果你想在任意 18 个内置驱动之上挂载本机自定义包装脚本或额外配置，只需在 `agrmcp settings` 中点击 **Harness → + 添加 Harness** 与 **模型 → + 添加模型**（或在 `~/.config/orchestrator-mcp/models.toml` 中为包装脚本或自定义路径的 harness 以及新增模型卡片设置 `custom = true`；基于原生二进制的多提供商 harness 则不设置，见下文）；也可以在终端快速修改单项配置：

```bash
# 限制路由器可以选择或接受的 effort（运维方路由策略）
agrmcp config set defaults.max_effort xhigh

# 关闭本机没有的模型，模型池会自动从目录中选择替代项
agrmcp config set models.pi-grok-4.7.enabled false

# ID 含点、斜杠或冒号时：给 ID 段加引号，或改用 --section/--id/--field
agrmcp config get 'models."pi-grok-4.7".tier'
agrmcp config set --section models --id pi-grok-4.7 --field enabled true

# 模型 ID 的短别名，以及单字段的 harness 重置
agrmcp config set aliases.fast claude-haiku-5-5
agrmcp config reset harnesses.codex.max_concurrency
```

- **ID：** 新建的 harness、模型和别名 ID 以字母或数字开头，可包含字母、数字、`.`、`_`、`-`、`/`、`:` 与 `@`（最多 128 个字符；不允许 `..`、`//` 或结尾的 `/`）。将未知 ID 设为完整的 JSON 对象即可创建新的自定义条目。
- **别名：** `agrmcp config set aliases.<alias> <model-id>` 与 `agrmcp config reset aliases.<alias>`；真实的模型 ID 始终优先于同名别名（被遮蔽的别名会收到警告）。
- **harness 上的 `inherit_mcp` 有 3 种状态：** 未设置（跟随 `defaults.inherit_mcp`）、`true` 或 `false`。内置 harness 不再固定为 `false`，因此修改 `defaults.inherit_mcp` 也会作用于它们。要清除已继承的可选字段，请使用 `_unset`，例如 `agrmcp config set harnesses.<id>._unset '["inherit_mcp"]'`。
- **harness 上的 `model_discovery`：** `native`（CLI 自行列出模型）、`wrapper`（可请求包装脚本列出模型）或 `manual`（从不探测）。默认值：内置二进制为 `native`，自定义包装器和按路径指定的二进制为 `manual`。
- **按驱动进行的检查：** `agrmcp doctor` 会对驱动从不读取的字段发出警告（例如 `codex`/`dsh` 之外的 `profile`），并对没有提供商的 OpenCode 模型发出警告（`cli_provider` 或形如 `provider/model` 的 `cli_model`）。用于跨厂商评审的厂商推断可识别聚合型 CLI（包括 Pi 的 `default_upstream_provider`）；当两张卡片同样匹配时，规划器优先选择人工整理或已审查的卡片，而非自动生成的卡片。
- **类型化端点字段与基于原生二进制的多提供商 harness：** 具备 `usesApiEndpoint` 的驱动（目前为 `freehand`）在 `default_upstream_provider`（`openai-responses`、`openai-chat`、`anthropic`、`copilot`）之外还读取 `api_base`（`https`，或仅限回环地址的 `http`）、`api_key_env`（只写保存密钥的环境变量**名称**，密钥本身绝不写入配置）与 `auth_mode`（`auto`、`chatgpt`、`api_key`、`google`、`none`）；其他驱动会拒绝这些字段。一个原生 `freehand` 二进制无需包装脚本即可服务多个提供商：参见 [`docs/examples/freehand-multi-provider.toml`](docs/examples/freehand-multi-provider.toml)。这类基于原生二进制的多提供商 harness 不设置 `custom = true`，以保留其已验证的信封；包装脚本或自定义路径的二进制以及新增的模型卡片才使用 `custom = true`。

### 自动发现模型

```bash
agrmcp models discover                      # 预览：所有已启用的 harness、CLI 与本地文件；不写入任何内容
agrmcp models discover --offline            # 仅读取本地配置/缓存文件；不启动任何 CLI
agrmcp models discover --harness opencode --json
agrmcp models discover --apply --select <key>[,<key>...] --revision <rev>
agrmcp models discover --apply --all-new --revision <rev>   # 所有新模型，每次调用最多 50 个
```

- **离线层：** 读取各 CLI 自身的本地配置与缓存文件（仅允许列出的模型字段，绝不读取凭据文件）；不启动子进程，也不访问网络。`agrmcp doctor` 在 45 ms 预算内运行它，并输出 `Discovery hint: N unconfigured models detected locally`（即 `--json` 中的 `discovery_hints`）。`freehand` 在任何模式下都严格离线发现：只读取 `$FREEHAND_HOME/config.json` 与 `models.json`，绝不读取 `auth.json`，也绝不运行 `freehand models`。
- **按需层：** 运行固定的列表命令，这些命令不启动 LLM 会话，也不消耗 token（例如 `opencode models`、`pi --no-extensions --no-mcp --no-approve --offline --list-models`，以及仅当 `gemini --help` 声明支持时才运行的 `gemini models list`）。其环境变量为白名单，每次探测 5 秒，总计 15 秒，同时最多 2 个探测，输出有上限，会清理进程树，并对密钥和 URL 中的凭据进行脱敏。绝不会追加 `extra_args`。
- **审查：** 候选项分为 `new`（作为新卡片导入）、`disabled_in_catalog`（选择它会重新启用唯一一张已存在的禁用卡片）、`ambiguous`（多张禁用卡片匹配；不做任何更改）或 `already_configured`，可操作的候选项排在前面。`--all-new` 只导入 `new`；使用 `--select`（不可与 `--all-new` 组合）来重新启用禁用的卡片。导入的卡片标记为 `source = "discovered"`，并带有 `metadata_quality = "template"`（从匹配的内置卡片复制）或 `"baseline"`（需审查的通用卡片）。`--revision` 使 `--apply` 在预览之后配置有变化时失败。`--all` 还会列出 CLI 报告为未连接的提供商中的模型。

在 **设置界面** 中，**发现模型**（位于 Models 标题栏以及每个已保存的 harness 抽屉中）会打开一个审查抽屉，包含 On-demand / Offline 模式切换、harness 选择器、按 harness 的诊断信息、搜索与状态/提供商筛选，以及最多 50 个模型的复选框，这些模型将作为一个原子批次导入。

## 🧠 默认目录

内置模型卡片已于 `2026-11-25`（`checked_at`）核验。超过 `stale_after_days = 90` 天后，计划预览会自动提示卡片过期。

### 来自 12 家实验室、覆盖 18 个 Harness 的 45 款模型

| 实验室 / 平台 | Harness | 模型 |
|---|---|---|
| Anthropic | <img src="assets/c-claude.svg" height="20" align="absmiddle" alt="Claude Code"> | `claude-opus-5-5`, `claude-sonnet-5-5`, `claude-fable-5-2`, `claude-haiku-5-5` |
| OpenAI | <img src="assets/c-codex.svg" height="20" align="absmiddle" alt="Codex CLI"> Microsoft Freehand | `gpt-6.2-astra`, `gpt-6.2-sol`, `gpt-6.1-terra`, `gpt-6-luna`, `freehand-gpt-6.2-sol`, `freehand-gpt-6.1-terra` |
| Google Gemini | <img src="assets/c-antigravity.svg" height="20" align="absmiddle" alt="Antigravity"> <img src="assets/c-gemini.svg" height="20" align="absmiddle" alt="Gemini"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `agy-gemini-4-neon`, `agy-gemini-4-argon`, `agy-gemini-3.8-flash`, `gemini-cli-4-argon`, `gemini-cli-3.8-flash`, `pi-gemini-4-argon` |
| DeepSeek | <img src="assets/c-dsh.svg" height="20" align="absmiddle" alt="DSH"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `deepseek-flash`（V4.1 Flash 1017）, `deepseek-v4-pro`, `pi-deepseek-v4.1-flash`, `pi-deepseek-v4-pro` |
| Zhipu GLM | <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `pi-glm-5.3`, `pi-glm-5.3-flash`, `pi-glm-5.3-highspeed` |
| Moonshot Kimi | <img src="assets/c-kimi.svg" height="20" align="absmiddle" alt="Kimi CLI"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `kimi-cli-k3.1-pro`, `pi-kimi-k3.1-pro`, `pi-kimi-k2.7-code`, `pi-kimi-k3` |
| Alibaba Qwen | <img src="assets/c-qwen.svg" height="20" align="absmiddle" alt="Qwen Code"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `qwen-cli-3.8-max`, `pi-qwen4-max`, `pi-qwen3.8-max`, `pi-qwen3.8-flash` |
| MiniMax | <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `pi-minimax-m3.1-flash`, `pi-minimax-m3` |
| Xiaomi MiMo | <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `pi-mimo-v2.6-pro`, `pi-mimo-v2.6-flash` |
| xAI Grok | <img src="assets/c-grok.svg" height="20" align="absmiddle" alt="Grok Build"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> | `grok-build-4.7`, `pi-grok-4.7` |
| Meta / Mistral | <img src="assets/c-muse.svg" height="20" align="absmiddle" alt="Muse Code"> <img src="assets/c-vibe.svg" height="20" align="absmiddle" alt="Mistral Vibe"> | `muse-spark-1.3`, `vibe-devstral` |
| 多供应商 CLI | <img src="assets/c-opencode.svg" height="20" align="absmiddle" alt="OpenCode"> <img src="assets/c-cursor.svg" height="20" align="absmiddle" alt="Cursor CLI"> <img src="assets/c-kiro.svg" height="20" align="absmiddle" alt="Kiro CLI"> <img src="assets/c-fx.svg" height="20" align="absmiddle" alt="Vercel fx"> <img src="assets/c-copilot.svg" height="20" align="absmiddle" alt="Copilot CLI"> <img src="assets/c-droid.svg" height="20" align="absmiddle" alt="Droid"> | `opencode-default`, `cursor-auto`, `kiro-default`, `fx-default`, `copilot-default`, `droid-default` |

内置 24 个短别名（如 `gpt-sol`、`claude-fable`、`agy-neon`、`grok-build`、`muse-spark`、`kimi-k3.1-pro`）映射到完整模型 ID。每张卡片都同时写明优势与**真实短板**。

### 默认选型原则 —— 拒绝宣传榜单

- **`max` 档位陷阱：** `max` 往往消耗数倍 token，却几乎不比 `high`/`xhigh` 更好（如 Opus 5.5 单任务约 173K 输出 token，Sonnet 5.5 约 $10/任务）。因此**模型池的自动选择默认绝不使用 `max`**（卡片将其标记为 `avoid`）；手动选用仍受支持，预览表会明确标出成本提醒。
- **Harness 与权重同等重要：** 按实际运行的 CLI 包装器来评估模型。Grok 4.7 在自家 Grok Build（`grok-build-4.7`）的 Terminal-Bench 4 上为 37.6%，但在中性 harness（`pi-grok-4.7`）仅 24–29%，其卡片仅将它评为适合以 `low` 做快速只读侦察。
- **看真实终端实测，不看刷满的榜单：** 参考独立智能体基准（Vals / Snorkel Terminal-Bench、SWE-Atlas、FrontierSWE），确认新版 DeepSeek V4.1 Flash 胜过旧版 V4 Pro，而低价 GPT-6.2 Sol 在终端任务中以约 1/4 成本逼近 Astra。
- **把已知短板写进路由：** Sol 在代码库问答上容易漏掉事实（SWE-Atlas-QnA 低 14 分），因此不用于 `codebase_qa`/`research`；Fable 5.2 在代码审查中容易漏掉细节，因此不用于 `review`；Gemini 4 Argon 幻觉率最低（4.3%），负责调研与视觉评审。
- **跨厂商代码评审：** Claude 写的代码由 Codex 审，反之亦然 —— 显式 `vendor_family` 配合动态推断即使跨不同 harness 也能识别同厂商自审（如 `antigravity`、`gemini` 与 `pi-gemini` 均归属 `google`）。

### 25 个标准角色

权威定义见 [`src/roles/registry.ts`](src/roles/registry.ts)。每个角色都有默认模式（`readonly` 或 `write`），在计划中仍可按子任务单独覆盖。

| 默认模式 | 角色 |
|---|---|
| 🔎 `readonly`（15） | `architecture`, `research`, `codebase_qa`, `repo_recon`, `ui_review`, `root_cause`, `review`, `second_opinion`, `spec_review`, `judge`, `security`, `test_strategy`, `performance`, `data_sql`, `long_context` |
| ✏️ `write`（10） | `implementation`, `frontend`, `ui`, `ui_design`, `deep_refactor`, `debugging`, `testing`, `devops`, `writing`, `quick` |

`spec_review`（核对是否满足全部需求且无未经请求的范围蔓延）与 `judge`（对匿名候选补丁进行盲评比较）是最新加入的两个角色，分别支撑两阶段评审与锦标赛工作流。

### 实时模型池与路由策略

不再有预设：宿主编排器读取实时模型池并自行选择路由，服务器对每条路由决定准入或拒绝。

| 层面 | 作用 |
|---|---|
| `orch_catalog`（简要） | 以 `pool: { cols, rows }` 加共享 `dict` 返回完整的就绪模型池，另含 `harnesses`、`available_roles` 与 `role_floors`；`roles` + `top` 保留每个角色的最佳模型，`models` / `detail: "full"` 返回丰富卡片 |
| 路由选择 | 每个子任务的 `model` / `harness` / `effort`、计划级 `routes: { <role>: { model, harness?, effort? } }`（`workflow.deliverables` 的同级交付物共用一条路由）、锦标赛的 `candidate_routes` |
| 模型池排序 | 编排器未指定的部分按 `role_fit`、`[roles.<role>].prefer_models`、厂商独立性、新鲜度、成本、速度与 `effort_profile` 确定性选取；绝不隐式选择 `max` 或 `avoid` 的 effort |
| 准入网关 | 角色下限（`defaults.enforce_role_floors`，默认 `true`，裁决类角色需经核实的 `medium`+ effort）、`avoid_roles`，以及运维方上限 `max_cost_tier`、`max_effort`、`allowed_models`、`allowed_vendors`，对任何路由来源都生效（仅 0.6.0 之前已保存计划中未改动的旧版预设路由仍免于角色下限） |
| 节点控制 | `reroute: true`（受 `max_node_reroutes` 约束）、带 `skip: true` 的可选叶子节点、持久检出隔离、`integration_gates` 与锦标赛胜者核验 |

裁决类角色（`review`、`spec_review`、`security`、`judge`）有质量下限（`orch_catalog` 中的 `role_floors`）：低于下限的路由，或指向 `[models.<id>].avoid_roles` 列出该角色的模型的路由，会以 `CAPABILITY_MISMATCH` 被拒绝：预览时如此，运行时在启动任何进程之前再次如此（带角色的 `orch_run`、已保存的路由、`auto_advance` 与每一次改道）；设置 `defaults.enforce_role_floors = false` 则仅发出警告。服务器无法排序的 effort（例如 `"default"`）无法通过裁决类下限，除非卡片通过 `effort_profile.<effort>.rank` 做了映射。简要 `orch_catalog` 行显示每个模型的厂商、`avoid` 角色与可用 effort。若 `design_consult` 没有已就绪且满足下限的独立替代，厂商警告附带 `alternatives: []`，并保留更强的路由。示例：[`docs/examples/pool-routing.toml`](docs/examples/pool-routing.toml)（卡片元数据、运维方策略、角色 `prefer_models`、人格）。

**升级旧配置：** 仍含 `[presets.*]`、`defaults.default_preset` 或 `defaults.auto_presets` 的 `models.toml` 可正常加载，不会出现 `CONFIG_INVALID`；`agrmcp config show --json` 会报告 `config_deprecations: [{ code: "LEGACY_PRESETS_IGNORED" }]` 且 `config_warnings` 为空，无关写入会保留这些表，`agrmcp config reset legacy-presets` 则将其删除。

> [!IMPORTANT]
> 部分运行在 Pi 上的模型以 `unsandboxed`（无沙箱）运行 `write` 模式。设置 `allow_unsandboxed_write = false` 可完全拒绝无沙箱写入，`orch_plan_preview` 会自动在具备 OS 沙箱的 harness（如 `dsh`）上给出安全替代方案。

## 🧰 MCP 工具与 CLI

### MCP 工具（`stdio`）

| 工具 | 用途 |
|---|---|
| `orch_catalog` | 默认返回精简目录（`detail: "brief"`）：harness、角色，以及以列式 `pool: { cols, rows }` 加共享 `dict` 表示的就绪模型池；`roles` + `top` 将其收窄为每个角色的最佳模型，`models` 返回丰富卡片（`description`、`role_fit`、`avoid_roles`、`effort_profile`），`detail: "full"` 额外返回完整模型卡片与各 harness 的 `concurrency`。精简行带有紧凑的 `eco` 代码（由 `eco_legend` 解释），`detail: "full"` 额外返回按模式划分的 `ecosystem_envelopes`。每个 harness 还会报告其有效并行上限与原生子代理深度。 |
| `orch_plan_preview` | 生成经过校验的路由计划（`plan_id`），包含 effort、隔离模式、成本估算、沙箱保障、缺失 CLI 自动回退、告警与 `markdown_table`；`locale: "ru"` 输出俄文表格；`exclude_harnesses` / `exclude_models` 可避开失败或不需要的 harness 与模型（会话冷却自动生效）；`intent: "design_consult"` 配合可选的 `host_vendor`，在顾问并非来自其他厂商时发出告警 —— 即修改契约、安全、结构或故障转移前的多模型 **Design Gate**。可选的 `context_id` 将任务续接限定在同一次用户请求内，计划中的运行会自动继承该值。路由由调用方决定：每个子任务的 `model` / `harness` / `effort`、计划级 `routes: { <role>: { model, harness?, effort? } }` 与锦标赛的 `candidate_routes`；未指定的部分取自模型池，每条路由都会被准入或以 `CAPABILITY_MISMATCH` 拒绝（`selection_source` 为 `override`、`route`、`pool` 或 `reroute`；已淘汰的 `preset` 参数会被忽略并返回 `LEGACY_PRESET_ARGUMENT_IGNORED`）。`subtasks[].optional: true` 标记调用方可跳过的独立只读叶子节点。 `subtasks[].shards`（`1` 等同于省略；`2..8` 将子任务拆成同模型分片），`plan.concurrency` 报告全局与各 harness 的上限。 子任务可声明 `depends_on`、`scope`、`acceptance`、`output`、`inputs`、`cwd_from` 与 `prompt`，从而构成经过校验的 DAG（批次与 `scope_overlap` 告警）；`workflow: { kind }` 可展开 `design_consult`、`ultraplan`、`two_stage_review`、`spec_driven`、`tournament` 或 `research_review`，`workflow.deliverables`（配合 `layout` 与 `coherence`）可展开同类交付物（若按模型分发，`peer_route_skew` / `peer_single_pass` 会告警）；`candidates: 2..4` 规划带盲评裁判的 Best-of-N 锦标赛（每个候选可选 `angles`）；`auto_advance: true` 选择启用有上限的服务端批次推进（最多 16 个子任务）；`budget` 与 `kill_after_consecutive_failures` 设置只能收紧的计划上限。 |
| `orch_run` | 执行计划中的子任务（`sync` 或 `async`），支持幂等 `client_request_id`；根据 `plan_id` + `subtask_id` 自动补全 harness、模型、effort、模式与隔离方式。可选的 `continue_from_job_id` 可在同一上下文范围内续接先前的任务：先前任务须已结束、位于同一 `cwd`、在最近 2 小时内结束，且共享 `context_id`（若未设置则为 `plan_id`）。此调用也接受 `context_id`。 `fresh: true` 会丢弃此前超时尝试保存的进度。`cwd` 会根据 `plan_id` 或 `continue_from_job_id` 自动补全，续接时有确定的默认提示。`inherit_mcp` 与 `mcp_allowlist` 只能收紧已配置的 MCP 策略。 `launch: "ready"` 可一次批量启动计划中的所有就绪节点（`launched` / `skipped`）；依赖尚未完成的节点会返回可重试的 `DEPENDENCY_PENDING`。`reroute: true`（配合 `plan_id`、`subtask_id`、`client_request_id` 及可选的 `model` / `harness` / `effort`）把一个失败节点转到另一条已准入的路由，受 `defaults.max_node_reroutes` 约束（`REROUTE_LIMIT_EXCEEDED`、`REROUTE_NOT_ALLOWED`）；被隔离的检出会以 `CHECKOUT_QUARANTINED` 拒绝共享写入。 |
| `orch_status` | 事件驱动等待（最多 600 秒）或按 ID、`plan_id` 获取任务快照；支持 `until: "any_terminal"`、`"all_terminal"`、`"any_change"`、`"quorum"`（readonly 顾问：`min_completed`、`straggler_grace_sec`、`required_vendors`、`host_vendor`）；当 `pending_count > 0 \|\| unseen_count > 0` 时通过 `next.args` 中的不透明 `cursor` 继续读取；客户端提供 `_meta.progressToken`，主机支持时接收 `notifications/progress`；失败任务包含 `raw_error`、`code`、`failure_scope`、`safe_to_reroute` 与 `suggested_alternatives`；传入 `plan_id` 时还会返回 `plan_progress`（`waves`、`ready`、`blocked`、`unintegrated`、`unverified`、`stalled_jobs`，适用时还有 `budget` 与 `halted`）与现成的 `next_actions`，任务则携带 `stall_signal`、结构化契约结果、`judge_label_map`、各任务的实时 `activity`，其旁边是扁平的单任务 `last_output_ms_ago`，以及可选的顶层 `progress_summary`（预算紧张时最先被丢弃） |
| `orch_logs` | 读取任务的有界输出：`part` 可为 `summary`、`stdout`、`stderr`、`diff`、`files` 或 `checkpoint`（任务中断后的部分输出、工具轨迹与变更文件） |
| `orch_cancel` | 终止运行中的任务、整个进程组以及脱离的孙进程；传入 `plan_id` 时会取消该计划的所有活动任务并暂停其 `auto_advance`；`plan_id` + `subtask_id` + `skip: true` + `reason` 会把空闲的可选节点标记为 `skipped`（重新启动返回 `NODE_SKIPPED`，其他情况返回 `SKIP_NOT_ALLOWED`） |
| `orch_integrate` | Worktree integration：`action: "check"`（只读：是否就绪、冲突、目标脏路径）、`"stage"`（在一次性树中合成候选 → `integration_id`）、`"apply"`（将暂存结果以未提交改动落地，仅限干净的目标路径，绝不提交或 stash；需要 `integration_id`；`defaults.allow_integrate_apply = false` 时被拒绝）或 `"discard"`（丢弃不再落地的 worktree），或 `"record_verification"`（把 `status`、`check_id` 以及可选的 `exit_code`、`summary`、`candidate_sha`、`source_job_id` 附加到 `integration_id` 或候选 `job_ids`）；通过 `plan_id`、`job_ids` 或 `integration_id` 选择；`cleanup: true` 清理已集成的 worktree。计划的 `integration_gates` 清单（每个写入者所需的评审与裁判、锦标赛分组）以及服务器对锦标赛胜者的核验会在 `check`、`stage` 和 `apply` 上强制执行。错误：`INTEGRATION_CONFLICT`、`TARGET_DIRTY`、`VERIFICATION_REQUIRED`、`DEPENDENCY_PENDING`、`INTEGRATION_GATE_BLOCKED`、`TOURNAMENT_NOT_WINNER`、`CHECKOUT_QUARANTINED` |

**宽松入参：** 全部 7 个工具都接受 `null` 的可选字段、字符串形式的数字与布尔值（`"600"`、`"true"`、`"false"`、`"yes"`、`"no"`）、列表字段的单值或逗号分隔字符串，以及 `orch_status` 的 `job_id` 别名。未知参数名会连同最接近的键名提示一起在 `ignored_arguments` 中返回。缺少或为空的必填参数会返回结构化的 `INVALID_INPUT` 错误，附带 `details.missing` 与 `details.example`，而不是含糊的 `-32602`。`tools/list` 仍发布干净、扁平的 Draft-7 JSON Schema。

### CLI 命令

| 命令 | 用途 |
|---|---|
| `agrmcp mcp` | 启动 `stdio` MCP 服务器 |
| `agrmcp setup [--target <cli>\|all] [--dry-run] [--force] [--json]` | 一条命令完成配置：为每个目标注册 MCP 服务器**并**安装 `orchestrate` 技能（`all` = 本机检测到的 CLI），随后回读两者；执行后状态不是 `current` 的目标（例如被保留原样的已禁用条目）会标记为 `verified: false` 并附 `unverified_reason`；任一目标失败（出错、`conflict` 或 `invalid` 条目）则退出码为 `1` |
| `agrmcp mcp install\|status\|uninstall [--target <cli>\|all] [--dry-run] [--force] [--check] [--json]` | 仅管理 18 个 CLI 配置中的 MCP 条目（Freehand：`mcp_servers.orchestrator` 必须保留 `persistent: true`，否则为 `stale`）；`status --check` 在出现不一致时退出码为 `1`：MCP 状态只要不是 `current`（条目缺失、过期、已禁用、冲突或无效），或技能缺失、过时，即使技能是最新的也一样；`--force` 会覆盖已禁用或他人的 `orchestrator` 条目 |
| `agrmcp settings [--no-open] [--port N]` | 在浏览器打开本地可视化设置界面 |
| `agrmcp doctor [--json]` | 探测全部 18 个 harness（最多 4 并发），输出版本、登录态、契约、沙箱等级、从各 CLI 自身配置发现的并行/深度限制与配置健康度（感知驱动的 `config_diagnostics`、自定义包装器警告，以及未配置模型的离线 `discovery_hints` 计数）；还会输出 `MCP client registrations` 表（`--json` 中为 `mcp_clients[]`），并在出现不一致时告警，例如某 CLI 已安装技能但其 MCP 条目缺失、被禁用或已过期 |
| `agrmcp models discover [--harness <id>] [--offline] [--all] [--json]` | 预览 CLI 报告的或保存在其自身配置中的模型（不写入任何内容）；添加 `--apply --select <key>[,<key>...]` 或 `--apply --all-new`（每次调用最多 50 个）以及 `--revision <rev>` 即可导入 |
| `agrmcp wait --job <id> [--job <id> ...] [--until any\|all\|quorum] [--timeout <sec>] [--settle-ms <ms>] [--state-dir <path>]` | 使用内核 `fs.watch` 事件等待，并每 5 秒安全检查一次；支持位置参数 ID 或逗号分隔的 `--job`；`quorum`（仅限 readonly 任务；`--min-completed`、`--straggler-grace-sec`、`--vendor`、`--host-vendor`）会继续等待仍在运行的任务，直到落后者宽限期结束，并在以最新读取确认法定数后以退出码 `0` 退出，且绝不取消落后者；默认使用 `any`，超时为 1800 秒（上限 7200 秒），合并窗口为 1500 毫秒；退出码 `0` 表示已到终态（`any`、`all` 或已确认的 `quorum`），`2` 表示超时，`130` 表示被取消（SIGINT/SIGTERM） |
| `agrmcp config path\|show\|get\|set\|reset` | 在终端查看、修改或重置稀疏用户配置；点分路径可用引号包裹 ID（`models."<id>".tier`），或使用 `--section <defaults\|harnesses\|models\|aliases\|roles> --id <id> [--field <field>]`；`reset` 支持 `aliases`、`aliases.<id>`、`models.<id>.<field>`、`harnesses.<id>.<field>`、`roles.<role>` 与 `legacy-presets`（删除旧配置遗留的失效 `[presets.*]`、`default_preset` 与 `auto_presets`） |
| `agrmcp skill print\|path\|install [--target <cli>\|all] [--dir <路径>]` | 打印或将 `skills/orchestrate/SKILL.md` 安装到受支持的 CLI 技能目录 |
| `agrmcp runs [--plan <id>] [--active] [--plans] [--limit <N>] [--json]` | 列出近期运行（最新在前，默认 20 条）；加 `--plans` 则列出计划 DAG 摘要（批次、进度、未合入工作、成本） |
| `agrmcp runs timeline <plan_id> [--limit <N>] [--json]` | 单个计划按顺序排列的控制决策（准入、完成、拒绝、改派、收尾、停止、验证、集成），附带上报的成本与 `cost_coverage`；从有上限的 `0600` 事件日志读取，旧计划则从计划与任务记录重建 |
| `agrmcp stats [--days <N>] [--json]` | token、成本与结果汇总，并按 harness、模型、角色分项（默认 7 天；`0` 表示全部时间） |
| `agrmcp worktrees [list\|clean] [--force] [--dry-run] [--json]` | 列出任务 worktree 或清理已结束的；绝不触碰排队或运行中的任务；`--force` 还会丢弃持有已捕获但未合入工作的 worktree |
| `agrmcp worktrees quarantine [list\|clear --cwd <path> [--expect-job <id>] [--force]]` | 查看或清除持久检出隔离；当写入者的进程树无法确认已停止时设置；只有本地运维方在确认不再有旧进程运行后才能清除（`--force` 即使记录的进程看似仍存活也会清除） |

## 🔐 安全模型

- **`os_sandbox`**（`codex`、`dsh`；`freehand` 在原生沙箱自检通过后的 `readonly`：Linux 的 `bwrap`/Landlock、macOS 的 Seatbelt、Windows 上的 WSL2）—— 由操作系统沙箱限制文件系统与执行权限。
- **`tool_allowlist`**（`claude` 及 `pi`/`antigravity`/`opencode`/`gemini`/`cursor`/`grok`/`kiro`/`muse`/`copilot`/`droid`/`qwen`/`kimi`/`vibe` 的 `readonly` 模式）—— 由 CLI 限制可用工具集合（例如 OpenCode v2 `OPENCODE_CONFIG_CONTENT` 全拒 + `read/grep/glob/list`、Kimi 私有 0600 只读代理文件、`--mode plan`、`--approval-mode plan`、`--no-mcp`），无内核级 OS 沙箱。
- **`unsandboxed`** —— 无沙箱；计划预览会明确警示，`readonly` 下强制禁止（如 `fx`），`write` 下可通过 `allow_unsandboxed_write = false` 全局禁用。

### 执行与 Web UI 防护

- 🔁 **防递归调用：** 子进程继承 `ORCH_DEPTH` 与 `ORCH_JOB_ID`；超过 `orch_max_depth`（默认 `1`）立即返回 `RECURSION_BLOCKED`；同一闸门也会拒绝嵌套编排器发起的 `orch_cancel` 及会修改状态的 `orch_integrate` 操作（`stage`、`apply`、`discard`）。
- 🧷 **执行者 MCP 隔离：** 在强制 MCP 隔离的驱动上（包括 `codex` 与 `dsh`），`readonly` 运行都不加载 MCP 服务器；`write` 运行只加载 `inherit_mcp` / `mcp_allowlist` 配置允许的服务器（单次运行参数只能收紧；选择性 allowlist 支持 `codex`、`claude`、`opencode`、`dsh`、`gemini`、`freehand`（每个服务器在每个任务中被强制设为 `persistent: false`；对无沙箱的 `freehand` `write` 而言，这只是配置层面的纵深防御，并非内核强制，请使用 `isolation: "worktree"`），其他驱动以及 `allow_unsandboxed_write = false` 时一律拒绝）；执行者无论按名称还是别名都不会加载 agent-router 服务器。没有 CLI 级强制隔离的驱动与包装程序则在 `ecosystem_envelopes` 中报告 `mcp_isolation: "unverified"`；没有单次运行 MCP 禁用参数的驱动（如 `antigravity`，驱动元数据 `mcp_isolation: "none"`）在 `readonly` 中发出告警，并依赖 `ORCH_DEPTH` 递归门控（`RECURSION_BLOCKED`）。
- 🪪 **二进制身份与参数校验：** 探测时区分 Vercel `fx` 与 `antonmedv/fx` JSON 查看器，并对 Cursor 的 `agent` 校验版本格式；基于 argv 的驱动强制执行 100 KiB 提示上限（`PROMPT_TOO_LARGE`）并拒绝会削弱 `readonly` 的 `extra_args`（`SANDBOX_POLICY_VIOLATION`）。
- ⚙️ **进程树清理：** 所有 CLI 均通过 argv 直接启动（不经由 shell）并置于独立进程组。在 POSIX 上，取消、超时或正常退出时向整组发送 `SIGTERM` → `SIGKILL`；Linux 还会通过 `/proc` 按 `ORCH_JOB_ID` / `ORCH_JOB_CHAIN` 回收脱离的孙进程，macOS 依赖 POSIX 进程组。在 Windows 上，CLI 以隐藏的无头方式启动（`windowsHide: true`，不再闪现 `detached` 控制台），终止使用 `taskkill /T`（随后 `/T /F`，`taskkill` 不可用时回退到 `process.kill(pid)`），并通过 Windows 进程表校验后代进程已退出，而不是进程组。Windows 上的 Codex 若无法启动其操作系统沙箱，则返回 `SANDBOX_UNAVAILABLE`；沙箱参数绝不会被放宽。
- 🌿 **路径与计划约束：** worktree 全部位于 `ORCH_STATE_DIR` 内；工作目录受 `ORCH_ALLOWED_ROOTS` 校验；启用 `require_plan_id`（默认 `false`）后会严格核对执行参数与配置版本是否匹配有效的 `orch_plan_preview` 行。
- 🌐 **加固的本机 Web UI：** 仅绑定 `127.0.0.1` 随机端口并严格校验 `Host`（防 DNS rebinding）；一次性 URL 令牌（启动后 5 分钟内有效）换取 `HttpOnly; SameSite=Strict` cookie；仅通过一次性重定向 URL 片段（`/#t=<token>`，不会经 HTTP 发送，也绝不出现在返回的 HTML 中）把与源（origin）绑定的 `X-Orch-Token` 交给页面（页面将其存入按 origin 与端口隔离的 `sessionStorage`，并立即清除地址栏中的片段），并要求**每一次** `/api/*` 调用都同时携带它与 cookie，包括 `GET /api/state` 与 `/api/health` 等读取请求；拒绝 `Sec-Fetch-Site` 不是 `same-origin` 的任何浏览器请求；写操作还会校验精确 `Origin` + `Content-Type: application/json` + 256 KiB 请求体上限，并配合 nonce CSP 与无 CORS；空闲 15 分钟自动关闭（页面打开时每分钟心跳保活）。
- 🕶️ **密钥脱敏：** 名称含 `KEY`、`TOKEN`、`SECRET`、`PASSWORD` 或 `CREDENTIAL` 的环境变量值，以及 `Bearer` 令牌和 `Authorization` 头，均会从日志、摘要、diff 与错误中清除；对环境变量值的字面脱敏只匹配长度至少为 8 个字符的密钥值。用户配置、临时提示文件与备份均以 `0600` 权限写入。
- 🛰️ **代理与证书透传：** 子 CLI 自动继承 `HTTPS_PROXY`、`NO_PROXY`、`SSL_CERT_FILE` 与 `NODE_EXTRA_CA_CERTS`。
- 🔑 **Freehand 凭据租约：** Freehand 执行者永远看不到你真实的 `FREEHAND_HOME`。使用 ChatGPT 登录时，由主机自行刷新访问令牌（按 Freehand 主目录串行执行，并受 Freehand 自身的 `auth.lock` 保护），再给每个任务一份私有 `auth.json`，其中只有该令牌和一个随机的哨兵刷新令牌，同时 `FREEHAND_AUTH_BASE` 被设为 `disabled://freehand-lease-refresh-disabled`（Python 会在任何 DNS 查询、套接字或代理之前拒绝该 URL 协议），因此执行者无法轮换或耗尽你的刷新令牌；租约过期会以可重试的 `AUTH_REQUIRED` 失败。使用 API 密钥的任务只会拿到 `api_key_env` 指定的那一个密钥。
- 🔍 **只读模型发现：** 离线读取器只打开常规的、有大小上限的文件（符号链接仅在指向常规文件时才会被跟随，且链接名与目标的凭据文件名均被拒绝），且仅复制白名单中的模型字段；列表探测在不经过 shell 的情况下、于环境变量白名单下运行（丢弃 API 密钥、令牌、`NODE_OPTIONS`、`LD_*`/`DYLD_*` 以及代理变量），以进程树方式回收，并对其输出中的密钥和 URL 凭据进行脱敏。发现功能绝不会在 `agrmcp mcp`、`orch_plan_preview` 或 `orch_run` 内运行。
- 🏭 **集成防护：** `orch_integrate` 运行 Git 时关闭 hooks、`fsmonitor`、外部 diff/merge 驱动与子模块递归，绝不执行项目代码；`apply` 只把未提交的改动落到干净的目标路径，且在 `defaults.allow_integrate_apply = false` 时以 `SANDBOX_POLICY_VIOLATION` 拒绝；启用可选的 `defaults.require_verified_apply` 后，在通过的验证与暂存提交匹配之前以 `VERIFICATION_REQUIRED` 拒绝。执行者的契约会在服务器端脱敏并校验，`patch_report` 始终为 `self_reported`。

## 🔧 配置

| 环境变量 | 默认值 | 用途 |
|---|---|---|
| `ORCH_MODELS_PATH` | `~/.config/orchestrator-mcp/models.toml` | 自定义稀疏用户覆盖文件路径 |
| `ORCH_STATE_DIR` | `~/.local/state/orchestrator-mcp` | 运行状态目录：任务、有界日志、git worktree 与锁文件 |
| `ORCH_MAX_DEPTH` | `1`（取自 `[defaults]`） | 嵌套编排深度上限；环境变量只能收紧配置中的 `orch_max_depth`，不能放宽 |
| `ORCH_MCP_MAX_WAIT_MS` | 来自 `[defaults].mcp_max_wait_sec` | `orch_status` 的最大等待时长（毫秒）；`defaults.mcp_max_wait_sec` 默认为 `0`（自动），上限为 600 秒 |
| `ORCH_ALLOWED_ROOTS` | *(不限)* | 允许的工作区目录白名单，以平台路径分隔符分隔（POSIX 为 `:`，Windows 为 `;`） |

在 `[defaults]` 中，`run_retention_days` 设置保留期限（默认 7 天），`max_runs_total_mb` 设置总容量上限（默认 512 MiB）。将任一值设为 `0` 可关闭对应的清理规则。`runs/` 自动清理会保留正在运行的任务，以及 worktree 仍存在的所有运行记录。`stuck_detection`（默认 `warn`，可选 `terminate`、`off`）控制语义级循环检测，`allow_integrate_apply`（默认 `true`）决定 `orch_integrate` 的 `apply` 能否把已验证的补丁落到工作区；设为 `false` 则仅保留 check、stage 与 discard。v0.4.0 新增 `max_review_rounds`（默认 `3`）、`max_extensions`（默认 `2`）、`dirty_worktree_snapshot`（默认 `false`）与 `worktree_seed`（默认 `[]`）。集群控制新增 `require_verified_apply`（默认 `false`）、`max_jobs_per_plan`、`max_wall_clock_sec_per_plan`、`max_cost_usd_per_plan`（默认 `0` = 关闭）、`plan_wind_down_ratio`（默认 `0.9`）与 `max_consecutive_plan_failures`（默认 `0` = 关闭）。

## ⚠️ 限制

- 🧪 **实验性适配器（10 个驱动）：** `cursor`、`grok`、`kiro`、`fx`、`muse`、`copilot`、`droid`、`qwen`、`kimi` 与 `vibe` 依据文档契约和离线模拟夹具测试，尚未在本机实采真实 CLI 输出；其余 8 个驱动均为 `verified`。`aider`、`amp` 与 `goose` 留待后续双向 ACP 驱动统一支持。
- 🔒 **无沙箱写入与只读限制：** 仅 `codex` 与 `dsh` 提供 `os_sandbox` 写入；`claude` 使用 `tool_allowlist`；其余 CLI 写入为 `unsandboxed`（请配合 `isolation: "worktree"` 或 `allow_unsandboxed_write = false`）。`fx` 在获得经验证的只读配置前会拒绝 `readonly`。`freehand` 仅在 `readonly` 且原生自检通过后获得操作系统沙箱：Linux 的 `bwrap`（`bwrap` 不可用时为 Landlock + `seccomp-bpf`）或 macOS 的 Seatbelt（否则返回 `SANDBOX_UNAVAILABLE`）；其 `write` 为 `unsandboxed`，且无法在 Windows 上原生运行（Freehand 0.1.3 需要 POSIX bash，因此在已安装 WSL2、Freehand 与 Linux 沙箱时通过 WSL2 桥接）。
- 📏 **argv 提示词长度限制：** 仅支持通过 argv 传入提示词的 CLI（`antigravity`、`cursor`、`grok`、`kiro`、`fx`、`copilot`、`kimi`、`vibe`）强制执行 100 KiB 上限（`PROMPT_TOO_LARGE`），以避免触发 Linux `MAX_ARG_STRLEN`；超长提示词请选用 stdin/文件驱动（`claude`、`codex`、`dsh`、`pi`、`opencode`、`gemini`、`freehand`、`qwen`、`muse`、`droid`）。
- 🔁 **故障转移的边界：** 冷却只在当前 MCP 服务器会话内有效；无法分类的失败以 `NON_ZERO_EXIT` / `PARSE_ERROR` 返回并附原样 `raw_error`，由智能体判断。若所有 harness 都失败，则适用 HARD STOP 规则：停止全部主要工作，保留未提交的改动与 worktree，并向用户通报每个被阻塞的 harness、原样错误与恢复选项。
- <img src="assets/c-git.svg" height="20" align="absmiddle" alt="Git"> 隔离 worktree 默认从 `HEAD` 检出 —— 除非启用 `defaults.dirty_worktree_snapshot = true`，父工作区中尚未提交的改动不会复制到子 worktree。
- <img src="assets/c-macos.svg" height="20" align="absmiddle" alt="macOS"> <img src="assets/c-windows.svg" height="20" align="absmiddle" alt="Windows"> 基于 `/proc` + `ORCH_JOB_CHAIN` 的脱离孙进程回收仅支持 Linux；macOS 依赖 POSIX 进程组，Windows 使用 `taskkill /T`（随后 `/T /F`，并回退到 `process.kill(pid)`）加退出后后代进程校验，而不是进程组。Claude `readonly`（`--restricted`）仅从用户级 `settings.json` 转发严格白名单内的认证/端点变量（绝不读取项目文件，也不转发代理/CA/自定义请求头变量），且 `--restricted` 绝不被放宽。

## ✅ 测试状态

全部测试完全离线运行，使用确定性模拟 CLI（无需网络与真实 API 额度）：

```bash
npm run build && npm run typecheck && npm test
```

| 测试集 | 覆盖范围 |
|---|---|
| 🧪 **单元测试** | 双层 TOML 解析（按对象隔离）、Schema 与原子写入、对象 ID 策略、25 角色注册表、厂商推断、规划器自动回退与只读拦截、运行器策略校验、CLI 限制发现、模型发现（读取器、探测、富化）与 `agrmcp models`、检查点、宽松的 MCP 入参校验、MCP 与技能配置编辑器、并发作用域、截止时间计时器 |
| 🔌 **18 驱动适配器套件** | 全部 18 个内置驱动：启动参数、`readonlyForbiddenArgs`、`PROMPT_TOO_LARGE`、`fx`/`agent` 身份探测、JSON/NDJSON 解析 |
| 🔒 **设置界面安全** | `Host` 防重绑定、一次性令牌换 cookie、`Origin`/CSRF/`Content-Type`/体积限制、409 冲突、动态 `supported_drivers`、重置备份、模型发现预览与导入（含 409 冲突和 410 过期的恢复） |
| 📡 **MCP stdio 冒烟** | 真实启动 JSON-RPC `stdio` 服务器、`tools/list`、18 harness 目录在 24 KB 预算内完整分页、`orch_plan_preview`、`orch_run` → `orch_status` |

离线套件包含 **104 个文件中的 6,812 项测试**，涵盖 Windows 进程树、沙箱、环境变量大小写与 T3 Code 配置档案。

## 🗂️ 目录结构

| | 路径 | 内容 |
|:---:|---|---|
| 🔌 | `src/drivers.ts` | 全部 18 个 `DRIVER_KINDS` 与元数据的唯一权威来源 |
| 📚 | `defaults/catalog.toml` | 内置目录：18 个 harness、45 款模型、24 个别名 |
| 🧭 | `skills/orchestrate/SKILL.md` | 跨 CLI 快速自主编排协议 |
| 🧩 | `src/adapters/` | 18 个 CLI 适配器（`claude`、`codex`、`dsh`、`pi`、`antigravity`、`opencode`、`gemini`/`qwen`、带 `bwrap`/Landlock/Seatbelt/WSL2 沙箱与凭据租约的 `freehand`、`vendor-clis`、`ecosystem`）、公共解析器与有界探测池 |
| ⚙️ | `src/config/` | 稀疏 TOML 解析器（按对象隔离）、Zod 校验、共享的对象 ID 策略（`ids.ts`）、带锁原子写入、跨平台 CLI 限制发现 |
| 🔍 | `src/discovery/` | 模型发现：离线本地读取器、零 token 的 CLI 列表探测、净化器、富化为可审查候选项、预览/应用服务 |
| 🗺️ | `src/planner/` 与 `src/roles/` | 25 角色注册表、6 个声明式工作流模板、模型池排序、统一的路由准入网关、跨厂商评审保护与计划 DAG 预览生成器 |
| 🛡️ | `src/runtime/` | 运行器、worktree 管理、任务存储、并发解析器、检查点、输出契约、计划账本、谱系收敛账本、增量审查数据包、`orch_integrate` Worktree 集成、卡死循环检测、运行遥测、进程树回收与脱敏 |
| <img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="MCP"> | `src/mcp/` 与 `src/cli/` | `stdio` MCP 服务器、7 个工具处理器与 统一的 `agrmcp` CLI、`agrmcp setup` / `agrmcp mcp` 安装器、`agrmcp models discover`、`agrmcp runs` / `stats` / `worktrees`、宽松入参校验 |
| 🎛️ | `src/settings-ui/` | 加固本地 HTTP 服务器与零依赖 HTML/JS 可视化编辑器，含只读的 Runs & Plans 标签页 |
| 🎨 | [`DESIGN.md`](DESIGN.md) | 设置界面的视觉设计规范、布局与交互约定 |
| 🧪 | `tests/` | 104 个文件 6,812 项离线测试（单元测试、DAG/模板/契约/谱系收敛/增量数据包/integration/死循环检测、`agrmcp wait`/`runs`/`stats`/`worktrees`、TOML 示例、多驱动适配、模型发现、UI 安全与运行面板、MCP 冒烟） |
| 🎨 | `assets/` | README 用的 SVG |
| 🤖 | `AGENTS.md` | 面向 AI 编程智能体的简明说明：任务分支、硬性约束与快速操作手册 |
| 🤖 | `CLAUDE.md` | 引导 Claude Code 读取 `AGENTS.md` |
| 📖 | `docs/` | `AI_AGENT_GUIDE.md`（P1–P10 分步手册、故障排查、配置结构速查）以及经过测试的 `examples/*.toml` 配置（包括基于原生二进制的 `freehand-multi-provider.toml`） |

## 🤝 致谢

| 角色 | 成员 |
|---|---|
| 👤 **作者与维护者** | [**nazavod777**](https://github.com/nazavod777) |
| 🤖 **开发所用 AI 工具** | <img src="assets/c-claude.svg" height="20" align="absmiddle" alt="Claude Code">（Anthropic）· <img src="assets/c-codex.svg" height="20" align="absmiddle" alt="Codex CLI">（OpenAI）· <img src="assets/c-gemini.svg" height="20" align="absmiddle" alt="Gemini">（Google）· <img src="assets/c-t3code.svg" height="20" align="absmiddle" alt="T3 Code">（终端） |

以上 AI 工具仅作为开发助手使用，感谢各团队。设计决策、审查和代码责任均由作者承担。

## 📄 许可证

[MIT](LICENSE)

---

<div align="center"><sub>喜欢这个项目？请作者喝杯咖啡 ☕</sub></div>

<div align="center">

<a href="https://nazavod.dev"><img src="assets/site.svg" height="28" alt="nazavod.dev"></a> <a href="https://t.me/bio_nazavod"><img src="assets/telegram.svg" height="28" alt="Telegram"></a> <a href="https://github.com/nazavod777"><img src="assets/github.svg" height="28" alt="GitHub"></a> <a href="https://x.com/nazavod777"><img src="assets/x.svg" height="28" alt="X"></a> <a href="https://antidrain.me"><img src="assets/antidrain.svg" height="28" alt="AntiDrain"></a>

<br><br>
<a href="https://nazavod.dev/coffee/"><img src="assets/coffee.svg" width="300" height="54" alt="Buy me a coffee"></a>

</div>
