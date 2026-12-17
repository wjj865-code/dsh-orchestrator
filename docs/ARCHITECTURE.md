# 架构与关键机制

面向维护者。用户使用看 [README](../README.md)；工具面看 [TOOLS](TOOLS.md)；边界看 [LIMITATIONS](LIMITATIONS.md)；开发取舍看 [开发标准](DEVELOPMENT-STANDARDS.md)；官方机制与 Hook 契约看 [DSH-BUILTINS](DSH-BUILTINS.md)。

## 设计取舍
v1 只保留「官方插件做不了的编排正确性」这一层：

| 能力 | 归属 |
|---|---|
| 子代理生命周期、会话、模型选择 | 官方 `dsh-tool-subagent` / `dsh-tool-subagent-control` |
| 任务图、依赖、写域声明 | 官方 `dsh-agent-team` + `team_task_*` |
| worktree 创建与回收 | 官方 `dsh-experimental-worktree` / `dsh-experimental-tool-worktree` |
| 技能发现与加载 | 官方 `dsh-skill-filesystem` / `dsh-tool-skill` |
| 写任务门禁（官方 `tools/pre-execute`）、主分支保护、证据门禁、状态卡 | 本插件 `src/**` |
| 任务台账、队列、面板、能力包、跨项目记忆 | **已删除**，不再提供 |

判断标准：官方能力能覆盖的，一律不自己实现；本插件只加「执行期判定」与「每回合不丢的约束」。插件功能优先通过官方内置插件暴露的 hook/事件实现（如 tools 的 guard/pre-execute、subagent/*、systemPrompt.context 等），避免直接依赖内置插件 API：hook 的变动概率比 API 更低、界面更稳定。

## 整体流程
从用户提需求到交付的完整链路（每条官方机制的契约见 [DSH-BUILTINS](DSH-BUILTINS.md)）：

1. **主会话助理**（`orch-assistant`）：用户消息进入后，助理按 persona 判级，调 `assistant_list_workspaces` 选工作区，再调 `assistant_create_coordinator`（`src/assistant.ts`）。默认新建 `orch-coordinator` 会话；仅纯只读查证可直派 `orch-explorer`，写任务默认交协调者进入 worktree、`start` 开启编排后把官方 Team 任务 `write_scopes` 与负责人落实到执行者（可自行创建/claim 或由协调者 reassign）；保留 main 既有直派 `orch-executor` 入口（执行者自带 worktree 工具，可配 isolation 自行进入）；延续任务用 `reuse_session_id`。
2. **建会话与投递**：`ctx.sessionController.create({ workspaceId, agentPreset })` 建会话，`permissionPresets.setPreset(danger-full-access)` 切完整权限（失败只告警），`prompt(...)` 投递首条任务；任务尾部按目标 preset 动态附向助理汇报的模板要求（新建 coordinator→交付汇报、explorer→探索回报、executor→执行回报，reuse/未知→通用回报）：用 `session_send_message` 按模板短字段回报，正文尽量≤200字，超长详细版由执行者落盘并只引用相对路径（见[消息模板与团队任务卡](#消息模板与团队任务卡)）。助理不拆任务、不写文件。
3. **协调者先行隔离（worktree-first）**：服务端不检测写冲突、不排队、不预建 worktree。`isolation?: { name, from? }` 可用于新建 `orch-coordinator` 或 `orch-executor`，transport-only 只写进任务消息：协调者收到最前的进入块（有 `from` 给准确 `enter_worktree({ name, from })` 新建，省略 `from` 只传 `name` 复用，未传给通用兜底），正文随后、汇报最后；执行者沿用既有格式（正文开头、隔离要求居中：有 `from` 要求执行者自己进入新建，省略 `from` 只传 `name` 复用，未传给 `workspace_active_branches` 兜底），汇报最后。explorer、reuse 或其它 preset 传 `isolation` 报参数错误；explorer 不追加进入块，reuse 不注入 enter。base 由模型用 `workspace_active_branches` 选（多候选先问用户，不猜）。
4. **协调者**（`orch-coordinator`）：默认流程先用 `workspace_active_branches` 选 base、`enter_worktree` 进入唯一 linked worktree W（已在 W 时二次 enter/create 被导航守卫拒；活动编排期间 exit 被拒），再 `orch_mode({ action: "start" })` 开启编排；`start` 要求官方 Agent Teams 可用且本 Team 无遗留 `in_progress` 任务，否则拒绝且不激活。随后 `team_task_create` 建任务图并把相对 W 根的 `write_scopes` 写在官方任务上，执行者可自行 `team_task_create` + `claim`，或由 Lead 通过 `team_task_update` 的 `reassign` 分配给具名执行者（或先 `edit` 再 `reassign`），按角色用 `subagent` 派发（`allowedAgentPresets`：explorer / planner / executor / verifier），同角色同上下文用 `send_message` 续派。插件不再提供自授权拒绝薄层：官方 Team 权限自行约束 claim/edit；写任务门禁只检查执行者是否持有本人 `in_progress` 且 `write_scopes` 非空的任务，任务 `complete`/`release`/`delete` 或改派后下一次写调用立即被拒。`orch_mode` 写动作只能在 linked worktree 根执行；协调者无文件与 Shell 工具，挂官方 worktree 导航工具。
5. **子代理执行**：四个受管子代理都保留 `read`、`glob`/`grep` 与平台 Shell（后台与 promote 关闭、不挂 `tool-jobs`，根作用域外部工具由窄 deny 遮掉）；只读三角色（explorer/planner/verifier）在挂载层关闭 `write`/`edit`/`apply_patch`，executor 保留全套写文件工具与官方 worktree 工具。常规协调者派发的子代理继承 W、无需再 enter/exit；executor 仍保留工具，直派任务可自行进入/切换（任何角色 enter/create 前都先 ensure 全局 ignore；协调者侧二次 enter 与活动期间 exit 仍受限）。有写能力的 `orch-executor` 在写文件、Shell、程序执行与未知工具前先过官方 `tools/pre-execute` 写任务门禁：调用者 preset 优先 `agentPresets.presetForSession(session)`（回退 header），合格谓词只看官方 `agentTeam` 投影（`subagents.rootOf(caller)` → `sessionProjections.getProjections(root.session, ['agentTeam'])`）中本人 `in_progress` 且 `write_scopes` 非空；无合格任务直接拒绝且工具体不执行，只读工具、全部 `team_task_*`、`orch_mode`、worktree 与协作等非写控制工具放行。受管角色每次非白名单根调用由 `src/guards.ts` 取前后 Git 快照（`read`/`glob`/`grep` 白名单直接透传），只用于发现受保护分支改动、作废旧证据与记录受保护分支违规，不再按写入路径判越界或只读。五个受限助手预设（assistant/coordinator/explorer/planner/verifier）及零工具哨兵在 0.3+ 各显式挂一条官方 `@deepseek-ai/dsh-tool-registry-native` 根行，通过自身 scope 的最近 native 根隐藏原生 PTC `run_code`；启用条件改为探测 Loader 可观测的宿主 native 行，避免依赖条件处模块解析，缺该宿主行时保留 0.2.x 降级。executor 有意不挂该行、继承宿主根以保留脚本执行能力（默认 native 宿主下 request/header 也无原生 `run_code`，外层 PTC overlay 才继承可见）。只读三角色仍保留平台 Shell（`pwsh`/`bash`）用于只读探索与验证，禁的是 PTC/程序执行入口而非 Shell；它们不纳入写任务门禁，Shell 写入不再被插件拦截（只靠静态工具面、persona/技能与写后证据失效），是明确的残余风险。主分支保护始终对受管子代理生效（仅 `protectDefaultBranch: false` 关闭）。子代理结果按角色默认模板（探索回报/计划摘要/执行回报/验收回报）自动回投协调者。
6. **证据与状态**：同一次后检把真实 Git 净变化记为 `lastWriteAt` 并作废旧证据；执行者/验收者的成功前台验证（`exitCode: 0`、未超时、未中止）且本次调用无净变化时追加新证据；受保护分支违规记入 `state.violations` 与 `.dsh-orch/violations.jsonl`。`systemPrompt.context` 提供编排状态卡（`src/prompt.ts`）：宿主每步重新求值并重算整份 runtime context，只在首次非空或整份快照变化时追加一条 runtime-context 用户消息；状态卡另按预设默认模板显示当前回报模板（名称与有序字段），不读 `state.phase` 选模板；`subagent/start` / `subagent/end` 驱动汇报超时看门狗（`src/watchdog.ts`）。
7. **回报与交付**：协调者验收后 `orch_mode({ action: "complete" })` 过证据门禁，用 `session_send_message` 按〈交付汇报〉交付/验证/风险/后续向助理回报；助理也用交付汇报向用户总结。任何角色的完成回报都靠这条消息，宿主没有完成监听（[LIMITATIONS](LIMITATIONS.md)）。

## 消息模板与团队任务卡
编排插件内部使用纯模块 `src/communication.ts` 的 8 种消息模板与 5 型团队任务卡（纯目录/选择/渲染器，无依赖/IO、不解析不校验不截断、不是新协议或服务）：`session_send_message`、`send_message`、followup/settle 的投递/重试/权限不变，生产只按已知 preset 或工具动态提示，**不解析任务正文、不读 state.phase 选模板**；任务卡与显式模板均为提示层约定，模型按提示填写原生 `team_task_*`，不强制、不保证遵守。

- **8 种消息模板（首字段均为可选「任务」：填实际 task id 如 `task-17`，多任务可写 `task-3`、`task-5`，无任务板关联整项省略）**：`task-brief` 任务单（任务/目标/范围/验收/边界，派发消息与非任务板下发）；`exploration-report` 探索回报（任务/发现/证据/建议，explorer，建议可省）；`plan-summary` 计划摘要（任务/判断/依据/方案/待定，planner，待定可省，完整草稿交付物例外）；`execution-report` 执行回报（任务/改动/验证/风险，executor，风险可省）；`verification-report` 验收回报（任务/结论/证据/复现，verifier，结论含 `VERDICT: PASS / FAIL / ENV-BLOCKED`，证据含 file:line/阻塞/未覆盖，完整报告例外）；`progress-heartbeat` 进度心跳（任务/阶段/进度/阻塞，协调者按需，阻塞可省）；`delivery-report` 交付汇报（任务/交付/验证/风险/后续，协调者→助理/用户最终总结，风险/后续可省）；`general-report` 通用回报（任务/结论/改动/验证/风险，默认回退/显式通用，改动/风险可省）。空的可选项整项省略。
- **5 型团队任务卡（仅生成原生 `description` 的纯渲染草案；官方 `team_task_*` schema 不改、宿主无自定义字段）**：`explore` 探索任务→探索回报（问题/范围/证据要求/边界，`writeScopes: none`）；`plan` 计划任务→计划摘要（决策/约束/交付/边界，`none`）；`execute` 执行任务→执行回报（目标/交付/验收/边界，`scoped`）；`verify` 验收任务→验收回报（复核对象/通过标准/复现要求/边界，`none`）；`general` 通用任务→通用回报（目标/范围/验收/边界，`optional`）。边界可省、未知 key 忽略、不校验不截断；`description` 首行 `【<中文任务卡名>｜回报：<回报模板中文名>（<report id>）】`，随后按 fields 顺序输出 `字段：值`；任务卡首行声明默认回报模板，任务显式指定其他模板仍优先。
- **原生字段与状态分工**：`id` 由 Team 板生成，回报首字段「任务」填实际 task id 关联；`description` 用对应任务卡纯渲染（可保留必要验收/边界细节但精炼）；`subject` 写动作开头短标题，不写状态/owner/回报正文；`write_scopes` 是官方机器可读的相对路径 advisory 声明——探索/计划/验收建议 `[]`，执行非空，通用有写才填。它只是 advisory 非锁，官方 `writeScopeWarnings` 仅比较 pending/in_progress 与其他 in_progress 的重叠，不阻断、不是授权、不主动推送、不持久化，也不做大小写归一；插件不复制 warnings，只把“存在本人 `in_progress` 且至少一个非空写域项的任务”作为写任务门禁谓词，不按路径校验。`blocked_by` 只放原生前置 task id，不重复进 description；`status`/`owner`/`ready`/`revision`/`writeScopeWarnings` 由 Team 板维护，不写进 subject/description，用 claim/release/complete/edit/set_dependencies/reassign/delete 等动作与 `expected_revision` CAS 更新。
- **选择优先级**：消息模板：有效显式 id/中文名 > 阶段（task→任务单、progress→进度心跳、plan→计划摘要、explore→探索回报、execute→执行回报、verify→验收回报、delivery→交付汇报）> 预设默认（assistant/coordinator→交付汇报、explorer→探索回报、planner→计划摘要、executor→执行回报、verifier→验收回报）> `general-report`。任务卡：有效显式 id/中文名（探索任务/计划任务/执行任务/验收任务/通用任务）> 阶段（explore/plan/execute/verify）> 预设默认（explorer/planner/executor/verifier→explore/plan/execute/verify；coordinator/assistant/未知/reuse→general）> `general`。无效值/原型键安全忽略回退，不抛错。`assistant_create_coordinator` 只为可新建的 coordinator/explorer/executor 动态生成尾部单条 `session_send_message` 要求，reuse/未知回退通用回报；planner/verifier 不生成尾部指令，靠目录默认/persona/技能/状态卡；任务卡由 `renderTaskCard`/`selectTaskCard` 供提示、测试与文档使用。
- **软约束与落盘只读边界**：正文尽量≤200字、任务卡/模板选择与落盘路径均为提示软约束，不设硬上限、不校验、不截断、不拒绝，证据需要可略超，不为字数删证据；旧四字段仅 `general-report`/通用任务默认回退。explorer/planner/verifier 的源码/配置/状态仍只读、挂载层仍禁 write/edit/apply_patch；超长回报/计划草稿/验收报告用 preset 级专用工具 `orch_write_report({slug,content})` 独占写当前 W 的 `.dsh-orch/reports/<role>-<slug>.md`（仅三者工具面可见且执行时按真实 preset 再校验；slug 1–64 位小写 kebab、不含角色/保留前缀与 .md，UTF-8 非空≤256KiB、无 NUL，逐级 lstat+realpath 防穿越/symlink/junction，返回相对 path/bytes/sha256，同名不覆盖）；executor 继续用常规写文件工具写 `executor-*.md`；assistant/coordinator/sentinel 无写工具，只引用已有报告或让 executor 写。报告仅 md、在 gitignore 的 `.dsh-orch` 内不进 commit/tag/tarball；受管快照豁免 `.dsh-orch`，报告写入不使证据 stale、不刷新 lastWriteAt、不记违规、不写 state/evidence/violations，也不产生写任务门禁资格（executor 写报告仍须合格任务；只读三角色不走门禁）。planner 完整计划草稿与 verifier 完整独立验收报告仍是交付物例外，可超 200 字但仍先给对应短摘要；不为字数删证据。
## Bundle 拓扑
`cordis.patch.yml` 用一个 `cordis:group`（`dsh-orchestrator-bundle`）收口全部内容：

```text
dsh-orchestrator-bundle (cordis:group)
├─ orchestrator              package root，即 src/index.ts（内核入口：写任务门禁/受保护分支与证据后检/状态卡/看门狗/派发并发）
├─ orch-sentinel-runtime     独立轻量哨兵插件：src/sentinel-plugin.ts（自有 14 键 Config 与运行时生命周期）
├─ orch-worktree-service     官方 worktree 服务（宿主已有同名行时 disabled），目录 .agents/worktrees
├─ orch-auto-memory          自动记忆补位（直接加载上游整包 dsh-auto-memory；已有行或模块不可解析时 disabled）
├─ orch-cabin                指挥舱工作区：启动时建目录并登记
├─ orch-assistant            静态预设（主会话助理）
├─ orch-coordinator          静态预设
├─ orch-explorer             静态预设
├─ orch-planner              静态预设（按需计划）
├─ orch-executor             静态预设
├─ orch-verifier             静态预设
└─ orch-sentinel             静态预设（独立零工具审视者，默认关闭）
```

顶层另有一行 `agent-team`，把官方 Team 板的 `defaultEnabled` 打开。整个 group 只安装/卸载一次；不要对共享宿主服务（`tools` / `agents` / `subagents` / `systemPrompt` / `worktrees`）加 `isolate`。worktree 与 auto-memory 两行带条件 `disabled`：用户已装/已挂时跳过补位，没装时由本插件补上。auto-memory 补位行直接加载上游整包，使上游 `apply` 与上游 web client 由同一活跃 Loader 行提供（见[官方依赖的加载与降级](#官方依赖的加载与降级)）。

## 助理会话
`orch-assistant` 是主会话，不参与编排状态卡。它有三个自有工具（`assistant_list_workspaces`、`assistant_create_coordinator` 与提问回传 `assistant_answer_question`，见下文「子会话提问转发」），另有官方只读技能工具 `skill`；根作用域继承的既有工具（`workspace_active_branches`、`orch-auto-memory` 的 `memory_*` 与探针根夹具 `plugin_manager`，真实宿主的其他管理工具取决于组合）也可见，因此不称“零写工具”，但无 `read`/`glob`/`grep`/`write`/`edit`/`apply_patch`/`bash`/`pwsh`/终端等文件或 Shell 工具：

- `assistant_list_workspaces`：把 `workspaceRegistry.list()` 的 `{ id, title, path }` 摊平给模型（最多 100 条），不做标题/路径匹配。
- `assistant_create_coordinator`：`task` + `workspace_id` 新建会话，`agent_preset` 仅可选 `orch-coordinator`（默认）/ `orch-explorer`；`task` + `reuse_session_id` 向已有会话投递（与 `agent_preset` 互斥）；新建协调者可传 transport-only 的 `isolation?: { name, from? }`。工具描述与 persona 只引导纯只读任务传 `orch-explorer`，可能写文件的任务交协调者进入 W、授权后派执行者。`workspace_id` 必须是 `assistant_list_workspaces` 返回的 id，不合法时返回可选路径。新建/复用投递前先经并发准入（`src/dispatch-limit.ts`）：根配置 `maxActiveTaskSessions` 默认 4，每次派发热读；只读官方 `agents.list()`/`get()` 的 `status` 与 `session.header.origin`，统计除当前 caller 外宿主内所有 `running` 顶层普通会话（手动会话、`side`/`rewind` 计入，`origin='subagent'` 与 idle 不计），再加本插件启动窗口内的瞬时 token 得 `used`。新建、唤醒 idle 或冷复用取 token，满额或运行态不可读 fail-closed 在 create/prompt/权限/改名/账本前返回普通文本，不排队；向已 running 目标续派不取 token，仍只有一条 `mode:'queue'` prompt。token 与计数比较同步完成、无 await，`finally` 覆盖创建、权限切换、改名与 prompt 等待，在 prompt 结算后立即释放，之后才 best-effort 写哨兵关联账本；成功由宿主 running 接管，失败/抛错释放，不持久化、不设 TTL、不镜像 running 集合。

工作区归属、独立任务还是延续、何时问用户，全部由 persona 策略与模型判断；服务端没有启发式路由、没有会话映射表、没有完成监听。协调者、探索者与执行者用官方 `session_send_message` 按各自回报模板（探索回报/执行回报/交付汇报等）发回助理会话。掉这条汇报的风险见 [LIMITATIONS](LIMITATIONS.md)。新建协调者任务消息最前是进入 worktree 前置块：带 `isolation.from` 时给准确的 `enter_worktree({ name, from })` 调用，省略 `from` 只传 `name` 表示复用；未传 `isolation` 时给通用兜底（先 `workspace_active_branches` 选 base，base 以任务正文或用户确认为准，不猜，再 `enter_worktree` 一次）；进入成功后先 orch_mode start 并把任务 write_scopes 与负责人落实到官方 Team 任务板（执行者自行创建/claim 或由协调者 reassign）、再任何工作，子代理继承同一 W 不再 enter/exit。随后才是任务正文，最后按目标 preset 动态附对应回报模板要求（coordinator→交付汇报、explorer→探索回报、executor→执行回报；reuse/未知→通用回报；见[消息模板与团队任务卡](#消息模板与团队任务卡)）。explorer 不追加进入块；`reuse_session_id` 不注入 enter 块；reuse/explorer/executor 或其它 preset 传 `isolation` 报参数错误；投递失败的重试文案不承诺自动带隔离。

根工具 `workspace_active_branches`（`src/worktree.ts`，`createActiveBranchesTool`）只读查询近 N 日活跃本地分支：入参 `workspace_id?` / `workspace_path?` / `days?`（1–365，默认 7），`workspace_path` 支持绝对路径或相对当前会话有效 cwd（都不传用有效 cwd），两者都传按规范化绝对路径严格相等；只列本地 `refs/heads`，窗口 `lastCommit >= now - days*86400000` 含边界，按提交时间降序、并列按名升序，主检出分支不带 `worktreePath`、linked worktree 分支带路径且不排除，超过 50 条截断并带 `truncated`；`workspaceRegistry` 经 `ctx.get` 可选读取（按 id 调用缺失时返回可读错误）。除零工具 `orch-sentinel` 外的六个预设默认可见，不在任何 deny 名单。

> v1.8.1 的「服务端冲突检测 + 预建 worktree」已在 1.9.0 按[开发标准 §2.3](DEVELOPMENT-STANDARDS.md#23-判例worktree-隔离下沉回官方工具v181-过重)下沉；服务端不查 git、不预建 worktree、不维护写冲突表或串行队列，隔离靠任务消息与协调者调用官方工具。仅为 `assistant_create_coordinator` 的并发准入只读官方 `agents.list/get` 运行态并暂占启动窗口名额，不加跨会话锁、不排队、不镜像 running 清单。worktree-first 后同一任务图共享 W，不同独立顶层任务各占唯一 W；并发与失败取舍见 [LIMITATIONS](LIMITATIONS.md)。

宿主注入的 `ctx.sessionController` 是 Host 服务、同时是 Remote 门面（`ctx.remote.session`，同一实现）：`prompt(request, signal)` 的第二参是 **AbortSignal**，按 `user` 生成来源（`rpcId = requestId`）。投递失败与创建失败分开报告：创建成功但投递失败时返回 sessionId 并提示带 `reuse_session_id` 重试。

`session.create` 不接受权限参数，新会话按部署默认权限出生。助理在创建成功后、投递前调 `ctx.get('permissionPresets').setPreset({ sessionId, preset: 'danger-full-access' })`，让协调者派出的子代理能跑 `git` 等需要完整权限的命令（宿主在派发时把父会话的沙箱模式与 `approval: never` 写进子会话）。`permissionPresets` 不进 `inject`：宿主缺这个服务或切换失败时仍照常投递，结果里带 `permission: 'default'` 与 `permissionWarning`；`reuse_session_id` 沿用目标会话当前权限，不改写。并发名额的暂占覆盖创建、权限切换、改名与 prompt 等待，prompt 结算后先释放再写账本；降低上限不取消或抢占已有 running，也不阻止向其续派。

回报链路只有一条：协调者、探索者与执行者用 `session_send_message({ session_id, message })` 向助理会话发消息。宿主把它投递为 `agent-message`（relay）来源的 next-step 消息；助理会话空闲时立刻开启新回合，忙碌时在当前回合的下一步边界插入。消息模板只是消息正文的提示约定，不新增协议、服务、解析或校验，投递链路不变。助理没有完成监听，漏调即漏报。

「指挥舱」是固定的全局工作区：`src/cabin.ts` 在插件启动时 `mkdir` `$DSH_HOME/state/orchestrator/workspace`（默认 `~/.dsh/state/orchestrator/workspace`），再 `resolveByPath` / `create(path, '指挥舱')` 幂等登记。失败只 `warn`，下次启动重试。

左栏「主会话」是客户端入口：`client/src` 由 vite 打成 `dist/client.js`（classic script，React 由宿主平台模块表提供），注册 `main` 面板与 `sidebar.panellist`。点击后优先打开 `localStorage['dsh-orch.main-session.v2']` 记录的助理会话；打开失败（已删/归档）时按标题（兜底按路径后缀）在 `workspaces` 列表里找到指挥舱，用 `sessions.create({ workspaceId, agentPreset: 'orch-assistant' })` 重建，会话归属指挥舱；指挥舱未就绪时返回重试提示。服务端不提供额外 HTTP 路由。客户端还注册 `turnTail` 状态 chip（会话级五态）与 `settings.section`「智能编排」设置页：仍显示四组共 18 个可编辑字段，但按 configForms entryId 拆成两张独立表单——根 `orchestrator` 管看门狗 3 键与派发并发 `maxActiveTaskSessions`（共 4 键），独立行 `orch-sentinel-runtime` 管哨兵 9 键与心跳 5 键（`protectDefaultBranch` 仍在 YAML）；每表只接受自己 owner 的完整键集，各自校验有限正数/正整数、各自保 draft/revision、只提交本行改动字段，「恢复默认」只对本表所属行暂存并以 `unset` 回落默认，全部经宿主 config editor 写入并随 volatile 热更新生效，见 `client/src/` 与[配置参考](CONFIG.md#保存与生效)。

## 子会话提问转发

`src/question-forward.ts` 在 `src/index.ts` 里先于写域守卫安装最外层 `tools/execute`：助理派发链上的会话调用 `ask_user_question` 时直接短路、不调 `next()`、不进宿主本地提问/`DELEGATED_CALLER`、不取受管根锁。归属按调用者（排除 `orch-assistant` 自身）先查进程内待确认边、再查派发账本最新直接边；仅 `origin:'subagent'` 时沿 `session.header.parentSession`（live `agents.get` 或 `sessionQuery.readSession`）逐层上溯，`side`/`rewind`/手工根/无账本一律原样 `next()`。`assistant_create_coordinator` 在 prompt 前登记待确认边（失败回滚到先前边、成功保留），账本成功后才追加；不改哨兵水位算法。

投递优先 `agents.get` → `sessionController.resolveAgent` 后 `agent.steer`（保留 `orchestrator-question-forward` 自定义来源），仅 resolve 不可用/报错才退回 `controller.prompt(mode:'steer')`；挂起 Promise 由 `assistant_answer_question` 校验源助理身份，并逐题按 pending 原题 `options`/`multiSelect` 与 Native Web 提交语义（推荐后缀剥离、单选 custom 覆盖 selected、多选 custom 补充、custom 去空白非空）整批校验后以原生 `{answers}` 结算；任一题无效整批拒绝并保留 pending。投递失败、默认 30 分钟超时、`AbortSignal`、主会话 `agent/disposed`、插件卸载均清理 pending、中止该次投递信号并返回 `isError` 的未回答安全失败，不伪造 `selected:[]`；待答只存进程内存；宿主 `controller.prompt` 跨过入口检查后无法撤回的残余见 [LIMITATIONS](LIMITATIONS.md#提问转发)。助理只新增 `assistant_answer_question` 与官方 `skill-filesystem`+`tool-skill`（默认技能目录只读正文，无 `tool-fs`/任意 `read`）；四个受管预设补挂官方 `tool-ask-user`。

## 内核模块
| 文件 | 职责 | 依赖 |
|---|---|---|
| `src/context.ts` | 宿主 ctx 的类型面：`Context` / `Events` 由官方插件包声明合并提供，仅 0.2.x 的 `tools.view` 本地补合并（运行时仍是 duck-typing） | `@deepseek-ai/dsh-*` 类型（devDependency，钉 `0.3.0-rc.1`） |
| `src/index.ts` | 根 `apply()`：只解析 `protectDefaultBranch`、看门狗 3 键与 `maxActiveTaskSessions`，注册写任务门禁与受保护分支/证据后检、状态卡、看门狗、`orch_mode`、`workspace_active_branches`；apply 绑定并在销毁时解绑派发并发根 getter，不再持有哨兵/心跳运行时 | 其余内核模块、zod、worktree、auto-memory |
| `src/assistant.ts` | 助理工具：列工作区、创建/复用协调者/探索者/执行者会话并投递首条任务；`isolation` 可用于新建协调者或执行者（协调者前置块、执行者既有中置块）；派发前经 `dispatch-limit` 并发准入，prompt 前登记提问待确认边并注册 `assistant_answer_question`；成功派发后只经中性派发账本记账，不引用哨兵模块 | `tools` / `sessionController` / `workspaceRegistry`、zod、dispatch-limit、dispatch-ledger、question-forward |
| `src/question-forward.ts` | 提问转发：最外层 `tools/execute` 拦截、账本/活边与 `parentSession` 归属、挂起与投递、超时/取消/销毁/卸载清理，以及 `assistant_answer_question` 的整批校验与结算 | `agents` / `sessionController` / `sessionQuery`（运行时 `ctx.get` 可选读取）、`node:crypto`、zod、dispatch-ledger |
| `src/worktree.ts` | 根作用域只读工具 `workspace_active_branches`：近 N 日本地分支发现、窗口/排序/截断与 linked worktree 标记 | `node:child_process` / `node:fs`、zod、context、guards |
| `src/cabin.ts` | 启动时创建并登记「指挥舱」工作区（幂等，失败只 warn） | `workspaceRegistry`、`node:fs` |
| `src/state.ts` | 状态 schema（阶段、证据、仅受保护分支违规）、`findRepoRoot` / `findStateRoot`（按当前检出根）/ `isLinkedWorktreeRoot`、原子读写、损坏恢复 | `node:fs`、zod |
| `src/guards.ts` | 写任务门禁（`tools/pre-execute`，仅 WRITABLE_PRESETS 且 fail-closed）、程序工具守卫、worktree 导航与 ensure、受保护分支/证据的根锁前后快照与 `tools/post-execute` block；不再做写域路径判定或自授权拒绝 | `node:fs` / `node:child_process` / `node:crypto` / `node:path` |
| `src/gitignore.ts` | 全局 git ignore ensure：按 `core.excludesfile`/XDG 解析、只追加缺失规则、保留原格式、同进程单飞；失败显式抛出 | `node:child_process` / `node:fs` / `node:os` / `node:path` |
| `src/prompt.ts` | 状态卡 provider（阶段 / 新写域规则 / 证据 / 角色护栏），按 `workingDirectory` 投影读当前 W 状态；不读 Team 服务派生有效写域 | `context`、state、guards |
| `src/watchdog.ts` | 汇报超时提醒：`subagent/start` 建档、`subagent/end` 销档，定时巡检后向协调者 `followup` | `agents`、state 无关、`timer` |
| `src/sentinel.ts` / `src/sentinel-state.ts` / `src/sentinel-protocol.ts` / `src/sentinel-policy.ts` / `src/sentinel-plugin.ts` / `src/dispatch-ledger.ts` / `src/volatile-config.ts` | 独立插件入口 `dsh-orchestrator-sentinel`（bundle 行 `orch-sentinel-runtime`，`inject: []`）从既有默认值生成自有 14 键 Config/zod、承载 volatile 热更新启停、旧 `orchestrator.config` 兼容回落与经宿主 `configEditor` 的两步迁移；运行时核心原位保留：定时单飞、只读账本与私有状态、原始日志数据包与严格 JSON 协议、门槛/冷却/限频/退避；派发侧中性账本由助理写、哨兵只读（沿用 `sentinel-bindings.jsonl`）；两个入口共用 volatile 快照解包与 zod 默认回落校验；哨兵子代理不计入看门狗 | `agents` / `sessionQuery` / `agentPresets` / `subagents`（运行时 `ctx.get`，缺失 warn 降级）、`node:fs` / `node:crypto`、zod/schemastery |
| `src/progress-watch.ts` | 进度心跳纯逻辑：确认进展/成功对外汇报/运行迹象提取、阶段与卡点判定、冷却上限、四字段提醒/报告/可选源提示 | `sentinel-state`（无 IO） |
| `src/sentinel-surface.ts` | `orch-sentinel` 预设内的空工具面：在预设 scope 执行 `tools.restrict({ allow: [] })`，不注册自有工具 | 预设 scope `tools` |
| `src/agents.ts` | 宿主 `agents` 服务与 `subagent/*` 载荷的通用反查（`agentById` / `parentSessionIdOf`） | 无（duck-typing） |
| `src/auto-memory.ts` / `src/auto-memory-plugin.ts` | 记忆加载探测；`./auto-memory` 是显式备用薄包装（不再由默认 bundle 行加载），仅显式引用者在同名工具冲突时回滚已注册工具并跳过整个插件安装 | `dsh-auto-memory`、`loader`（可选）、`node:module` |

内核不注册任何 `task_*`、不写 SQLite、不维护队列、不监听 `agent/steer`；派发并发的瞬时 token 只覆盖 `assistant_create_coordinator` 的启动窗口，不是持久账本或调度器。模块边界：`state` 是 zod 边界与原子读写；`guards` 用 `tools/pre-execute` 做写任务门禁，用 Git 子进程取前后快照提交受保护分支违规/证据并接线 `tools/execute`、`tools/post-execute`；`watchdog` / `prompt` 是事件或每步接线；`assistant` / `worktree` / `cabin` 负责异步会话、git 与宿主服务调用。除 `orch_mode` 与后检的 fail-closed 结果外，失败只 `warn`，不阻断宿主工具链。

## 状态与状态根
```text
<repo>/.dsh-orch/
  state.json       # 阶段、开关、证据、违规、lastWriteAt
  evidence.jsonl   # verify / stale 审计（追加写，失败 warn）
  violations.jsonl # 违规审计，每条 { time, agent, reason, paths }
```

```ts
{ version: 1, active, phase, requireWorktreeOnParallel,
  evidence: [{ command, at, exitCode, stale }],
  violations: [{ time, agent, reason, paths }], lastWriteAt?, lastSubagentEndAt?, updatedAt }
```

- `phase`：`idle` / `plan` / `execute` / `verify` / `deliver`。`start` 把 `active` 置真并回到 `plan`，清空证据与 `lastWriteAt`；`complete` 成功后 `active=false, phase=deliver`；`cancel` 重置其余状态。三者都**保留** `violations` 历史。`requireWorktreeOnParallel` 是废弃持久化兼容位：schema/类型/default/读取保留以兼容旧 state，但 `start`/`cancel` 不再更新、`orch_mode status` 不再返回、不驱动保护，也不是保护开关。
- **状态根是当前检出根**。`findRepoRoot` 向上找 `.git`；linked worktree 的 `.git` 是指向 `<主仓>/.git/worktrees/<name>` 的文件，`findStateRoot` 返回该 W 根而不折回主仓（`isLinkedWorktreeRoot` 仅用于 orch_mode 写动作门禁与导航守卫）。协调者进入 W 后其子代理继承同一 W，因此共享该 W 的状态与证据；主仓与其它 W 各自独立、互不覆盖。
- 原子写：先写 `state.json.tmp` 再 `rename`。读失败或 schema 不合法时把原文件改名为 `state.json.corrupt-<ts>`，回落默认值，不抛错。
- 插件已删除 `state.writeScopes`、`writeScopeSchema`、`orch_mode` 的 `scope` 动作/参数与按 preset/agentId 发默认范围的旧逻辑；旧状态文件仍可读，但残留 `writeScopes` 被 zod 忽略且下次写入自然丢弃，不做双读、迁移或兼容层。`start`/`complete`/`cancel` 都不再维护第二份写域。
- **任务状态只读官方公开投影**。`src/team.ts` 经宿主 `subagents.rootOf(caller)` 取 Team 根，再调 `sessionProjections.getProjections(root.session, ['agentTeam'])` 读官方 `agentTeam` 投影；不直调 `agentTeams` 内部 API，不写、不缓存、不维持镜像。服务缺失、key 缺失、`failure`、snapshot error 或抛错一律 fail-closed；`orch_mode start` 另要求投影 `enabled === true`。
- **重启恢复与撤销**：每次写调用即时读官方投影，重启后凭既有 `in_progress` 任务仍可识别，不依赖插件缓存或 `state.active`；`start` 仍要求 Team 可用且本 Team 无遗留 `in_progress` 任务。任务 `complete`/`release`/`delete` 或 owner 变更后，下一次写工具调用立即被 `ORCH_TASK_REQUIRED` 拒绝且不执行；已执行调用不回滚。`write_scopes` 只是 advisory，官方没有写域锁，插件也不再做路径后检。
- `violations` 最多 50 条，超过丢最旧；只存 `{ time, agent, reason, paths }`，`reason` 现在只有 `protected-branch`，读取旧状态时丢弃 outside-scope/readonly-repo-state 写域历史。`lastSubagentEndAt` 仅为旧文件兼容保留，本版不再写入。

## 写任务门禁与后检
`src/guards.ts` 接线三条官方 Hook：

- **`tools/pre-execute` 写任务门禁**：只对 `WRITABLE_PRESETS`（集中常量，当前仅 `orch-executor`，测试与 `cordis.patch.yml` 挂载面互相锁定）且工具不在放行清单时求值。调用者 preset 优先 `agentPresets.presetForSession(exec.agent.session)`，服务缺失/异常/空值回退 `session.header.agentPreset`；合格谓词唯一：官方 `agentTeam` 投影（`subagents.rootOf(caller)` → `sessionProjections.getProjections(root.session, ['agentTeam'])`）中存在 `status === 'in_progress' && ownerId === exec.agent.id && writeScopes 至少一个非空字符串` 的任务；不要求 `orch_mode` active，不要求 `createdBy`，不校验写入路径。无合格任务时对写文件/Shell/程序执行/未知工具返回 `{kind:'deny', reason}`（`ORCH_TASK_REQUIRED`），工具体不执行；只读工具（read/read_image/glob/grep/web_*）、全部 `team_task_*`、`orch_mode`、`orch_write_report`、worktree、协作、skill/todo/memory 等非写控制工具放行。投影缺失、key 缺失、`failure`、抛错一律 fail-closed，只读工具不受影响。门禁不写状态、不缓存授权。
- **`tools/execute` 有序流水线**：最前层程序工具守卫对 assistant/coordinator/explorer/planner/verifier/sentinel 直接调用 `run_code`/`cua_run_code` 返回 `ORCH_PROGRAM_TOOL_DENIED`、不执行 `next()`；再 worktree 导航策略（任何角色 enter/create 前 ensure 全局 ignore，失败在 `next()` 前拒绝；协调者二次 enter/create 与活动编排期间 exit 被拒）；再 `parent`/非受管 preset 直通，再只读白名单 `read`/`glob`/`grep` 直接 `next()`，其余受管调用走 `handleRoot`。
- **`tools/post-execute`**：`handleRoot` 把受保护分支违规或后检不可用回执记入 `WeakMap`，这里 `block` 成失败并附说明（`ORCH_WRITE_VIOLATION` / `ORCH_POSTCHECK_UNAVAILABLE`）；工具已执行，文件、提交与其它副作用都不回滚。

快照与判定（`handleRoot` 按检出根串行、不同根并行）：

- `git status --porcelain=v2 -z --no-renames --untracked-files=all` 列出脏/未跟踪路径，剔除 `.dsh-orch` 路径段与 `check-ignore --no-index` 命中项后取内容指纹；再加 `symbolic-ref -q HEAD`、`ls-files --stage -z` 哈希与一次 `show-ref --head refs/heads/main refs/heads/master`。前后快照不同即净变化（同内容重写不算）；干净快照通常 4 次 git 调用，调用次数有界不随脏路径数增长。
- 任何非豁免净变化都会作废旧证据；违规只在保护开启且调用前后任一侧 HEAD 在 `main`/`master`、或本地 main/master tip 变化时产生 `protected-branch`（受管路径与被跟踪字段都算）。`protectDefaultBranch` 默认 true、不要求编排开启；`requireWorktreeOnParallel` 不参与判定。写入路径不再参与任何判定：合法任务在 `write_scopes` 外写入、只读角色用 Shell 写入都不被拦截。
- 证据：同一次提交把变化记为 `lastWriteAt` 并作废全部旧证据；无净变化且成功的执行者/验收者前台验证命令（exitCode 0、未超时、未中止、非后台）追加新证据，最多 50 条。before 快照失败不执行工具体直接 `ORCH_POSTCHECK_UNAVAILABLE` 并作废旧证据；after 快照或状态提交失败保留原结果但 block 为该码；审计日志失败只 warn。
- 识别的验证命令：`pnpm [-r] test|typecheck|build|lint`、`pnpm check:*`、`npm|yarn run test|typecheck|build|lint`、`bun test`、`node --test`、`tsc`、`vitest`、`jest`、`pytest`、`cargo test`、`go test`；正则只用于识别证据，不用于拦截。

## 证据门禁
`evidenceGate` 要求存在「未失效且 `at >= lastWriteAt`」的证据；否则 `orch_mode complete` 拒绝，并区分「从未验证」与「最后一次写入或违规后未重新验证」。证据失效由后检的净变化与违规提交触发，不再有单独的结果观察器；`subagent/end` 只用于看门狗销档，不参与门禁，也不写状态。

## 汇报超时提醒
`src/watchdog.ts` 只盯编排子代理（父会话预设是 `orch-coordinator`）：`subagent/start` 只带 `parentSessionId`，用宿主 `agents` 服务反查父 agent 建档（宿主事件没有第二个父对象参数），子代理预设也从 `agents.get(id)` 解析，取不到回退事件里的 `provider`。

表项存在 ⟺ 该子代理本次激活尚未结束：`subagent/end`（子代理结束/最终答复）是唯一的「已汇报」边，收到即删表项。定时器按 `idleWatchdogIntervalMinutes` 巡检，激活满 `idleWatchdogMinutes` 且未提醒过的表项，向父会话 `followup` 一条 `orchestrator-watchdog` 来源的 user 消息；每次激活最多一条。`agent/assistant-stream`、`tools/result`、`agent/status` 等活动事件不再参与判定。看门狗不取消子代理、不改 Team 板或 `.dsh-orch/state.json`。

## 独立哨兵审视（默认关闭）
独立入口 `src/sentinel-plugin.ts`（bundle 行 `orch-sentinel-runtime`）的 `apply` 承载共享运行时生命周期：仅在 `sentinel || progressHeartbeat` 且事件服务可用时创建 `src/sentinel.ts` 的运行时；构造不立即扫描，首个 tick 在 `sentinelIntervalMinutes` 后，单飞，关闭/卸载取消在飞，volatile 热更新即时启停，事件服务缺失 warn 降级不创建。配置优先级为新行显式键 > 旧 `orchestrator.config` 同名键 > 默认值；宿主有 `configEditor` 时启动后经 `editRow` 先写新行（保留未知键）再清旧行同名键，失败只 warn 且兼容回落继续生效，无 `configEditor` 只告警不写盘。助理新建/复用并成功投递协调者后经派发侧中性模块 `src/dispatch-ledger.ts` 把 `{ sourceSessionId, targetSessionId, dispatchedAt, targetSeqAtDispatch }` 追加到 `$DSH_HOME/state/orchestrator/sentinel-bindings.jsonl`，哨兵插件只读、只取每个目标的最后一条绑定；文件格式与路径不变。哨兵审视只在 `sentinel=true` 时进入：目标须仍是精确 live 的 `orch-coordinator`、有 followup、所在检出根 `.dsh-orch/state.json` 只读窥视为 `active`；经 `subagents.startActivation({ provider:'spawn', agentPreset:'orch-sentinel', label:'sentinel', parent, prompt, delivery:'caller', signal })` 启动零工具子代理，仅接受 `stopReason='completed'` 的 `result.output` 文本。首次受 `sentinelMinAgeMinutes`；之后有新增进展须满 `sentinelRecheckMinutes`；无进展静默满 `sentinelStallMinutes` 才允许一次停滞审视；失败/解析失败/超时/投递失败按 15→30→60 分钟退避封顶，`sentinelMaxAuditsPerHour` 限制全局滚动小时真实模型调用数。结果回来须重验目标、当前 preset、最新绑定、来源目标版本 `goalRevision` 与 active，过期/取消/超时结果丢弃。
数据包 `buildSentinelPacket` 由来源真人 `user/message`、交接任务、目标进展与遥测组成，只带截断文本与方括号引用编号 `goal:S…` / `handoff:T…` / `progress:T…` / `telemetry:…`，总长受 `sentinelContextChars` 约束；reasoning、流式碎片与成功大输出不进包。`parseSentinelOutput` 严格校验单个 JSON 对象（只容忍单层代码围栏），未知字段、越界引用、超长等拒绝；每条 finding 为 `{ category: instruction|route|drift, severity: low|medium|high, confidence: 0..1, summary≤400, evidence 1..6, suggestion≤300 }`，最多 3 条。`selectNotice` 只让 `confidence>=0.75` 且 medium/high 合格，high 优先再置信度，每次最多选一条；同目标版本同类别在 `sentinelDuplicateMinutes` 内冷却，精确指纹（目标+版本+类别+证据集合）去重，每目标滚动小时受 `sentinelMaxNoticesPerHour` 限制。投递时先独占写 `.dsh-orch/reports/sentinel-*.md` 并把判定/指纹/窗口落盘，再向协调者 `followup` 一条 `source.kind='orchestrator-sentinel'`、`form='notice'` 的四字段只读建议（非命令；followup 失败回滚判定并删除报告）。哨兵子代理不进入看门狗、受管角色集合或协调者/助理白名单。

## 进度心跳（默认开启，纯本地）
共享 tick 在 `progressHeartbeat=true` 时先跑 `runHeartbeatScan`：不需要 `subagents`，不调用模型；依赖 `sessionQuery.readSession`、`agents.get`、`agentPresets.presetForSession`，缺服务 warn 一次后跳过。只处理已绑定、仍精确 live 的协调者、编排 state active 的目标；每轮读来源与目标原始日志，发送前重验绑定/在线/active。确认进展只认：非失败、已知且非沟通/控制类的工具结果，或 `source.kind='subagent-settled'` 且 `stopReason='completed'` 的子代理结算；`assistant/message`、工具调用、启动子代理、失败/重试、沟通控制工具与本插件通知都不算。成功对外汇报仅认目标日志中 `session_send_message` 的 `session_id` 精确等于绑定源会话且配对结果成功；其后的新确认进展才属于当前未汇报区间。
判定：距派发或最近成功对外汇报满 `progressHeartbeatMinutes`（默认 10）且有尚未催过的确认进展 → 阶段汇报提醒；否则自 max(派发、成功汇报、最后确认进展) 起满 `progressStallMinutes`（默认 20）且本无进展周期未催过 → 卡点说明提醒（同一周期只一次，不判定死锁）。运行迹象（`agent/status=running`、未配对工具调用、活跃非哨兵直接子代理、5 分钟内工作类日志活动）只用于措辞，不刷新确认进展；失败与心跳通知不重置锚点，新确认进展只开新无进展周期，成功对外汇报才清零次数/冷却/阶段与卡点标记。同一无汇报间隔最多 3 次，`progressCooldownMinutes`（默认 15）为基数：第 1 次后等 15 分钟、第 2 次后等 30 分钟；次数与冷却只在 `followup` 真正入箱后记录，抛错回滚并删除未投递报告。提醒 `source.kind='orchestrator-progress'`、`form='notice'`，固定四字段并硬限制 ≤200 字符；报告独占写 `.dsh-orch/reports/heartbeat-*.md`，报告写失败仍发无路径短提醒。`progressSourceNotice=true` 时仅对仍绑定且精确在线的源主会话再 `followup` 一条只读知情提示，不代表协调者已汇报，不冷恢复/代派发；关闭或目标离开 active 后不再新增。

## 状态卡

`systemPrompt.context` 以 `order: 134` 注册一条 `orchestrator:v1-status`，每回合按宿主 `workingDirectory` 投影定位当前检出根，对五个编排预设（coordinator / explorer / planner / executor / verifier）在编排开启时渲染；协调者与子代理各自读所在 W 的状态卡：

```text
## 编排状态（v1 Hook）
- 阶段：execute
- 写域：官方 Team 任务 write_scopes（仅 in_progress、归属本人且至少一个非空项才可写；仅 advisory，不是路径锁）
- 验证证据：0 条新鲜 / 2 条失效（最后一次写入后需重新验证）
- 本角色护栏：…
- 写入门禁：写文件/Shell/程序工具前须持有合格任务（先 team_task_create 带非空 write_scopes 并 claim，或由协调者创建并 reassign）；只读工具与 team_task_* 等控制工具放行。
```

最后一行只对 `orch-executor` 显示；卡片不再读 Team 服务派生有效写域，也不再显示只读/越界不回滚旧文案。`ROLE_HINT` 只保留安全护栏与流程例外：协调者的选 base/进入唯一 W/`start` 需 Team 可用且无遗留任务/写域 advisory/先看 list_agents/证据验收/模板路由，executor 的继承 W/写前须有合格任务/complete、release、delete 后拒写/advisory 不按路径拦截/〈执行回报〉模板/长报告落盘，verifier 的源码只读、orch_write_report、最后写入后验证/VERDICT 与完整报告例外/沙箱复验建议。流程细节归随包技能；协调者 persona 只留核心决策与技能路由（grill-me / orch-plan / orch-execute / orch-verify / orch-memory）。

## 官方面与预设

| 预设 | 挂载要点（非穷举，以 `cordis.patch.yml` 与 `docs/TOOLS.md` 为准） |
|---|---|
| `orch-assistant` | persona、time-context、`tool-registry-native`（0.3+ 条件 native 根）、官方 `skill-filesystem` + `tool-skill`（只读技能正文）、`ask_user_question`、本插件 `assistant` 模块（含 `assistant_answer_question`）、`preset-tools` deny（写工具 / Shell / 终端类 / `cua_run_code`[仅继承同名根工具，dsh-cua 私有注册遮不住] / `wait_agent` / `orch_mode` / `team_task_*`） |
| `orch-coordinator` | persona、agent-instructions、time-context、`tool-registry-native`（0.3+ 条件 native 根）、`ask_user_question`、`schedule_*`、`present`、官方 `tool-session-control`（`session_send_message`）、`subagent`（spawn，允许四个子角色）、`subagent-control`、官方 `tool-worktree`（`enter_worktree`/`exit_worktree` 或 0.2.x `create_worktree`）、技能目录 `skills/coordinator` 与 `skills/planner`、compaction、`preset-tools` deny 名单 |
| `orch-explorer` | persona、agent-instructions、time-context、`tool-registry-native`（0.3+ 条件 native 根）、`ask_user_question`、`tool-fs` 只读（`read: true`；`write`/`edit`/`applyPatch: false`）、平台 Shell（`enableRunInBackground: false`、`promoteOnTimeout: false`）、`tool-fs-search`、`tool-web`、`tool-session-control`、`preset-tools` 窄 deny（`&managedRootDeny`）、compaction |
| `orch-planner` | persona、agent-instructions、time-context、`tool-registry-native`（0.3+ 条件 native 根）、`ask_user_question`、`tool-fs` 只读（仅 `read`）、平台 Shell（后台与 promote 关闭）、`tool-fs-search`、`tool-web`、技能目录 `skills/planner`、`tool-skill`、`preset-tools` 窄 deny、compaction |
| `orch-executor` | persona、agent-instructions、time-context、`ask_user_question`、`tool-fs` 全开（`read`/`write`/`edit`/`applyPatch`）、平台 Shell（后台与 promote 关闭）、`tool-fs-search`、`tool-worktree`（`enter_worktree`/`exit_worktree` 或 0.2.x `create_worktree`）、`tool-todo`、`tool-web`、技能目录 `skills/worker`、`tool-skill`、`present`、`tool-session-control`、`preset-tools` 窄 deny、compaction；有意不挂 `tool-registry-native`，继承宿主根 |
| `orch-verifier` | persona、agent-instructions、time-context、`tool-registry-native`（0.3+ 条件 native 根）、`ask_user_question`、`tool-fs` 只读（仅 `read`）、`tool-fs-search`、平台 Shell（后台与 promote 关闭）、`preset-tools` 窄 deny、compaction |
| `orch-sentinel` | 仅 persona（角色、三把尺、证据引用与严格 JSON 纪律）、`tool-registry-native`（0.3+ 条件 native 根）、本包 `sentinel-surface`（`restrict({ allow: [] })`）；不挂文件/Shell/技能/指令加载/时间/压缩/会话/任务板/记忆插件，也不挂 `preset-tools`；工具表实测为空且无 `run_code`，不在协调者/助理白名单或受管角色集合 |

工具面靠预设挂载与 `preset-tools` 的 `restrict({ deny })` 两层声明。协调者保留 `&readOnlyDeny`（仍无任何文件/Shell 工具）并挂 `tool-worktree`；执行者也挂 `tool-worktree`；助理保留自己的内联原名单（几者不同）。四个受管子代理只共用一份窄名单 `&managedRootDeny`：`exec_command`、`write_stdin`、`terminal_*`、`user_terminal_*`、`cua_run_code`、`wait_agent`、`working_directory`、`plugin_manager`——只挡根作用域继承的终端/外部控制工具（不经过本预设挂载面，可能留下后台或宿主外副作用），不挡文件/Shell/自身挂载的 worktree 工具，也不含任何写文件工具名（executor 需完整写能力，写边界靠写前门禁与任务板约定）；名单里的 `cua_run_code` 只能挡继承的同名根工具，挡不住 dsh-cua 经 agent-own scope include 注册的同名私有工具。四个受管角色都不挂 `tool-jobs`，Shell 后台与超时转后台关闭；executor 挂 worktree 工具，其余受管角色与助理不挂。静态角色收口：只读三角色（explorer/planner/verifier）在 `tool-fs` 挂载层关闭 `write`/`edit`/`applyPatch`，保留 `read`+`glob`/`grep`+Shell（验证/探索必需）；executor 保留全套写文件工具与 Shell/程序能力，但写文件、Shell、程序执行与未知工具前须持有本人 in_progress 且 write_scopes 非空的官方团队任务，否则被 tools/pre-execute 拒绝；只读三角色不纳入该门禁，其 Shell 写入不被插件拦截。`orch-sentinel` 不挂 `preset-tools`（空名单会报错），改用 `sentinel-surface` 在预设 scope 调用 `restrict({ allow: [] })` 隐藏全部继承工具且不注册自有工具。PTC 入口 `run_code` 属官方 PTC 根，不是 `cua_run_code`，`restrict` 永不接受这个保留名，因此五个受限助手预设（assistant/coordinator/explorer/planner/verifier）及零工具哨兵各挂一条 `tool-registry-native`，用自身 scope 的最近 native 根隐藏原生 `run_code`；该行改为探测 Loader 可观测的宿主 native 行（避免依赖条件处模块解析），缺该宿主行时条件禁用、保留 0.2.x 降级；executor 有意继承宿主根，默认 native 宿主下 request/header 也无原生 `run_code`，外层 PTC overlay 时才继承并保留脚本执行能力。Desktop 上另有 dsh-cua 私有 PTC runtime 经 agent-own scope include 注册的 `cua_run_code`：它不是继承工具，`preset-tools` deny/restrict 遮不住，五个受限助手预设的模型仍可见其 schema（真实桌面 request/header 与大批调用实测）；`tools/execute` 最前层程序工具守卫对六个受限预设直接拒绝 `run_code` 与 `cua_run_code`（`ORCH_PROGRAM_TOOL_DENIED`，文案说明受限预设不得调用程序执行工具；返回失败、不执行 `next()`、无副作用），executor/非 orch 放行，这是 native 根之外的额外执行层防线，不改变可见工具面。只读三角色的平台 Shell 未被移除，禁的是 PTC/程序执行入口而非 Shell。`restrict` 在 preset scope 生效，覆盖同一 preset 其它行注册的工具以及从根作用域继承的全局工具，但不影响 agent-own scope include 注册的私有工具（如 dsh-cua 的 `cua_run_code`）；0.2.x 宿主对晚注册的全局工具增量补遮，0.3.0 起一次 `restrict({ deny })` 即覆盖后续注册（空 `allow` 两种宿主都隐藏继承项）。`test/platform/cordis-patch-yaml.test.ts` 解析锚点并锁定名单。受管角色的边界：静态只读挂载阻止只读角色看到写文件工具，但平台 Shell 可写且插件不拦截（残余风险）；executor 的写前门禁只检查合格任务存在性，不校验写入路径，任务板权限与 advisory 仍是官方行为。静态不可见不是安全沙箱，见 [LIMITATIONS](LIMITATIONS.md)。

## 随包技能

| 目录 | 技能 |
|---|---|
| `skills/coordinator` | `grill-me`（需求澄清）、`orch-memory`（记忆查询、写入与清理）、`orch-plan`（按需计划与计划预算）、`orch-execute`（波次、派发硬规则、任务 description 与回报格式）、`orch-verify`（按证据验收，必要时独立复核） |
| `skills/planner` | `plan-protocol`（机制分析、不变量与入口矩阵、计划草稿与报告格式） |
| `skills/worker` | `executor-protocol`（写任务门禁、advisory 写域、隔离、自测、〈执行回报〉模板结算与长报告落盘）、`karpathy-guidelines`（写码纪律）、`refactor`（结构重构） |

技能通过官方 `skill-filesystem` 的 `customSkillDirs` 指向包内目录，由 `tool-skill` 加载；插件不再自己解析 SKILL.md、不注册 `ctx.skills`。

七预设的 persona 只保留影响核心决策的必要信息与安全不变量，细节下放：assistant 不随包专属技能（仅挂官方 `skill-filesystem`+`tool-skill` 读用户/项目技能正文，无 `tool-fs`/任意 `read`/写/Shell，不能打开 `resourceBase` 下附件），分级、工作区/base 选择、isolation 与续派/汇报细则在 `src/assistant.ts` 的工具 description 与 schema；coordinator 的流程在 `grill-me` / `orch-memory` / `orch-plan` / `orch-execute` / `orch-verify`，planner 在 `plan-protocol`，executor 在 `executor-protocol`；explorer 与 verifier 不挂技能，证据分级/只读与验收核心自含 persona；sentinel 不挂技能，细则随运行时数据包下发，persona 只留角色、三把尺、证据引用与严格 JSON 纪律。

## 失败与降级

- `ctx.on`（事件服务）不可用：根 warn，写任务门禁、受保护分支/证据后检、提问转发、导航守卫/ensure 流水线与看门狗都不注册，受管工具调用不会被拦截，子会话 `ask_user_question` 保持宿主原生/`DELEGATED_CALLER` 语义，协调者二次 enter/active exit 与 enter 前 ensure 也不在 Hook 层执行；`orch_mode` 仍可注册（写动作门禁与 ensure 仍在工具内），`complete` 会因无证据而拒绝。独立哨兵插件在开关启用但缺 `ctx.on` 时同样 warn 并保持不创建运行时（两开关都关时不告警）；运行时初始化抛错只 warn 降级，不阻塞根插件或宿主工具链。
- `systemPrompt` 不可用：warn，状态卡不注入。
- 状态文件损坏：改名留证并回落默认值，工具不报错。
- 后检内部异常：快照或状态提交失败一律按 `ORCH_POSTCHECK_UNAVAILABLE` fail-closed；只有审计日志追加失败与 `logger.warn` 本身被吞掉，不改变工具结果。
- 宿主版本不在 `engines.dsh` 区间：宿主拒装或启动禁用，插件侧没有兜底。

## 官方依赖的加载与降级

- 共享宿主服务在根作用域补位，不加 `isolate`；用户已装同名插件时跳过本插件的行：`orch-worktree-service` 用 `ctx.loader.entries()` 在组合阶段判断（不能查 `ctx.get('worktrees')`：同级行并发激活，服务可能尚未注册）；`orch-auto-memory` 用「已有上游 `dsh-auto-memory` 行或旧包装入口行跳过 + `createRequire(baseUrl)` 可解析才启用」，缺失时本插件照常加载，只在状态卡提示记忆未启用（`src/auto-memory.ts`）。补位行的 `name` 是上游整包 `dsh-auto-memory`：上游 `apply` 注册记忆工具，同时宿主 client-modules 按活跃行的包身份把上游 `dsh.client` 纳入浏览器模块图；`src/auto-memory-plugin.ts` 与 `./auto-memory` 导出只作显式备用，保留 #36 的同名冲突回滚，默认路径不走薄包装。
- 硬依赖进 `inject`（根 `tools` / `systemPrompt`；独立哨兵插件 `inject: []`，不把可选服务写成硬依赖；助理 `tools` / `sessionController` / `workspaceRegistry`；指挥舱 `workspaceRegistry`；agent-team 等官方预设）；可选增强走 `ctx.get`：`agents`、`workingDirectory`、`permissionPresets`、`workspaceRegistry`（`workspace_active_branches` 按 id 查询时可选）、哨兵运行时的 `subagents`/`sessionQuery`/`agentPresets`、迁移用的 `configEditor`；`loader` 缺失或失败按模块降级/报错，但插件不崩。
- `!!js` 求值、重复 service、预设内 `isolate`、手动排障与测试覆盖见 [DSH-BUILTINS 的依赖与加载](DSH-BUILTINS.md#依赖与加载)。
