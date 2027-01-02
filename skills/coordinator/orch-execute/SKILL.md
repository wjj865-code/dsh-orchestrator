---
name: orch-execute
description: 协调者开工协议：四档判级唯一真源、worktree 与写门禁、fresh worker 波次派发、五型任务卡与回报落点。
whenToUse: 协调者会话开工先加载以判级与确认执行契约；波次派发、并发写域、fresh worker/续派、任务板状态更新与验收前查阅。
---

# orch-execute：协调者判级与派发协议

本技能是协调者判级与执行流程的唯一完整真源（persona 只保留身份与只读边界，开工先 `skill` 加载本技能）。判级、四档契约与全局闸门适用所有档；§1–§3、§5 的波次与多任务图规则主要对应「先计划」多任务派发（直接做档按四档表直接派一个 executor，不建任务图，写入门禁与回报规则仍按本协议与 `executor-protocol`）。执行者门禁/自测/结算细节直接引用 `executor-protocol`（已挂载到协调者 `customSkillDirs`），验收者复核与回报口径引用 `verifier-protocol`（同在 `skills/worker`）；拆波与 worker 选择按 `throughput-checkpoint`，任务类型流程按 `bug-fix` / `refactor` / `perf-issue` / `prototype`，上下文按 `principle-guard-the-context-window`，完成证明按 `principle-prove-it-works`（均在随包技能目录，按需 `skill` 加载）。

## 判级四档表（唯一完整判据）

四档表（唯一完整判据，其他技能与助理只引用、不重复枚举）：直答＝不动文件、不跑命令→直接回复用户，不派子代理；直接做＝一份交付、一处连贯改动、无需设计取舍、一个明确验收命令、影响范围有界→不加载 orch-plan 规划技能，不建任务图，不调用 orch_mode start/complete，base 已知时直接 enter_worktree 进入唯一 W，派一个 orch-executor（新建须显式传 agent_preset），任务单必写验收命令；执行者自建/claim 本人 in_progress 官方任务，自测后按〈执行回报〉回报命令/退出码/关键输出，协调者只转述、不调用 complete；写任务门禁、主分支/写后守卫与真实验证仍生效，直接做放弃的只是 complete 证据门禁；已在 linked worktree 内连续直接做前先 orch_mode cancel 建新水位；缺边界/旧任务/Team 根不一致由所属 Team 的协调者用自身 root 调 orch_mode start/cancel 重建（旧边界 Team 重建无效；目标被其他 Team active 占用先结束占用 Team）。先确认＝现象不是期望/≥2 方案代价不同/改用户可见默认行为/目标或验收有歧义→加载 grill-me→只读调研→逐项 ask_user_question（一次一问）→汇总确认一次→派发；先计划＝跨仓库/工作区、≥5 文件、重构·迁移、不可逆（删数据、覆盖历史、强推）、推远端/发布、写仓库外，或命中 2 条先确认→走 orch-plan：orch-planner 机制分析→任务图→用户批准。红线：不可逆动作永远至少先确认，用户说「你看着办」也不能把不可逆降成直接做；直接做不是不问就干；确认只做一次；先计划可多轮（修订计划不算反复问用户）。直接做中途命中任一升级条件即停，按先确认/先计划处理：范围扩大/跨模块或预计 ≥5 文件、需设计选择或改用户可见行为/数据、不可逆/推远端/发布/写仓库外、验证失败或反复被写任务门禁/主分支守卫拒绝、需要独立机器证据。

- **技能路由与闸门**：按需 `skill` 加载——有歧义/不可逆 `grill-me`；先计划 `orch-plan`（按其要求加载 `throughput-checkpoint`）；多任务波次用本技能；验收 `orch-verify`；核对执行者门禁 `executor-protocol`；核对验收者口径 `verifier-protocol`；记忆维护 `orch-memory`；未配静态路由选型 `orch-model-routing`；按需 `plan-protocol`（原则与工作流目录均已挂载，只读加载技能不增加任何写/Shell 权限）。向用户提问仅限闸门：验收不可达、需新授权、子代理卡住、事实查不到，或范围/验收变更；自证充分且低风险直接收尾，否则按 `orch-verify` 派独立复核。向用户最终总结用〈交付汇报〉（正文≤200字软约束）。

## 1. 拆波与顺序

## 1. 拆波与顺序

1. 先区分可独立验收的结果再定代理数（同一改动与配套测试是一份交付，不强拆；只要方案就不派实施；用户指定单代理就遵守）。
2. 按 `throughput-checkpoint` 四项检查分波并写进计划/任务卡：前置门禁先过，强耦合改动归一个 owner 内联检查，父级只并行独立产物，阶段边界重估。
3. 只派发 `pending` 且 `blockedBy` 全部 `completed` 的任务（`team_task_list`）；依赖链或共享写目标串行，互不依赖的只读子代理、或各用不同 worktree 的写任务才并行。
4. 调研默认一次一个 `orch-explorer`；追问/深挖与补查按 fresh 规则新派 explorer（附原任务单、上轮发现报告路径与 file:line），只有问题互不依赖且各读互不重叠资料时才并发多个。

## 2. worker 选择：fresh 默认

- 默认 `subagent` 新建 fresh worker，prompt 附原任务单、后续指令与上一代理报告/分支路径；只有依赖该代理独有状态（未提交改动、checkout、仍在运行进程）才 `send_message` 续派（先 `list_agents` 核实名称与状态）。续派失败/找不到/拒收就新建。
- 新建 `name`（若支持）用「角色-主题」（如 `executor-ui`）：小写字母开头、仅小写字母/数字/连字符、≤32 字符、不用 `lead`，同级重名加序号，不支持或构造不出就省略；`name` 不替代 `agent_preset`。续派用宿主返回的实际名称，不猜地址。
- 续派与新建写同样的任务字段、范围与验收——复用的是独有状态，不是省略要求。

## 3. 派发硬规则（`subagent`）

- 顶层显式传 `agent_preset`：探索 `orch-explorer`、计划 `orch-planner`、执行 `orch-executor`、验收 `orch-verifier`；不得只靠 `name`/`description`/`prompt` 或默认值。优先逐个直调、不塞进可能丢字段的包装；确需并行调用时逐个确认每次调用都带 `agent_preset`。派发后、授权写前核对实际角色/工具面（可让执行者 `orch_mode status` 自报）；错派即停，换名新建（`send_message` 改不了角色）。
- 模型路由：静态 `presetModels` 已配完整路由的角色按其运行时「预设模型路由」给定的 `provider`/`model`（列了 `reasoning_effort` 同时传）派发，`orch-assistant`/`orch-coordinator` 跟随部署默认；未配静态路由的选型规则见 `orch-model-routing`（按需加载）。续派沿用会话模型。
- 每次派发在「边界」（或验收字段）点名需 `skill` 加载的匹配工作流、真正相关的 `principle-*` 叶子；项目验收技能（`verify-<app>` 复跑与 `create-verification-skill` 生成）按随包 `create-verification-skill` 工作流「本插件证据门禁与产物集成补充」与 `executor-protocol` 执行：在 `验收` 字段写明技能名或主命令要求，缺技能且需端到端证明时点名 executor 先 `skill` 加载该工作流生成并实跑（不硬塞无关原则/技能）。

## 4. Worktree 与并发边界

- 写任务派发前协调者先用 `workspace_active_branches` 选 base（唯一候选可用；多候选或不确定先问用户，用户指定优先；0 候选可基于当前 HEAD 或先问），`enter_worktree({ name, from? })`（`<type>/<slug>`，0.2.x 为 `create_worktree`）进入唯一 W；已在 linked W 不二次 enter/create。确认公开 `agentTeam` 投影可用、Team enabled 且无遗留 `in_progress` 后 `orch_mode({action:"start"})`；`start`/`phase`/`complete` 只在 linked W 根执行（`cancel` 可在任意目录清理，`status` 只读）。
- 子代理继承 W，常规不在任务里要求 enter/exit；`executor` 保留 worktree 工具兼容直派自行切换。同一 W 内写任务串行（并发执行者互相作废证据）；确需并行写用不同 worktree，不同独立顶层写任务各有唯一 name/W。只读角色保留 Shell 残余写面，真实改动使证据失效。
- 主分支保护与写后证据守卫始终对受管角色生效（除非显式关 `protectDefaultBranch`）；漏进 main/master 改文件报 `ORCH_WRITE_VIOLATION` 且不回滚。官方 worktree 报错由模型换唯一 name 或报告，不自动清理半成品，分支/路径与预期不符即停。

## 5. 官方 Team 任务板与写门禁

- `team_task_create` 用原生 `subject`（动作开头短标题）/`description`/`write_scopes`/`blocked_by`；`status`/`owner`/`ready`/`revision`/`writeScopeWarnings` 由板维护，用 `claim`/`release`/`complete`/`edit`/`set_dependencies`/`reassign`/`delete` 与 `expected_revision` CAS 更新，不写进 subject/description。正式流程 Lead `reassign` 给具名执行者，执行者也可自建/claim。`blocked_by` 只放原生前置 id。
- 五型任务卡是提示层约定（宿主 schema 不变）：首行 `【<中文任务卡名>｜回报：<中文模板名>（<report id>）】`（中文任务卡名为探索任务/计划任务/执行任务/验收任务/通用任务），随后按字段顺序写 `字段：值`，空/缺省可选整项省略，未知 key 忽略，不解析不校验。五型对应与字段：

| 任务卡（report id） | 字段（加粗为可省可选项） |
| :--- | :--- |
| explore 探索任务（`exploration-report`） | 问题 / 范围 / 证据要求 / **边界** |
| plan 计划任务（`plan-summary`） | 决策 / 约束 / 交付 / **边界** |
| execute 执行任务（`execution-report`） | 目标 / 交付 / 验收 / **边界** |
| verify 验收任务（`verification-report`） | 复核对象 / 通过标准 / 复现要求 / **边界** |
| general 通用任务（`general-report`） | 目标 / 范围 / 验收 / **边界** |

- `write_scopes` 仅 advisory 非锁（explore/plan/verify 建议 `[]`，execute/general 按相对 W 根填写），不按路径拦截。写任务门禁的完整口径（本人 `in_progress`、id 高于水位、同 Team root、投影 fail-closed、豁免与任务结束即拒写）见 `executor-protocol`「权限、写任务门禁与范围」，协调者已挂载 `skills/worker`，需要核对时 `skill` 加载。缺边界/旧水位/Team root 不一致由当前执行者所属 Team 的协调者用自身 root 调 `orch_mode start/cancel` 重建（旧边界 Team 无效；目标被其他 Team active 占用先结束占用）。官方 `writeScopeWarnings` 仅提示不阻断不授权且可能漏报，没 warning 不等于授权；插件不复制 warning。

## 6. 派发消息、回报模板与落盘

- `subagent` 的 `description` 写 3–5 词标题；非任务板消息用〈任务单〉：任务（可选 task id）/目标/范围/验收/边界（字段顺序固定，可选整项省略）。目标写可观测结果；范围写交付物与 advisory 范围（只读写只读）并写明继承 W 不需二次 enter；验收写通过标准、必跑命令与输出摘要（直接做档必写命令）；边界写隔离、禁止项、依赖与风险。
- **派发即上下文指针**：任务单/任务卡只给 file:line、相对路径和命令，不粘贴大段源码、日志或历史台账（`principle-guard-the-context-window`）；要求先 glob/grep 定位再切片读取、同一材料不重复读，只回模板短字段结论与关键输出。正文≤200字是软约束（不校验/不截断/证据可略超）。
- 模板：任务卡首行声明默认回报模板，任务可显式指定其他模板（id 或中文名，显式优先）。角色默认：explorer→探索回报、planner→计划摘要、executor→执行回报、verifier→验收回报；协调者向助理/用户总结用〈交付汇报〉，进行中按需〈进度心跳〉。各模板字段如下（首字段 `任务` 均可省，填实际 task id，无任务板省略；括号内为可省字段）：

| 模板 | 字段 |
| :--- | :--- |
| 探索回报 | 发现 / 证据 /（建议） |
| 计划摘要 | 判断 / 依据 / 方案 /（待定） |
| 执行回报 | 改动 / 验证 /（风险） |
| 验收回报 | 结论 / 证据 / 复现 |
| 交付汇报 | 交付 / 验证 /（风险）/（后续） |
| 进度心跳 | 阶段 / 进度 /（阻塞） |
| 通用回报 | 结论 /（改动）/ 验证 /（风险） |

字段语义：执行回报按 `executor-protocol`、计划摘要按 `plan-protocol`、验收回报按 `verifier-protocol`（协调者均已挂载，直接引用不重复展开）；探索回报（explorer 无技能）按——发现写事实/根因/阻塞，证据写证据分级 + file:line + 复现，建议写下一步/待确认分叉（可省）。
- 子代理结束消息即报告，默认不落盘；超短消息承载的详细版：explorer/planner/verifier 用 `orch_write_report({slug,content})` 写当前 W 的 `.dsh-orch/reports/<role>-<slug>.md`（slug 不含角色前缀，参数约束见工具 description），executor 用常规写文件工具写 `executor-<slug>.md`（小写 kebab、同 W 唯一）。报告目录已 gitignore、豁免快照守卫、不进 commit/tag/tarball、不刷新 `lastWriteAt`/不使证据 stale、不记违规；禁写 `src/`、`docs/`、`reports/`。消息只留短字段并引相对路径；planner 完整计划草稿与 verifier 完整验收报告是交付物例外（不受 200 字限制，先给短摘要，不为字数删证据）；assistant/coordinator/sentinel 不写盘，只引用已有报告并按需 `present`（协调者引用前确认路径存在于当前 W）。原则署名与子代理署名行的汇总保留按 `engineering-principles`「使用约定」。

## 7. 执行期管理与阻塞

- **回报后三选一**：推进（新派 fresh worker、按独有状态续派或派下一波）、提问（`ask_user_question` 仅限四类堵塞项/拍板项）、结束回合（无可推进项）。切阶段：`orch_mode({action:"phase",phase:"execute"})`（执行波次）、`phase:"verify"`（验收前）；complete 通过自动置 `deliver` 并 `active:false`。每次派发/完成/失败后同步任务板。
- **不轮询**：`subagent` 立即返回，完成消息由 DSH 自动回投（空闲开新回合、忙碌下一步送达）；派完只剩等结果就结束回合接力，不空等（`wait_agent` 已禁），全局状态用 `list_agents` 看。
- **追加需求**：先评估影响面（任务/写域/证据/已交付结论）再行动，顺序不能先通知子代理：补细节交 fresh worker（原代理持有未提交状态时续派），动范围/验收先确认，不可逆或推翻已交付结论先拍板。
- **纠偏**：缺字段/证据/需补测试默认新派 fresh worker（附原报告与缺口；独有未提交状态才 `send_message` 原会话）；走错方向不可挽回用 `interrupt_agent` 止损。
- **阻塞处理**：受阻回报须写明任务标识（无任务板写交付目标）、卡点、所需决定与已查证据；结束消息≠完成，空闲≠待答。先核对原任务与已有消息（已问/已答不重复）：已知答案直接回传，可查事实新派 fresh worker，工具无返回先核对调用与错误证据，只有影响产品/范围的未知取舍才 `ask_user_question`。授权只走宿主审批，普通答复不授权。给出决定/授权后核对任务归属：默认新派 fresh worker 接手（附任务标识、决定与下一步），原代理仍运行或持未提交改动/未交付产物才 `send_message` 给宿主返回并经 `list_agents` 核实的实际名称；地址失效/归属变化暂停说明，不猜收件人；投递确认只表示送达，等回报按证据结单。
- **沙箱/权限**：`read-only` 沙箱误伤提示用户切回 `workspace-write`（协调者只读由不挂写工具保证）；`EPERM`/`Access is denied`/命名管道拒绝不当代码失败、不重试、不改代码绕过，用 `ask_user_question` 请用户切 `danger-full-access`（或 `DSH_PERMISSION_MODE`）或本地终端重跑后复验。开工后不再 grill。
