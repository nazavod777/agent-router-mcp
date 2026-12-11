<div align="center">

<img src="assets/hero.svg" width="800" alt="Терминал: agrmcp doctor проверяет CLI, orch_plan_preview строит проверенную таблицу маршрутизации, агент сразу запускает 3 параллельных orch_run, orch_status сообщает 3/3 completed"><br><br>

<img src="assets/b-harnesses.svg" height="28" alt="18 CLI-харнессов"> <img src="assets/b-clients.svg" height="28" alt="IDE и самостоятельные CLI"> <img src="assets/b-claude.svg" height="28" alt="Claude Code"> <img src="assets/b-codex.svg" height="28" alt="Codex CLI"> <img src="assets/b-dsh.svg" height="28" alt="DSH"> <img src="assets/b-pi.svg" height="28" alt="Pi"><br>
<img src="assets/b-nodejs.svg" height="28" alt="Node.js 22.12+"> <img src="assets/b-mcp.svg" height="28" alt="MCP stdio"> <img src="assets/b-worktree.svg" height="28" alt="git worktree"> <img src="assets/b-webui.svg" height="28" alt="local Web UI"> <img src="assets/b-license.svg" height="28" alt="MIT"><br><br>

<a href="README.md">🇬🇧 English</a> · <a href="README.ru.md">🇷🇺 Русский</a> · <a href="README.zh.md">🇨🇳 中文</a>

</div>

# 🧭 agent-router-mcp

> **Универсальный локальный MCP-оркестратор моделей для любых IDE и самостоятельных CLI** — подключается к любому MCP-клиенту (VS Code, Cursor, Windsurf, Zed, JetBrains, Claude Desktop, Antigravity или терминальные CLI) и раздаёт подзадачи между **18 кодинговыми CLI-харнессами**: <img src="assets/c-claude.svg" height="20" align="absmiddle" alt="Claude Code"> <img src="assets/c-codex.svg" height="20" align="absmiddle" alt="Codex CLI"> <img src="assets/c-dsh.svg" height="20" align="absmiddle" alt="DSH"> <img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> <img src="assets/c-antigravity.svg" height="20" align="absmiddle" alt="Antigravity"> <img src="assets/c-opencode.svg" height="20" align="absmiddle" alt="OpenCode"> <img src="assets/c-gemini.svg" height="20" align="absmiddle" alt="Gemini"> **Microsoft Freehand** <img src="assets/c-cursor.svg" height="20" align="absmiddle" alt="Cursor CLI"> <img src="assets/c-grok.svg" height="20" align="absmiddle" alt="Grok Build"> <img src="assets/c-kiro.svg" height="20" align="absmiddle" alt="Kiro CLI"> <img src="assets/c-fx.svg" height="20" align="absmiddle" alt="Vercel fx"> <img src="assets/c-muse.svg" height="20" align="absmiddle" alt="Muse Code"> <img src="assets/c-copilot.svg" height="20" align="absmiddle" alt="Copilot CLI"> <img src="assets/c-droid.svg" height="20" align="absmiddle" alt="Droid"> <img src="assets/c-qwen.svg" height="20" align="absmiddle" alt="Qwen Code"> <img src="assets/c-kimi.svg" height="20" align="absmiddle" alt="Kimi CLI"> <img src="assets/c-vibe.svg" height="20" align="absmiddle" alt="Mistral Vibe"> с автономным запуском по проверенному плану, изоляцией в git worktree и локальным визуальным UI настроек.

`agent-router-mcp` — самостоятельный `stdio` MCP-сервер, **не привязанный ни к одной конкретной IDE или оболочке**. Он объединяет двухслойный TOML-каталог (**18 харнессов, 45 моделей от 12 лабораторий, 24 алиаса, 25 канонических ролей**, читаемые как единый живой пул моделей) с кросс-CLI скиллом. Вместо того чтобы запихивать всю задачу в одну модель или тихо плодить субагентов, твоя IDE или CLI читает этот пул, сама выбирает маршруты и строит одну проверенную таблицу плана — модель, effort, режим, изоляцию, цену, гарантию песочницы и предупреждения — и сразу запускает подзадачи параллельно, не отвлекая тебя вопросами о подтверждении. Пауза бывает, только если ты сам попросил сначала показать план или сделать пробный прогон.

> [!NOTE]
> `agent-router-mcp` **сам не ходит в сеть** и не патчит CLI-бинарники. Он запускает уже установленные и залогиненные на машине CLI, наследуя твоё окружение, прокси и локальные CA-сертификаты. Кастомные харнессы и дополнительные профили добавляются локально через `agrmcp settings` или `~/.config/orchestrator-mcp/models.toml`.

> [!TIP]
> **Пусть установкой займётся твой агент.** Любой AI-агент для кода (Claude Code, Codex, Gemini, Cursor и другие) может сам установить, настроить или доработать проект под тебя: просто укажи ему на [`AGENTS.md`](AGENTS.md) и [`docs/AI_AGENT_GUIDE.md`](docs/AI_AGENT_GUIDE.md) — там пошаговые сценарии с точными командами и проверками.

## ✨ Возможности

| Возможность | Что это значит |
|---|---|
| 🧩 **18 встроенных CLI-харнессов** | `claude`, `codex`, `dsh`, `pi`, `antigravity`, `opencode`, `gemini`, `freehand` (Microsoft Freehand), `cursor`, `grok`, `kiro`, `fx`, `muse`, `copilot`, `droid`, `qwen`, `kimi` и `vibe` — плюс свои локальные харнессы в конфиге |
| 🔍 **Автоматическое обнаружение моделей** | `agrmcp models discover` (и **Найти модели** в UI настроек) показывает модели, которые уже знают установленные CLI — офлайн из их собственных файлов конфигурации и кэша либо по запросу через команды перечисления без расхода токенов — и импортирует выбранные как карточки для проверки; `agrmcp doctor` выводит подсказку об офлайн-поиске, когда найдены ненастроенные модели |
| 🚀 **Настройка одной командой** | `agrmcp setup --target all` регистрирует MCP-сервер **и** ставит скилл `orchestrate` во все CLI, найденные на этой машине, после чего перечитывает оба конфига для проверки; `agrmcp mcp install \| status \| uninstall` управляет только записями MCP, а `agrmcp doctor` сообщает о расхождении «скилл установлен, MCP отсутствует» |
| 🔌 **Любые IDE и самостоятельные CLI** | Стандартный `stdio` MCP-сервер — подключается к VS Code, Cursor, Windsurf, Zed, JetBrains, Claude Desktop или прямо к терминальным CLI |
| ⚡ **Автономный запуск по проверенному плану** | `orch_plan_preview` строит и проверяет план (кросс-вендорное ревью, изоляция worktree, проверка песочниц); затем агент сразу запускает параллельные `orch_run` без запросов подтверждения |
| 🔒 **Только по явной просьбе** | оркестратор никогда не включается сам — инструменты `orch_*` запускаются, только если ты прямо попросил оркестрацию (оркестратор, мультимодельная маршрутизация, swarm, `/orchestrate`); после просьбы работает автономно, без запросов подтверждения запуска |
| 🏎️ **Быстрая работа с MCP** | встроенные `instructions` MCP-сервера, компактный `orch_catalog` (по умолчанию `detail: "brief"`), автоподстановка параметров `orch_run` из `plan_id` + `subtask_id` и событийное ожидание `orch_status` с курсором продолжения и прогрессом |
| 🔁 **Точные ошибки и умный фейловер** | у упавшей задачи сохраняется точный текст ошибки провайдера без секретов (`raw_error`), классифицированный `code` (`QUOTA_EXCEEDED`, `RATE_LIMITED`, `PROVIDER_OVERLOADED`, `AUTH_REQUIRED`, `MODEL_UNSUPPORTED`, `CONTENT_REFUSAL`, `REVIEW_EXHAUSTED`, `PROMPT_TOO_LARGE`, …), `failure_scope`, проверенный флаг `safe_to_reroute` и подобранные под роль `suggested_alternatives`; агент сам перенаправляет подзадачу и сообщает об этом; `CONTENT_REFUSAL` не запускает кулдаун и допускает не более 1 перенаправления к независимому вендору |
| 🛰️ **Конверты исполнения и маршрутизация по возможностям** | каждый харнесс честно объявляет readonly-конверт (`read_scope`, `shell`): `claude`/`antigravity` читают только внутри `cwd` и без shell, `codex`/`dsh` читают пути хоста с readonly-shell в песочнице ОС, как и `freehand` после проверки его нативной песочницы (Linux `bwrap` или Landlock, macOS Seatbelt, WSL2 в Windows; иначе он отказывает); `subtasks[].requires` (`read_scope`, `external_read_paths`, `shell`) маршрутизирует только на подходящие харнессы, невыполнимый запуск отклоняется до любого spawn кодом `CAPABILITY_MISMATCH` (не `DELEGATION_UNAVAILABLE`), а запуски возвращают типизированные `access_denials` с `remediation` |
| 🧷 **MCP исполнителей только с ужесточением и экосистемные конверты** | на драйверах с принудительной изоляцией MCP исполнители не загружают MCP-серверы, пока их не включит конфиг (`inherit_mcp`), `readonly` не загружает MCP, а сервер agent-router исключён всегда (драйверы и обёртки без принудительной изоляции на уровне CLI сообщают `mcp_isolation: "unverified"`); `mcp_allowlist` (в `[defaults]` или у харнесса) сужает набор до названных серверов в запусках `write` на `codex`, `claude`, `opencode`, `dsh`, `gemini` и `freehand` (остальные драйверы отказывают); `inherit_mcp` / `mcp_allowlist` в запуске могут только ужесточить конфиг (иначе `SANDBOX_POLICY_VIOLATION`); `ecosystem_envelopes` в `orch_catalog` и `agrmcp doctor` показывают по драйверу и режиму, сохраняет ли исполнитель `instructions`, `skills`, `native_subagents` и `mcp_isolation`; драйверы без флага отключения MCP на запуск (например, `antigravity`) предупреждают в `readonly` и полагаются на рекурсивный барьер `ORCH_DEPTH` |
| 🔗 **Явное продолжение между CLI и автоочистка запусков** | По умолчанию каждый исполнитель начинает с чистого контекста. Укажи `continue_from_job_id` и при необходимости `context_id`, чтобы передать примерно до 12 КБ контекста между всеми 18 CLI, в том числе при переключении на другого вендора, без постоянного состояния сверх обычного каталога запуска задачи. Старые завершённые запуски в `runs/` очищаются автоматически. |
| ⚡ **Параллелизм, шардинг и нативные субагенты** | глобальные значения по умолчанию `max_concurrency = 8` на сессию репозитория (`concurrency_scope`) / `host_max_concurrency = 24` / `max_queue_size = 32`; лимиты на харнесс берутся из собственных конфигов CLI (Linux, macOS, Windows); шардинг на одной модели через `subtasks[].shards` (1–8); неблокирующее планирование по харнессам; управляемые нативные субагенты CLI, которые только понижаются на один запуск |
| ♻️ **Повторы с сохранением прогресса** | прерванные, упавшие по таймауту или иначе задачи сохраняют очищенный от секретов `checkpoint.json` (частичный вывод, след инструментов, изменённые файлы, ограниченный diff); ошибки `TIMEOUT` содержат `has_partial_progress` и готовый вызов `error.resume`, а повтор продолжает с ограниченной передачей «Progress before stop» |
| 🕸️ **DAG плана и контракты вывода** | `depends_on`, `scope` и `acceptance` превращают план в волны, которые `orch_run({ plan_id, launch: "ready" })` запускает одним вызовом; превью предупреждает о `scope_overlap`, а завершённые писатели сообщают `scope_violations`; 5 встроенных контрактов вывода (`findings`, `verdict`, `patch_report`, `plan`, `judge`) проверяются на сервере (для Codex ещё и нативный `--output-schema`), артефакты предшественников передаются через `inputs` как недоверенные данные, а `patch_report` всегда `self_reported` |
| 📒 **Постоянный журнал планов и сторожевой контроль** | каждый план хранится на диске; `orch_status({ plan_id })` при чтении вычисляет `plan_progress` (`waves`, `ready`, `blocked`, `unintegrated`, `unverified`, `stalled_jobs`) и готовые `next_actions`, поэтому перезапущенный сервер или новая сессия продолжают с того же места; опциональный `auto_advance` (не более 16 подзадач) никогда не переходит границу `orch_integrate` |
| 🧯 **Бюджеты плана, предохранитель и проверенный apply** | постоянные лимиты на план (`defaults.max_jobs_per_plan`, `max_wall_clock_sec_per_plan`, best-effort `max_cost_usd_per_plan` с `cost_coverage`; по умолчанию все выключены), которые `budget` плана может только ужесточить: на `plan_wind_down_ratio` (по умолчанию 90%) новые узлы не стартуют, а начатая работа доделывается, на 100% план останавливается с `BUDGET_EXHAUSTED`; `kill_after_consecutive_failures` останавливает падающий план с `PLAN_HALTED`; `orch_integrate` `record_verification` привязывает реальный результат проверки к точному staged-коммиту, а опциональный `defaults.require_verified_apply` без него отклоняет `apply` (`VERIFICATION_REQUIRED`) |
| 🧭 **Пул моделей без пресетов и единый шлюз допуска** | `orch_catalog` возвращает весь готовый пул как компактный колоночный `pool: { cols, rows }` (общие строки вынесены в `dict`), сужается через `roles` + `top` или раскрывается в богатые карточки (`description`, `role_fit`, `capabilities`, `modalities`, `effort_profile`, `benchmarks`, `price`, `speed_tier`, `freshness`, `avoid_roles`); оркестратор хоста сам выбирает маршруты в `orch_plan_preview` (`model` / `harness` / `effort` на подзадачу, `routes` на уровне плана по ролям, `candidate_routes` турнира), а всё пропущенное детерминированно добирается ранжированием пула (`role_fit`, `[roles.<role>].prefer_models`, независимость вендоров, свежесть, цена, скорость, `effort_profile`; `max` никогда не выбирается неявно); каждый маршрут (явный, `route`, `pool`, `reroute`) проходит ОДИН шлюз допуска: пороги качества ролей (`defaults.enforce_role_floors`, включён по умолчанию; роли-вердикты требуют подтверждённого effort `medium` или выше, а неранжируемый effort вроде `"default"` не проходит, пока `effort_profile.rank` его не сопоставит), `avoid_roles` у модели и необязательные потолки оператора (`max_cost_tier`, `max_effort`, `allowed_models`, `allowed_vendors`); готовый хост-харнесс — обычный исполнитель, а избегание вендора хоста касается только независимых советников, кворума и пар автор–ревьюер |
| 🪪 **Персоны и предпочтения ролей** | встроенные хартии `<role_brief>` для всех 25 ролей, необязательные файлы персон оператора (`[roles.<role>]`, 4 KiB, никогда из репозитория), `prefer_models` для роли и `skill_hints` (только для харнессов с нативными навыками, иначе `skill_hint_unavailable`); слепые судьи остаются нейтральными |
| 🔀 **Перенаправление узла, пропуск необязательных и карантин чекаута** | `orch_run({ plan_id, subtask_id, reroute: true })` заменяет маршрут одного упавшего или недоступного узла на месте (без `model` берётся следующая подходящая модель пула) в пределах постоянного счётчика узла `defaults.max_node_reroutes` (по умолчанию 4); после `TIMEOUT` — никогда; `subtasks[].optional` вместе с `orch_cancel({ plan_id, subtask_id, skip: true, reason })` надолго пропускает простаивающий необязательный readonly-лист; неподтверждённое завершение дерева процессов надолго помещает чекаут в карантин (`CHECKOUT_QUARANTINED`), пока локальный оператор не выполнит `agrmcp worktrees quarantine clear`; `integration_gates` плана и проверяемые сервером победители турнира применяются на `check`, `stage` и `apply` (повторяемая `DEPENDENCY_PENDING`, пока обязательное ревью или судья вне турнира ожидает, отклонён или устарел; `INTEGRATION_GATE_BLOCKED` для гейта, которого нет в плане, неопознаваемого кандидата или нечитаемого реестра плана; неповторяемая `TOURNAMENT_NOT_WINNER` для кандидата, не ставшего победителем, в том числе пока решающий судья не определил победителя или его выбор устарел) |
| 🧬 **Декларативные воркфлоу и турниры Best-of-N** | 6 шаблонов — `design_consult`, `ultraplan`, `two_stage_review` (сначала соответствие спецификации, затем качество кода), `spec_driven`, `tournament`, `research_review` — разворачиваются в обычные проверяемые узлы; `workflow.deliverables` проводит 2..6 однотипных результатов через единообразный конвейер для каждого (`layout: "per_deliverable"`) или через один общий (`"unified"`) с итоговой проверкой согласованности `coherence`, вместо раздачи по одному на модель (превью предупреждает `peer_route_skew` / `peer_single_pass`); `candidates: 2..4` запускает конкурирующие попытки записи в отдельных worktree, опциональные `angles` задают каждому кандидату свой стартовый подход (скрыт от судьи), а слепой судья сравнивает анонимизированные патчи `A`/`B`/`C`/`D` (может ответить `none`) |
| 🎚️ **Режимы ревью, уровни риска и ожидание кворума** | `workflow.review_mode` (`sequential`, `parallel`, `unified`) и `workflow.tier` (`fast`, `standard`, `high_stakes`) с минимальным уровнем, который сервер сам вычисляет для критичных путей; `subtasks[].complexity` (`fast`, `standard`, `deep`) по умолчанию сдвигает усилие, а при настроенном `effort_tiers` может ещё и переключать модель, и никогда не действует на роли `review`, `spec_review`, `security` и `judge`; постоянный учёт раундов ревью по линиям артефактов (`defaults.max_review_rounds = 3` базовых + не более 1 заработанного кросс-вендорного подтверждающего раунда, абсолютный потолок 4, плюс ранние остановки `no_op_repair` / `stalled`) останавливает работу с `REVIEW_EXHAUSTED` (эскалация пользователю, никогда не автоодобрение); повторные дельта-ревью (раунд ≥ 2) получают ограниченный межраундовый `<delta_review_packet>` с fail-closed аттестацией закрытий и сниженным `effort: "medium"` (`subtasks[].delta_review`); для широких областей ревью план заранее предлагает `suggested_slicing`; `until: "quorum"` (`orch_status`, `agrmcp wait --until quorum`) будит, когда закончило достаточно независимых readonly-советников, и никогда не отменяет отстающих |
| 🏭 **Worktree integration (`orch_integrate`)** | `check → stage → apply \| discard` переносит результаты worktree из `result_commit`, захватывающего бинарные и неотслеживаемые файлы: проверка в staged-дереве, применение только как незакоммиченные изменения на чистые пути цели, без коммитов и stash (`defaults.allow_integrate_apply` может запретить `apply`); опциональный `defaults.dirty_worktree_snapshot` запускает worktree со снимка грязной рабочей копии (перепроверяется при интеграции, откат хранится как `refs/orch/undo/<id>`), а опциональный `defaults.worktree_seed` подкладывает игнорируемые git каталоги зависимостей вроде `node_modules` (reflink или readonly-симлинк, никогда не hardlinks) |
| 🌀 **Семантическое обнаружение зацикливания** | `defaults.stuck_detection` (`warn` по умолчанию, `terminate`, `off`) замечает повторяющиеся действия, повторяющиеся ошибки, циклы A/B и монологи без прогресса; `warn` добавляет `stall_signal`, `terminate` завершает задачу как `TIMEOUT` с `timeout_kind: "loop"` и готовым `error.resume`; повторяемые сбои посреди работы содержат `has_partial_progress` и `partial_checkpoint_job_id`, чтобы перенаправление сохранило сделанное |
| 📣 **Видимый прогресс и живая активность** | навык (§4a) и инструкция сервера `Progress:` требуют, чтобы агент перед каждым запуском или ожиданием объявлял в видимом чате (а не только в скрытом размышлении), что он запускает или чего ждёт, и сообщал о каждом этапе при пробуждении; задачи в `orch_status` содержат собственную живую `activity` (`phase`, `turns`, `tool_calls`, `last_tool`, `last_output_ms_ago`) и плоское `last_output_ms_ago`, ответ может добавить необязательный верхнеуровневый `progress_summary` (по бюджету, отбрасывается первым), а долгие ожидания рано отправляют heartbeat `notifications/progress`; задачи также сообщают `phase_timings`, `selection_source` и предупреждающий `budget_pressure` |
| 📊 **Наблюдаемость запусков** | `agrmcp runs`, `agrmcp stats` и `agrmcp worktrees [list\|clean]` показывают запуски, сводки планов, итоги по токенам и стоимости и оставшиеся worktree; `agrmcp runs timeline <plan_id>` показывает управляющие решения одного плана из его журнала только на дозапись; вкладка **Runs & Plans** в Settings UI — DAG планов, хронологию запусков с панелью логов и диффов, аналитику стоимости и токенов и worktree |
| 🧾 **Мягкая проверка входных данных MCP** | все 7 инструментов принимают `null` в необязательных полях, числа и булевы значения в строках, списки из одного значения или через запятую и алиасы; неизвестные аргументы возвращаются в `ignored_arguments` с подсказкой ближайшего ключа; пропущенные обязательные аргументы дают структурированную ошибку `INVALID_INPUT` с `details.missing` и `details.example` |
| 🌐 **Английский по умолчанию, русский по желанию** | каталог, планировщик, скилл и UI настроек по умолчанию на английском; русский — через `locale: "ru"` (или `[defaults] locale = "ru"`) и сохраняемый переключатель **EN / RU** в UI настроек |
| 🌿 **Изоляция git worktree** | параллельные `write`-подзадачи идут в отдельных worktree внутри `ORCH_STATE_DIR` и не мешают друг другу в рабочей копии |
| 🧠 **Анти-хайп каталог по умолчанию** | 45 моделей от 12 лабораторий и 25 ролей с честными слабостями, кросс-вендорным ревью, авто-фоллбэком с неустановленных CLI и без ловушки `max` |
| 🎛️ **Настройки в стиле Technical Ledger** | веб-редактор (`agrmcp settings`) без внешних зависимостей: операционные таблицы, текущее состояние harness и готовность к делегированию, баннер устаревания для старых ключей пресетов (вкладка «Пресеты» удалена), редактор `[defaults]` с группами (политика маршрутизации, бюджеты плана, персоны ролей и CLI-only значения по умолчанию v0.4.0 `max_review_rounds`, `dirty_worktree_snapshot`, `worktree_seed` и `require_verified_apply` в редакторе отсутствуют: задаются через `agrmcp config set` или `models.toml`), боковая панель проверки обнаруженных моделей, поля harness и моделей с учётом драйвера, собственные тематические выпадающие списки, постоянная панель сохранения со статусом, подсказки о правилах сохранения, фавиконка, поиск `/`, вкладка **Runs & Plans** только для чтения и строгая офлайн CSP с nonce |
| 🛡️ **Защищённый запуск** | запуск только по argv (без shell), анти-рекурсия `ORCH_DEPTH`, проверка идентичности бинарников (`fx`/`agent`), контроль `readonly`, зачистка групп процессов и внуков, вычистка секретов и лимиты вывода |
| 🧪 **Офлайновый набор тестов** | 6 812 тестов в 104 файлах: все 18 драйверов, случаи Windows (дерево процессов, песочница, регистр переменных окружения, профили T3 Code), интеграция на заглушках CLI, безпресетный пул моделей / единый допуск маршрутов / пороги ролей / legacy-shim пресетов, перевыбор и пропуск узлов, долговечный карантин чекаутов, манифест гейтов интеграции и проверка победителя турнира, DAG планов / шаблоны / контракты / Best-of-N / stuck-детектор / Worktree integration, постоянный журнал линий сходимости и дельта-пакеты ревью, редакторы конфигов `agrmcp setup` / `agrmcp mcp`, параллелизм по сессиям и таймауты с учётом активности, безопасность Web UI и дашборд запусков, бюджет каталога, примеры TOML, `agrmcp wait` / `runs` / `stats` / `worktrees`, обнаружение лимитов CLI, обнаружение моделей, карантин конфига, чекпоинты, мягкая проверка входных данных MCP, перенаправление после `CONTENT_REFUSAL`, режимы и уровни ревью, снимки грязного дерева, ожидание кворума, бюджеты плана / предохранитель / доказательства проверок / хронология плана и реальный `stdio` MCP smoke |

## 🎯 Что решает

Маршрутизация сложных инженерных задач между профильными CLI-агентами без потери контроля над ценой, песочницами и правками файлов:

<div align="center">
<img src="assets/before-after.svg" width="720" alt="Без agent-router-mcp: одна модель делает всё со слепыми пятнами, лишней ценой и конфликтами правок. С agent-router-mcp: один проверенный план раздаёт подзадачи нужным CLI и моделям в изолированных worktree.">
<br><sub>Иллюстрация рабочего цикла и результата, а не буквальный скриншот.</sub>
</div>

| ✅ Решает | ❌ Не решает |
|---|---|
| подбор модели, CLI и effort под каждую роль с прозрачной ценой и заметками о слабостях | не является LLM API-шлюзом или прокси — по-прежнему нужны свои локальные CLI и авторизация |
| изоляцию параллельных `write`-субагентов в отдельных git worktree | не коммитит, не делает stash и не мержит за твоей спиной — `orch_integrate` переносит результаты worktree только по явному `apply`, как незакоммиченные изменения на чистые пути, после проверки ведущим агентом |
| защиту от слепых пятен одного вендора за счёт предупреждений кросс-вендорного ревью | не обходит лимиты, подписки и сбои на стороне провайдеров — только перенаправляет работу в обход них |
| визуальную настройку каталога без правки встроенных дефолтов (разреженный оверлей + сброс) | навязывает проверенный план каждому запуску по умолчанию — скилл всегда сначала делает предпросмотр, но сервер требует действительный `plan_id` в `orch_run` только при `require_plan_id = true` (по умолчанию `false`) |
| восстановление после исчерпанной квоты, rate limit, перегрузки и слетевшей авторизации — перенаправлением на исправный харнесс с сохранением точного текста ошибки | не переключается молча — каждое перенаправление явное, проверено планом и попадает в отчёт вместе с исходным `raw_error` |

## 🚀 Установка

Собери пакет один раз, затем запусти `agrmcp setup`, чтобы подключить `stdio` MCP-сервер и поставить сопутствующий скилл в нужные CLI, либо подключи сервер вручную по рецептам ниже. В командах ниже замени `/abs/path/to/agent-router-mcp` на абсолютный путь к репозиторию.

<table>
<tr><td width="260"><img src="assets/c-nodejs.svg" height="20" align="absmiddle" alt="Node.js"> <img src="assets/c-npm.svg" height="20" align="absmiddle" alt="npm"><br><sub>Сборка TypeScript и опциональный глобальный link</sub></td><td>

```bash
git clone https://github.com/nazavod777/agent-router-mcp.git && cd agent-router-mcp
npm install
npm run build        # компилирует TypeScript в dist/ и копирует UI настроек
npm link             # необязательно: ставит единственную глобальную команду `agrmcp`
```

</td></tr>
<tr><td width="260"><img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="Настройка одной командой"><br><sub><b>Рекомендуется:</b> MCP + скилл одним шагом, с проверкой по каждому CLI</sub></td><td>

```bash
agrmcp setup --target all     # все CLI, найденные на этой машине (или: --target claude, --target gemini, ...)
agrmcp setup --dry-run        # только предпросмотр; --force перезаписывает отключённую или чужую запись "orchestrator"
agrmcp mcp status --check     # код выхода 1 при расхождении (например, скилл есть, а MCP нет)
```

</td></tr>
<tr><td width="260"><img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="Любая IDE с MCP"><br><sub>Вручную: любая IDE / MCP-клиент (VS Code, Cursor, Windsurf, Zed, JetBrains, Claude Desktop)</sub></td><td>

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
<tr><td width="260"><img src="assets/c-claude.svg" height="20" align="absmiddle" alt="Claude Code"><br><sub>Вручную: Claude Code (<code>-s user</code> = все проекты; без него только текущий проект)</sub></td><td>

```bash
claude mcp add -s user orchestrator -- "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
```

</td></tr>
<tr><td width="260"><img src="assets/c-codex.svg" height="20" align="absmiddle" alt="Codex CLI"><br><sub>Вручную: Codex CLI</sub></td><td>

```bash
codex mcp add orchestrator -- "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
```

</td></tr>
<tr><td width="260"><img src="assets/c-antigravity.svg" height="20" align="absmiddle" alt="Antigravity"> <img src="assets/c-gemini.svg" height="20" align="absmiddle" alt="Gemini"><br><sub>Вручную: Antigravity или Gemini CLI (<code>--scope user</code> = все проекты)</sub></td><td>

```bash
# Antigravity читает ~/.gemini/config/mcp_config.json (устаревший путь: ~/.gemini/antigravity/mcp_config.json; GEMINI_HOME заменяет ~/.gemini)
# `agrmcp setup` также находит изолированные профили T3 Code (antigravity:t3:<id>); --target antigravity:primary чинит только основной
agy mcp add orchestrator -- "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
gemini mcp add --scope user orchestrator "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
```

</td></tr>
<tr><td width="260"><img src="assets/c-pi.svg" height="20" align="absmiddle" alt="Pi"> <img src="assets/c-opencode.svg" height="20" align="absmiddle" alt="OpenCode"><br><sub>Вручную: Pi или OpenCode</sub></td><td>

```bash
# В Pi >= 0.99.0 есть встроенный MCP-клиент, читающий ~/.pi/agent/mcp.json
pi mcp add orchestrator -- "$(command -v node)" "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp
# OpenCode: интерактивно либо правкой opencode.json / opencode.jsonc (комментарии разрешены):
#   V2 -> "mcp": { "servers": { "orchestrator": ... } }    V1 -> "mcp": { "orchestrator": ... }
opencode mcp add
```

</td></tr>
<tr><td width="260"><img src="assets/c-dsh.svg" height="20" align="absmiddle" alt="DSH"><br><sub>Вручную: добавь в ~/.dsh/cordis.patch.yml</sub></td><td>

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
<tr><td width="260"><img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="Microsoft Freehand"><br><sub>Microsoft Freehand: <code>$FREEHAND_HOME/config.json</code> (по умолчанию <code>~/.freehand</code>); <code>persistent: true</code> обязателен</sub></td><td>

```bash
agrmcp setup --target freehand   # mcp_servers.orchestrator с "persistent": true + скилл в $FREEHAND_HOME/skills/
# Вручную: "mcp_servers": { "orchestrator": { "command": "/abs/path/to/node",
#   "args": ["/abs/path/to/agent-router-mcp/dist/cli/main.js", "mcp"], "persistent": true } }
# Демон Freehand: простой 300 с, таймаут вызова 120 с -> жди через orch_status({ ..., wait_ms: 90000 })
```

</td></tr>
<tr><td width="260"><img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="Skill"><br><sub>Управление записями MCP, скилл и проверка CLI</sub></td><td>

```bash
agrmcp mcp install [--target <cli>|all] [--dry-run] [--force] [--json]  # только запись MCP
agrmcp mcp status [--target <cli>|all] [--check] [--json]               # missing / current / stale / disabled / conflict / invalid
agrmcp mcp uninstall [--target <cli>|all] [--dry-run] [--force]         # удалить только запись orchestrator
agrmcp skill install                 # только скилл: 4 базовых CLI + каждый другой найденный CLI
agrmcp skill install --target gemini # скилл только в один конкретный CLI
agrmcp doctor                        # 18 харнессов + таблица «MCP client registrations»
```

</td></tr>
</table>

> [!TIP]
> `agrmcp setup` и `agrmcp mcp install` всегда записывают абсолютный путь к `node` и к `dist/cli/main.js` этой сборки (атомарная запись с резервной копией прежнего файла), а `--target all` выбирает только CLI, найденные на этой машине; `agrmcp mcp status` показывает `stale`, если запись указывает на другую сборку. Пишешь запись вручную? В GUI-клиентах указывай в `command` абсолютный путь к `node` (`$(command -v node)`; в Windows PowerShell — `(Get-Command node).Source`), потому что они часто не видят `PATH` от nvm/asdf, и никогда не полагайся на голое `node`; VS Code использует ключ верхнего уровня `"servers"`, а Zed — `"context_servers"` вместо `"mcpServers"`. Без `npm link` везде, где в README написано `agrmcp`, запускай `node "/abs/path/to/agent-router-mcp/dist/cli/main.js"` (например `node "/abs/path/to/agent-router-mcp/dist/cli/main.js" doctor`). После `npm link` вместо `node "/abs/path/to/agent-router-mcp/dist/cli/main.js" mcp` можно писать просто `agrmcp mcp`. Обновляешься со старого релиза? Старые записи `orchestrator-mcp` / `orch mcp` в существующих конфигах CLI автоматически мигрирует `agrmcp setup` (без `--force`), а `agrmcp doctor` помечает устаревшие глобальные симлинки `orch` / `orchestrator-mcp` / `orchestrate-settings`, чтобы ты их удалил. Обновление: `git pull && npm install && npm run build && npm link`, затем `agrmcp setup --target all && agrmcp mcp status --check` и удали симлинки, отмеченные `agrmcp doctor`. Для `dsh` проверяй итоговый конфиг командой `dsh --profile <профиль> --dump-config`. Команда `agrmcp skill install --target all` (она же по умолчанию без `--target`) ставит только скилл и не трогает записи MCP: она всегда пишет в 4 базовых каталога (`claude`, `codex`, `dsh`, `pi`), создавая их при необходимости, и ещё в каждый другой поддерживаемый CLI, найденный на этой машине (его бинарник есть в `PATH` или его собственный каталог конфигов не пуст), поэтому для отсутствующих CLI пустые папки в `$HOME` не появляются. Чтобы получить и запись MCP, и скилл вместе, запусти `agrmcp setup`.

### 📋 Требования

- <img src="assets/c-nodejs.svg" height="20" align="absmiddle" alt="Node.js"> **22.12+** и <img src="assets/c-npm.svg" height="20" align="absmiddle" alt="npm"> (TypeScript 5.9, ESM); для запуска тестов контрибьюторам нужен Node.js `>= 22.12` (или `^24` / `>= 26`) из-за Vitest 5
- <img src="assets/c-git.svg" height="20" align="absmiddle" alt="Git"> нужен для `write`-подзадач в изолированном режиме `worktree`
- Хотя бы один установленный и залогиненный кодинговый CLI из 18 поддерживаемых харнессов ниже
- <img src="assets/c-linux.svg" height="20" align="absmiddle" alt="Linux"> основная проверенная ОС (полная зачистка внуков через `/proc` + `ORCH_JOB_CHAIN`); <img src="assets/c-macos.svg" height="20" align="absmiddle" alt="macOS"> использует POSIX-группы процессов, а <img src="assets/c-windows.svg" height="20" align="absmiddle" alt="Windows"> — `taskkill /T` вместо групп процессов (см. [Ограничения](#%EF%B8%8F-ограничения))

## 🔌 Поддерживаемые харнессы (18 встроенных драйверов)

Единый источник правды: [`src/drivers.ts`](src/drivers.ts). Все 18 харнессов включены по умолчанию в [`defaults/catalog.toml`](defaults/catalog.toml); неустановленные CLI автоматически пропускаются в `orch_plan_preview`, если есть установленная замена.

| Харнесс | Бинарник | Контракт | Readonly | Write | Промпт | Effort | Изоляция MCP |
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
| <img src="assets/c-fx.svg" height="20" align="absmiddle" alt="Vercel fx"> `fx` | `fx` | `experimental` | `unsandboxed` *(запрещён)* | `unsandboxed` | argv | native | none |
| <img src="assets/c-muse.svg" height="20" align="absmiddle" alt="Muse Code"> `muse` | `muse` | `experimental` | `tool_allowlist` | `unsandboxed` | файл 0600 | none | none |
| <img src="assets/c-copilot.svg" height="20" align="absmiddle" alt="Copilot CLI"> `copilot` | `copilot` | `experimental` | `tool_allowlist` | `unsandboxed` | argv | none | none |
| <img src="assets/c-droid.svg" height="20" align="absmiddle" alt="Droid"> `droid` | `droid` | `experimental` | `tool_allowlist` | `unsandboxed` | файл 0600 | native | none |
| <img src="assets/c-qwen.svg" height="20" align="absmiddle" alt="Qwen Code"> `qwen` | `qwen` | `experimental` | `tool_allowlist` | `unsandboxed` | stdin | none | flag |
| <img src="assets/c-kimi.svg" height="20" align="absmiddle" alt="Kimi CLI"> `kimi` | `kimi` | `experimental` | `tool_allowlist` | `unsandboxed` | argv | none | none |
| <img src="assets/c-vibe.svg" height="20" align="absmiddle" alt="Mistral Vibe"> `vibe` | `vibe` | `experimental` | `tool_allowlist` | `unsandboxed` | argv | none | none |

> [!IMPORTANT]
> **`verified`** означает, что флаги, формат вывода и пробы проверены вживую на реальном CLI-бинарнике под Linux. **`experimental`** означает опору на документированные контракты и офлайновые мок-тесты; `orch_plan_preview` явно предупреждает об этом и отдаёт приоритет `verified`-драйверам при автоподборе. `verified` — 8 драйверов (`claude`, `codex`, `dsh`, `pi`, `antigravity`, `opencode`, `gemini`, `freehand`), `experimental` — 10. Для `fx` пока нет проверенного readonly-профиля, поэтому `readonly`-задачи на `fx` отклоняются до запуска с `SANDBOX_POLICY_VIOLATION`. `freehand` заявляет readonly `os_sandbox` только после того, как `agrmcp doctor` / проба выполнили самотест нативной песочницы: Linux `bwrap` (с автоматическим откатом на Landlock + `seccomp-bpf`, если `bwrap` или непривилегированные user namespaces недоступны), macOS Seatbelt (`/usr/bin/sandbox-exec`) или, в Windows, WSL2; без проверенной песочницы его `readonly`-запуски отказывают с `SANDBOX_UNAVAILABLE`. Его режим `write` — `unsandboxed` (предпочитай `isolation: "worktree"`), и ему нужен POSIX bash (в Windows — через мост WSL2).

## ⚙️ Как это работает

```mermaid
flowchart LR
    U([👤 Пользователь]) --> H["🧠 Ведущий CLI<br/>+ SKILL.md"]
    H --> P["🗺️ orch_plan_preview<br/>проверенный план + предупреждения"]
    C["📚 orch_catalog<br/>кратко по умолчанию"] -. "только для ручного выбора" .-> P
    P -- "авто-исправление предупреждений" --> P
    P --> R["⚡ orch_run × N<br/>параллельно, параметры из plan_id"]
    R --> S["📡 orch_status<br/>until: any_terminal"]
    S -. "сбой: raw_error +<br/>exclude_harnesses" .-> P
    S --> I["✅ Реальные проверки,<br/>затем orch_integrate<br/>check → stage → apply"]
```

Полный протокол описан в [`skills/orchestrate/SKILL.md`](skills/orchestrate/SKILL.md):

1. **Самостоятельное решение** — агент сам решает по реальной задаче и живым возможностям MCP, работать ли самому или делегировать, как разбить работу и какие роли и workflow подходят; никакое фиксированное число подзадач, файлов или советников этого не определяет. Жёсткие инварианты действуют всегда: только по явной просьбе, без коммитов и stash, без ослабления песочниц и без переноса критичной роли ниже её порога качества ради ещё одного вендора. Большие файлы ведущий агент заранее не читает — их читают исполнители.
2. **`orch_catalog` → `orch_plan_preview`** — агент читает живой пул моделей (`orch_catalog`, по умолчанию кратко: `pool: { cols, rows }`, сужается через `roles` + `top`, а богатые карточки дают `models` / `detail: "full"`), затем вызывает `orch_plan_preview` и сам выбирает маршруты (`model` / `harness` / `effort` на подзадачу, `routes` на уровне плана по ролям, `candidate_routes` турнира); пропущенные маршруты добираются детерминированным ранжированием пула. Превью раскладывает задачу на подзадачи и возвращает модель, effort, режим (`readonly`/`write`), изоляцию, цену, гарантию песочницы и предупреждения (устаревшие карточки, дорогой `max`, запись без песочницы, экспериментальный адаптер, саморевью тем же вендором, отказы по порогам ролей и политике оператора). Снятый с поддержки аргумент `preset` принимается и игнорируется (`LEGACY_PRESET_ARGUMENT_IGNORED`).
3. **Работа с диагностикой** — агент читает предупреждения превью и `alternatives` (саморевью, отсутствующие или неавторизованные харнессы, запись без песочницы, стоимость, диагностика порогов ролей), повторяет превью только когда изменение улучшает план, считает `override` явным исключением и сообщает, что поменял.
4. **Автономный запуск** — все независимые подзадачи стартуют за один ход параллельными `orch_run({ plan_id, subtask_id, prompt, cwd, async: true, client_request_id })`; харнесс, модель, effort, режим и изоляция подставляются из сохранённого плана. Подтверждений не спрашивается — пауза только если ты сам попросил сначала план, пробный прогон или оценку стоимости.
5. **Экономное ожидание** — предпочитай `agrmcp wait --job <id> [--job <id> ...]`, если хост умеет уведомлять о завершении фоновых shell-команд: запускай асинхронные `orch_run` и одну фоновую команду ожидания, затем продолжай работу после уведомления. Иначе вызывай `orch_status({ plan_id, wait_ms: 600000, until: "any_terminal" })`; сервер подстраивает ожидание под таймаут хоста, отправляет `notifications/progress`, если это поддерживается, и возвращает непрозрачный `cursor` в `next.args`; MCP-клиент передаёт `_meta.progressToken` и получает от сервера heartbeat-уведомления `notifications/progress`. Следуй `next.args`, пока `pending_count > 0 || unseen_count > 0`, то есть всякий раз, когда вернулся `next` (в том числе когда завершённые задачи были усечены). Событие завершения будит вызов; близкие завершения могут объединяться примерно 1,5 секунды. Оба варианта обходятся без циклов опроса; для вывода есть `orch_logs`, для отмены — `orch_cancel`.
6. **Точные ошибки и умное перенаправление** — упавшая задача возвращает точный `raw_error`, `code`, `failure_scope`, `safe_to_reroute` и `suggested_alternatives`; агент перенаправляет только этот узел через `orch_run({ plan_id, subtask_id, reroute: true })` (в пределах `defaults.max_node_reroutes`, никогда для `TIMEOUT`) без вопросов — подробности ниже.
7. **Проверка и интеграция** — ведущий агент читает результаты, прогоняет реальные проверки проекта (`patch_report.checks_passed` исполнителя — лишь `self_reported`), переносит результаты worktree через `orch_integrate` (`check` → `stage` → проверка staged-дерева → `apply`, без коммитов и stash), удаляет worktree только после успешной интеграции и показывает итоговую таблицу маршрутизации вместе с цепочками фейловера.

**Только по явной просьбе и мультимодельный Design Gate:** скилл и инструкции MCP-сервера включают оркестрацию, только когда ты прямо об этом попросил. Перед крупным изменением внешнего контракта, границы безопасности/песочницы, схемы хранения или логики фейловера/конкурентности агент может сначала посоветоваться с readonly-советниками других вендоров (сколько их и какие точки зрения, он выбирает по ставкам решения) по полной цепочке `orch_plan_preview({ intent: "design_consult", host_vendor?, ... })` → запуск советников через `orch_run` → ожидание через `orch_status({ plan_id, until: "all_terminal" })` → синтез их ответов и фиксация решения до написания кода. Локальные обратимые правки этот шаг пропускают.

### 🔁 Точные ошибки и умный фейловер

Если задача упала или вышла по таймауту, `orch_status` и `orch_run` возвращают структурированный `error`, а не размытое «failed»:

| Поле | Что означает |
|---|---|
| `code` | классифицированная причина: `QUOTA_EXCEEDED`, `RATE_LIMITED`, `PROVIDER_OVERLOADED`, `AUTH_REQUIRED`, `MODEL_UNSUPPORTED`, `CONTENT_REFUSAL`, `CLI_NOT_FOUND`, `HARNESS_UNAVAILABLE`, `PROMPT_TOO_LARGE`, `TIMEOUT`, `NON_ZERO_EXIT`, `PARSE_ERROR`, `CAPABILITY_MISMATCH`, `DEPENDENCY_PENDING`, `ARTIFACT_COLLECTION_FAILED`, `INTEGRATION_CONFLICT`, `TARGET_DIRTY`, `REVIEW_EXHAUSTED`, … |
| `raw_error` / `stderr_tail` | точный текст ошибки CLI или провайдера; секреты вычищены, но в `orch_status` текст никогда не скрывается; `orch_status` обрезает `raw_error` до 1 500 байт (полный сохранённый вывод — в `orch_logs`) |
| `failure_scope` | `harness` (весь аккаунт или CLI: квота, авторизация, rate limit, перегрузка), `model` (только эта модель) или `job` (только этот запуск) |
| `safe_to_reroute` | `true`, если перезапуск не затрёт частичные правки и ни один процесс не мог остаться запущенным: обычно `true` для `readonly` и `worktree`, но при неудачном завершении дерева процессов возвращается `false` и там; для записи в `shared` — проверяется сравнением состояния git-дерева до и после задачи |
| `suggested_alternatives` | ранжированные замены под ту же роль на исправных харнессах (никогда для `TIMEOUT`); при ошибке уровня `harness` упавший харнесс исключается, правила песочниц и кросс-вендорное ревью сохраняются |

**Кулдауны на сессию:** харнесс с `QUOTA_EXCEEDED`, `AUTH_REQUIRED` или `CLI_NOT_FOUND` отдыхает 10 минут; с `RATE_LIMITED` или `PROVIDER_OVERLOADED` — 2 минуты; модель с `MODEL_UNSUPPORTED` — 10 минут; `CONTENT_REFUSAL` (контентный классификатор провайдера отклонил промпт) кулдаун не запускает. Пока кулдаун действует, `orch_plan_preview` с предупреждением обходит деградировавший харнесс или модель; кулдаун снимается при следующем успехе или с `refresh_health: true`. Исключить можно и явно — через `exclude_harnesses` и `exclude_models`:

```js
orch_plan_preview({ cwd, subtasks, exclude_harnesses: ["codex"] })  // после QUOTA_EXCEEDED на codex
```

Скилл-компаньон по этим полям восстанавливается сам (не больше 2 перенаправлений на подзадачу; для `CONTENT_REFUSAL` не больше 1 — к вендору, который не является ни отказавшим, ни вендором автора; никогда тот же промпт на той же модели и никогда реактивное шардирование). Перед любым перенаправлением он всегда проверяет `safe_to_reroute: true`, даже в `readonly` и `worktree`, потому что при неудачном завершении дерева процессов и там возвращается `safe_to_reroute: false`. При `safe_to_reroute: false` он останавливает эту подзадачу и сообщает пользователю: он никогда не перенаправляет её на другой харнесс и не запускает второго параллельного писателя в том же чекауте, потому что после неподтверждённого завершения дерева процессов старый процесс ещё может писать; итоговый отчёт перечисляет каждую цепочку фейловера с исходным `raw_error`.

**Когда остановиться и как разбирать таймаут:** при `DELEGATION_UNAVAILABLE`, `launchable: false` с `blocked_reason: "DELEGATION_UNAVAILABLE"`, `delegation_status: "exhausted"` или `delegation_state: exhausted` немедленно прекрати работу и сообщи пользователю. Не выполняй заблокированные подзадачи сам и не переключай исполнителя молча. Локальный для плана `launchable: false` с `blocked_reason: "CAPABILITY_MISMATCH"` (при `delegation_status: "available"`) не является остановкой: исправь `requires`, `override` или подготовку данных и повтори preview. При `TIMEOUT` сначала проверь предупреждения о завершении процессов: если завершить процессы не удалось (`safe_to_reroute: false`, нет `error.resume`), не возобновляй вслепую в испорченный чекаут; иначе отправь `orch_run(error.resume.args)` как есть (там есть `plan_id` и `subtask_id` для развёртываний с `require_plan_id = true`) на той же модели и действуй по `error.timeout_kind`: `soft` допускает больший `timeout_sec`, `idle` (CLI завис) требует проверить `error.stderr_tail`, авторизацию и квоту и продолжить без увеличения `timeout_sec`, а `hard` (достигнут предел) — разделить задачу для этой модели, `loop` (обнаружение зацикливания остановило повторяющуюся задачу) — продолжить на той же модели с более узким промптом, который называет цикл. Между моделями передавай задания только на английском, а пользователю отвечай на его языке.

Таймаут задачи по умолчанию составляет 900 секунд, а для уровней усилия `high`, `xhigh` и `max` — 1800 секунд; не передавай `timeout_sec` и дай серверу выбрать значение. **Защита от таймаута с учётом активности:** при `auto_extend_timeout = true` (по умолчанию) потоковая задача, которая выдала вывод, stderr или нагрузку на CPU за последние `activity_window_sec = 180` секунд, получает сдвиг мягкого дедлайна на `timeout_extension_sec = 600` секунд — многократно, вплоть до предела `max_timeout_sec` в 3600 секунд (`write`-задача — не более `max_extensions = 2` раз и только пока она продолжает менять файлы в своём `scope`); потоковая задача без активности `idle_timeout_sec = 900` секунд останавливается раньше как зависшая (`0` отключает контроль простоя); а `strict_timeout: true` отключает продление для жёсткого лимита по времени.

### 🛰️ Конверты исполнения и `requires`

`readonly`-воркер видит не одну и ту же машину на разных харнессах. Каждый драйвер объявляет, что readonly-запуск может читать и выполнять; заявляется только то, что гарантируют флаги запуска, всё остальное — `unknown`, и объявленное требование на такой харнесс никогда не маршрутизируется.

| Харнесс (readonly) | `read_scope` | `shell` |
|---|---|---|
| `claude`, `antigravity` | `cwd_only` | `none` |
| `codex`, `dsh` | `host_readable` (включая секреты хоста) | `readonly_sandboxed` |
| `freehand` (Linux `bwrap`/Landlock, macOS Seatbelt или WSL2 в Windows, самотест пройден; иначе readonly отказывает с `SANDBOX_UNAVAILABLE`) | `host_readable` (включая секреты хоста) | `readonly_sandboxed` |
| остальные драйверы, обёртки (`custom` или любой бинарник, кроме стандартного имени, например путь в `binary`) | `unknown` (`fx`: `unsupported`) | `none` / `unknown` |

Краткие строки `orch_catalog` содержат компактный `readonly_envelope`, `detail: "full"` — `execution_envelopes` по режимам, а строки `orch_plan_preview` — `execution_envelope` и `requires`. Объявляйте то, что нужно задаче, например `requires: { shell: "readonly", external_read_paths: ["/var/log"] }` (только readonly; пути абсолютные и внутри `ORCH_ALLOWED_ROOTS`); без `requires` маршрутизация не меняется.

**Конверты Microsoft Freehand:** `readonly` выполняется в песочнице ОС Linux `bwrap` с автоматическим откатом (без дополнительных зависимостей) на Landlock ABI ≥ 3 + `seccomp-bpf` с дополняющим allowlist чтения (ядро ≥ 6.2, `x86_64`/`arm64`), если `bwrap` или непривилегированные user namespaces недоступны, либо в нативном macOS `/usr/bin/sandbox-exec` (Apple Seatbelt SBPL, без внешних зависимостей, повышается только после самотеста с отрицательным контролем), либо в WSL2 в Windows (см. конец абзаца); схема `bwrap` (корень `/` только для чтения, чистый `/tmp`, скрыты настоящий домашний каталог Freehand (`~/.freehand` / `$FREEHAND_HOME` плюс цели симлинков auth/config), каталог конфигурации оркестратора, состояние оркестратора (`ORCH_STATE_DIR`) и соседние каталоги запусков (виден только приватный `fh-home` этой задачи, по изолированному пути в песочнице), `TMPDIR` хоста вне `/tmp`, синтетический пустой `HOME`, чтобы `bash -lc` не перечитал секреты из `~/.profile` / `~/.bashrc` хоста, и user/PID/IPC/UTS-пространства имён со сброшенными capabilities; сеть хоста и смонтированные только для чтения каталоги хоста остаются доступны, поэтому `host_readable` + `readonly_sandboxed` только после самотеста), `write` — `unsandboxed` (приватный для задачи `FREEHAND_HOME`, синтетический пустой `HOME` и сгенерированный `config.json` только для чтения `0400`; предпочитай `isolation: "worktree"`); экосистемный конверт сохраняет `instructions` и `skills` как `native`, `native_subagents` — `always_off`, а `mcp_isolation` — `enforced` в `readonly` и `selective_allowlist` в `write` (каждый разрешённый сервер запускается с `persistent: false` на задачу; в `write` это защита в глубину на уровне конфига, а не ограничение ядра против неограниченного shell). Нативному `freehand-ai 0.1.3` нужен POSIX bash, поэтому в Windows `agent-router-mcp` работает через мост WSL2 (`wsl.exe`), когда в дистрибутиве установлены WSL2, Freehand и Linux-песочница `bwrap`/Landlock (домашний каталог задачи на ext4, учётные данные передаются через stdin, завершение группы процессов внутри WSL); иначе `doctor` и `HARNESS_UNAVAILABLE` сообщают понятную диагностику WSL2. Обёртка или любые `extra_args` понижают оба конверта до `unknown` / `unverified`.

| Ситуация | Результат |
|---|---|
| закреплённый харнесс или все готовые харнессы не удовлетворяют `requires` | строка превью `launchable: false` с локальным `blocked_reason: "CAPABILITY_MISMATCH"`; `delegation_status` остаётся `available`, это не HARD STOP |
| `orch_run` с невыполнимым `requires` | `CAPABILITY_MISMATCH` (`retryable: false`, `safe_to_reroute: true`, `suggested_alternatives`, отфильтрованные по возможностям) до слота, worktree и процесса: ноль spawn, без кулдауна |
| модель `cwd_only` должна увидеть данные хоста | положите копии внутрь `cwd` или передайте выдержки через `inputs` из узла `codex`/`dsh` |
| промпт называет `/var/log/...` или `journalctl` на строке `cwd_only`/без shell | предупреждение-подсказка, без блокировки |
| воркеру отказали в вызове инструмента | `result.access_denials` (типизированные группы, замаскированные образцы) и `result.remediation`; вердикт `fail` рядом с отказами добавляет `verdict_may_reflect_access_block` и не меняет статус и не запускает кулдаун |

### ⚡ Параллелизм, шардинг и нативные субагенты

- **Глобальные лимиты (параллелизм по сессиям):** `max_concurrency = 8` одновременных задач на сессию; `concurrency_scope` задаёт, что считать сессией: `repo` (по умолчанию; один репозиторий, worktree-ы относятся к основному репозиторию), `context` (один `context_id`) или `global` (весь хост). `host_max_concurrency = 24` — потолок на все сессии (эффективный лимит `max(host_max_concurrency, max_concurrency)`), по умолчанию `max_queue_size = 32` задач в очереди; `QUEUE_FULL` содержит `details.scope` (`session` или `host`); `orch_max_depth` остаётся `1`.
- **Обнаружение лимитов CLI:** `src/config/cli-limits.ts` читает реальные настройки параллелизма и глубины из локальных конфигов CLI на Linux, macOS и Windows: Codex `config.toml`, Claude `settings.json` и управляемые настройки, OpenCode `opencode.json`/`opencode.jsonc`, профили DSH и `cordis.patch.yml`, а также Gemini/Pi `settings.json`. Только если CLI не задаёт лимит, харнесс использует запасное значение `default_harness_concurrency = 5`; `harnesses.<id>.max_concurrency` переопределяет оба варианта. Итоговый лимит харнесса: `min(max_concurrency, override ?? лимит CLI ?? default_harness_concurrency)`.
- **Шардинг на одной модели:** раздели одну подзадачу через `subtasks[].shards` или запланируй несколько подзадач на одной модели — в пределах `effective_cap` этого харнесса. `shards: 1` равносильно отсутствию `shards` (для изолированной одиночной записи передай явный `isolation: "worktree"`); `shards: 2..8` разворачивается в `<id>#1..<id>#N` и для записи принудительно включает `isolation: "worktree"`. Шарды `readonly` делят рабочее дерево. Планирование неблокирующее по харнессам: перегруженный харнесс не задерживает свободный.
- **Управляемые нативные субагенты:** `native_subagents` (`"cli_limit"` или `"off"`, по умолчанию `"cli_limit"`) и `native_subagent_depth` (0–3, по умолчанию `2`) только понижают собственные лимиты субагентов CLI на время одного запуска. Ограничение реально применяют `claude`, `codex`, `opencode` и `dsh` (`pi` и так отключает расширения через `--no-extensions`, а у `freehand` нативных субагентов нет: `always_off`); у остальных CLI (например `gemini` и экспериментальных драйверов) нет флага для отдельного запуска, и они сообщают `unknown` с предупреждением. Пользовательские конфиги CLI не изменяются, а глобальный `inherit_mcp` не включается.
- **Где смотреть:** `orch_catalog` (по каждому харнессу), `orch_plan_preview` (`plan.concurrency`) и `agrmcp doctor` (`--json` и таблица).

### ♻️ Повторы с сохранением прогресса

- **Потоковый вывод Claude:** `claude` запускается с `--output-format stream-json --verbose` (по-прежнему с `--no-session-persistence`), поэтому частичный прогресс виден в реальном времени; тела `tool_result` вырезаются из `stdout.log`.
- **Чекпоинт:** прерванная, упавшая по таймауту или иначе задача записывает очищенный от секретов `checkpoint.json` с правами `0600`: частичный ответ ассистента, компактный след вызовов инструментов, изменённые файлы и ограниченный фрагмент diff (из worktree задачи или в рамках записи в `shared`). Читается через `orch_logs({ job_id, part: "checkpoint" })`.
- **Возобновление:** ошибки `TIMEOUT` содержат `has_partial_progress` и, если дерево процессов завершилось чисто, готовый вызов `error.resume` (используй `error.resume.args` как есть; сначала проверь предупреждения о завершении процессов). При продолжении через `continue_from_job_id` (или автоматически при повторном запуске `plan_id` + `subtask_id` после таймаута; `fresh: true` отключает это) к промпту добавляется ограниченная передача «Progress before stop» объёмом до 16 КБ, а чистый worktree используется повторно — повтор продолжает с того места, где остановился исполнитель.

### 🕸️ DAG плана, контракты и воркфлоу

План — это не плоский список: подзадачи могут зависеть друг от друга, объявлять, что им разрешено менять, и возвращать результат, который можно проверить машиной.

- **DAG плана:** `depends_on`, `scope` (пути или globs относительно репозитория) и `acceptance` (наблюдаемые условия готовности) для любой подзадачи. Планировщик строит **волны** выполнения; `orch_run({ plan_id, launch: "ready" })` запускает все узлы, чьи предпосылки выполнены (и сообщает `launched` / `skipped`), а преждевременный запуск узла завершается повторяемой ошибкой `DEPENDENCY_PENDING`. Превью предупреждает `scope_overlap`, если параллельные писатели одной волны объявили пересекающиеся `scope`, а завершённый писатель сообщает `scope_violations` для изменённых файлов вне своего `scope`.
- **5 контрактов вывода:** `output` — `findings`, `verdict`, `patch_report`, `plan` или `judge`. Исполнитель заканчивает ответ одним fenced-блоком `orch_result` с JSON, который сервер очищает от секретов и проверяет (`result.contract` — `valid`, `invalid` или `missing`; разобранный объект — `result.structured`); неверный контракт не проваливает задачу и возвращает готовый вызов `contract_repair`. Codex получает схему нативно через `--output-schema`. `patch_report.verification_source` **всегда** `self_reported`: «тесты прошли» от исполнителя — это заявление, а не проверка.
- **Входные артефакты:** `inputs: [{ from, part }]` (`structured`, `summary` или `diff`) передаёт результат предшественника следующему узлу внутри `<upstream_artifacts untrusted="true">`, а `cwd_from` запускает `readonly`-ревьюера внутри готового worktree автора. Так свежее кросс-вендорное ревью видит работу без прозы автора — в отличие от `continue_from_job_id`, который не предназначен для независимых ревью.
- **Постоянный журнал планов и сторожевой контроль:** каждый план сохраняется на диск. `orch_status({ plan_id })` при чтении вычисляет `plan_progress` (`waves`, `ready`, `blocked`, `failed_blocking`, `unintegrated`, `unverified`, `stalled_jobs`) и готовые `next_actions`, поэтому перезапущенный сервер или новая сессия продолжают с реального состояния. Опциональный `auto_advance: true` (не более 16 подзадач после разворачивания, у каждого узла сохранён `prompt`) сам запускает следующую волну, проходит `verdict`-узел только при `approve`, ограничивает перенаправления и **никогда не переходит границу `orch_integrate`**; `orch_cancel({ plan_id })` ставит его на паузу.
- **Бюджеты плана и предохранитель:** `orch_plan_preview({ budget: { max_jobs?, max_wall_clock_sec?, max_output_tokens?, max_cost_usd?, wind_down_ratio? }, kill_after_consecutive_failures? })` сохраняет лимиты плана в журнале; они могут только ужесточить операторские `defaults.max_jobs_per_plan`, `max_wall_clock_sec_per_plan`, `max_cost_usd_per_plan`, `plan_wind_down_ratio` и `max_consecutive_plan_failures` (по умолчанию все выключены; расширение — `SANDBOX_POLICY_VIOLATION`; `budget.wind_down_ratio` всегда только ужесточает `plan_wind_down_ratio`, даже если ни один лимит не включён). `plan_progress.budget` сообщает `state` (`ok` / `wind_down` / `exhausted`), `cost_coverage` (`complete` / `partial` / `none`, потому что стоимость в USD — только то, что сообщают CLI) и `token_coverage` (то же для выходных токенов). На пороге сворачивания (по умолчанию 0.9) `launch: "ready"` и `auto_advance` пропускают новые не начатые узлы (`budget_wind_down`), а исправления и продолжения доделываются; на 100% план отказывает в новой работе с `BUDGET_EXHAUSTED`, а N подряд упавших задач (без троттлинга и отмен) останавливают его с `PLAN_HALTED` (`plan_progress.halted`). Обе ошибки неповторяемые, ставят `auto_advance` на паузу, требуют решения пользователя и не мешают `orch_integrate` и `orch_cancel`.
- **Режимы ревью, уровни и сложность:** `workflow.review_mode` запускает `spec_review` и `code_review` друг за другом (`sequential`), рядом на одном и том же артефакте (`parallel`) или как одного общего ревьюера (`unified`); `workflow.tier` выбирает режим по умолчанию (`fast` → `unified`, `standard` → `parallel`, `high_stakes` → `sequential`), а сервер поднимает уровень до минимума для критичных путей, например `src/mcp/**`, `src/types.ts`, `src/config/schema.ts` и `src/runtime/runner.ts`. Явный `workflow.tier` ниже этого вычисленного сервером минимума отклоняется с `INVALID_INPUT`. `subtasks[].complexity` (`fast`, `standard`, `deep`) понижает или повышает усилие и, если настроен `effort_tiers`, может изменить и модель, и усилие; на оценивающие роли он никогда не действует. Каждая линия артефакта получает `defaults.max_review_rounds = 3` базовых раунда ревью плюс не более одного заработанного кросс-вендорного подтверждающего раунда (абсолютный потолок 4) с ранними остановками `no_op_repair` и `stalled`; после исчерпания сервер возвращает `REVIEW_EXHAUSTED` и отказывает в интеграции вместо одобрения. Повторные дельта-ревью (раунд ≥ 2) получают ограниченный межраундовый `<delta_review_packet>` с fail-closed аттестацией закрытий и автоматическим снижением усилия до `effort: "medium"` (`subtasks[].delta_review`) на той же глубокой модели, если усилие не зафиксировано явно. Для широких областей ревью превью до запуска добавляет `suggested_slicing` (до 3 непересекающихся срезов плюс узел `<id>.invariants`).

| `kind` воркфлоу | Во что разворачивается |
|---|---|
| `design_consult` | советники `architecture` + `second_opinion` (`output: "plan"`) с кросс-вендорными проверками |
| `ultraplan` | 2–3 параллельных `readonly`-исследователя (роли задаёт `explorer_roles`) → критический синтез через `second_opinion` |
| `two_stage_review` | `author` (worktree) → `spec_review` (требования, без лишнего объёма) → `code_review` (качество, дефекты, регрессии), плюс `ui_review` при `visual_review` (по умолчанию для UI-авторов) |
| `spec_driven` | спецификация → критика → реализация (worktree) → `spec_review` → `code_review` |
| `tournament` | Best-of-N: `candidates: 2..4` попыток записи плюс слепой `judge` |
| `research_review` | `readonly`-исследование `research` → независимая проверка `verify` (вердикт `second_opinion`); ничего не пишет |

Передай `workflow: { kind, subject?, scope?, acceptance?, ... }` в `orch_plan_preview`; дополнительные `subtasks` могут зависеть от сгенерированных узлов. **Турниры Best-of-N** (`candidates: 2..4`, по умолчанию `diversity: "vendor"`, опционально `judge_permutations: 2`) — для работы с высокой неопределённостью, потому что стоимость растёт в `N×` раз. Слепой судья видит только анонимизированные патчи `A`/`B`/`C`/`D` и объективные сигналы проверок — без имён harness и моделей — и может ответить `winner: "none"`; `orch_status` возвращает `judge_label_map`, чтобы сопоставить метки с задачами. Опциональные `angles` (по одному на кандидата, каждый не длиннее 300 символов) дают каждому кандидату свой стартовый подход, чтобы попытки не сходились в клоны; они попадают только в промпты кандидатов и никогда — к судье (исходный текст угла также вычищается из его материалов, но судья всё же может догадаться о подходе по структуре кода). Во время сворачивания плана ещё не начатый слепой судья пропускается (`budget_wind_down`) до решения пользователя.

**Планы с несколькими результатами:** N однотипных результатов (3 монитора, 3 шаблона сайта, N модулей) — это один воркфлоу, а не N подзадач, розданных по одной на модель. `workflow.deliverables: [{ id, title, prompt?, scope?, acceptance? }]` (2..6, без `override` или `model` у отдельного результата) работает с `layout: "per_deliverable"` (по умолчанию: конвейеры `<id>.<stage>` с пространством имён, одна и та же модель на роль для всех результатов, кросс-вендорное ревью каждого) или `"unified"` (один конвейер на все), а `coherence` (по умолчанию включён для `per_deliverable`) добавляет `readonly`-вердикт `coherence`, получающий каждый результат и его итоговый вердикт. `shards` остаются для непересекающихся частей одного артефакта. Превью предупреждает `peer_route_skew`, когда override отправляют однотипные подзадачи на разные модели, и `peer_single_pass`, когда 3+ однотипные подзадачи выполняются по одному разу без собственного ревью.

### 🏭 Worktree integration (`orch_integrate`)

Завершённая `write`-задача в worktree фиксируется одним `result_commit` (с бинарными и неотслеживаемыми файлами) и `artifact_digest`. `orch_integrate` переносит её в четыре явных шага и никогда не выполняет код проекта, не коммитит и не делает stash:

```js
orch_integrate({ action: "check",   plan_id })                        // только чтение: check.ok, check.candidates[], конфликты, грязные пути цели
orch_integrate({ action: "stage",   plan_id })                        // собрать кандидатов в одноразовом дереве -> integration_id, stage.ok, stage.path
// убедись, что stage.ok, и проверь staged-дерево (stage.path): прогони там реальные проверки проекта или запусти изолированную задачу `testing`
orch_integrate({ action: "record_verification", integration_id, status: "passed", check_id: "npm-test" })  // привязать результат к этому дереву
orch_integrate({ action: "apply",   integration_id, cleanup: true })  // переносит НЕЗАКОММИЧЕННЫЕ изменения, только на чистые пути цели
orch_integrate({ action: "discard", job_ids: ["<loser>"] })           // отбросить worktree, которые не переносятся (проигравшие в турнире)
```

`apply` завершается ошибкой `TARGET_DIRTY`, если в твоём чекауте есть локальные изменения на затрагиваемых путях; `INTEGRATION_CONFLICT` называет конфликтующих кандидатов; при `defaults.allow_integrate_apply = false` `apply` завершается ошибкой `SANDBOX_POLICY_VIOLATION`, а `check`, `stage` и `discard` продолжают работать. `record_verification` (по `integration_id` или по `job_ids` кандидатов перед оценкой турнира) сохраняет результат проверки, привязанный к точным `candidate_sha` и `artifact_digest`; источник определяет сервер (`host` или `delegated_sandbox` через `source_job_id`, выполненный в этом дереве) и никогда не принимает `self_reported`, а при опциональном `defaults.require_verified_apply = true` `apply` завершается ошибкой `VERIFICATION_REQUIRED`, пока нет подходящей успешной записи. При опциональном `defaults.dirty_worktree_snapshot = true` worktree-задача в грязной рабочей копии стартует со снимка рабочего состояния, а не с `HEAD`; `orch_integrate` пересоздаёт снимок под блокировкой репозитория, сравнивает грязные пути по содержимому и хранит ref отката `refs/orch/undo/<id>`. Опциональный `defaults.worktree_seed` (по умолчанию `[]`) подкладывает перечисленные игнорируемые git каталоги зависимостей в новые worktree. Скилл требует проверки перед завершением: засчитываются проверки хоста или изолированной задачи, собственный `checks_passed` исполнителя — нет, а при падении проверки допускается не более 1–2 ограниченных итераций исправления, которые прекращаются, как только `artifact_digest` не меняется при той же ошибке.

### 🌀 Обнаружение зацикливания и failover с сохранением прогресса

- **Семантические сигналы зависания:** `defaults.stuck_detection` — `"warn"` (по умолчанию), `"terminate"` или `"off"`. Детектор замечает повторяющиеся пары «действие → результат», повторяющиеся ошибки, чередование A/B и монологи без прогресса. `warn` добавляет `stall_signal` (виден в `orch_status`, `agrmcp runs` и Settings UI); `terminate` завершает уверенно распознанный цикл как `TIMEOUT` с `error.timeout_kind: "loop"`, сохраняет чекпоинт и возвращает готовый `error.resume`: агент продолжает на **той же** модели с более узким промптом и никогда не переключается на другую.
- **Failover с сохранением прогресса:** когда повторяемый сбой посреди работы (`PROVIDER_OVERLOADED`, `RATE_LIMITED`, `QUOTA_EXCEEDED`) приходит после реальной работы, `error.has_partial_progress` равен `true`, а `error.details.partial_checkpoint_job_id` называет задачу; перенаправление передаёт её как `continue_from_job_id`, и замещающий harness продолжает с сохранённого, а не начинает заново. Failover на замещающий план требует одного и того же `context_id` задачи в исходном и замещающем планах (иначе проверка области продолжения не пройдёт); если у упавшей задачи не было `context_id`, передай работу вручную из `orch_logs({ job_id, part: "checkpoint" })`.

### 📣 Видимый прогресс и живая активность

- **Сообщение перед шагом:** `skills/orchestrate/SKILL.md` §4a («Visible progress narration») и инструкция MCP-сервера `Progress:` требуют одно короткое сообщение на языке пользователя в видимом канале чата, а не только в размышлении/reasoning, ПЕРЕД каждым запуском `orch_run` или волны и перед каждым ожиданием `orch_status` или фоновым `agrmcp wait`, а затем отчёт при каждом пробуждении: что завершилось, было ли перенаправление или зависание и что стартует дальше. Сообщения не запрашивают подтверждения, пропускают дубли и охватывают старты волн (включая волны `auto_advance`), failover и повторы, а также стадии `orch_integrate`.
- **Живая активность исполнителей:** каждая выполняющаяся задача в `orch_status` содержит собственную `activity` (каждое поле только если известно: `phase`, `turns`, `tool_calls`, `last_tool`, `last_output_ms_ago`) рядом с плоским полем `last_output_ms_ago`. `progress_summary` — другое: одна необязательная строка верхнего уровня на весь ответ; она добавляется, только если помещаются все задачи, и при нехватке байтового бюджета отбрасывается первой. При наличии `_meta.progressToken` первый кадр `notifications/progress` приходит в течение 1 секунды на долгом ожидании; heartbeat называет до трёх выполняющихся задач (остальные как `+N more running`, затем `M queued`) в пределах 512 байт и не более 180 байт на задачу. Каждая задача всегда показывает `harness/model running <elapsed>` и возраст вывода (`output … ago` или `no output yet`); остальные поля появляются только когда применимы: `[subtask_id]` — если он есть у задачи и в её сегменте хватает места, фаза — если она не `executing`, число ходов и вызовов инструментов — если оно не нулевое, очищенный `last_tool` (с `[started]`, `[error]` или `[unknown]`, если шаг не завершился успехом) — если потоковый адаптер наблюдал шаги инструментов, и `stall:<pattern>` — если активен `stall_signal`. Обязательные поля резервируются первыми, поэтому слишком длинные модель, имя инструмента или цель обрезаются, а не вытесняют их.

## 🎛️ Визуальный UI настроек

Запусти `agrmcp settings [--no-open] [--port N]`, чтобы открыть локальную панель Technical Ledger. Она работает на Node `http` и загружает все ресурсы локально.

| Вкладка | Что настраивается |
|---|---|
| 🤖 **Модели** | Поиск клавишей `/` или `Ctrl+K`, фильтры по harness и уровню, редактирование карточек (включая `vendor_family`, с выведенным вендором в подсказке), сброс поля или всей модели, добавление своих моделей; **Найти модели** для проверки и импорта моделей, о которых сообщают ваши CLI |
| 🔌 **Харнессы** | Операционные таблицы с текущим состоянием harness и готовностью к делегированию; статус установки, версии, входа, контракта и песочницы; добавление своих harness; редактирование `extra_args` по одному аргументу в строке, `inherit_mcp` в трёх состояниях, `max_concurrency` и `model_discovery`; поля, которые драйвер не читает, скрываются или помечаются |
| 🛡️ **Лимиты и безопасность** | Редактор `[defaults]` с группами настроек, проверкой значений и сбросом отдельных полей; политика маршрутизации (`enforce_role_floors`, `max_effort`, `max_cost_tier`, `allowed_models`, `allowed_vendors`, `max_node_reroutes`), бюджеты плана, персоны ролей и CLI-only значения по умолчанию v0.4.0 (`max_review_rounds`, `dirty_worktree_snapshot`, `worktree_seed`, `require_verified_apply`) задаются через `agrmcp config set` или `models.toml`, а не в редакторе |
| 📈 **Runs & Plans** | Панель только для чтения: **Plans** (DAG плана по волнам с прогрессом и неинтегрированной работой), **Runs** (хронология недавних задач с панелью логов и диффов) и **Analytics & Worktrees** (аналитика стоимости и токенов по harness, модели и роли; worktree задач и возможность удалить их через `agrmcp worktrees clean`); данные не запрашиваются, пока вкладка не открыта |

Выпадающие списки — собственные тематические элементы, редактор `[defaults]` держит постоянную панель сохранения с живым статусом, на страницах есть подсказки о правилах сохранения (переключатели сохраняются сразу; записи сохраняются из своего редактора), а у интерфейса есть собственная фавиконка. Интерфейс по умолчанию на английском; переключатель **EN / RU** в боковой панели включает русский и запоминает выбор. Горячие клавиши: `/` или `Ctrl+K` переводит фокус в поиск моделей; `Alt+1`–`Alt+4` переключает разделы; `Ctrl+S` сохраняет открытую форму; `Esc` закрывает панель или мобильную навигацию. Строгая офлайн Content Security Policy (CSP) разрешает только скрипты и стили с одноразовым nonce текущего ответа и блокирует внешние ресурсы.

Конфигурация построена по **двухслойной схеме разреженных переопределений**:

1. **Встроенный каталог** — [`defaults/catalog.toml`](defaults/catalog.toml), обновляется вместе с пакетом и руками не правится.
2. **Пользовательские правки** — `~/.config/orchestrator-mcp/models.toml` (или `$XDG_CONFIG_HOME/orchestrator-mcp/models.toml`), пишется с правами `0600` и хранит **только отличия** от дефолта. Если встроенная карточка потом изменится, UI покажет пометку **«дефолт обновился»** рядом с твоей правкой.

Все записи идут под файловой блокировкой и проверкой ревизии (`409 Conflict` вместо перезаписи чужих правок). Битый пользовательский файл не роняет MCP-сервер: если один харнесс, модель, роль или алиас задан некорректно или конфликтует с остальными, в карантин попадает только этот объект (он перечисляется в `quarantined` и `config_warnings` с причиной, очищенной от секретов, и показывается баннером в UI), а все остальные переопределения продолжают применяться и остаются доступными для редактирования. Откат к последнему валидному конфигу или встроенному каталогу с предупреждением происходит только для файла, который вообще не разбирается (синтаксис TOML, неизвестный раздел верхнего уровня), или при некорректном значении в `[defaults]`. Полный сброс всегда сохраняет резервную копию `models.toml.bak.<время>`.

**Закрытый при ошибке холодный старт (`cold_start_fallback`):** если при запуске MCP-сервера `models.toml` повреждён и в памяти нет более раннего валидного конфига, сервер сообщает `cold_start_fallback: true` и отказывается запускать задачи с ошибкой `CONFIG_INVALID`, а не работает с ослабленными значениями по умолчанию; почини файл (`agrmcp config show --json` покажет `config_warnings`) или сбрось его — запуски возобновятся. У каждого объекта в карантине есть своя кнопка **Reset** в баннере UI (в консоли — `agrmcp config reset <цель>`). **Область блокировки:** файл блокировки защищает от одновременной записи несколькими процессами `agrmcp` (CLI и Settings UI); ручная правка в редакторе блокировку не берёт, и её ловит проверка ревизии прямо перед атомарным переименованием, после чего возвращается `409 Conflict`. **Windows:** `0600` — это право POSIX; в Windows держи каталоги конфигурации и состояния внутри личного профиля пользователя (например, в `%USERPROFILE%` или `%LOCALAPPDATA%`), а не в общей папке, потому что NTFS не обеспечивает `0600`.

### Кастомные харнессы и модели

Свои CLI-обёртки или альтернативные профили поверх любого из 18 драйверов добавляются локально через **Харнессы → + Добавить харнесс** и **Модели → + Добавить модель** в `agrmcp settings` (или напрямую в `~/.config/orchestrator-mcp/models.toml` с `custom = true` у харнессов-обёрток или со своим путём и у новых карточек моделей; мультипровайдерный харнесс на штатном бинарнике его не ставит, см. ниже), а отдельные параметры легко менять из терминала:

```bash
# ограничить effort, который роутер может выбрать или принять (политика маршрутизации оператора)
agrmcp config set defaults.max_effort xhigh

# выключить модель, которой нет на машине — пул подберёт замену по каталогу
agrmcp config set models.pi-grok-4.7.enabled false

# ID с точками, слешами или двоеточиями: возьмите сегмент ID в кавычки или используйте --section/--id/--field
agrmcp config get 'models."pi-grok-4.7".tier'
agrmcp config set --section models --id pi-grok-4.7 --field enabled true

# короткий алиас для ID модели и сброс одного поля харнесса
agrmcp config set aliases.fast claude-haiku-5-5
agrmcp config reset harnesses.codex.max_concurrency
```

- **ID:** новые ID харнессов, моделей и алиасов начинаются с буквы или цифры и могут содержать буквы, цифры, `.`, `_`, `-`, `/`, `:` и `@` (не более 128 символов; без `..`, `//` или завершающего `/`). Установка неизвестного ID целым JSON-объектом создаёт новый пользовательский элемент.
- **Алиасы:** `agrmcp config set aliases.<alias> <model-id>` и `agrmcp config reset aliases.<alias>`; реальный ID модели всегда побеждает алиас с тем же именем (затенённый алиас получает предупреждение).
- **`inherit_mcp` на харнессе имеет 3 состояния:** не задано (следовать `defaults.inherit_mcp`), `true` или `false`. Встроенные харнессы больше не фиксируют `false`, поэтому изменение `defaults.inherit_mcp` действует и на них. Чтобы очистить унаследованное необязательное поле, используйте `_unset`, например `agrmcp config set harnesses.<id>._unset '["inherit_mcp"]'`.
- **`model_discovery`** на харнессе: `native` (CLI сам перечисляет свои модели), `wrapper` (у скрипта-обёртки можно запросить список моделей) или `manual` (никогда не опрашивается). По умолчанию: `native` для встроенных бинарников, `manual` для пользовательских обёрток и бинарников, заданных путём.
- **Проверки с учётом драйвера:** `agrmcp doctor` предупреждает о полях, которые драйвер никогда не читает (например, `profile` вне `codex`/`dsh`), и о моделях OpenCode без провайдера (`cli_provider` или `cli_model` вида `provider/model`). Вывод вендора для кросс-вендорного ревью понимает CLI-агрегаторы (включая `default_upstream_provider` у Pi), а планировщик при равном соответствии предпочитает курируемые или проверенные карточки автоматически сгенерированным.
- **Типизированные поля эндпоинта и мультипровайдерные харнессы на штатном бинарнике:** драйверы с `usesApiEndpoint` (сейчас `freehand`) читают `api_base` (`https`, или `http` только на loopback), `api_key_env` (только **имя** переменной с ключом; сам ключ в конфиг не попадает) и `auth_mode` (`auto`, `chatgpt`, `api_key`, `google`, `none`) рядом с `default_upstream_provider` (`openai-responses`, `openai-chat`, `anthropic`, `copilot`); остальные драйверы эти поля отклоняют. Один штатный бинарник `freehand` обслуживает несколько провайдеров без скрипта-обёртки: см. [`docs/examples/freehand-multi-provider.toml`](docs/examples/freehand-multi-provider.toml). Такие мультипровайдерные харнессы на штатном бинарнике не ставят `custom = true`, чтобы сохранить проверенные конверты; `custom = true` ставят обёртки или бинарники со своим путём и новые карточки моделей.

### Автоматическое обнаружение моделей

```bash
agrmcp models discover                      # предпросмотр: все включённые харнессы, CLI и локальные файлы; ничего не записывается
agrmcp models discover --offline            # только локальные файлы конфига/кэша; CLI не запускаются
agrmcp models discover --harness opencode --json
agrmcp models discover --apply --select <key>[,<key>...] --revision <rev>
agrmcp models discover --apply --all-new --revision <rev>   # каждая новая модель, не более 50 за вызов
```

- **Офлайн-слой:** читает собственные локальные файлы конфига и кэша каждого CLI (только разрешённые поля моделей, никогда файлы с учётными данными); без подпроцессов и сети. `agrmcp doctor` запускает его в пределах бюджета 45 мс и выводит `Discovery hint: N unconfigured models detected locally` (`discovery_hints` в `--json`). `freehand` обнаруживается строго офлайн в любом режиме: читаются только `$FREEHAND_HOME/config.json` и `models.json`, никогда `auth.json`, а `freehand models` не запускается.
- **Слой по запросу:** запускает фиксированные команды перечисления, которые не стартуют сессию LLM и не тратят токены (например, `opencode models`, `pi --no-extensions --no-mcp --no-approve --offline --list-models`, `gemini models list` — только если `gemini --help` её объявляет), с окружением из белого списка, 5 с на пробу, 15 с суммарно, не более 2 проб одновременно, ограниченным выводом, очисткой дерева процессов и вычисткой секретов и учётных данных из URL. `extra_args` никогда не добавляются.
- **Проверка:** кандидаты бывают `new` (импортируется как новая карточка), `disabled_in_catalog` (выбор повторно включает единственную существующую отключённую карточку), `ambiguous` (подходят несколько отключённых карточек; ничего не меняется) или `already_configured`; сначала показываются те, которые можно импортировать. `--all-new` импортирует только `new`-модели; используйте `--select` (несовместим с `--all-new`), чтобы повторно включить отключённую карточку. Импортированные карточки помечаются `source = "discovered"` и `metadata_quality = "template"` (скопировано с подходящей встроенной карточки) или `"baseline"` (общая карточка для проверки). `--revision` заставляет `--apply` завершиться ошибкой, если конфиг изменился после предпросмотра. `--all` также перечисляет модели от провайдеров, которые CLI сообщает как не подключённые.

В **UI настроек** кнопка **Найти модели** (в заголовке «Модели» и в каждой сохранённой панели харнесса) открывает панель проверки с переключателем режима On-demand / Offline, выбором харнесса, диагностикой по каждому харнессу, фильтрами поиска и статуса/провайдера и чекбоксами для до 50 моделей, которые импортируются одним атомарным пакетом.

## 🧠 Каталог по умолчанию

Встроенные карточки проверены на `2026-11-25` (`checked_at`). Через `stale_after_days = 90` превью плана начнёт помечать устаревшие карточки автоматически.

### 45 моделей от 12 лабораторий на 18 харнессах

| Лаборатория / Платформа | Харнессы | Модели |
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
| Мульти-провайдерные CLI | <img src="assets/c-opencode.svg" height="20" align="absmiddle" alt="OpenCode"> <img src="assets/c-cursor.svg" height="20" align="absmiddle" alt="Cursor CLI"> <img src="assets/c-kiro.svg" height="20" align="absmiddle" alt="Kiro CLI"> <img src="assets/c-fx.svg" height="20" align="absmiddle" alt="Vercel fx"> <img src="assets/c-copilot.svg" height="20" align="absmiddle" alt="Copilot CLI"> <img src="assets/c-droid.svg" height="20" align="absmiddle" alt="Droid"> | `opencode-default`, `cursor-auto`, `kiro-default`, `fx-default`, `copilot-default`, `droid-default` |

24 коротких алиаса (`gpt-sol`, `claude-fable`, `agy-neon`, `grok-build`, `muse-spark`, `kimi-k3.1-pro` и др.) ведут на полные ID. В каждой карточке записаны и сильные стороны, и **честные слабости**.

### Почему каталог именно такой — анти-хайп принципы

- **Ловушка `max`:** на `max` модели сжигают в разы больше токенов без заметного выигрыша к `high`/`xhigh` (Opus 5.5 — ~173K выходных токенов на задачу, Sonnet 5.5 — ~$10 на задачу). **Автоматический выбор из пула никогда не берёт `max` по умолчанию** (карточки помечают его как `avoid`) — вручную выбрать можно, но превью предупредит о цене.
- **Харнесс важнее громкого имени:** модели оцениваются в той CLI-обёртке, в которой реально запускаются. Grok 4.7 набирает 37.6% на Terminal-Bench 4 в своём Grok Build (`grok-build-4.7`), но 24–29% в нейтральных харнессах (`pi-grok-4.7`), чья карточка оценивает его только для быстрой readonly-разведки на `low`.
- **Реальная работа в терминале вместо забитых до потолка рейтингов:** опора на независимые агентные прогоны (Vals и Snorkel Terminal-Bench, SWE-Atlas, FrontierSWE) показала, что свежий DeepSeek V4.1 Flash обходит V4 Pro, а дешёвый GPT-6.2 Sol в терминале почти догоняет Astra вчетверо дешевле.
- **Известные провалы учтены в маршрутах:** Sol теряет факты на вопросах по кодовой базе (−14 п. на SWE-Atlas-QnA), поэтому его нет на `codebase_qa`/`research`; Fable 5.2 пропускает мелочи на ревью, поэтому не стоит на `review`; Gemini 4 Argon реже всех галлюцинирует (4.3%), поэтому стоит на исследовании и визуальном ревью.
- **Кросс-вендорное ревью:** код от Claude проверяет Codex и наоборот — явное поле `vendor_family` и динамический вывод вендора ловят саморевью даже между разными харнессами (например, `antigravity`, `gemini` и `pi-gemini` — одна семья `google`).

### 25 канонических ролей

Источник правды: [`src/roles/registry.ts`](src/roles/registry.ts). Каждая роль задаёт режим по умолчанию (`readonly` или `write`), который можно переопределить для конкретной подзадачи в плане.

| Режим по умолчанию | Роли |
|---|---|
| 🔎 `readonly` (15) | `architecture`, `research`, `codebase_qa`, `repo_recon`, `ui_review`, `root_cause`, `review`, `second_opinion`, `spec_review`, `judge`, `security`, `test_strategy`, `performance`, `data_sql`, `long_context` |
| ✏️ `write` (10) | `implementation`, `frontend`, `ui`, `ui_design`, `deep_refactor`, `debugging`, `testing`, `devops`, `writing`, `quick` |

`spec_review` (соответствие требованиям без незапрошенного расширения объёма) и `judge` (слепое сравнение анонимизированных патчей-кандидатов) — две новейшие роли; на них держатся двухэтапное ревью и турниры.

### Живой пул моделей и политика маршрутизации

Пресетов нет: оркестратор хоста читает живой пул и выбирает маршруты, а сервер допускает или отклоняет каждый из них.

| Поверхность | Что делает |
|---|---|
| `orch_catalog` (кратко) | Возвращает весь готовый пул как `pool: { cols, rows }` с общим `dict`, а также `harnesses`, `available_roles` и `role_floors`; `roles` + `top` оставляют лучшие модели по ролям, `models` / `detail: "full"` дают богатые карточки |
| Выбор маршрута | `model` / `harness` / `effort` на подзадачу, `routes: { <role>: { model, harness?, effort? } }` на уровне плана (пиры `workflow.deliverables` делят один маршрут), `candidate_routes` турнира |
| Ранжирование пула | Всё пропущенное оркестратором детерминированно выбирается по `role_fit`, `[roles.<role>].prefer_models`, независимости вендоров, свежести, цене, скорости и `effort_profile`; `max` и `avoid`-effort никогда не выбираются неявно |
| Шлюз допуска | Пороги ролей (`defaults.enforce_role_floors`, по умолчанию `true`, подтверждённый effort `medium`+ для ролей-вердиктов), `avoid_roles` и потолки оператора `max_cost_tier`, `max_effort`, `allowed_models`, `allowed_vendors` действуют для любого источника маршрута (от порогов ролей освобождён только неизменённый устаревший маршрут пресета в сохранённом плане до 0.6.0) |
| Управление узлом | `reroute: true` (в пределах `max_node_reroutes`), необязательные листья с `skip: true`, постоянный карантин чекаута, `integration_gates` и проверка победителя турнира |

У ролей-вердиктов (`review`, `spec_review`, `security`, `judge`) есть порог качества (`role_floors` в `orch_catalog`): маршрут ниже порога или к модели, у которой `[models.<id>].avoid_roles` перечисляет эту роль, отклоняется с `CAPABILITY_MISMATCH` — и в превью, и ещё раз во время выполнения до запуска процесса (`orch_run` с ролью, сохранённые маршруты, `auto_advance` и любое перенаправление); `defaults.enforce_role_floors = false` оставляет только предупреждения. Effort, который сервер не может ранжировать (например, `"default"`), не проходит порог роли-вердикта, пока карточка не сопоставит его через `effort_profile.<effort>.rank`. Краткие строки `orch_catalog` показывают вендора модели, роли `avoid` и доступные effort. Если для `design_consult` нет готовой независимой замены, проходящей порог, предупреждения о вендорах приходят с `alternatives: []`, а более сильный маршрут сохраняется. Пример: [`docs/examples/pool-routing.toml`](docs/examples/pool-routing.toml) (метаданные карточек, политика оператора, `prefer_models` ролей, персоны).

**Обновление старого конфига:** `models.toml`, в котором ещё есть `[presets.*]`, `defaults.default_preset` или `defaults.auto_presets`, загружается без `CONFIG_INVALID`; `agrmcp config show --json` сообщает `config_deprecations: [{ code: "LEGACY_PRESETS_IGNORED" }]` при пустом `config_warnings`, посторонние записи эти таблицы сохраняют, а `agrmcp config reset legacy-presets` их удаляет.

> [!IMPORTANT]
> Часть моделей на Pi выполняет режим `write` без песочницы (`unsandboxed`). Включи `allow_unsandboxed_write = false`, чтобы полностью отклонять запись без песочницы — `orch_plan_preview` сам предложит безопасные замены на харнессах с OS-песочницей, например `dsh`.

## 🧰 MCP-инструменты и CLI

### MCP-инструменты (`stdio`)

| Инструмент | Назначение |
|---|---|
| `orch_catalog` | По умолчанию компактный каталог (`detail: "brief"`): харнессы, роли и готовый пул моделей как колоночный `pool: { cols, rows }` с общим `dict`; `roles` + `top` сужают его до лучших моделей по ролям, `models` возвращает богатые карточки (`description`, `role_fit`, `avoid_roles`, `effort_profile`), а `detail: "full"` добавляет полные карточки моделей и `concurrency` по харнессам. Краткие строки несут компактный код `eco` (расшифровка в `eco_legend`), а `detail: "full"` добавляет `ecosystem_envelopes` по режимам. Для каждого харнесса также показываются эффективный лимит параллелизма и глубина нативных субагентов. |
| `orch_plan_preview` | Строит проверенный план маршрутизации (`plan_id`) с effort, изоляцией, оценкой стоимости, гарантиями песочниц, авто-фоллбэком с неустановленных CLI, предупреждениями и `markdown_table`; `locale: "ru"` — таблица на русском; `exclude_harnesses` / `exclude_models` уводят план от упавших или нежелательных харнессов и моделей (кулдауны сессии применяются автоматически); `intent: "design_consult"` с необязательным `host_vendor` предупреждает, если советники не от других вендоров, — мультимодельный **Design Gate** перед изменением контрактов, безопасности, схем или фейловера. Необязательный `context_id` ограничивает продолжение одним запросом пользователя и автоматически передаётся запускам из плана. Маршруты задаёт вызывающий: `model` / `harness` / `effort` на подзадачу, `routes: { <role>: { model, harness?, effort? } }` на уровне плана и `candidate_routes` турнира; всё пропущенное берётся из пула, а каждый маршрут допускается или отклоняется с `CAPABILITY_MISMATCH` (`selection_source` — `override`, `route`, `pool` или `reroute`; снятый с поддержки аргумент `preset` игнорируется с `LEGACY_PRESET_ARGUMENT_IGNORED`). `subtasks[].optional: true` помечает независимый readonly-лист, который вызывающий может пропустить. `subtasks[].shards` (`1` равносильно отсутствию; `2..8` делит подзадачу на шарды одной модели), а `plan.concurrency` показывает глобальные лимиты и лимиты по харнессам. Подзадачи могут объявлять `depends_on`, `scope`, `acceptance`, `output`, `inputs`, `cwd_from` и `prompt`: так получается проверенный DAG (волны, предупреждения `scope_overlap`); `workflow: { kind }` разворачивает `design_consult`, `ultraplan`, `two_stage_review`, `spec_driven`, `tournament` или `research_review`, а `workflow.deliverables` (с `layout` и `coherence`) — однотипные результаты (`peer_route_skew` / `peer_single_pass` предупреждают о раздаче их по разным моделям); `candidates: 2..4` планирует турнир Best-of-N со слепым судьёй (опциональные `angles` на кандидата); `auto_advance: true` включает ограниченный серверный запуск волн (не более 16 подзадач); `budget` и `kill_after_consecutive_failures` задают лимиты плана, которые можно только ужесточить. |
| `orch_run` | Запускает подзадачу из плана (`sync` или `async`) с идемпотентным `client_request_id`; по `plan_id` + `subtask_id` сам подставляет харнесс, модель, effort, режим и изоляцию. Необязательный `continue_from_job_id` продолжает работу предыдущего запуска в той же области контекста: предыдущий запуск должен быть завершён, в том же `cwd`, не позднее 2 часов назад и с тем же `context_id` (или `plan_id`, если его нет). Вызов также принимает `context_id`. `fresh: true` отбрасывает сохранённый прогресс предыдущей попытки, завершившейся таймаутом. `cwd` подставляется из `plan_id` или `continue_from_job_id`, а у продолжения есть детерминированный промпт по умолчанию. `inherit_mcp` и `mcp_allowlist` могут только ужесточить настроенную политику MCP. `launch: "ready"` запускает все готовые узлы плана одним пакетом (`launched` / `skipped`), а узел с незавершёнными зависимостями завершается повторяемой ошибкой `DEPENDENCY_PENDING`. `reroute: true` (вместе с `plan_id`, `subtask_id`, `client_request_id` и необязательными `model` / `harness` / `effort`) переносит один упавший узел на другой допущенный маршрут в пределах `defaults.max_node_reroutes` (`REROUTE_LIMIT_EXCEEDED`, `REROUTE_NOT_ALLOWED`); чекаут в карантине отклоняет общие записи с `CHECKOUT_QUARANTINED`. |
| `orch_status` | Событийное ожидание (до 600 секунд) или снимок задач по ID или `plan_id`; `until: "any_terminal"`, `"all_terminal"`, `"any_change"` или `"quorum"` (readonly-советники: `min_completed`, `straggler_grace_sec`, `required_vendors`, `host_vendor`); продолжение по непрозрачному `cursor` из `next.args`, пока `pending_count > 0 \|\| unseen_count > 0`; клиент передаёт `_meta.progressToken` и получает `notifications/progress`, если поддерживается; ошибки содержат `raw_error`, `code`, `failure_scope`, `safe_to_reroute` и `suggested_alternatives`; при `plan_id` также возвращает `plan_progress` (`waves`, `ready`, `blocked`, `unintegrated`, `unverified`, `stalled_jobs`, а также `budget` и `halted`, когда они применимы) и готовые `next_actions`, а задачи содержат `stall_signal`, структурированные результаты контрактов, `judge_label_map`, собственную живую `activity` и рядом с ней плоский `last_output_ms_ago` задачи, а также необязательный верхнеуровневый `progress_summary` (отбрасывается первым при нехватке бюджета) |
| `orch_logs` | Чтение ограниченного вывода задачи: `part` — `summary`, `stdout`, `stderr`, `diff`, `files` или `checkpoint` (частичный вывод, след инструментов и изменённые файлы после прерванной задачи) |
| `orch_cancel` | Остановка активной задачи, всей её группы процессов и отбившихся потомков; с `plan_id` отменяет активные задачи плана и приостанавливает его `auto_advance`; `plan_id` + `subtask_id` + `skip: true` + `reason` помечает простаивающий необязательный узел как `skipped` (`NODE_SKIPPED` при повторном запуске, иначе `SKIP_NOT_ALLOWED`) |
| `orch_integrate` | Worktree integration: `action: "check"` (только чтение: готовность, конфликты, грязные пути цели), `"stage"` (собрать кандидатов в одноразовом дереве → `integration_id`), `"apply"` (перенести staged-результат как незакоммиченные изменения, только на чистые пути цели, без коммитов и stash; нужен `integration_id`; отклоняется при `defaults.allow_integrate_apply = false`) или `"discard"` (отбросить worktree, которые не будут перенесены), или `"record_verification"` (прикрепить `status`, `check_id` и опциональные `exit_code`, `summary`, `candidate_sha`, `source_job_id` к `integration_id` или `job_ids` кандидатов); выбор по `plan_id`, `job_ids` или `integration_id`; `cleanup: true` удаляет интегрированные worktree. Манифест `integration_gates` плана (обязательные ревью и судьи на каждого писателя, группа турнира) и серверная проверка победителя турнира применяются на `check`, `stage` и `apply`. Ошибки: `INTEGRATION_CONFLICT`, `TARGET_DIRTY`, `VERIFICATION_REQUIRED`, `DEPENDENCY_PENDING`, `INTEGRATION_GATE_BLOCKED`, `TOURNAMENT_NOT_WINNER`, `CHECKOUT_QUARANTINED` |

**Мягкая проверка входных данных:** все 7 инструментов принимают `null` в необязательных полях, числа и булевы значения в строках (`"600"`, `"true"`, `"false"`, `"yes"`, `"no"`), строку с одним значением или значениями через запятую для списков и алиас `job_id` в `orch_status`. Неизвестные имена аргументов возвращаются в `ignored_arguments` с подсказкой ближайшего ключа. Пропущенные или пустые обязательные аргументы дают структурированную ошибку `INVALID_INPUT` с `details.missing` и `details.example` вместо непонятного `-32602`. `tools/list` по-прежнему публикует чистую плоскую JSON Schema Draft-7.

### Команды CLI

| Команда | Назначение |
|---|---|
| `agrmcp mcp` | Запуск `stdio` MCP-сервера |
| `agrmcp setup [--target <cli>\|all] [--dry-run] [--force] [--json]` | Настройка одной командой: регистрирует MCP-сервер **и** ставит скилл `orchestrate` для каждой цели (`all` = CLI, найденные на этой машине), затем перечитывает оба результата; цель, которая после запуска не `current` (например, отключённая запись, оставленная без изменений), помечается `verified: false` с `unverified_reason`; код выхода `1`, если какая-либо цель не прошла (ошибка, запись `conflict` или `invalid`) |
| `agrmcp mcp install\|status\|uninstall [--target <cli>\|all] [--dry-run] [--force] [--check] [--json]` | Управление только записью MCP в конфигах 18 CLI (Freehand: в `mcp_servers.orchestrator` должен остаться `persistent: true`, иначе запись `stale`); `status --check` завершается кодом `1` при расхождении: любой статус MCP, кроме `current` (отсутствующая, устаревшая, отключённая, конфликтующая или повреждённая запись), либо отсутствующий или устаревший скилл, даже если скилл актуален; `--force` перезаписывает отключённую или чужую запись `orchestrator` |
| `agrmcp settings [--no-open] [--port N]` | Запуск локального визуального UI настроек в браузере |
| `agrmcp doctor [--json]` | Проверка всех 18 харнессов (до 4 проб параллельно): версии, авторизация, контракты, песочницы, лимиты параллелизма и глубины, найденные в собственных конфигах CLI, и состояние конфига (диагностика `config_diagnostics` с учётом драйвера, предупреждения о пользовательских обёртках и офлайн-счётчик ненастроенных моделей `discovery_hints`); также печатает таблицу `MCP client registrations` (`mcp_clients[]` в `--json`) и предупреждает о расхождении, например когда у CLI скилл установлен, а запись MCP отсутствует, отключена или устарела |
| `agrmcp models discover [--harness <id>] [--offline] [--all] [--json]` | Предпросмотр моделей, о которых сообщают установленные CLI или которые они хранят в собственном конфиге (ничего не записывается); добавьте `--apply --select <key>[,<key>...]` или `--apply --all-new` (не более 50 за вызов) и `--revision <rev>`, чтобы импортировать их |
| `agrmcp wait --job <id> [--job <id> ...] [--until any\|all\|quorum] [--timeout <sec>] [--settle-ms <ms>] [--state-dir <path>]` | Ожидание по событиям ядра через `fs.watch` и запасная проверка раз в 5 секунд; принимает позиционные ID или ID через запятую в `--job`; `quorum` (только readonly-задачи; `--min-completed`, `--straggler-grace-sec`, `--vendor`, `--host-vendor`) продолжает ждать ещё выполняющиеся задачи, пока не истечёт льготный период для отстающих, затем завершается с кодом `0`, когда кворум подтверждён свежим чтением, и никогда не отменяет отстающих; по умолчанию `any`, таймаут 1800 секунд (максимум 7200) и окно сбора результатов 1500 мс; код выхода `0` — терминальное состояние (`any`, `all` или подтверждённый `quorum`), `2` — таймаут, `130` — отмена (SIGINT/SIGTERM) |
| `agrmcp config path\|show\|get\|set\|reset` | Просмотр, изменение и сброс разреженного пользовательского конфига из терминала; пути с точками могут брать ID в кавычки (`models."<id>".tier`) или использовать `--section <defaults\|harnesses\|models\|aliases\|roles> --id <id> [--field <field>]`; `reset` принимает `aliases`, `aliases.<id>`, `models.<id>.<field>`, `harnesses.<id>.<field>`, `roles.<role>` и `legacy-presets` (удаляет мёртвые `[presets.*]`, `default_preset` и `auto_presets` из старых конфигов) |
| `agrmcp skill print\|path\|install [--target <cli>\|all] [--dir <путь>]` | Печать или установка `skills/orchestrate/SKILL.md` в каталоги скиллов поддерживаемых CLI |
| `agrmcp runs [--plan <id>] [--active] [--plans] [--limit <N>] [--json]` | Список недавних запусков (сначала новые, по умолчанию 20) или, с `--plans`, сводки DAG планов (волны, прогресс, неинтегрированная работа, стоимость) |
| `agrmcp runs timeline <plan_id> [--limit <N>] [--json]` | Упорядоченные управляющие решения одного плана (допуски, завершения, отказы, перенаправления, сворачивание, остановки, проверки, интеграция) с сообщённой стоимостью и `cost_coverage`; читается из ограниченного журнала событий `0600` или восстанавливается из записей плана и задач для старых планов |
| `agrmcp stats [--days <N>] [--json]` | Итоги по токенам, стоимости и исходам с разбивкой по harness, модели и роли (по умолчанию 7 дней; `0` — всё время) |
| `agrmcp worktrees [list\|clean] [--force] [--dry-run] [--json]` | Список worktree задач или очистка завершённых; никогда не трогает задачи в очереди или в работе; `--force` удаляет и worktree с захваченной, но не интегрированной работой |
| `agrmcp worktrees quarantine [list\|clear --cwd <path> [--expect-job <id>] [--force]]` | Показывает или снимает постоянные карантины чекаута, выставленные, когда дерево процессов писателя не удалось подтверждённо остановить; снять карантин может только локальный оператор, убедившись, что старых процессов больше нет (`--force` снимает его, даже если записанный процесс выглядит живым) |

## 🔐 Модель безопасности

- **`os_sandbox`** (`codex`, `dsh`; `freehand` в `readonly` после самотеста нативной песочницы: Linux `bwrap`/Landlock, macOS Seatbelt, WSL2 в Windows) — файловая система и выполнение ограничены песочницей ОС.
- **`tool_allowlist`** (`claude`, а также `readonly` в `pi`, `antigravity`, `opencode`, `gemini`, `cursor`, `grok`, `kiro`, `muse`, `copilot`, `droid`, `qwen`, `kimi`, `vibe`) — CLI ограничивает доступные инструменты (например, `OPENCODE_CONFIG_CONTENT` v2 с `* = deny` + `read/grep/glob/list`, приватный `0600`-файл агента для `kimi`, `--mode plan`, `--approval-mode plan`, `--no-mcp`) без ядровой песочницы ОС.
- **`unsandboxed`** — песочницы нет; превью предупреждает об этом, в режиме `readonly` такой запуск всегда блокируется (`fx`), а в `write` его можно полностью запретить флагом `allow_unsandboxed_write = false`.

### Защита выполнения и Web UI

- 🔁 **Анти-рекурсия:** дочерние процессы получают `ORCH_DEPTH` и `ORCH_JOB_ID`; превышение `orch_max_depth` (по умолчанию `1`) сразу отклоняется ошибкой `RECURSION_BLOCKED`; тот же барьер отклоняет `orch_cancel` и изменяющие действия `orch_integrate` (`stage`, `apply`, `discard`) вложенного оркестратора.
- 🧷 **Изоляция MCP исполнителей:** на драйверах с принудительной изоляцией MCP (включая `codex` и `dsh`) запуски `readonly` не загружают MCP-серверы; запуски `write` загружают только то, что разрешает конфиг `inherit_mcp` / `mcp_allowlist` (аргументы запуска его только ужесточают; выборочный allowlist работает на `codex`, `claude`, `opencode`, `dsh`, `gemini` и `freehand` (каждый сервер принудительно `persistent: false` на задачу; для `freehand` `write` без песочницы это защита в глубину на уровне конфига, а не ограничение ядра, поэтому используй `isolation: "worktree"`), а на остальных драйверах и при `allow_unsandboxed_write = false` запуск отклоняется); и исполнитель никогда не загрузит сервер agent-router — ни по имени, ни через алиас. Драйверы и обёртки без принудительной изоляции на уровне CLI вместо этого сообщают `mcp_isolation: "unverified"` в `ecosystem_envelopes`; драйверы без флага отключения MCP на запуск (например, `antigravity`, `mcp_isolation: "none"` в метаданных драйвера) предупреждают в `readonly` и полагаются на рекурсивный барьер `ORCH_DEPTH` (`RECURSION_BLOCKED`).
- 🪪 **Проверка бинарников и argv:** пробы отличают Vercel `fx` от JSON-просмотрщика `antonmedv/fx` и проверяют версию `agent` для Cursor; argv-драйверы ограничивают промпт 100 КиБ (`PROMPT_TOO_LARGE`) и отклоняют `extra_args`, ослабляющие `readonly` (`SANDBOX_POLICY_VIOLATION`).
- ⚙️ **Зачистка дерева процессов:** каждый CLI запускается напрямую через argv (без shell) в собственной группе процессов. В POSIX при отмене, таймауте и штатном завершении группа получает `SIGTERM` → `SIGKILL`; на Linux дополнительно вычищаются отбившиеся внуки через `/proc` по `ORCH_JOB_ID` / `ORCH_JOB_CHAIN`, а macOS опирается на POSIX-группы процессов. В Windows CLI запускаются скрыто и без консоли (`windowsHide: true`, без вспышки `detached`-консоли), а завершение идёт через `taskkill /T` (затем `/T /F`, с запасным `process.kill(pid)`, если `taskkill` недоступен) с последующей проверкой потомков по таблице процессов Windows, а не через группы процессов. Если Codex в Windows не может запустить свою ОС-песочницу, возвращается `SANDBOX_UNAVAILABLE`; флаги песочницы никогда не ослабляются.
- 🌿 **Изоляция путей и сверка плана:** worktree создаются внутри `ORCH_STATE_DIR`; рабочие каталоги проверяются по `ORCH_ALLOWED_ROOTS`; строгий `require_plan_id` (по умолчанию `false`) сверяет параметры запуска и ревизию конфига с действительной строкой `orch_plan_preview`.
- 🌐 **Защищённый localhost Web UI:** слушает только `127.0.0.1` на случайном порту со строгой проверкой `Host` (защита от DNS rebinding); меняет одноразовый токен (действует 5 минут после запуска) на cookie `HttpOnly; SameSite=Strict`; передаёт странице привязанный к origin `X-Orch-Token` только во фрагменте URL одноразового редиректа (`/#t=<token>`: он не уходит по HTTP и никогда не содержится в отдаваемом HTML; страница хранит его в `sessionStorage`, изолированном по origin и порту, и сразу убирает фрагмент из адреса) и требует его вместе с cookie в **каждом** вызове `/api/*`, включая чтение, например `GET /api/state` и `/api/health`; отклоняет любой запрос браузера, у которого `Sec-Fetch-Site` не равен `same-origin`; на запись дополнительно проверяет точный `Origin` + `Content-Type: application/json` + лимит 256 КиБ, а также CSP с nonce и ноль CORS; сам выключается через 15 минут простоя (открытая вкладка шлёт heartbeat).
- 🕶️ **Вычистка секретов:** значения переменных окружения с `KEY`, `TOKEN`, `SECRET`, `PASSWORD` или `CREDENTIAL`, а также `Bearer`-токены и заголовки `Authorization` удаляются из логов, сводок, диффов и ошибок; буквальная вычистка значений окружения срабатывает на секретные значения длиной не менее 8 символов. Конфиг, файлы промптов и бэкапы пишутся с правами `0600`.
- 🛰️ **Прокси и сертификаты:** дочерние CLI наследуют `HTTPS_PROXY`, `NO_PROXY`, `SSL_CERT_FILE` и `NODE_EXTRA_CA_CERTS`.
- 🔑 **Аренда учётных данных Freehand:** исполнитель Freehand никогда не видит твой настоящий `FREEHAND_HOME`. При входе через ChatGPT хост сам обновляет access-токен (последовательно для каждого домашнего каталога Freehand, под `auth.lock` самого Freehand) и выдаёт каждой задаче приватный `auth.json` с этим токеном и случайным refresh-токеном-заглушкой, а `FREEHAND_AUTH_BASE` равен `disabled://freehand-lease-refresh-disabled` (схема URL, которую Python отклоняет до любого DNS-запроса, сокета или прокси), поэтому исполнитель не может ни обновить, ни сжечь твой refresh-токен; истёкшая аренда завершается повторяемой ошибкой `AUTH_REQUIRED`. Задача с API-ключом получает только один ключ, названный в `api_key_env`.
- 🔍 **Обнаружение моделей только на чтение:** офлайн-читалки открывают только обычные файлы ограниченного размера (симлинк разрешён только на обычный файл, имена файлов с учётными данными отклоняются и для ссылки, и для её цели) и копируют только разрешённые поля моделей; пробы перечисления запускаются без shell под окружением из белого списка (API-ключи, токены, `NODE_OPTIONS`, `LD_*`/`DYLD_*` и переменные прокси отбрасываются), завершаются целым деревом процессов, а секреты и учётные данные в URL вычищаются из их вывода. Обнаружение никогда не выполняется внутри `agrmcp mcp`, `orch_plan_preview` или `orch_run`.
- 🏭 **Защита интеграции:** `orch_integrate` запускает Git при отключённых хуках, `fsmonitor`, внешних драйверах diff/merge и рекурсии по сабмодулям и никогда не выполняет код проекта; `apply` переносит только незакоммиченные изменения на чистые пути цели и отклоняется с `SANDBOX_POLICY_VIOLATION`, если `defaults.allow_integrate_apply = false`, или с `VERIFICATION_REQUIRED` при опциональном `defaults.require_verified_apply`, пока успешная проверка не совпадёт со staged-коммитом. Контракты исполнителей очищаются от секретов и проверяются на сервере, а `patch_report` всегда `self_reported`.

## 🔧 Настройка

| Переменная окружения | По умолчанию | Назначение |
|---|---|---|
| `ORCH_MODELS_PATH` | `~/.config/orchestrator-mcp/models.toml` | Другой путь к файлу разреженных переопределений |
| `ORCH_STATE_DIR` | `~/.local/state/orchestrator-mcp` | Каталог состояния: задачи, ограниченные логи, git worktree, блокировки |
| `ORCH_MAX_DEPTH` | `1` (из `[defaults]`) | Предел глубины вложенной оркестрации; переменная окружения может только ужесточить `orch_max_depth` из конфига, но не повысить его |
| `ORCH_MCP_MAX_WAIT_MS` | из `[defaults].mcp_max_wait_sec` | Максимальное ожидание `orch_status` в миллисекундах; `defaults.mcp_max_wait_sec` по умолчанию `0` (авто), максимум — 600 секунд |
| `ORCH_ALLOWED_ROOTS` | *(не ограничено)* | Список разрешённых рабочих каталогов через разделитель путей платформы (`:` в POSIX, `;` в Windows) |

В разделе `[defaults]` параметр `run_retention_days` задаёт срок хранения (по умолчанию 7 дней), а `max_runs_total_mb` — лимит общего размера (по умолчанию 512 МиБ). Значение `0` отключает соответствующее правило. Автоочистка `runs/` сохраняет активные запуски и все запуски, чьи worktree ещё существуют. `stuck_detection` (`warn` по умолчанию, `terminate` или `off`) управляет семантическим обнаружением зацикливания, а `allow_integrate_apply` (по умолчанию `true`) разрешает `orch_integrate` `apply` переносить проверенные патчи в рабочую копию; значение `false` оставляет только check, stage и discard. В v0.4.0 добавлены `max_review_rounds` (по умолчанию `3`), `max_extensions` (по умолчанию `2`), `dirty_worktree_snapshot` (по умолчанию `false`) и `worktree_seed` (по умолчанию `[]`). Управление роем добавляет `require_verified_apply` (по умолчанию `false`), `max_jobs_per_plan`, `max_wall_clock_sec_per_plan`, `max_cost_usd_per_plan` (по умолчанию `0` = выключено), `plan_wind_down_ratio` (по умолчанию `0.9`) и `max_consecutive_plan_failures` (по умолчанию `0` = выключено).

## ⚠️ Ограничения

- 🧪 **Экспериментальные адаптеры (10 драйверов):** `cursor`, `grok`, `kiro`, `fx`, `muse`, `copilot`, `droid`, `qwen`, `kimi` и `vibe` проверены офлайн по документированным контрактам и мок-фикстурам, без живого съёма вывода на этой машине; остальные 8 драйверов — `verified`. `aider`, `amp` и `goose` отложены до будущего двустороннего ACP-драйвера.
- 🔒 **Запись без песочницы и запрет readonly:** OS-песочницу на запись дают только `codex` и `dsh`; `claude` работает по `tool_allowlist`; остальные CLI пишут без песочницы ОС (используй `isolation: "worktree"` или `allow_unsandboxed_write = false`). `fx` отклоняет `readonly`, пока не будет проверенного readonly-профиля. `freehand` получает песочницу ОС только для `readonly` и только после успешного нативного самотеста: Linux `bwrap` (или Landlock + `seccomp-bpf`, если `bwrap` недоступен) либо macOS Seatbelt (иначе `SANDBOX_UNAVAILABLE`); его `write` — `unsandboxed`, а в Windows он нативно не работает (Freehand 0.1.3 требует POSIX bash, поэтому он подключается через WSL2, если установлены WSL2, Freehand и Linux-песочница).
- 📏 **Лимит argv-промпта:** CLI, принимающие промпт только через argv (`antigravity`, `cursor`, `grok`, `kiro`, `fx`, `copilot`, `kimi`, `vibe`), ограничены 100 КиБ (`PROMPT_TOO_LARGE`) из-за Linux `MAX_ARG_STRLEN`; для огромных промптов используй stdin/file-драйверы (`claude`, `codex`, `dsh`, `pi`, `opencode`, `gemini`, `freehand`, `qwen`, `muse`, `droid`).
- 🔁 **Пределы фейловера:** кулдауны действуют только в текущей сессии MCP-сервера; неклассифицированные сбои приходят как `NON_ZERO_EXIT` / `PARSE_ERROR` с точным `raw_error`, и решение принимает агент. Если упали все харнессы, действует правило HARD STOP: прекрати всю основную работу, сохрани незакоммиченные правки и worktree и сообщи пользователю о каждом заблокированном харнессе, дословные ошибки и варианты восстановления.
- <img src="assets/c-git.svg" height="20" align="absmiddle" alt="Git"> Изолированные worktree по умолчанию стартуют от `HEAD` — незакоммиченные правки из родительской рабочей копии в дочерние worktree не копируются, если не включить `defaults.dirty_worktree_snapshot = true`.
- <img src="assets/c-macos.svg" height="20" align="absmiddle" alt="macOS"> <img src="assets/c-windows.svg" height="20" align="absmiddle" alt="Windows"> Поиск отбившихся процессов-внуков через `/proc` + `ORCH_JOB_CHAIN` работает только на Linux; macOS опирается на POSIX-группы процессов, а Windows использует `taskkill /T` (затем `/T /F`, с запасным `process.kill(pid)`) и проверку потомков после выхода вместо групп процессов. Claude `readonly` (`--restricted`) пробрасывает только строгий белый список переменных авторизации и эндпоинта из пользовательского `settings.json` (никогда не из файлов проекта, прокси/CA/кастомных заголовков), а `--restricted` не ослабляется.

## ✅ Статус тестирования

Все тесты полностью офлайновые и используют детерминированные заглушки CLI (сеть и живые API-кредиты не нужны):

```bash
npm run build && npm run typecheck && npm test
```

| Набор | Что проверяет |
|---|---|
| 🧪 **Юнит-тесты** | Двухслойный TOML-резолвер с карантином по каждому объекту, схемы и атомарная запись, политика ID объектов, реестр 25 ролей, вывод вендора, фоллбэк и readonly-защита планировщика и раннера, обнаружение лимитов CLI, обнаружение моделей (читалки, пробы, обогащение) и `agrmcp models`, чекпоинты, мягкая проверка входных данных MCP, редакторы конфигов MCP и скилла, области параллелизма, таймеры дедлайнов |
| 🔌 **Набор адаптеров (18 CLI)** | Все 18 встроенных драйверов: флаги, `readonlyForbiddenArgs`, `PROMPT_TOO_LARGE`, проверки идентичности `fx`/`agent`, JSON/NDJSON парсеры |
| 🔒 **Безопасность Web UI** | DNS rebinding (`Host`), одноразовый токен → cookie, `Origin`/CSRF/`Content-Type`/лимит тела, конфликты 409, динамический `supported_drivers`, бэкапы сброса, предпросмотр и импорт обнаружения моделей с восстановлением после конфликта 409 и истечения срока 410 |
| 📡 **MCP stdio smoke** | Реальный запуск JSON-RPC `stdio`-сервера, `tools/list`, пагинация каталога из 18 харнессов в лимите 24 КБ, `orch_plan_preview`, `orch_run` → `orch_status` |

Офлайновый набор содержит **6 812 тестов в 104 файлах**, включая покрытие Windows (дерево процессов, песочница, регистр переменных окружения, профили T3 Code).

## 🗂️ Структура

| | Путь | Содержимое |
|:---:|---|---|
| 🔌 | `src/drivers.ts` | Единый источник правды для всех 18 `DRIVER_KINDS` и метаданных |
| 📚 | `defaults/catalog.toml` | Встроенный каталог: 18 харнессов, 45 моделей, 24 алиаса |
| 🧭 | `skills/orchestrate/SKILL.md` | Кросс-CLI протокол быстрой автономной оркестрации |
| 🧩 | `src/adapters/` | 18 CLI-адаптеров (`claude`, `codex`, `dsh`, `pi`, `antigravity`, `opencode`, `gemini`/`qwen`, `freehand` с песочницами `bwrap`/Landlock/Seatbelt/WSL2 и арендой учётных данных, `vendor-clis`, `ecosystem`), общие парсеры, пул проб |
| ⚙️ | `src/config/` | Разреженный TOML-резолвер с карантином по объектам, Zod-схемы, общая политика ID объектов (`ids.ts`), атомарная запись с блокировкой, кроссплатформенное обнаружение лимитов CLI |
| 🔍 | `src/discovery/` | Обнаружение моделей: офлайн-читалки локальных файлов, пробы перечисления CLI без расхода токенов, санитайзер, обогащение в кандидатов для проверки, сервис предпросмотра и применения |
| 🗺️ | `src/planner/` и `src/roles/` | Реестр 25 ролей, 6 декларативных шаблонов воркфлоу, ранжирование пула моделей, единый шлюз допуска маршрутов, проверка кросс-вендорного ревью, построитель превью DAG плана |
| 🛡️ | `src/runtime/` | Раннер, менеджер worktree, хранилище задач, резолвер параллелизма, чекпоинты, контракты вывода, журнал планов, журнал линий сходимости, пакеты дельта-ревью, интеграция worktree `orch_integrate`, детектор зацикливания, телеметрия запусков, зачистка дерева процессов, редакция секретов |
| <img src="assets/c-mcp.svg" height="20" align="absmiddle" alt="MCP"> | `src/mcp/` и `src/cli/` | `stdio` MCP-сервер, 7 обработчиков инструментов, единый CLI `agrmcp`, установщик `agrmcp setup` / `agrmcp mcp`, `agrmcp models discover`, `agrmcp runs` / `stats` / `worktrees`, мягкая проверка входных данных |
| 🎛️ | `src/settings-ui/` | Защищённый localhost HTTP-сервер и визуальный HTML/JS-редактор без зависимостей, включая вкладку Runs & Plans только для чтения |
| 🎨 | [`DESIGN.md`](DESIGN.md) | Визуальные токены, компоновка и правила взаимодействия UI настроек |
| 🧪 | `tests/` | 6 812 офлайновых тестов в 104 файлах (юнит, DAG/шаблоны/контракты/сходимость линий/дельта-пакеты/integration/stuck-детектор, `agrmcp wait`/`runs`/`stats`/`worktrees`, примеры TOML, адаптеры, обнаружение моделей, безопасность UI и дашборд, MCP smoke) |
| 🎨 | `assets/` | SVG для README |
| 🤖 | `AGENTS.md` | Короткие инструкции для AI-агентов: какую задачу они решают, жёсткие ограничения, быстрые сценарии |
| 🤖 | `CLAUDE.md` | Направляет Claude Code к `AGENTS.md` |
| 📖 | `docs/` | `AI_AGENT_GUIDE.md` (пошаговые сценарии P1–P10, решение проблем, шпаргалка по схеме) и проверенные тестами конфиги `examples/*.toml` (включая `freehand-multi-provider.toml` на штатном бинарнике) |

## 🤝 Авторство

| Роль | Кто |
|---|---|
| 👤 **Автор и мейнтейнер** | [**nazavod777**](https://github.com/nazavod777) |
| 🤖 **Инструменты разработки (ИИ)** | <img src="assets/c-claude.svg" height="20" align="absmiddle" alt="Claude Code"> (Anthropic) · <img src="assets/c-codex.svg" height="20" align="absmiddle" alt="Codex CLI"> (OpenAI) · <img src="assets/c-gemini.svg" height="20" align="absmiddle" alt="Gemini"> (Google) · <img src="assets/c-t3code.svg" height="20" align="absmiddle" alt="T3 Code"> (терминал) |

ИИ-инструменты использовались как помощники в разработке — спасибо их командам. Решения, ревью и ответственность за код — на авторе.

## 📄 Лицензия

[MIT](LICENSE)

---

<div align="center"><sub>Нравится проект? Поддержи автора ☕</sub></div>

<div align="center">

<a href="https://nazavod.dev"><img src="assets/site.svg" height="28" alt="nazavod.dev"></a> <a href="https://t.me/bio_nazavod"><img src="assets/telegram.svg" height="28" alt="Telegram"></a> <a href="https://github.com/nazavod777"><img src="assets/github.svg" height="28" alt="GitHub"></a> <a href="https://x.com/nazavod777"><img src="assets/x.svg" height="28" alt="X"></a> <a href="https://antidrain.me"><img src="assets/antidrain.svg" height="28" alt="AntiDrain"></a>

<br><br>
<a href="https://nazavod.dev/coffee/"><img src="assets/coffee.svg" width="300" height="54" alt="Buy me a coffee"></a>

</div>
