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
| 写任务门禁、受保护分支写后守卫、证据门禁、状态卡 | 本插件 `src/**` |
| 任务台账、队列、面板、能力包、跨项目记忆 | **已删除**，不再提供 |

判断标准：官方能力能覆盖的，一律不自己实现；本插件只加「执行期判定」与「每回合不丢的约束」。

## 整体流程
从用户提需求到交付的完整链路（每条官方机制的契约见 [DSH-BUILTINS](DSH-BUILTINS.md)）：

1. **主会话助理**（`orch-assistant`）：用户消息进入后，助理按 persona 判级，调 `assistant_list_workspaces` 选工作区，再调 `assistant_create_coordinator`（`src/roles/assistant.ts`）。默认新建 `orch-coordinator` 会话；纯只读查证可直派 `orch-explorer`；直接做档可直派 `orch-executor` 并优先传 `isolation`（未传时执行者按 `workspace_active_branches` 兜底自行进入；不调用 `orch_mode start/complete`，仍受写任务门禁、主分支/写后守卫与验证约束，只跳过 `complete` 证据门禁）；其余写任务交协调者进入 worktree，先按 persona 四档表判级：直接做档跳过 `start`/`complete` 直接派一个 executor（任务水位由进入 worktree 成功建立），计划态 `start` 开启编排并经官方 Team 创建/分配本人 `in_progress` 任务后派执行者（`write_scopes` 仅 advisory，不按路径拦截，执行者可自建/claim）；延续任务用 `reuse_session_id`。
2. **建会话与投递**：`ctx.sessionController.create({ workspaceId, agentPreset })` 建会话，`permissionPresets.setPreset(danger-full-access)` 切完整权限（失败只告警），`prompt(...)` 投递首条任务；任务尾部经同一 `taskMessage`/`renderReportInstruction` 动态附回报模板要求（新建 coordinator→交付汇报、explorer→探索回报并保留原生回传段、executor→执行回报；普通复用按 live 当前有效 preset →五角色对应模板或 assistant→交付汇报，非 live/未知/异常→通用回报；显式补投按失败信封的原创建写角色）：挂载 `session_send_message` 的 coordinator、explorer、executor 用该工具按模板短字段回报；未挂载该工具的 planner、verifier、assistant 等复用只给模板字段说明，不要求调用 `session_send_message`（planner 与 verifier 的结果经子代理结算回投，assistant、coordinator 不写盘；正文尽量≤200字，超长详细版按角色约定写报告并只引用相对路径）；见[消息模板与团队任务卡](#消息模板与团队任务卡)。助理不拆任务、不写文件。
3. **协调者先行隔离（worktree-first）**：服务端不检测写冲突、不排队、不预建 worktree。`isolation?: { name, from? }` 可用于新建 `orch-coordinator` 或 `orch-executor`，transport-only 只写进任务消息：协调者收到最前的进入块（有 `from` 给准确 `enter_worktree({ name, from })` 新建，省略 `from` 只传 `name` 复用，未传给通用兜底；进入后按四档表决定直接做跳过 `start`/`complete` 或计划态 `orch_mode start`），正文随后、汇报最后；执行者沿用既有格式（正文开头、隔离要求居中：有 `from` 要求执行者自己进入新建，省略 `from` 只传 `name` 复用，未传给 `workspace_active_branches` 兜底），汇报最后。助理文本约定直接做档优先传 `isolation`、未传按代码兜底执行，不做 zod 强制。explorer、planner、verifier 或复用传 `isolation` 报参数错误；explorer 不追加进入块，普通复用不注入 enter/隔离块，只有显式补投按失败信封的原创建角色与坐标调用同一 `isolationInstruction` 还原同源隔离块与顺序。base 由模型用 `workspace_active_branches` 选（直接做档 base 已知可直接进入；其余多候选先问用户，不猜）。
4. **协调者**（`orch-coordinator`）：挂只读 `read`/`glob`/`grep`、官方 worktree 导航工具、技能与任务板/派发工具，无写文件与 Shell。先按 persona 唯一四档表判级：直接做档 base 已知直接 `enter_worktree` 进入唯一 linked worktree W，派一个 `orch-executor`，不调用 `orch_mode start/complete`（任务水位由 `enter_worktree` 成功按当前 Team 投影最大数字 task id 建立；仍受写任务门禁、主分支/写后守卫与真实验证约束，只跳过 `complete` 证据门禁）；计划态（先确认/先计划）先用 `workspace_active_branches` 选 base、`enter_worktree` 进入 W（已在 W 时二次 enter/create 被导航守卫拒；活动编排期间 exit 被拒），再 `orch_mode({ action: "start" })` 开启编排；`start` 要求官方 Team 的公开 `agentTeam` 投影可用、`enabled=true` 且本 Team 无遗留 `in_progress` 任务，否则拒绝且不激活。随后 `team_task_create` 建任务图，Lead 通过 `team_task_update` 的 `reassign` 分配给具名执行者（或先 `edit` 再 `reassign`），按角色用 `subagent` 派发（`allowedAgentPresets`：explorer / planner / executor / verifier），同角色同上下文用 `send_message` 续派。`write_scopes` 仅作官方 advisory，不按路径拦截；执行者可自建、claim 或通过 `reassign` 获得本人 `in_progress` 任务，官方权限仍由宿主负责。执行者调用非豁免写工具前必须持有本人 `in_progress` 官方任务且其数字 task id 高于当前检出根 `taskBoundary.watermark`、边界 `teamRoot` 与所在 Team 根一致，否则 fail-closed 拒绝（旧任务不能授权新任务；缺边界/旧任务/Team 根不一致由当前执行者所属 Team 的协调者用自身当前 Team root 调 `orch_mode start`/`cancel` 重建边界（旧边界 Team 重建无效；目标被其他 Team active 占用先结束占用 Team）；已在 linked W 内连续直接做先 `cancel` 建新水位）；任务 `complete`/`release`、owner 变更或删除后下一次写调用即被拒。`orch_mode` 写动作只能在 linked worktree 根执行。
5. **子代理执行**：四个受管子代理都保留 `read`、`glob`/`grep` 与平台 Shell（后台与 promote 关闭、不挂 `tool-jobs`，根作用域外部工具由窄 deny 遮掉）；只读三角色（explorer/planner/verifier）与协调者在挂载层只开 `read`（关闭 `write`/`edit`/`apply_patch`），executor 保留全套写文件工具与官方 worktree 工具。常规协调者派发的子代理继承 W、无需再 enter/exit；executor 仍保留工具，直派任务可自行进入/切换（任何角色 enter/create 前都先 ensure 全局 ignore；协调者侧二次 enter 与活动期间 exit 仍受限）。`tools/pre-execute` 只对当前有效 preset 为 `orch-executor` 的非豁免工具检查：通过公开投影确认调用者本人有 `in_progress` 任务且 id 高于当前任务水位、边界 Team 根一致才放行，否则 fail-closed（缺边界/旧任务/Team 根不一致由当前执行者所属 Team 的协调者用自身当前 Team root 调 `orch_mode start`/`cancel` 重建，旧边界 Team 重建无效；目标被其他 Team active 占用先结束占用 Team），`team_task_*` 与只读/控制类工具豁免，未知写工具 fail-closed；不校验路径、不要求 `state.active` 或 Team enabled。受管角色其余根调用由 `src/guard/guards.ts` 取前后 Git 快照（`read`/`glob`/`grep` 白名单直接透传），`tools/post-execute` 把受保护分支 net change 改成失败（工具已执行、改动不回滚）；只读三角色的 Shell 写入不再被路径前缀后检拦截，是明确保留的残余面。原生 PTC、Desktop CUA 与哨兵工具过滤见下文「官方面与预设」；执行者继承宿主工具根。主分支保护始终对受管子代理生效（仅 `protectDefaultBranch: false` 关闭）。子代理结果按角色默认模板（探索回报/计划摘要/执行回报/验收回报）自动回投协调者。
6. **证据与状态**：同一次写后守卫把真实 Git 净变化记为 `lastWriteAt` 并作废旧证据；执行者/验收者的成功前台验证（`exitCode: 0`、未超时、未中止）且本次调用无净变化时追加新证据；受保护分支违规记入 `state.violations` 与 `.dsh-orch/violations.jsonl`。`systemPrompt.context` 提供编排状态卡（`src/prompt/prompt.ts`）：宿主每步重新求值并重算整份 runtime context，只在首次非空或整份快照变化时追加一条 runtime-context 用户消息；状态卡另按预设默认模板显示当前回报模板（名称与有序字段），不读 `state.phase` 选模板，仅 executor 静态提示写任务门禁，不读取 Team 派生有效写域；协调者卡片后还会按根 `presetModels` 每步重算并追加非强制的「预设模型路由」指引（`src/prompt/preset-models.ts`，无配置时不改变提示文本；已配置角色按给定值，未列出角色可继承或按 `orch-model-routing` 技能自评难度并经 `list_subagent_models` 自选）；难度自选只是技能/提示层软约束，插件不强制、不自动回退、不记录或学习模型表现；`subagent/start` / `subagent/end` 驱动汇报超时看门狗（`src/prompt/watchdog.ts`）。
7. **回报与交付**：协调者验收后 `orch_mode({ action: "complete" })` 过证据门禁，用 `session_send_message` 按〈交付汇报〉交付/验证/风险/后续向助理回报；助理也用交付汇报向用户总结。协调者、探索者与执行者用 `session_send_message` 回报；planner 与 verifier 的结果经子代理结算回投协调者；assistant 与 coordinator 不写盘。宿主没有完成监听（[LIMITATIONS](LIMITATIONS.md)）。

## 消息模板与团队任务卡
编排插件内部使用纯模块 `src/roles/communication.ts` 的 8 种消息模板（纯目录/选择/渲染器，无依赖/IO、不解析不校验不截断、不是新协议或服务）：`session_send_message`、`send_message`、followup/settle 的投递/重试/权限不变，生产只按已知 preset、live 当前有效 preset 或工具动态提示，**不解析自然语言任务正文、不读 state.phase 选模板**；唯一例外是助理在显式复用路径只认领 `task` 首行的 `[dsh-orch-retry:v1:…]` 保留机器信封（严格解码后回放原创建写角色与隔离意图，普通正文与畸形前缀均不会触发自然语言推断），`communication.ts` 仍只做纯选择与渲染。5 型团队任务卡只是提示层的 `description` 写法约定，没有运行时目录、选择器或渲染器；模型按提示填写原生 `team_task_*` 与模板，不强制、不保证遵守。

- **8 种消息模板（首字段均为可选「任务」：填实际 task id 如 `task-17`，多任务可写 `task-3`、`task-5`，无任务板关联整项省略）**：`task-brief` 任务单（任务/目标/范围/验收/边界，派发消息与非任务板下发）；`exploration-report` 探索回报（任务/发现/证据/建议，explorer，建议可省）；`plan-summary` 计划摘要（任务/判断/依据/方案/待定，planner，待定可省，完整草稿交付物例外）；`execution-report` 执行回报（任务/改动/验证/风险，executor，风险可省）；`verification-report` 验收回报（任务/结论/证据/复现，verifier，结论含 `VERDICT: PASS / FAIL / ENV-BLOCKED`，证据含 file:line/阻塞/未覆盖，完整报告例外）；`progress-heartbeat` 进度心跳（任务/阶段/进度/阻塞，协调者按需，阻塞可省）；`delivery-report` 交付汇报（任务/交付/验证/风险/后续，协调者→助理/用户最终总结，风险/后续可省）；`general-report` 通用回报（任务/结论/改动/验证/风险，默认回退/显式通用，改动/风险可省）。空的可选项整项省略。
- **5 型团队任务卡（仅是原生 `description` 的写法约定；官方 `team_task_*` schema 不改、宿主无自定义字段）**：`explore` 探索任务→探索回报（问题/范围/证据要求/边界，`writeScopes: none`）；`plan` 计划任务→计划摘要（决策/约束/交付/边界，`none`）；`execute` 执行任务→执行回报（目标/交付/验收/边界，`scoped`）；`verify` 验收任务→验收回报（复核对象/通过标准/复现要求/边界，`none`）；`general` 通用任务→通用回报（目标/范围/验收/边界，`optional`）。边界可省、未知 key 忽略、不校验不截断；`description` 首行 `【<中文任务卡名>｜回报：<回报模板中文名>（<report id>）】`，随后按字段顺序写 `字段：值`；任务卡首行声明默认回报模板，任务显式指定其他模板仍优先。
- **原生字段与状态分工**：`id` 由 Team 板生成，回报首字段「任务」填实际 task id 关联；`description` 按对应任务卡约定书写（可保留必要验收/边界细节但精简）；`subject` 写动作开头短标题，不写状态/owner/回报正文；`write_scopes` 是官方机器可读任务范围声明，仅作 advisory，不再是插件写域授权来源——探索/计划/验收建议 `[]`，执行与通用按任务填写。官方 `writeScopeWarnings` 仅比较 pending/in_progress 与其他 in_progress 的重叠，不阻断、不授权、不主动推送、不持久化；插件不复制 warnings、不按路径拦截。`blocked_by` 只放原生前置 task id，不重复进 description；`status`/`owner`/`ready`/`revision`/`writeScopeWarnings` 由 Team 板维护，不写进 subject/description，用 claim/release/complete/edit/set_dependencies/reassign/delete 等动作与 `expected_revision` CAS 更新。
- **选择优先级**：消息模板：有效显式 id/中文名 > 阶段（task→任务单、progress→进度心跳、plan→计划摘要、explore→探索回报、execute→执行回报、verify→验收回报、delivery→交付汇报）> 预设默认（assistant/coordinator→交付汇报、explorer→探索回报、planner→计划摘要、executor→执行回报、verifier→验收回报）> `general-report`。无效值/原型键安全忽略回退，不抛错。`assistant_create_coordinator` 的新建与普通复用都经 `taskMessage`/`renderReportInstruction` 按所选模板动态生成尾部回报要求：只有挂载 `session_send_message` 的 coordinator/explorer/executor 得到必须调用句，planner、verifier、assistant 以及非 live/未知/异常等未挂载该工具的复用只给模板字段说明；新建只允许 coordinator/explorer/executor，显式补投按信封原创建写角色，普通复用按 live 当前有效 preset 选五角色对应模板或 assistant→交付汇报，非 live/未知/异常回退通用回报；planner 与 verifier 的子代理结果经结算回投，assistant 与 coordinator 不写盘。任务卡按角色为提示层约定：explorer/planner/executor/verifier 默认用 explore/plan/execute/verify，其余以及无匹配时用 general；插件没有运行时任务卡选择器或导出 API，建任务时由模型按上述写法约定填写 `description`。
- **软约束与落盘只读边界**：正文尽量≤200字、任务卡/模板选择与落盘路径均为提示软约束，不设硬上限、不校验、不截断、不拒绝，证据需要可略超，不为字数删证据；旧四字段仅 `general-report`/通用任务默认回退。explorer/planner/verifier 的源码/配置/状态仍只读、挂载层仍禁 write/edit/apply_patch；超长回报/计划草稿/验收报告用 preset 级专用工具 `orch_write_report({slug,content})` 独占写当前 W 的 `.dsh-orch/reports/<role>-<slug>.md`（仅三者工具面可见且执行时按真实 preset 再校验；slug 1–64 位小写 kebab、不含角色/保留前缀与 .md，UTF-8 非空≤256KiB、无 NUL，逐级 lstat+realpath 防穿越/symlink/junction，返回相对 path/bytes/sha256，同名不覆盖）；executor 继续用常规写文件工具写 `executor-*.md`；assistant/coordinator/sentinel 不写项目文件或报告，只引用已有报告或让 executor 写。报告仅 md、在 gitignore 的 `.dsh-orch` 内不进 commit/tag/tarball；写后快照豁免 `.dsh-orch`，报告写入不使证据 stale、不刷新 lastWriteAt、不记违规、不写 state/evidence/violations。planner 完整计划草稿与 verifier 完整独立验收报告仍是交付物例外，可超 200 字但仍先给对应短摘要；不为字数删证据；回报末尾可另起一行〈依据的原则〉：<Principle Name>（改变的决定），属于同一提示层软约定，不新增模板字段、不解析、不校验、不截断。
## Bundle 拓扑
`cordis.patch.yml` 用一个 `cordis:group`（`dsh-orchestrator-bundle`）收口全部内容：

```text
dsh-orchestrator-bundle (cordis:group)
├─ orchestrator              package root，即 src/index.ts（内核入口：写任务门禁/受保护分支写后守卫/状态卡/门禁/看门狗/派发并发）
├─ orch-sentinel-runtime     独立轻量哨兵插件：src/sentinel/sentinel-plugin.ts（自有 13 键 Config 与运行时生命周期）
├─ orch-worktree-service     官方 worktree 服务（宿主已有同名行时 disabled），目录 .agents/worktrees
├─ orch-cabin                指挥舱工作区：启动时建目录并登记
├─ orch-assistant            静态预设（主会话助理）
├─ orch-coordinator          静态预设
├─ orch-explorer             静态预设
├─ orch-planner              静态预设（按需计划）
├─ orch-executor             静态预设
├─ orch-verifier             静态预设
└─ orch-sentinel             静态预设（独立零工具审视者，默认关闭）
```

顶层另有一行 `agent-team`，把官方 Team 板的 `defaultEnabled` 打开。整个 group 只安装/卸载一次；不要对共享宿主服务（`tools` / `agents` / `subagents` / `systemPrompt` / `worktrees`）加 `isolate`。宿主已有 worktree 行时，本包的 worktree 补位行禁用。自动记忆不随包安装或加载。

## 助理会话
`orch-assistant` 是主会话，不参与编排状态卡。它有三个自有工具（`assistant_list_workspaces`、`assistant_create_coordinator`、`assistant_answer_question`），也挂有官方只读技能工具 `skill`。根作用域的额外工具取决于实际宿主组合，完整范围见 [TOOLS](TOOLS.md#助理工具orch-assistant)；助理不挂文件或 Shell 工具。

- `assistant_list_workspaces`：从 `workspaceRegistry.list()` 返回 `{ id, title, path }`（最多 100 条），不做标题/路径匹配。助理与活跃分支查询共用 `src/host/context.ts` 的工作区目录解析：DSH `0.4.0-rc.1` 取默认环境主目录，旧宿主回退 `Workspace.path`。
- `assistant_create_coordinator`：`task` + `workspace_id` 新建会话，`agent_preset` 仅可选 `orch-coordinator`（默认）/ `orch-explorer` / `orch-executor`；`task` + `reuse_session_id` 向已有会话投递（与 `agent_preset` 互斥）；新建协调者和执行者可传 transport-only 的 `isolation?: { name, from? }`。工具描述与 persona 按四档表投影：纯只读传 `orch-explorer`；直接做档传 `orch-executor` 并优先传 `isolation`（未传按 `workspace_active_branches` 兜底，不调用 `orch_mode start/complete`，仍受写任务门禁、主分支/写后守卫与验证约束）；其余写任务省略 `agent_preset` 交协调者进入 W、按四档表判级后创建/分配 `in_progress` 任务派执行者（`write_scopes` 仅 advisory，执行者可自建/claim）。`workspace_id` 必须是 `assistant_list_workspaces` 返回的 id，不合法时返回可选路径。新建/复用投递前先经并发准入（`src/roles/dispatch-limit.ts`）：根配置 `maxActiveTaskSessions` 默认 4，每次派发热读；准入只读官方 `agents.list()`/`get()` 的 `status` 与 `session.header.origin`（复用准入成功后另只读一次 live 当前有效 preset 供消息渲染，不参与计数），统计除当前 caller 外宿主内所有 `running` 顶层普通会话（手动会话、`side`/`rewind` 计入，`origin='subagent'` 与 idle 不计），再加本插件启动窗口内的瞬时 token 得 `used`。新建、唤醒 idle 或冷复用取 token，满额或运行态不可读 fail-closed 在 create/prompt/权限/改名/账本前返回普通文本，不排队；向已 running 目标续派不取 token，仍只有一条 `mode:'queue'` prompt。token 与计数比较同步完成、无 await，`finally` 覆盖创建、权限切换、改名与 prompt 等待，在 prompt 结算后立即释放，之后才 best-effort 写哨兵关联账本；成功由宿主 running 接管，失败/抛错释放，不持久化、不设 TTL、不镜像 running 集合。

工作区归属、独立任务还是延续、何时问用户，全部由 persona 策略与模型判断；服务端没有启发式路由、没有会话映射表、没有完成监听。协调者、探索者与执行者用官方 `session_send_message` 按各自回报模板（探索回报/执行回报/交付汇报等）发回助理会话。掉这条汇报的风险见 [LIMITATIONS](LIMITATIONS.md)。新建协调者任务消息最前是进入 worktree 前置块：带 `isolation.from` 时给准确的 `enter_worktree({ name, from })` 调用，省略 `from` 只传 `name` 表示复用；未传 `isolation` 时给通用兜底（先 `workspace_active_branches` 选 base，base 以任务正文或用户确认为准，不猜，再 `enter_worktree` 一次）；进入后按四档表：直接做档跳过 `orch_mode start/complete`、直接派一个 executor（仍受写任务门禁、主分支/写后守卫与验证约束）；其余计划态先 `orch_mode start`，并在官方 Team 创建/分配任务、确保执行者持有本人 `in_progress` 任务后再任何写工作（`write_scopes` 仅 advisory，不按路径拦截），子代理继承同一 W 不再 enter/exit。随后才是任务正文，最后按目标/当前有效 preset 动态附对应回报模板要求（新建 coordinator→交付汇报、explorer→探索回报并追加原生回传段、executor→执行回报；普通复用读 live 目标的当前有效 preset 走同一渲染器，五角色各有模板、explorer 保留回传段、assistant→交付汇报，非 live/未知/异常→通用回报；只有挂载 `session_send_message` 的 coordinator/explorer/executor 得到必须调用句，planner、verifier、assistant 等未挂载工具的复用只给模板字段说明，planner 与 verifier 的子代理结果经结算回投，assistant 与 coordinator 不写盘；见[消息模板与团队任务卡](#消息模板与团队任务卡)）。explorer 不追加进入块；普通复用 `reuse_session_id` 不注入 enter 或隔离块，即便当前是 executor 也不追加兜底隔离；`isolation`、`agent_preset` 与复用互斥，非法组合报参数错误。协调者/执行者首投失败时，失败文案追加一行自描述补投信封 `[dsh-orch-retry:v1:<base64url(JSON)>]`：载荷只含原创建写角色与 `{name,from?}` 是否存在/精确值，普通复用 `task` 只有以保留前缀开头才被严格解码，畸形或缺正文在准入前报参数错误、零投递；合法信封只剥外层一次，原正文不 trim/转义/重排，再以原创建 preset 与坐标回放同一 `isolationInstruction` 与 `taskMessage`（不读 live 当前 preset、不新建/改权限/改名/选模型、只一次 prompt）；再次失败返回同一信封供手动重试。普通复用永不调用 `isolationInstruction`，无状态、不自动重试、不承诺恰好一次送达。

根工具 `workspace_active_branches`（`src/guard/worktree.ts`，`createActiveBranchesTool`）只读查询近 N 日活跃本地分支：入参 `workspace_id?` / `workspace_path?` / `days?`（1–365，默认 7），`workspace_path` 支持绝对路径或相对当前会话有效 cwd（都不传用有效 cwd），两者都传按规范化绝对路径严格相等；只列本地 `refs/heads`，窗口 `lastCommit >= now - days*86400000` 含边界，按提交时间降序、并列按名升序，主检出分支不带 `worktreePath`、linked worktree 分支带路径且不排除，超过 50 条截断并带 `truncated`；`workspaceRegistry` 经 `ctx.get` 可选读取（按 id 调用缺失时返回可读错误）。除零工具 `orch-sentinel` 外的六个预设默认可见，不在任何 deny 名单。

> v1.8.1 的「服务端冲突检测 + 预建 worktree」已在 1.9.0 按[开发标准 §2.3](DEVELOPMENT-STANDARDS.md#23-判例worktree-隔离下沉回官方工具v181-过重)下沉；服务端不查 git、不预建 worktree、不维护写冲突表或串行队列，隔离靠任务消息与协调者调用官方工具。仅为 `assistant_create_coordinator` 的并发准入只读官方 `agents.list/get` 运行态并暂占启动窗口名额，不加跨会话锁、不排队、不镜像 running 清单。worktree-first 后同一任务图共享 W，不同独立顶层任务各占唯一 W；并发与失败取舍见 [LIMITATIONS](LIMITATIONS.md)。

宿主注入的 `ctx.sessionController` 是 Host 服务、同时是 Remote 门面（`ctx.remote.session`，同一实现）：`prompt(request, signal)` 的第二参是 **AbortSignal**，按 `user` 生成来源（`rpcId = requestId`）。投递失败与创建失败分开报告：新建成功但投递失败时返回 sessionId、原错误与可复制的补投信封；显式补投再次失败时重带同一信封并仍只尝试一次。

`session.create` 不接受权限参数，新会话按部署默认权限出生。助理在创建成功后、投递前调 `ctx.get('permissionPresets').setPreset({ sessionId, preset: 'danger-full-access' })`，让协调者派出的子代理能跑 `git` 等需要完整权限的命令（宿主在派发时把父会话的沙箱模式与 `approval: never` 写进子会话）。`permissionPresets` 不进 `inject`：宿主缺这个服务或切换失败时仍照常投递，结果里带 `permission: 'default'` 与 `permissionWarning`；`reuse_session_id` 沿用目标会话当前权限，不改写。并发名额的暂占覆盖创建、权限切换、改名与 prompt 等待，prompt 结算后先释放再写账本；降低上限不取消或抢占已有 running，也不阻止向其续派。

回报链路只有一条：协调者、探索者与执行者用 `session_send_message({ session_id, message })` 向助理会话发消息。宿主把它投递为 `agent-message`（relay）来源的 next-step 消息；助理会话空闲时立刻开启新回合，忙碌时在当前回合的下一步边界插入。消息模板只是消息正文的提示约定，不新增协议、服务、解析或校验，投递链路不变。助理没有完成监听，漏调即漏报。

「指挥舱」是固定的全局工作区：`src/host/cabin.ts` 在启动时创建 `$DSH_HOME/state/orchestrator/workspace`（默认 `~/.dsh/state/orchestrator/workspace`），再 `resolveByPath` / `create(path, '指挥舱')` 幂等登记。失败只 `warn`，下次启动重试。新建主会话前，浏览器通过宿主 Connection 的只读查询取得固定目录唯一登记的 `workspaceId`，宿主只向 owner 返回 ID；缺失、歧义或等待期间会话目录／归档记录更新时不创建，提示重试。已有会话恢复不依赖这一步。

左栏「主会话」是客户端入口：`client/src` 由 vite 打成 `dist/client.js`（classic script，React 由宿主平台模块表提供），注册 `main` 面板与 `sidebar.panellist`；恢复逻辑在纯模块 `client/src/launcher-model.ts`，`launcher.tsx` 只保留 React 外壳。入口只认 `sessions.refresh()` 后 `phase === 'ready'` 的目录：有记录时仅沿用 `ids` 中存在、未归档、顶层且 `refreshProjections` 精确确认 `agentPreset === 'orch-assistant'` 的会话，记录不可读/损坏、目录或投影未知、目标缺失/归档/异 preset、打开失败均保留原记录并提示重试或从侧栏选择，不自动新建或覆盖。仅 `getItem === null` 时扫描顶层助理候选：唯一候选恢复、多个报歧义不猜、确认零候选才在指挥舱新建，打开成功且回读写入成功后才持久化；写入失败或他窗已写不覆盖，同上下文并发共用一次恢复；官方 `openSession` 同步 `void` 正常兼容。客户端还注册 `turnTail` 状态 chip（会话级五态）与 `settings.section`「智能编排」设置页：仍显示四组共 17 个可编辑字段，但按插件行与保存面拆成三张独立表单——根 `orchestrator` 的看门狗/并发表单管看门狗 3 键与派发并发 `maxActiveTaskSessions`（共 4 键），同根行的「预设模型」表单只读写 `presetModels`（七预设展示、五个可编辑，`client/src/settings-panel/preset-models.ts`，模型目录用于原生分组选择器显示名与可手填回退、失败降级），独立行 `orch-sentinel-runtime` 管哨兵 9 键与心跳 4 键（`protectDefaultBranch` 仍在 YAML）；每表只接受自己 owner 的完整键集，各自校验（有限正数/正整数、provider/model 成对）、各自保 draft/revision、只提交本行改动字段，「恢复默认」只对本表所属行暂存并以 `unset` 回落默认，全部经宿主 config editor 写入并随 volatile 热更新生效，见 `client/src/` 与[配置参考](CONFIG.md#保存与生效)。

## 子会话提问转发

`src/roles/question-forward.ts` 在 `src/index.ts` 里先于写任务门禁与写后守卫安装最外层 `tools/execute`：助理派发链上的会话调用 `ask_user_question` 时直接短路、不调 `next()`、不进宿主本地提问/`DELEGATED_CALLER`、不取受管根锁。归属按调用者（排除 `orch-assistant` 自身）先查进程内待确认边、再查派发账本最新直接边；仅 `origin:'subagent'` 时沿 `session.header.parentSession`（live `agents.get` 或 `sessionQuery.readSession`）逐层上溯，`side`/`rewind`/手工根/无账本一律原样 `next()`。`assistant_create_coordinator` 在 prompt 前登记待确认边（失败回滚到先前边、成功保留），账本成功后才追加；不改哨兵水位算法。

投递优先 `agents.get` → `sessionController.resolveAgent` 后 `agent.steer`（保留 `orchestrator-question-forward` 自定义来源），仅 resolve 不可用/报错才退回 `controller.prompt(mode:'steer')`；挂起 Promise 由 `assistant_answer_question` 校验源助理身份，并逐题按 pending 原题 `options`/`multiSelect` 与 Native Web 提交语义（推荐后缀剥离、单选 custom 覆盖 selected、多选 custom 补充、custom 去空白非空）整批校验后以原生 `{answers}` 结算；任一题无效整批拒绝并保留 pending。投递失败、默认 30 分钟超时、`AbortSignal`、主会话 `agent/disposed`、插件卸载均清理 pending、中止该次投递信号并返回 `isError` 的未回答安全失败，不伪造 `selected:[]`；待答只存进程内存；宿主 `controller.prompt` 跨过入口检查后无法撤回的残余见 [LIMITATIONS](LIMITATIONS.md#提问转发)。助理只新增 `assistant_answer_question` 与官方 `skill-filesystem`+`tool-skill`（默认技能目录只读正文，无 `tool-fs`/任意 `read`）；四个受管预设补挂官方 `tool-ask-user`。

## 内核模块
内核按领域分层：`src/index.ts` 是包入口；`src/host/` 宿主适配（context / agents / cabin / volatile-config），`src/roles/` 角色交互与报告，`src/guard/` 守卫、状态与仓储，`src/prompt/` 提示与提醒，`src/sentinel/` 哨兵与心跳。依赖方向：`index` 向各领域接线；`sentinel` → `prompt` / `guard` / `host`（哨兵为独立插件入口，不依赖 `index`）；`prompt` → `roles` / `guard` / `host`；`roles` → `guard` / `host`；`guard` → `host`。新增模块按职责归入对应目录，入口固定在 `src/index.ts` 以保持 `main` 契约。
| 文件 | 职责 | 依赖 |
|---|---|---|
| `src/host/context.ts` | 宿主类型、旧宿主 `tools.view` 补合并与工作区目录兼容读取 | `@deepseek-ai/dsh-*` 类型（devDependencies，钉 `0.4.0-rc.1`） |
| `src/index.ts` | 根 `apply()`：解析 `protectDefaultBranch`、看门狗 3 键、`maxActiveTaskSessions` 与 `presetModels`，注册写任务门禁、受保护分支写后守卫、状态卡（注入根 `presetModels` getter）、看门狗、`orch_mode`、`workspace_active_branches`；apply 绑定并在销毁时解绑派发并发根 getter | 其余内核模块、zod、worktree |
| `src/roles/assistant.ts` | 助理工具：列工作区、创建/复用协调者/探索者/执行者会话并投递首条任务；`isolation` 可用于新建协调者或执行者（协调者前置块、执行者既有中置块）；首投失败生成补投信封、显式复用严格解码后经同一 `taskMessage`/`isolationInstruction` 回放；普通复用经 `agents.livePresetOf` 只读 live 当前有效 preset；派发前经 `dispatch-limit` 并发准入，prompt 前登记提问待确认边并注册 `assistant_answer_question`；成功派发后只经中性派发账本记账，不引用哨兵模块 | `tools` / `sessionController` / `workspaceRegistry`、zod、agents、dispatch-limit、dispatch-ledger、question-forward |
| `src/roles/question-forward.ts` | 提问转发：最外层 `tools/execute` 拦截、账本/活边与 `parentSession` 归属、挂起与投递、超时/取消/销毁/卸载清理，以及 `assistant_answer_question` 的整批校验与结算 | `agents` / `sessionController` / `sessionQuery`（运行时 `ctx.get` 可选读取）、`node:crypto`、zod、dispatch-ledger |
| `src/guard/worktree.ts` | 根作用域只读工具 `workspace_active_branches`：近 N 日本地分支发现、窗口/排序/截断与 linked worktree 标记 | `node:child_process` / `node:fs`、zod、context、guards |
| `src/host/cabin.ts` | 启动时创建并登记「指挥舱」工作区（幂等，失败只 warn） | `workspaceRegistry`、`node:fs` |
| `src/guard/state.ts` | 状态 schema（阶段/证据/违规，不含写域）、`findRepoRoot` / `findStateRoot`（按当前检出根）/ `isLinkedWorktreeRoot`、原子读写、损坏恢复 | `node:fs`、zod |
| `src/guard/guards.ts` | 写任务门禁与受保护分支写后守卫：`tools/pre-execute` 对 executor 非豁免工具检查本人 `in_progress` 官方任务、任务水位与 Team 根；快照优化（一次 `show-ref --head` + 按候选跳过 check-ignore）、导航守卫/ensure 流水线、`read`/`glob`/`grep` 白名单、受保护分支判定、证据与违规提交、`tools/execute` 串行与 `tools/post-execute` block | `node:fs` / `node:child_process` / `node:crypto` / `node:path` |
| `src/guard/gitignore.ts` | 全局 git ignore ensure：按 `core.excludesfile`/XDG 解析、只追加缺失规则、保留原格式、同进程单飞；失败显式抛出 | `node:child_process` / `node:fs` / `node:os` / `node:path` |
| `src/prompt/prompt.ts` | 状态卡 provider（阶段 / 静态写任务提示 / 证据 / 角色护栏），按 `workingDirectory` 投影读当前 W 状态，不读 Team 投影；仅协调者每步重算并追加预设模型路由指引 | `context`、state、guards、preset-models |
| `src/prompt/preset-models.ts` | 预设模型路由：`presetModels` 宽松归一化、按预设解析 provider/model/reasoningEffort（仅受管子代理与哨兵，assistant/coordinator 永不产生路由）、渲染静态优先、未列出可继承或按技能自选的协调者路由指引 | `guards` 常量、volatile-config |
| `src/prompt/watchdog.ts` | 汇报超时提醒：`subagent/start` 建档、`subagent/end` 销档，定时巡检后向协调者 `followup` | `agents`、state 无关、`timer` |
| `src/sentinel/sentinel.ts` / `src/sentinel/sentinel-state.ts` / `src/sentinel/sentinel-protocol.ts` / `src/sentinel/sentinel-policy.ts` / `src/sentinel/sentinel-plugin.ts` / `src/guard/dispatch-ledger.ts` / `src/host/volatile-config.ts` | 独立插件入口 `dsh-orchestrator-sentinel`（bundle 行 `orch-sentinel-runtime`，`inject: []`）从既有默认值生成自有 13 键 Config/zod、承载 volatile 热更新启停、旧 `orchestrator.config` 兼容回落与经宿主 `configEditor` 的两步迁移；运行时核心原位保留：定时单飞、只读账本与私有状态、原始日志数据包与严格 JSON 协议、门槛/冷却/限频/退避；派发侧中性账本由助理写、哨兵只读（沿用 `sentinel-bindings.jsonl`）；两个入口共用 volatile 快照解包与 zod 默认回落校验；哨兵子代理不计入看门狗 | `agents` / `sessionQuery` / `agentPresets` / `subagents`（运行时 `ctx.get`，缺失 warn 降级）、`node:fs` / `node:crypto`、zod/schemastery |
| `src/sentinel/progress-watch.ts` | 进度心跳纯逻辑：确认进展/成功对外汇报提取、阶段与卡点判定、冷却上限、四字段短提醒 | `sentinel-state`（无 IO） |
| `src/sentinel/sentinel-surface.ts` | 为 `orch-sentinel` 保留旧宿主的继承工具过滤：预设 scope 执行 `tools.restrict({ allow: [] })`，不注册自有工具 | 预设 scope `tools` |
| `src/host/agents.ts` | 宿主 `agents` 服务与 `subagent/*` 载荷的通用反查（`agentById` / `parentSessionIdOf`）；共享当前有效 preset 读取 `effectivePresetOf(ctx,agent)`（经 `ctx.get('agentPresets').presetForSession(agent.session)`，异常/缺失/空值降级）与 `livePresetOf(ctx,id)`（`agents.get` 后同一判据，供助理普通复用；守卫与哨兵/心跳复用前者，只有守卫按既有规则回退 header） | 无运行时依赖（duck-typing，惰性 `ctx.get`） |
| `src/guard/team.ts` | 官方 Agent Teams 任务投影的只读适配：`teamProjectionOf`（`subagents.rootOf` → `root.session` → `sessionProjections.getProjections`）、`advanceTaskBoundary`（同 Team root 水位单调不减）、`writableTaskOf`（写任务门禁合格谓词）；不写、不缓存、不复制 overlap 告警 | `state` 类型 |
| `src/roles/communication.ts` | 8 种消息模板的目录、选择与纯渲染；5 型团队任务卡只是提示层 `description` 写法约定，没有运行时目录/选择/渲染；不解析、不校验、不截断 | 无运行时依赖 |
| `src/roles/dispatch-limit.ts` | 助理派发并发准入：热读 `maxActiveTaskSessions`，只读官方 `agents` 运行态加启动窗口瞬时 token，满额或运行态不可读 fail-closed | `context` |
| `src/roles/report-write.ts` | 预设级插件 `dsh-orchestrator-report-write`：只在 explorer / planner / verifier 的 preset scope 注册 `orch_write_report` | `context`、`report-writer` |
| `src/roles/report-writer.ts` | `orch_write_report` 工具实现：只读三角色独占写当前 W 的 `.dsh-orch/reports/<role>-<slug>.md`，校验 slug / 内容 / 大小，临时文件完整写入后同目录硬链接原子发布 | `node:fs` / `node:crypto` / `node:path`、zod、`context`、`guards`、`state` |

内核不注册任何 `task_*`、不写 SQLite、不维护队列、不监听 `agent/steer`；派发并发的瞬时 token 只覆盖 `assistant_create_coordinator` 的启动窗口，不是持久账本或调度器。模块边界：`state` 是 zod 边界与原子读写；`guards` 读公开 `agentTeam` 投影做写前门禁，并用 Git 子进程取前后快照、提交证据/违规，接线三条工具 Hook；`watchdog` / `prompt` 是事件或每步接线；`assistant` / `worktree` / `cabin` 负责异步会话、git 与宿主服务调用。除 `orch_mode`、写任务门禁与写后守卫的 fail-closed 结果外，失败只 `warn`，不阻断宿主工具链。

## 状态与状态根
```text
<repo>/.dsh-orch/
  state.json       # 版本、阶段、开关、任务边界、证据、违规、lastWriteAt
  evidence.jsonl   # verify / stale 审计（追加写，失败 warn）
  violations.jsonl # 违规审计，每条 { time, agent, reason, paths }
```

```ts
{ version: 1, active, phase, requireWorktreeOnParallel,
  evidence: [{ command, at, exitCode, stale }],
  violations: [{ time, agent, reason, paths }], taskBoundary?: { teamRoot, watermark }, lastWriteAt?, lastSubagentEndAt?, updatedAt }
```

- `phase`：`idle` / `plan` / `execute` / `verify` / `deliver`。`start` 把 `active` 置真并回到 `plan`，清空证据与 `lastWriteAt`；`complete` 成功后 `active=false, phase=deliver`；`cancel` 重置其余状态。三者都**保留** `violations` 历史。`orch_mode` 的 `action:"phase"` 只有 `orch-coordinator` 可调用，只能在 linked worktree 根、编排 active 时切换 `phase`；它不改 `active`，也不产生额外拦截。`requireWorktreeOnParallel` 是废弃持久化兼容位：schema/类型/default/读取保留以兼容旧 state，但 `start`/`cancel` 不再更新、`orch_mode status` 不再返回、不驱动保护，也不是保护开关。
- **状态根是当前检出根**。`findRepoRoot` 向上找 `.git`；linked worktree 的 `.git` 是指向 `<主仓>/.git/worktrees/<name>` 的文件，`findStateRoot` 返回该 W 根而不折回主仓（`isLinkedWorktreeRoot` 仅用于 orch_mode 写动作门禁与导航守卫）。协调者进入 W 后其子代理继承同一 W，因此共享该 W 的状态与证据；主仓与其它 W 各自独立、互不覆盖。
- 原子写：先写 `state.json.tmp` 再 `rename`。读失败或 schema 不合法时把原文件改名为 `state.json.corrupt-<ts>`，回落默认值，不抛错。
- 插件状态不含写域：`state.writeScopes`、`writeScopeSchema`、`orch_mode` 的 `scope` 动作/参数与旧自存/派生写域逻辑已删除；旧状态文件仍可读，残留 `writeScopes` 被 zod 忽略且下次写入自然丢弃。`start`/`complete`/`cancel` 都不维护写域。
- **方向与设计理由**：写域归官方团队任务的写域 advisory 与最小写任务门禁，不另造第二套授权或路径锁。`write_scopes` 只作官方 advisory 与任务范围声明，插件不按 `write_scopes` 路径拦截，也不按它放行或拒绝写工具；写任务门禁只读官方任务投影，写后守卫按前后快照发现净变化与受保护分支改动。
- **共享 worktree 写并发是约定，不是门禁**：同一 worktree 内的写任务串行，只读子代理可并行，确需并行写用不同 worktree。插件不加锁，也不按路径拦截。证据门禁是原因：同一 worktree 里并发的执行者会互相作废证据。
- **唯一门禁来源是官方公开 `agentTeam` 投影**。`src/guard/team.ts` 通过 `subagents.rootOf(caller)` → `root.session` → `sessionProjections.getProjections(root.session, ['agentTeam'])` 读取调用者 Team 根的 `{enabled,tasks,failure?}`；门禁要求任务数组中存在 `status === 'in_progress' && ownerId === 调用者 id` 的官方任务，且其数字 task id 高于当前检出根 `taskBoundary.watermark`、`teamRoot` 与调用者 Team 根一致（缺边界/无高于水位的合法数字新任务/Team 根不一致均 fail-closed；历史非数字 id 不否决同批合法新任务；恢复由当前执行者所属 Team 的协调者用自身当前 Team root 调 `orch_mode start/cancel` 重建（旧边界 Team 重建无效；目标被其他 Team active 占用先结束占用 Team）），空/畸形 `write_scopes` 也合格，不要求 `state.active` 或 `enabled`，不查路径。服务缺失、`rootOf/getProjections` 抛错、快照 `error`、投影缺失、`failure` 或 `tasks` 非数组均 fail-closed 拒绝；`team_task_*` 始终豁免，允许执行者自建/claim；每次调用现读，不缓存、不写、不复制 warning。
- **重启、撤销与 start**：门禁不依赖插件状态，重启后仍只读官方投影与当前检出根的任务边界；旧 `in_progress` 任务 id 不高于水位不能授权新任务；任务 `complete`/`release`、owner 变更或删除后下一次写调用立即被拒（`ORCH_TASK_REQUIRED`，工具体不执行）。`start` 另要求投影 `ok && enabled === true` 且本 Team 无遗留 `in_progress` 任务，防旧任务被当成本人活动任务。
- `violations` 最多 50 条，超过丢最旧；只存 `{ time, agent, reason, paths }`，不存命令或文件内容。`lastSubagentEndAt` 仅为旧文件兼容保留，本版不再写入。

## 写任务门禁与写后守卫
`src/guard/guards.ts` 接线三条 Hook。`tools/pre-execute` 先按当前有效 preset 判断：只有 `orch-executor` 的非豁免工具走写任务门禁；`read`/`glob`/`grep`、控制/报告/worktree 工具与 `team_task_*` 放行，未知写工具不豁免。调用者没有本人 `in_progress` 官方任务、任务 id 不高于当前任务水位、边界 Team 根不一致或投影/边界不可用时返回 `{kind:'deny', reason, info: ORCH_TASK_REQUIRED}`，工具体不执行、不读不写插件状态，说明写门禁完整口径（本人 `in_progress`、任务 id 高于当前边界水位、同 Team root）、`write_scopes` 仅 advisory、插件不按路径拦截，以及缺边界/旧任务由当前执行者所属 Team 的协调者用自身 root 调 `orch_mode start/cancel` 重建（旧边界 Team 重建无效；目标被他 Team active 占用先结束占用 Team）。`tools/execute` 再走程序工具守卫（assistant/coordinator/explorer/planner/verifier/sentinel 六个受限预设的 `run_code`/`cua_run_code` 返回 `ORCH_PROGRAM_TOOL_DENIED`；executor/非编排预设放行）、worktree 导航策略（任何角色 enter/create 先 ensure 全局 ignore；协调者额外限制二次 enter/active exit）、`parent`/非受管直通、`read`/`glob`/`grep` 白名单，最后对受管角色其余根调用走 `handleRoot` 写后守卫。`handleRoot` 按检出根串行（不同根并行）并在调用前后各取一次只读 Git 快照；`tools/post-execute` 在受保护分支净变化或写后守卫不可用时把调用 `block` 成 `isError`（`ORCH_WRITE_VIOLATION` / `ORCH_POSTCHECK_UNAVAILABLE`）。工具已执行，文件、提交与其它副作用都不回滚。

快照与判定：

- `git status --porcelain=v2 -z --no-renames --untracked-files=all` 列出脏/未跟踪路径；剔除路径段含 `.dsh-orch` 的基础设施条目，并把 `ls-files --stage -v -z` 中标为隐藏 flag（S/h/s）且磁盘上实际存在的路径并入候选（缺失的稀疏检出占位路径跳过，不送 `check-ignore`）。候选非空才跑 `check-ignore --no-index -z --stdin`，对非忽略路径取 `lstat` + 内容指纹（符号链接取目标串）；隐藏 flag 路径的值带 tag 与内容指纹。再加 `symbolic-ref -q HEAD`、去掉 tag 的 `ls-files --stage` 记录哈希（保留暂存对象 OID/mode/stage/gitlink，不按需跳过；索引 flag 变化只经路径指纹判定）与一次 `git show-ref --head refs/heads/main refs/heads/master` 取得 HEAD/main/master OID（初始仓无 HEAD 为 null、detached 有 OID 但 headRef 为 null、缺失分支为 null、错误 fail-closed）。干净快照通常 4 次 git 调用，脏候选 5 次。前后快照不同即净变化，同内容重写不算；已脏文件同调用内再改写也会被指纹抓到。不做 after 缓存为下次 before（外部并发/其它宿主的共享 refs 变化会被吞掉）、不把 spawnSync 改 async（本批保守保留同步与原有错误/超时语义），也不按命令参数猜安全跳过。
- **所有被 `.gitignore` 忽略的路径都豁免**（对候选 status 条目跑 `check-ignore --no-index -z --stdin`；候选为空时跳过）。已跟踪但匹配 ignore 的文件也按用户口径豁免，见 [LIMITATIONS](LIMITATIONS.md)。
- 路径段含 `.dsh-orch` 的文件**永远豁免**，不依赖仓库是否忽略该目录：插件状态、证据、违规日志与子代理报告都不算受管写入；每个 W 的 `state.json` 更新也不会误伤其它 W 或只读白名单调用。
- 非豁免路径的净变化都使旧证据失效并记入 `lastWriteAt`；违规条目**只**记录受保护分支：保护开启时调用前后任一侧 HEAD 在 `main`/`master`、或本地 main/master tip 变化记 `protected-branch`。不再有 `outside-scope` / `readonly-repo-state` 路径授权后检；旧 state 中这类历史记录只读保留。
- 保护开关 `protectionOn = protectDefaultBranch`（默认 true，显式 false 才放行），不要求编排开启；`requireWorktreeOnParallel` 不参与判定。`start`/`complete`/`cancel` 不触碰写域；写任务门禁不要求编排 active 或 Team enabled，按当前有效 executor、官方投影中本人 `in_progress` 任务、任务 id 高于当前任务水位且边界 Team 根一致判定。
- 检出根仍按**当前会话**解析：`originOf` 先用宿主 `workingDirectory` 投影取会话当前目录（W 内即 W 根），状态根 `findStateRoot` 就是该 W 根，不再折回主仓。写任务门禁不解析写入路径、不规范化 scope、不比较路径组件；任务范围由 `write_scopes` advisory 提示执行者自律。
- 四个受管角色都保留 `read`/`glob`/`grep` 与 Shell；只读三角色与协调者挂载层没有 `write`/`edit`/`apply_patch`，executor 保留全套写文件工具与官方 worktree 工具，Shell 与未知工具由后检兜底。名称级边界只挡根作用域继承的终端/外部控制工具（`&managedRootDeny`；不遮执行者挂载的 worktree 工具，可能留下后台或宿主外副作用），不再前置拦截命令内容。worktree 池与状态目录由全局 ignore ensure 保护，见 [LIMITATIONS](LIMITATIONS.md)。

提交结果（`commitOutcome`，与快照同在根锁内）：

- 有净变化或违规：把全部旧证据标 `stale` 并更新 `lastWriteAt`。违规条目只来自 `protected-branch`，按 reason 分组追加到 `state.violations`（上限 50）和 `.dsh-orch/violations.jsonl`；失败反馈保留原结果状态与输出，再列角色、违规路径/原因、不回滚与重新验证提示。
- 无净变化的成功前台 Shell 验证（调用方是执行者或验收者、命令命中验证模式、`exitCode === 0`、未超时、未中止、非后台参数）：追加一条 `{ command, at, exitCode: 0, stale: false }`，最多 50 条；编排已关闭时不记。
- 审计日志写入失败只 `warn`，不改变工具结果。
- before 快照失败（非 Git 目录、git 启动失败等）：工具**不执行**，直接返回 `ORCH_POSTCHECK_UNAVAILABLE` 并作废旧证据。after 快照或状态提交失败：保留已执行的原结果但由 post-execute 改成该失败码，旧证据作废。后检不可用一律 fail-closed。

识别的验证命令：`pnpm [-r] test|typecheck|build|lint`、`pnpm check:*`、`npm|yarn run test|typecheck|build|lint`、`bun test`、`node --test`、`tsc`、`vitest`、`jest`、`pytest`、`cargo test`、`go test`。正则只用于识别证据，不用于拦截。

## 证据门禁
`evidenceGate` 要求存在「未失效且 `at >= lastWriteAt`」的证据；否则 `orch_mode complete` 拒绝，并区分「从未验证」与「最后一次写入或违规后未重新验证」。证据失效由后检的净变化与违规提交触发，不再有单独的结果观察器；`subagent/end` 只用于看门狗销档，不参与门禁，也不写状态。

## 汇报超时提醒
`src/prompt/watchdog.ts` 只盯编排子代理（父会话预设是 `orch-coordinator`）：`subagent/start` 只带 `parentSessionId`，用宿主 `agents` 服务反查父 agent 建档（宿主事件没有第二个父对象参数），子代理预设也从 `agents.get(id)` 解析，取不到回退事件里的 `provider`。

表项存在 ⟺ 该子代理本次激活尚未结束：`subagent/end`（子代理结束/最终答复）是唯一的「已汇报」边，收到即删表项。定时器按 `idleWatchdogIntervalMinutes` 巡检，激活满 `idleWatchdogMinutes` 且未提醒过的表项，向父会话 `followup` 一条 `orchestrator-watchdog` 来源的 user 消息；每次激活最多一条。`agent/assistant-stream`、`tools/result`、`agent/status` 等活动事件不再参与判定。看门狗不取消子代理、不改 Team 板或 `.dsh-orch/state.json`。

## 独立哨兵审视（默认关闭）
独立入口 `src/sentinel/sentinel-plugin.ts`（bundle 行 `orch-sentinel-runtime`）的 `apply` 承载共享运行时生命周期：仅在 `sentinel || progressHeartbeat` 且事件服务可用时创建 `src/sentinel/sentinel.ts` 的运行时；构造不立即扫描，首个 tick 在 `sentinelIntervalMinutes` 后，单飞，关闭/卸载取消在飞，volatile 热更新即时启停，事件服务缺失 warn 降级不创建。配置优先级为新行显式键 > 旧 `orchestrator.config` 同名键 > 默认值；宿主有 `configEditor` 时启动后经 `editRow` 先写新行（保留未知键）再清旧行同名键，失败只 warn 且兼容回落继续生效，无 `configEditor` 只告警不写盘。助理新建/复用并成功投递协调者后经派发侧中性模块 `src/guard/dispatch-ledger.ts` 把 `{ sourceSessionId, targetSessionId, dispatchedAt, targetSeqAtDispatch }` 追加到 `$DSH_HOME/state/orchestrator/sentinel-bindings.jsonl`，哨兵插件只读、只取每个目标的最后一条绑定；文件格式与路径不变。哨兵审视只在 `sentinel=true` 时进入：目标须仍是精确 live 的 `orch-coordinator`、有 followup、所在检出根 `.dsh-orch/state.json` 只读窥视为 `active`；经 `subagents.startActivation({ provider:'spawn', agentPreset:'orch-sentinel', label:'sentinel', parent, prompt, delivery:'caller', signal })` 启动零工具子代理（每次启动前重读根 `orchestrator` 行 `presetModels` 的 `orch-sentinel` 路由；显式且成对时在请求中附带 `agentOptions: { provider, model, reasoningEffort? }`（camelCase，空思考强度不带键），继承时不带该键），仅接受 `stopReason='completed'` 的 `result.output` 文本。首次受 `sentinelMinAgeMinutes`；之后有新增进展须满 `sentinelRecheckMinutes`；无进展静默满 `sentinelStallMinutes` 才允许一次停滞审视；失败/解析失败/超时/投递失败按 15→30→60 分钟退避封顶，`sentinelMaxAuditsPerHour` 限制全局滚动小时真实模型调用数。在飞期间不轮询监视；超时、关闭或卸载仍会中止，结果回来须重验目标、当前 preset、最新绑定、来源目标版本 `goalRevision` 与 active，过期/取消/超时结果丢弃。
数据包 `buildSentinelPacket` 由来源真人 `user/message`、交接任务、目标进展与遥测组成，只带截断文本与方括号引用编号 `goal:S…` / `handoff:T…` / `progress:T…` / `telemetry:…`，总长受 `sentinelContextChars` 约束；reasoning、流式碎片与成功大输出不进包。`parseSentinelOutput` 严格校验单个 JSON 对象（只容忍单层代码围栏），未知字段、越界引用、超长等拒绝；每条 finding 为 `{ category: instruction|route|drift, severity: low|medium|high, confidence: 0..1, summary≤400, evidence 1..6, suggestion≤300 }`，最多 3 条。`selectNotice` 只让 `confidence>=0.75` 且 medium/high 合格，high 优先再置信度，每次最多选一条；同目标版本同类别在 `sentinelDuplicateMinutes` 内冷却，精确指纹（目标+版本+类别+证据集合）去重，每目标滚动小时受 `sentinelMaxNoticesPerHour` 限制。投递时先把判定/指纹/窗口落盘，再向协调者 `followup` 一条 `source.kind='orchestrator-sentinel'`、`form='notice'` 的只读建议（非命令；正文含结论、证据编号、置信度、风险与建议，不含详情路径；followup 失败回滚判定）；不再生成 `.dsh-orch/reports/sentinel-*.md`，旧文件原样保留。哨兵子代理不进入看门狗、受管子代理集合或协调者/助理白名单。

## 进度心跳（默认开启，纯本地）
共享 tick 在 `progressHeartbeat=true` 时先跑 `runHeartbeatScan`：不需要 `subagents`，不调用模型；依赖 `sessionQuery.readSession`、`agents.get`、`agentPresets.presetForSession`，缺服务 warn 一次后跳过。只处理已绑定、仍精确 live 的协调者、编排 state active 的目标；每轮读来源与目标原始日志，发送前重验绑定/在线/active。确认进展只认：非失败、已知且非沟通/控制类的工具结果，或 `source.kind='subagent-settled'` 且 `stopReason='completed'` 的子代理结算；`assistant/message`、工具调用、启动子代理、失败/重试、沟通控制工具与本插件通知都不算。成功对外汇报仅认目标日志中 `session_send_message` 的 `session_id` 精确等于绑定源会话且配对结果成功；其后的新确认进展才属于当前未汇报区间。
判定：距派发或最近成功对外汇报满 `progressHeartbeatMinutes`（默认 10）且有尚未催过的确认进展 → 阶段汇报提醒；否则自 max(派发、成功汇报、最后确认进展) 起满 `progressStallMinutes`（默认 20）且本无进展周期未催过 → 卡点说明提醒（同一周期只一次，不判定死锁）。失败与心跳通知不重置锚点，新确认进展只开新无进展周期，成功对外汇报才清零次数/冷却/阶段与卡点标记。同一无汇报间隔最多 3 次，`progressCooldownMinutes`（默认 15）为基数：第 1 次后等 15 分钟、第 2 次后等 30 分钟；次数与冷却只在 `followup` 真正入箱后记录，抛错回滚。提醒经 `source.kind='orchestrator-progress'`、`form='notice'` 只发协调者，固定四字段并硬限制 ≤200 字符，不再含详情路径或生成 `.dsh-orch/reports/heartbeat-*.md`，旧报告原样留盘；关闭或目标离开 active 后不再新增。

## 状态卡

`systemPrompt.context` 以 `order: 134` 注册一条 `orchestrator:v1-status`，每回合按宿主 `workingDirectory` 投影（`workingDirectoryOf(ctx, agent) ?? cwdOf(agent)`）定位当前检出根，对五个编排预设（coordinator / explorer / planner / executor / verifier）在编排开启时渲染；协调者与子代理各自读所在 W 的状态卡：

```text
## 编排状态（v1 Hook）
- 阶段：execute
- 验证证据：0 条新鲜 / 2 条失效（最后一次改动或违规后需重新验证）
- 本角色护栏：…
- 写入门禁：调用非豁免写工具前须持有本人 in_progress 官方任务且任务 id 高于当前任务水位（边界 Team 根一致）；缺边界/旧任务/Team 根不一致由当前执行者所属 Team 的协调者用自身 root 调 orch_mode start/cancel 重建（旧边界 Team 重建无效；目标被其他 Team active 占用先结束占用 Team）；write_scopes 仅 advisory，不按路径拦截；受保护分支与证据写后守卫仍生效。
```

不在编排中、或预设不是五个编排角色时返回空串。「验证证据」行保持 `N 条新鲜 / M 条失效` 计数格式，仅在没有新鲜证据且存在 `lastWriteAt` 时附「最后一次改动或违规后需重新验证」，有新鲜证据时不显示。五个编排角色的卡片在开启时按 `src/roles/communication.ts` 目录默认模板显示「当前回报模板：名称（有序字段）」（coordinator→交付汇报、explorer→探索回报、planner→计划摘要、executor→执行回报、verifier→验收回报）。状态卡只写静态规则：仅 `orch-executor` 带「写入门禁」提示（本人 `in_progress` 官方任务 id 高于当前任务水位、边界 Team 根一致、`write_scopes` 仅 advisory、不按路径拦截）；缺边界、旧任务或 Team 根不一致时由当前执行者所属 Team 的协调者用自身 root 调 `orch_mode start/cancel` 重建（旧边界 Team 重建无效；目标被其他 Team active 占用先结束占用 Team）这一恢复规则也归该字段，不属于 ROLE_HINT；不读取 Team 投影、不派生有效写域；受管 `orch_mode status` 也只看阶段/身份/近期违规摘要，不再返回 `writeScopes`/`writablePaths`/`readOnly`/`teamAvailable`。ROLE_HINT 保留安全护栏、流程例外与执行/验收角色的短技能触发指针（只点名先 `skill` 加载的原则索引/匹配工作流/`verify-<app>`，不内联定义）：协调者的四档判级（直接做跳过 `orch_mode start/complete`、仍受写门禁/主分支守卫/验证约束）/选 base/进入唯一 W/计划态 `start` 需公开投影可用且无遗留任务/write_scopes 仅 advisory/先看 list_agents/证据验收与〈进度心跳〉〈交付汇报〉可指定模板，executor 的继承 W/可自行 create/claim 写任务/完成、释放、删除后立即拒写/应守任务范围/〈执行回报〉任务指定优先/用常规写文件工具写长报告，verifier 的源码/配置/状态只读、仅可用 orch_write_report 写 verifier-*.md 报告/复核必审维度 change-size（改动量评估：文件数、行数等体量与需求或缺陷复杂度是否相称，过大须重评是否过度实现）与 project-standards（项目规范符合度：对照目标项目实际适用规范，区分符合、偏离与未覆盖）/最后写入后验证/〈验收回报〉VERDICT 与完整报告例外/沙箱复验建议。技能流程细节与正文仍不进系统提示，放在随包技能里；状态卡只负责压缩/重启后约束不丢。协调者 persona 只留核心决策，另带常驻判级、闸门、worktree-first 与技能路由（何时用 `skill` 加载 `grill-me` / `orch-plan` / `orch-execute` / `orch-model-routing` / `orch-verify` / `orch-memory`）：官方技能目录只有名称与描述，正文不会被自动读取，路由句只负责提示主动加载，不复制流程。需求属于「先确认」时先加载 `grill-me`；`orch-plan` 只在「先计划」档位派 `orch-planner`，直接做档直接派执行者。

## 官方面与预设

| 预设 | 挂载要点（非穷举，以 `cordis.patch.yml` 与 `docs/TOOLS.md` 为准） |
|---|---|
| `orch-assistant` | persona、time-context、`tool-registry-native`（0.3+ 条件 native 根）、官方 `skill-filesystem` + `tool-skill`（只读技能正文）、`ask_user_question`、本插件 `assistant` 模块（含 `assistant_answer_question`）、`preset-tools` deny（写工具 / Shell / 终端类 / `cua_run_code`[仅继承同名根工具，dsh-cua 私有注册遮不住] / `wait_agent` / `orch_mode` / `team_task_*`） |
| `orch-coordinator` | persona、agent-instructions、time-context、`tool-registry-native`（0.3+ 条件 native 根）、`ask_user_question`、只读 `tool-fs`（仅 `read`）与 `tool-fs-search`（`glob`/`grep`）、`schedule_*`、`present`、官方 `tool-session-control`（`session_send_message`）、`subagent`（spawn，允许四个子角色）、`subagent-control`、官方 `tool-worktree`（`enter_worktree`/`exit_worktree` 或 0.2.x `create_worktree`）、技能目录 `skills/coordinator`（含 `orch-model-routing`）、`skills/planner`、`skills/principles`（仅 `engineering-principles`）、compaction、`preset-tools` deny 名单 |
| `orch-explorer` | persona、agent-instructions、time-context、`tool-registry-native`（0.3+ 条件 native 根）、`ask_user_question`、`tool-fs` 只读（`read: true`；`write`/`edit`/`applyPatch: false`）、平台 Shell（`enableRunInBackground: false`、`promoteOnTimeout: false`）、`tool-fs-search`、`tool-web`、`tool-session-control`、`preset-tools` 窄 deny（`&managedRootDeny`）、compaction |
| `orch-planner` | persona、agent-instructions、time-context、`tool-registry-native`（0.3+ 条件 native 根）、`ask_user_question`、`tool-fs` 只读（仅 `read`）、平台 Shell（后台与 promote 关闭）、`tool-fs-search`、`tool-web`、技能目录 `skills/planner`、`skills/principles`、`tool-skill`、`preset-tools` 窄 deny、compaction |
| `orch-executor` | persona、agent-instructions、time-context、`ask_user_question`、`tool-fs` 全开（`read`/`write`/`edit`/`applyPatch`）、平台 Shell（后台与 promote 关闭）、`tool-fs-search`、`tool-worktree`（`enter_worktree`/`exit_worktree` 或 0.2.x `create_worktree`）、`tool-todo`、`tool-web`、技能目录 `skills/worker`、`skills/principles`、`tool-skill`、`present`、`tool-session-control`、`preset-tools` 窄 deny、compaction；有意不挂 `tool-registry-native`，继承宿主根 |
| `orch-verifier` | persona、agent-instructions、time-context、`tool-registry-native`（0.3+ 条件 native 根）、`ask_user_question`、`tool-fs` 只读（仅 `read`）、`tool-fs-search`、平台 Shell（后台与 promote 关闭）、技能目录 `skills/worker`、`skills/principles`、`tool-skill`（按需只读加载 `karpathy-guidelines` 与 `engineering-principles`）、`preset-tools` 窄 deny、compaction |
| `orch-sentinel` | 仅 persona、条件 native 根（`allow: []`，0.4.0-rc.1 隐藏全部工具）、旧宿主继承过滤 `sentinel-surface`；不挂工具插件或 `preset-tools`，不在协调者/助理白名单或受管子代理集合 |

工具可见性由预设挂载、`preset-tools` 对继承项的过滤与宿主工具根共同决定。协调者用 `&readOnlyDeny`，助理用内联名单，四个受管子代理共用 `&managedRootDeny`，只遮终端和外部控制类根工具，不遮 Shell、文件或自挂的 worktree 工具。只读三角色与协调者通过 `tool-fs` 挂载关闭写工具，执行者仍有完整写工具；写任务门禁检查 executor 是否持有本人 `in_progress` 官方任务、任务 id 高于当前任务水位且边界 Team 根一致，不按 `write_scopes` 路径拦截，受保护分支由 Git 写后守卫发现且不回滚。六个受限预设使用就近 native 根遮原生 PTC；DSH `0.4.0-rc.1` 哨兵另用空名单隐藏 Agent 自身注册的工具，旧宿主则靠 `sentinel-surface` 遮继承项。五个非哨兵受限预设仍可见 Desktop 私有 CUA，但程序调用到达执行守卫时会被拒绝。详情及宿主降级见 [DSH-BUILTINS](DSH-BUILTINS.md#预设agent-preset与工具作用域) 与 [LIMITATIONS](LIMITATIONS.md#后检不是沙箱)。

## 随包技能

| 目录 | 技能 |
|---|---|
| `skills/coordinator` | `grill-me`（需求澄清）、`orch-memory`（仅当前模型看得到相应 `memory_*` 工具时用）、`orch-plan`（按需计划与计划预算）、`orch-execute`（波次、派发硬规则、任务 description 与回报格式）、`orch-model-routing`（未配置静态路由时按任务难度自选模型与思考强度）、`orch-verify`（按证据验收，必要时独立复核） |
| `skills/planner` | `plan-protocol`（机制分析、不变量与入口矩阵、计划草稿与报告格式） |
| `skills/worker` | `executor-protocol`（执行者写任务门禁、隔离、自测、〈执行回报〉模板结算与长报告落盘）、`karpathy-guidelines`（写码纪律） |
| `skills/principles` | `engineering-principles`（原则索引与署名约定；叶子定义加载 poteto 的 `principle-*` 技能，插件不随包复制）。工作流/playbook 直接使用 poteto（`bug-fix`、`refactoring`、`perf-issue`、`prototype`、`create-verification-skill`、`feature` throughput checkpoint） |

技能通过官方 `skill-filesystem` 的 `customSkillDirs` 指向包内目录，由 `tool-skill` 加载；插件不再自己解析 SKILL.md、不注册 `ctx.skills`。其中 `skills/principles`（仅 `engineering-principles` 索引）由协调者、计划者、执行者与验收者四个角色通过各自的 `customSkillDirs` 共享挂载；poteto 的 `principle-*` 叶子与 `poteto-mode/playbooks/*.md` 由角色按需用 `read` 打开（叶子带 `disable-model-invocation`，不能用 `skill` 工具加载）。

七预设的 persona 只保留影响核心决策的必要信息与安全不变量，细节下放：assistant 不随包专属技能（仅挂官方 `skill-filesystem`+`tool-skill` 读用户/项目技能正文，无 `tool-fs`/任意 `read`/写/Shell，不能打开 `resourceBase` 下附件），分级、工作区/base 选择、isolation 与续派/汇报细则在 `src/roles/assistant.ts` 的工具 description 与 schema；coordinator 的流程在 `grill-me` / `orch-memory` / `orch-plan` / `orch-execute` / `orch-model-routing` / `orch-verify`，协调者与计划者都用 `plan-protocol` 及共享的 `skills/principles`（仅 engineering-principles 索引；叶子原则按 DSH adapter 用 read 打开 poteto 的 principle-* 文件（勿用 skill）） 按需技能，executor 在 `executor-protocol` 及共享的 `skills/principles` 按需技能；explorer 不挂技能，证据分级与只读自含 persona；verifier 的审查项同时由常驻 persona 与运行时状态卡护栏承载（`src/prompt/prompt.ts` 的 ROLE_HINT 输出稳定维度 `change-size` / `project-standards`，仅 verifier 携带并由 prompt 测试按渲染结果断言），需要简化与外科手术式改动的判据时按需用 `skill` 加载随包 `karpathy-guidelines`（通用写码准则，提供不了改动量阈值或项目规范清单，项目规范仍以目标项目实际规范为准），也可按需加载共享的 `engineering-principles` 原则索引；sentinel 不挂技能，细则随运行时数据包下发，persona 只留角色、三把尺、证据引用与严格 JSON 纪律。

## 失败与降级

- `ctx.on`（事件服务）不可用：根 warn，写任务门禁、受保护分支写后守卫、提问转发、导航守卫/ensure 流水线与看门狗都不注册，受管子代理的写工具不会被门禁拦截、受保护分支改动不会被发现，子会话 `ask_user_question` 保持宿主原生/`DELEGATED_CALLER` 语义，协调者二次 enter/active exit 与 enter 前 ensure 也不在 Hook 层执行；`orch_mode` 仍可注册（写动作门禁与 ensure 仍在工具内），`complete` 会因无证据而拒绝。独立哨兵插件在开关启用但缺 `ctx.on` 时同样 warn 并保持不创建运行时（两开关都关时不告警）；运行时初始化抛错只 warn 降级，不阻塞根插件或宿主工具链。
- `systemPrompt` 不可用：warn，状态卡不注入。
- 状态文件损坏：改名留证并回落默认值，工具不报错。
- 后检内部异常：快照或状态提交失败一律按 `ORCH_POSTCHECK_UNAVAILABLE` fail-closed；只有审计日志追加失败与 `logger.warn` 本身被吞掉，不改变工具结果。
- 宿主版本不在 `engines.dsh` 区间：宿主拒装或启动禁用，插件侧没有兜底。

## 官方依赖的加载与降级

- 共享宿主服务在根作用域补位，不加 `isolate`。`orch-worktree-service` 用 `ctx.loader.entries()` 在组合阶段判断宿主是否已有同名行（不能查 `ctx.get('worktrees')`：同级行并发激活，服务可能尚未注册）。编排不探测、加载或提示自动记忆插件，记忆只取决于当前会话可见的工具。
- 硬依赖进 `inject`（根 `tools` / `systemPrompt`；独立哨兵插件 `inject: []`，不把可选服务写成硬依赖；助理 `tools` / `sessionController` / `workspaceRegistry`；指挥舱 `workspaceRegistry`；agent-team 等官方预设）；可选增强走 `ctx.get`：`agents`、`workingDirectory`、`permissionPresets`、`workspaceRegistry`（`workspace_active_branches` 按 id 查询时可选）、哨兵运行时的 `subagents`/`sessionQuery`/`agentPresets`、迁移用的 `configEditor`；`loader` 缺失或失败按模块降级/报错，但插件不崩。
- `!!js` 求值、重复 service、预设内 `isolate`、手动排障与测试覆盖见 [DSH-BUILTINS 的依赖与加载](DSH-BUILTINS.md#依赖与加载)。
