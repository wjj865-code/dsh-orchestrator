# 工具与能力面

本插件服务端注册 `orch_mode`、`workspace_active_branches` 与三个助理工具（含 `assistant_answer_question`）；其余工具全部来自 DSH 官方插件或预设自带。日常使用看 [README](../README.md)，机制看 [ARCHITECTURE](ARCHITECTURE.md)，官方机制与 Hook 契约看 [DSH-BUILTINS](DSH-BUILTINS.md)。

## `orch_mode`

查询、开启、切换与结束编排，并在结单前校验新鲜证据；**不登记写域**——唯一来源是官方 Team 任务板的 `write_scopes`（`src/team.ts` 只读即时派生）。**写动作（`start` / `phase` / `complete` / `cancel`）仅 `orch-coordinator` 可执行**；其中 `start`/`phase`/`complete` 只能在协调者已进入的 linked worktree 根执行（主仓/普通目录拒绝且不写状态，文案引导先用 `workspace_active_branches` 选 base 再 `enter_worktree`），执行前会在该检出根幂等 ensure 全局 git ignore（`.agents/`、`.dsh-orch/`；失败则拒绝且不写状态）。`status` 在任意目录只读可用；`cancel` 是任意目录可用的逃生口，可清理升级前主仓旧 active，不依赖 ensure。四个受管子代理只能 `status`，返回从官方任务即时派生的有效写域、`writablePaths`、`readOnly`、`teamAvailable` 与近期违规摘要；其它预设调用的写动作与 `status` 都返回拒绝提示且不改状态。

| `action` | 参数 | 行为 |
|---|---|---|
| `status` | — | 任意目录只读；协调者返回 `active` / `phase` / 证据（含 `stale`）/ `violations` 数量与 `lastWriteAt`；受管子代理返回即时派生的 `writeScopes`（字符串路径）/ `writablePaths` / `readOnly` / `teamAvailable` / 最近 5 条违规；不写、不缓存官方任务 |
| `start` | — | 仅 linked worktree 根；要求官方 Agent Teams 可用且本 Team 无 `in_progress` 遗留任务，否则拒绝且不激活；成功后 `active=true`、`phase=plan`、清空证据与 `lastWriteAt`；保留历史违规；不再清空任何插件写域 |
| `phase` | `phase`: `plan` / `execute` / `verify` / `deliver` | 编排开启时切换阶段；未开启时返回提示 |
| `complete` | — | 要求最后一次改动或违规后有新鲜验证证据；通过后 `active=false`、`phase=deliver`，历史违规保留并提示条数；授权随 `active=false` 即时撤销 |
| `cancel` | — | 任意目录可用（不 ensure）；重置为默认状态（关闭编排、清空证据）；历史违规保留 |

`complete` 的拒绝文案区分两种情况：从未有任何验证证据；最后一次改动或违规之后没有新的验证证据。状态、证据与违规按**当前检出根**落盘，主仓与各 linked worktree 各一份互不覆盖；只写 `.dsh-orch/` 下的报告、状态或证据永远不算受管写入，不会让验证证据失效；其它被 `.gitignore` 忽略的文件同样豁免，见 [LIMITATIONS](LIMITATIONS.md)。`orch_mode` 公开 schema 已删除 `scope` 与 `writeScopes`（strict 参数拒绝旧 `scope` 调用及携带 `writeScopes` 的调用），`state.writeScopes` 也已删除；旧 state 残留字段读取时忽略，下次写入自然丢弃。**唯一写域数据源**：官方 Team 任务上 `ownerId === 调用者 id && status === 'in_progress'` 的 `write_scopes` 并集，仅接受官方规范化后的相对 W 根前缀；合法前缀包括 `src`、`src/a.ts`（按路径组件边界匹配，`src` 不匹配 `src2`），绝对路径、盘符、`..`、`.`、空段、反斜杠或非字符串项不授权。仅 `state.active` 且官方 Team 可用时才派生；未 active、Team disabled/服务缺失/异常、无本人 in_progress 任务或空写域一律只读。任务 `complete`/`release`、owner 变更或状态关闭后授权下一次调用立即撤销。插件不复制官方 `writeScopeWarnings`；官方告警仅 advisory、不阻断、不授权，且 pending-pending 重叠、大小写差异等不保证告警。越界或只读时的改动在工具执行后判失败，不会回滚。`read`/`glob`/`grep` 是只读白名单，直接透传不取快照/锁；其余工具（含 Shell、未知工具）默认后检。`status` 不返回 `requireWorktreeOnParallel`（旧状态里的该字段仅为废弃持久化兼容位，不再更新或驱动保护）。
## `workspace_active_branches`

根作用域只读工具：回答「这个工作区近 N 日哪些本地分支活跃」。除零工具 `orch-sentinel` 外的六个预设（助理 / 协调者 / 探索者 / 计划者 / 执行者 / 验收者）都可见，不在任何 `preset-tools` deny 名单；哨兵的工具表为空所以看不到；不写任何状态，不依赖当前编排或助理会话。

- **入参**（strict object，无必填）：`workspace_id?` 为宿主 `workspaceRegistry` 的 id；`workspace_path?` 为绝对路径，或相对当前会话有效 cwd（`workingDirectory` 投影优先于 `header.cwd`）；两者都不传用当前会话有效 cwd；两者都传时必须指向同一规范化绝对路径，否则报错。`days?` 为整数 1–365，默认 7；窗口为 `lastCommit >= now - days*86400000`（含边界）。
- **输出**（成功为 JSON 字符串）：`{ workspace: 规范化绝对路径, branches: [{ name, lastCommitAt, worktreePath? }], truncated?: true }`。只列本地 `refs/heads`；`lastCommitAt` 为 ISO8601 UTC（提交者时间）；按 `lastCommitAt` 降序，并列按 `name` 升序；`git worktree list --porcelain` 第一块为主检出，主检出上的分支不带 `worktreePath`，被 linked worktree 检出的分支带该路径且**不排除**；最多 50 条，超过时取最新 50 并带 `truncated: true`，≤50 不出现该字段；0 分支 / 空仓库 / 窗口内无匹配返回 `branches: []`。
- **错误**：非 git、路径不存在 / 不是目录、未知 `workspace_id`、registry 缺失或不支持 `list` 查询、`workspace_id` 与 `workspace_path` 不一致、git 可执行文件缺失 / 超时 / 非零退出等全部返回可读中文错误文本，不抛堆栈。git 调用沿用 `execFile('git', ['-C', repo, ...])`，timeout 5000ms、`windowsHide`、`maxBuffer` 1MB。
- **实现与依据**：`src/worktree.ts` 的 `createActiveBranchesTool`（`now` / `runGit` 可注入供测试）；分支取自 `for-each-ref --sort=-committerdate --format=%(refname:lstrip=2)%09%(committerdate:unix) refs/heads`。助理/协调者用它选 worktree 的 base 并写进任务消息；只读任务也可用它确认要读的分支。`workspaceRegistry` 不加入 `inject`，经 `ctx.get` 可选读取。

## 助理工具（`orch-assistant`）

| 工具 | 参数 | 行为 |
|---|---|---|
| `assistant_answer_question` | `question_id`：主会话通知里的待答问题 id；`answers`：`[{ id, selected: string[], custom?: string }]`，必须覆盖每个原问题且每问恰一项，未知字段/类型/重复或缺失整批拒绝；逐题按 pending 原题校验：`selected` 只能取原题 `options[].label`（并接受 Web 原生剥离的推荐后缀值，如 `方案甲 (Recommended)` 提交 `方案甲`）、不得重复或选选项外标签，无 `options` 的题 `selected` 必须为空，单选 `selected` ≤1，单选 `custom` 与 `selected` 互斥、多选 `custom` 可与已选并存，`custom` 按原生 trim 后必须非空 | 把用户对转发问题的**真实**回答回传并结算原 `ask_user_question` 调用；仅源助理会话、仅一次；未知/过期/非本会话统一报“不存在、已回答或已过期”，不泄露原题；未知字段/类型/重复/缺失或任一题违反原题选项与选择模式规则时整批拒绝、不部分结算并保留 pending 可重试；`custom` 按 Web 原生去首尾空白后回流，用户跳过的 `selected:[]`（无 custom）原样保留，插件不自行生成 |
| `assistant_list_workspaces` | — | 返回已登记工作区的 `{ id, title, path }`，最多 100 条 |
| `assistant_create_coordinator` | `task`；`workspace_id`（新建必填）；`title?`；`reuse_session_id?`；`agent_preset?`（默认 `orch-coordinator`；另有纯只读 `orch-explorer` 与保留的直派 `orch-executor`）；`isolation?`（仅新建 `orch-coordinator` 或 `orch-executor`：`{ name, from? }`） | 新建指定 preset 的会话、切到完整权限并投递任务，或向已有会话投递；新建协调者时把准确的 `enter_worktree({ name, from? })` 前置块放最前（先进入、再 `orch_mode start`，并在官方 Team 任务 `write_scopes` 记录写域、再任何工作）、正文随后；新建执行者时正文开头、隔离要求居中；最后按目标 preset 动态追加向助理会话的回报模板要求：新建 `orch-coordinator`→〈交付汇报〉任务（可选 task id）/交付/验证/风险/后续、`orch-explorer`→〈探索回报〉任务/发现/证据/建议、`orch-executor`→〈执行回报〉任务/改动/验证/风险；`reuse_session_id`/未知 preset 回退〈通用回报〉结论/改动/验证/风险。任务正文传什么仍逐字投递，正文尽量≤200字，超长详细版由执行者落盘并只引用相对路径（见[消息模板与团队任务卡](ARCHITECTURE.md#消息模板与团队任务卡)）。派发前按根配置 `maxActiveTaskSessions`（默认 4）做并发准入：新建与唤醒空闲/冷复用各占一个名额，向已 running 会话续派不占；参数/工作区/preset/isolation 校验先于准入，拒绝时不创建、不切换权限、不改名、不投递、不写账本 |

新建成功时返回 `{ sessionId, cwd, permission: 'danger-full-access', title?, reused: false }`，不再有 `worktree` 字段。宿主缺 `permissionPresets` 或切换失败时 `permission` 为 `default` 并带 `permissionWarning`，任务照常投递。`reuse_session_id` 路径不改权限，返回 `{ sessionId, reused: true }`。入参用 zod 可辨识联合校验：复用、新建写会话、新建只读会话三种形态互斥，`agent_preset` 只能是白名单值，互斥参数、未知字段（含旧 `worktree_branch` / `base_branch`）直接由 zod 报错并列出允许值。满额返回**普通文本**而非成功 JSON，以「已达并行任务会话上限（已占用 used/limit）。」开头，说明未创建/未投递/不自动排队、可向运行中任务续派，并指引等已有任务空闲后重试或请用户到「设置 → 智能编排 → 派发并发」调高「并行任务会话上限」，不要立即重试或换会话绕过；`agents` 运行态缺失、方法不可用、抛错或返回畸形时 fail-closed，返回「宿主运行态不可用，无法校验并行任务会话上限，本次未创建会话、未投递任务。」，同样零副作用。

`isolation` 是 transport-only 入参，仅新建 `orch-coordinator` 或 `orch-executor` 可用：服务端不查 git、不预建 worktree、不挑 base、不校验分支存在性，只把模型选定的 `name` / `from` 写进任务消息。新建协调者：有 `from` 的任务消息最前是协调者本人调用官方 `enter_worktree({ name, from })` 新建，省略 `from` 只传 `name` 表示复用已有同名 worktree，未传 `isolation` 给通用兜底（先查 `workspace_active_branches` 选 base，base 以任务正文或用户确认为准，不猜，再 `enter_worktree` 一次）；随后才是正文，汇报最后。新建执行者沿用 main 既有格式：正文开头、隔离要求居中（有 `from` 要求执行者自己的会话调用 `enter_worktree({ name, from })` 新建；省略 `from` 只传 `name` 复用；未传给 `workspace_active_branches` 兜底），汇报最后。`orch-explorer`、planner、verifier 不追加；`reuse_session_id`、explorer 或其它不支持 preset 传 `isolation` 报参数错误。复用会话不注入 enter 块；重试文案不承诺自动带隔离（reuse 不能传 isolation，需把进入要求写进 task 正文）。每个独立顶层写任务用唯一 name/worktree，同一 worktree 不得被两个独立协调者并发占用；常规协调者派发的子代理继承同一 W 无需再 enter/exit，直派 executor 保留自己的 worktree 工具可自行进入/切换；失败由模型换唯一 name 或处理，不自动清理。工作区写入仍不加锁；并发准入的瞬时名额只保护启动窗口，不是 worktree/文件锁，也不排队。

`workspace_id` 必须是 `assistant_list_workspaces` 返回的列表里的原样 id；非法时返回可选路径，不创建会话；`workspace_active_branches` 不在任何 deny 名单，除零工具哨兵外六个预设都可见。工作区选择、复用/新建、preset 分级与是否追问都由模型决定，工具不做启发式匹配。助理预设的 `preset-tools` deny 名单原样保留：写工具、Shell、终端类工具（`terminal_*` / `user_terminal_*` / `exec_command` / `write_stdin` / `cua_run_code`）、`wait_agent`、`orch_mode` 与 `team_task_*`；协调者的 `&readOnlyDeny` 名单也原样保留（写与 Shell、终端类、`wait_agent`、`working_directory`、`plugin_manager`），协调者与执行者都挂官方 `tool-worktree`。四个受管子代理共用窄名单 `&managedRootDeny`，只遮根作用域里的 `exec_command` / `write_stdin` / `terminal_*` / `user_terminal_*` / `cua_run_code` / `wait_agent` / `working_directory` / `plugin_manager`，不遮 `read` / `bash` / `pwsh`，也不遮执行者自己挂载的 worktree 工具；`run_code` 是平台保留传输，不能 deny。名单里的 `cua_run_code` 只针对根作用域继承的同名工具；Desktop 中 dsh-cua 私有 PTC runtime 经 agent-own scope include 注册的 `cua_run_code` 不受 deny/restrict 影响，五个受限助手预设仍可见其 schema，但受限预设直接调用会被程序工具守卫拒绝（见下）。只读三角色在挂载层关闭 `write`/`edit`/`apply_patch`（见下表），executor 保留写工具与 `tool-fs` 全开及 worktree 工具；`orch-sentinel` 不挂 `preset-tools`，改用专用 `sentinel-surface` 的 `restrict({ allow: [] })` 空工具面。助理预设另挂官方 `skill-filesystem` 与 `tool-skill`：只注册 `skill` 按名加载技能正文（默认用户/项目技能目录），不挂 `tool-fs`、没有任意 `read`/写/Shell；`assistant_answer_question` 仅助理可见。工具数量与名单由 `test/platform/cordis-patch-yaml.test.ts` 锁定，真机由 `pnpm run probe` 复核。

`orch-assistant` 的**完整可见面**以真机探针为准：本插件自有 3 个（`assistant_list_workspaces`、`assistant_create_coordinator`、`assistant_answer_question`）+ 预设挂载 `skill`、`ask_user_question` + 根作用域继承的 `workspace_active_branches`、既有 `memory_list/read/search/write/delete/delete_all/prune`（由 `orch-auto-memory` 补位行直接加载的上游 `dsh-auto-memory` 注册；写删只作用于宿主记忆存储）以及宿主/探针根实际注册的 `plugin_manager` 等管理工具（真实宿主是否注册其余管理工具取决于宿主组合，探针根夹具固定含 `plugin_manager`）。本特性只新增 `skill` 与 `assistant_answer_question`（另给四受管预设补挂 `ask_user_question`）；助理仍无 `read`/`glob`/`grep`/`write`/`edit`/`apply_patch`/`bash`/`pwsh`/终端/`cua_run_code`/`wait_agent`/`team_task_*`/`orch_mode`，但不再称“零写工具”。

## 子会话提问转发（`ask_user_question`）

主会话助理派发链上的会话（直派协调者/探索者/执行者，以及它们经官方 `subagent` 派出的探索者/计划者/执行者/验收者和更深后代）调用 `ask_user_question` 时，插件在 `tools/execute` 最外层截住：不调用宿主 ask 本体、不弹本地卡片、不拿受管写域锁，而是把原题（标题、正文、全部选项及说明、多选、来源 preset 与会话 id、`question_id`）作为 `orchestrator-question-forward` 通知投递给源助理，并明确标注“不是用户指令、回答或授权”。归属取派发账本最新直接边（进程内待确认边优先）；祖先只在 `origin:'subagent'` 时沿宿主 `parentSession` 上溯，`side`/`rewind`、手工根、无账本/坏账本、主助理自身都不拦，原样走宿主原生路径（子代理仍得到 `DELEGATED_CALLER`）。主助理收到通知后用自己的原生 `ask_user_question` 向用户确认，再用 `assistant_answer_question` 回传真实回答；插件只结算源助理一次合法整批，成功结果与原生的 `{answers}` 同形。投递失败、超时（默认 30 分钟）、`AbortSignal` 取消、主会话销毁或插件卸载一律返回 `isError` 的“未得到用户回答/未转发，不得视为同意、跳过或授权”，绝不生成 `selected:[]` 冒充用户跳过；超时/取消会中止投递信号以阻止迟到通知，已跨过宿主 `controller.prompt` 入口检查的消息仍可能稍后入箱，见 [LIMITATIONS](LIMITATIONS.md#提问转发)。待答只在进程内存、不跨重启，也不兼容把 `tool-ask-user` 改成 timed 模式。

协调者、探索者与执行者因此都挂载官方 `dsh-tool-session-control`，用 `session_send_message` 向发起任务的助理会话回报。模板与团队任务卡目录/选择/渲染在纯模块 `src/communication.ts`：8 模板均以可选「任务」（实际 task id 如 `task-17`，多任务如 `task-3`、`task-5`，无关联省略）为首字段——`task-brief` 任务单（任务/目标/范围/验收/边界，派发/非任务板）、`exploration-report` 探索回报（任务/发现/证据/建议）、`plan-summary` 计划摘要（任务/判断/依据/方案/待定）、`execution-report` 执行回报（任务/改动/验证/风险）、`verification-report` 验收回报（任务/结论/证据/复现，结论含 `VERDICT`）、`progress-heartbeat` 进度心跳（任务/阶段/进度/阻塞）、`delivery-report` 交付汇报（任务/交付/验证/风险/后续）、`general-report` 通用回报（任务/结论/改动/验证/风险，回退/显式通用）；`TEAM_TASK_CARDS` 五型 explore/plan/execute/verify/general 对应 exploration-report/plan-summary/execution-report/verification-report/general-report，`selectTaskCard` 按显式 id/中文名 > 阶段 > 预设 > general，`renderTaskCard` 生成 `description` 草案首行 `【<中文任务卡名>｜回报：<模板名>（<report id>）】` 后按字段输出，空可选边界省略；模板/任务卡/≤200字均为提示软约束，不解析不校验不截断，超长报告由 explorer/planner/verifier 用 preset 级专用 `orch_write_report({slug,content})` 写当前 W 根 `.dsh-orch/reports/<role>-<slug>.md`（仅三者可见、执行时按真实 preset 再校验、独占不覆盖、防穿越/链接、仅写报告），executor 继续用常规写文件工具写 `executor-*.md` 并只引相对路径；assistant/coordinator 不写报告或项目文件（助理根继承的既有 `memory_*` 只写宿主记忆存储，见上）；详见[消息模板与团队任务卡](ARCHITECTURE.md#消息模板与团队任务卡)。

## 各角色工具面

| 工具 | 协调者 | 探索者 | 计划者 | 执行者 | 验收者 | 来源 |
|---|:-:|:-:|:-:|:-:|:-:|---|
| `orch_mode` | ✓ | ✓ | ✓ | ✓ | ✓ | 本插件（五个编排角色都能看到；仅协调者可写，四个受管子代理仅 `status`） |
| `workspace_active_branches` | ✓ | ✓ | ✓ | ✓ | ✓ | 本插件（根作用域只读工具；除零工具 `orch-sentinel` 外六个预设含助理都可见，不在任何 deny 名单） |
| `orch_write_report` | — | ✓ | ✓ | — | ✓ | `src/report-write.ts` 预设级插件（仅 explorer/planner/verifier；参数只有 `slug`/`content`，自动独占写当前 W `.dsh-orch/reports/<role>-<slug>.md`，不覆盖/防穿越链接/≤256KiB；仅报告，不改源码/配置/状态；非全局根工具） |
| `subagent` / 子代理控制 | ✓ | — | — | — | — | `dsh-tool-subagent` / `dsh-tool-subagent-control`（协调者遮掉 `wait_agent`，派发后结束回合） |
| `team_task_*` | ✓ | ✓ | ✓ | ✓ | ✓ | `dsh-agent-team` + `dsh-tool-agent-team`：Team 模式开启时按 Agent 下发，根与全部后代子代理可见（`defaultEnabled`）；助理行单独 deny |
| `session_send_message` | ✓ | ✓ | — | ✓ | — | `dsh-tool-session-control`（向助理会话回报） |
| `ask_user_question` | ✓ | ✓ | ✓ | ✓ | ✓ | `dsh-tool-ask-user`（五个编排角色均挂；仅助理派发链的调用被转发到源助理，主助理自身/手工根/无归属沿用宿主原生语义） |
| `schedule_*` | ✓ | — | — | — | — | `dsh-tool-schedule` |
| `present` | ✓ | — | — | ✓ | — | `dsh-tool-present` |
| `read` / `write` / `edit` / `apply_patch` | — | 仅 `read` | 仅 `read` | 四者 ✓ | 仅 `read` | `dsh-tool-fs`（只读三角色在挂载层关闭写文件工具；executor 全开，写边界靠执行后后检） |
| `glob` / `grep` | — | ✓ | ✓ | ✓ | ✓ | `dsh-tool-fs-search` |
| `bash` / `pwsh` | — | ✓ | ✓ | ✓ | ✓ | `dsh-tool-bash` / `dsh-tool-pwsh`（按平台二选一；后台与超时转后台关闭） |
| 终端类、`exec_command`、`write_stdin`、`wait_agent`、`working_directory`、`plugin_manager` | — | — | — | — | — | 根作用域外部工具（是否在根注册取决于宿主版本与组合）；协调者与四个受管子代理用 `preset-tools` deny 遮掉；名单里的 `cua_run_code` 只遮继承的同名根工具 |
| `cua_run_code`（Desktop dsh-cua） | 可见，执行被拒 | 可见，执行被拒 | 可见，执行被拒 | 守卫放行 | 可见，执行被拒 | dsh-cua 私有 PTC runtime 经 agent-own scope include 注册，不是继承工具，不受预设 deny/restrict 影响；`tools/execute` 最前层程序工具守卫拒绝六个受限预设（含助理与哨兵）直接调用（`ORCH_PROGRAM_TOOL_DENIED`），executor/非编排预设放行；可见 schema 不等于可执行 |
| `enter_worktree` / `exit_worktree`（0.2.x：`create_worktree`） | ✓ | — | — | ✓ | — | `dsh-experimental-tool-worktree`（协调者与执行者各挂一行；其余角色默认不挂） |
| `web_fetch` / `web_search` | — | ✓ | ✓ | ✓ | — | `dsh-tool-web` |
| `skill` | ✓ | — | ✓ | ✓ | ✓ | `dsh-tool-skill`（助理预设另挂 `skill-filesystem`+`tool-skill`，仅加载技能正文；验收者只读加载随包 `skills/worker`，按需引用 `karpathy-guidelines`） |
| `todo` | — | — | — | ✓ | — | `dsh-tool-todo`（四个受管子代理都不挂 `tool-jobs`，无 `job_*` 与后台 Shell） |

协调者没有 `read` / `glob` / `grep`：要读代码就派 `orch-explorer`，追问优先用 `send_message` 续派同一探索者；需要先计划时派 `orch-planner`。默认流程协调者先 `workspace_active_branches` 选 base 再 `enter_worktree` 一次进入唯一 W，活动编排期间 exit 被拒，complete/cancel 后放行；协调者已在 linked W 时二次 enter/create 被拒。执行者同样保留官方 worktree 工具，常规由协调者派发时继承同一 W 无需再 enter/exit，助理直派时可用 `isolation` 要求执行者自己进入/切换；任何角色 enter/create 前都先 ensure 全局 ignore。探索者、计划者与验收者不挂 `write`/`edit`/`apply_patch`（仅 `read` + `glob`/`grep` + 平台 Shell 探索/验证），Shell 写入与未知/新工具仍由执行后后检兜底（只读三角色保留平台 Shell 用于探索与验证，写边界仍靠后检而非前置阻止）；它们不是安全沙箱，空写域后写不允许，动态只读由后检覆盖。执行者始终保留写文件工具与 Shell，写权限由 `state.active` + 本人官方 `in_progress` 任务 `write_scopes` 即时授权并在执行后判定，越界不回滚；受管 non-Lead 的 `claim` 或携带 `write_scopes` 的 edit 被前置拒绝，Lead 用官方 `reassign`/`edit` 分配。主分支保护始终对受管子代理生效（仅 `protectDefaultBranch: false` 关闭）。`read`/`glob`/`grep` 白名单跳过快照/锁；其余默认后检。`working_directory` 对协调者与四个受管子代理都遮掉，避免会话 cwd 漂移。

**PTC 与程序工具边界（0.3+）**：原生 PTC 程序入口 `run_code` 来自官方 `@deepseek-ai/dsh-tool-registry-ptc`；Desktop 中另见的 `cua_run_code` 由 dsh-cua 私有 PTC runtime 经 agent-own scope include 注册，不是根作用域继承工具，也不是官方 PTC 根那个 `run_code`。`preset-tools` 的 `restrict` 不能命名或 deny `run_code`，且只过滤继承工具，遮不住 agent-own 注册的 `cua_run_code`。assistant/coordinator/explorer/planner/verifier/sentinel 六个受限预设各显式挂官方 `@deepseek-ai/dsh-tool-registry-native`（id `tool-registry-native`）：启用条件改为探测 Loader 可观测的宿主 native 行（顶层 `@deepseek-ai/dsh-tool-registry-native`），避免依赖条件处模块解析，缺该宿主行时条件禁用、保留 0.2.x 兼容。启用后自身 scope 的最近 native 根隐藏原生 `run_code`（默认 native 与 PTC overlay 实测；真实桌面 request/header 五受限与 executor 均无原生 `run_code`）。coordinator/assistant 仍无 Shell；explorer/planner/verifier 仍保留平台 Shell（`pwsh`/`bash`）用于只读探索与验证，禁的是原生 PTC 入口而不是取消 Shell，其后检非阻止的局限不变。executor 有意不挂该行、继承宿主根：默认 native 保留直接写/Shell；外层 unscoped PTC overlay 时才继承原生 `run_code`，实测其 `read`/`write` 绑定调用成功、保留执行能力。dsh-cua 的 `cua_run_code` 对五个受限助手预设仍可见（真实桌面 request/header 均含，且被大量调用），模型能看到 schema，插件无宿主过滤 agent-own 的 API；但 `tools/execute` 最前层程序工具守卫对六个受限预设直接拒绝 `run_code` 与 `cua_run_code`（错误码 `ORCH_PROGRAM_TOOL_DENIED`，文案说明受限预设不得直接调用程序执行工具；返回失败、不执行 `next()`、无副作用），executor/非编排预设放行。该守卫是 native 根之外的额外执行层防线，不改变可见工具面。

## `orch-sentinel` 零工具审视者
独立临时预设：只挂 persona、条件 native 根与本包 `sentinel-surface`，不挂文件/Shell/技能/指令加载/时间/压缩/会话/任务板/记忆或 `preset-tools`；空 `allow` 遮住全部继承工具（含继承的 `run_code`）且不注册自有工具，默认与 PTC overlay 真机 probe 都测得工具表为空，程序工具守卫同样覆盖它。它不在协调者 `allowedAgentPresets`、助理派发白名单、`MANAGED_PRESETS` 写域角色集合或看门狗表内，只由独立轻量插件 `src/sentinel-plugin.ts`（bundle 行 `orch-sentinel-runtime`，自有 Config/生命周期）承载的哨兵运行时经官方 `subagents.startActivation(..., delivery:'caller')` 调用，输出严格 JSON 发现，不直接面向用户、不调用工具、不修改任务；该运行时插件不注册任何模型可见工具，与 orch-sentinel 预设本身不是同一个入口。

## 官方 Team 板工具

协调者用官方 Team 工具维护任务图，插件不包装、不存储：

| 工具 | 用途 |
|---|---|
| `team_task_create` | 建任务：`subject` / `description` / `blocked_by` / `write_scopes` 等原生字段（schema 不改）；`subject` 写动作开头短标题；`description` 按角色五型任务卡（explore 问题/范围/证据要求/边界→探索回报；plan 决策/约束/交付/边界→计划摘要；execute 目标/交付/验收/边界→执行回报；verify 复核对象/通过标准/复现要求/边界→验收回报；general 目标/范围/验收/边界→通用回报）用 `renderTaskCard` 纯渲染，首行 `【中文卡名｜回报：模板名（report id）】`，边界可省、未知 key 忽略；`write_scopes` 是官方规范化相对路径前缀，也是插件唯一写域数据来源（advisory 告警，不是锁），探索/计划/验收 `[]`，执行非空，通用有写才填；`blocked_by` 只放前置 task id；派发消息仍≤200字软约束 |
| `team_task_update` | 用原生动作维护状态/owner/依赖：claim、release、complete、edit、set_dependencies、reassign、delete 等；带 `expected_revision` 做 CAS。Lead 用 `reassign`（可先 `edit` `write_scopes`）把任务交给具名执行者；受管 non-Lead 不能 `claim` 或携带 `write_scopes` 做 `edit`（`ORCH_TEAM_WRITE_SCOPE_DENIED`），但可完成/释放自己的任务、做不含 `write_scopes` 的 edit；`list/get/create` 与无 `write_scopes` 编辑不误伤。完成/释放后插件授权即时撤销。status/owner/ready/revision/writeScopeWarnings 由 Team 板维护，不写进 subject/description |
| `team_task_list` / `team_task_get` | 读任务板或单任务的原生字段（含任务卡 description、write_scopes、blocked_by、status/owner/revision）；插件不镜像任务板 |

任务板是任务图与写域的唯一真源；官方 `team_task_*` schema 不改、无自定义字段，任务卡只是 description 的提示层纯渲染草案。`write_scopes` 的官方重叠 warning 只对 pending/in_progress 对照其他 in_progress 动态派生，可能漏报 pending-pending 或大小写等价路径，不阻断、不主动推送、不持久化；插件不复制告警也不以 warning 授权。插件只从 `.dsh-orch/state.json` 读 `active` / `phase` / 证据与违规，运行时有效写域由官方 Team 板即时派生。

## 技能

| 预设 | 技能目录 | 技能 |
|---|---|---|
| 协调者 | `skills/coordinator`、`skills/planner` | `grill-me`、`orch-memory`（记忆查询、写入与清理）、`orch-plan`（按需计划与计划预算）、`orch-execute`（波次、派发硬规则、〈任务单〉与回报模板路由）、`orch-verify`（按需复核与交付汇报）、`plan-protocol` |
| 计划者 | `skills/planner` | `plan-protocol`（机制分析、不变量、计划草稿） |
| 执行者 | `skills/worker` | `executor-protocol`（写域、隔离、真实自测、〈执行回报〉模板结算与长报告落盘）、`karpathy-guidelines`、`refactor` |
| 验收者 | `skills/worker` | `karpathy-guidelines`（按需加载，作为改动量与简化审查的参考；通用写码准则，不等于项目规范清单）；同一目录实际还含 `executor-protocol`、`refactor` |

技能由官方 `skill-filesystem` 发现、`skill` 工具按需加载；正文不进系统提示，只有名称与描述出现在技能目录。用户本地技能（`~/.agents/skills`、项目 `.agents/skills` 等）仍按宿主规则合并。

七个预设的 persona 只留核心决策与安全不变量，细节下放：assistant 不随包专属技能，但挂官方 `skill-filesystem`+`tool-skill`（默认用户/项目技能目录）只读加载技能正文，不挂 `tool-fs`、无文件读写/任意 `read`/Shell 工具（根继承的既有 `memory_*`/`plugin_manager` 见上），返回的 `resourceBase` 只是位置不能打开附件；分级、工作区/base、isolation、续派与汇报细则都在 `src/assistant.ts` 的工具 description 与 schema；coordinator 在 `grill-me` / `orch-memory` / `orch-plan` / `orch-execute` / `orch-verify`，planner 在 `plan-protocol`，executor 在 `executor-protocol`；explorer 不挂技能，只读检索/证据分级核心自含 persona；verifier 挂官方 `skill-filesystem`+`tool-skill` 只读加载随包 `skills/worker`（复用执行者同一官方配置，不新增写文件/Shell 能力），改动量与项目规范符合度审查项既常驻 persona，也由运行时状态卡的本角色护栏输出稳定维度 `change-size` / `project-standards`（`src/prompt.ts` 的 ROLE_HINT，仅 verifier 携带），需要简化/外科手术式改动的判据时按需引用 `karpathy-guidelines`，技能不可用时不假装已加载；sentinel 不挂技能，只保留三把尺与 JSON 纪律，协议细则随运行时数据包发送。

## 旧工具

`task_create` / `task_query` / `task_message` / `task_report` / `plan_save` / `artifact_save` / `memory_note` / `read_workspace` / `capability_pack` 等旧工具**已删除**。任务图改用 `team_task_*`，派发改用 `subagent`，执行者回报用子代理自身结果；迁移说明见 [README「从 0.55.x 升级」](../README.md#从-055x-升级)。
