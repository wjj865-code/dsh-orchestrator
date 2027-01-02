---
name: orch-execute
description: 按依赖波次派发子代理执行任务图：默认新派 fresh worker（subagent），只有工作依赖原代理独有状态（未提交改动、checkout、仍在运行进程）时才 send_message 续派；有依赖的串行，同一 worktree 内写任务串行，只读子代理可并行，确需并行写时用不同 worktree；波次边界按 throughput-checkpoint 四项检查（强耦合改动归一个 owner，父级并行只给独立产物）；协调者先用 workspace_active_branches 选 base 并进入唯一 worktree，再派发继承同一 W 的子代理；团队任务板按角色五型任务卡（探索/计划/执行/验收/通用）写原生 subject/description/write_scopes/blocked_by 并按 Team 板动作与 expected_revision CAS 更新状态，派发/非任务板消息用〈任务单〉，回报首字段为可选任务 id、其余字段按对应回报模板，长详细版由执行者落 .dsh-orch/reports/ 后只引用相对路径。
whenToUse: 「先计划」档批准后任务图已经就绪、准备按波次派发 fresh worker，或一批任务在并发运行中需要协调波次推进、并发写域、续派与状态更新时；直接做档不加载本技能（判据与契约见协调者常驻四档表）。
---

# orch-execute：fresh worker 默认、依赖定串并、协调者先进入一次、回报只给决策

目标：用最少必要的新 worker 安全推进任务图：默认派 fresh worker（附原任务单、后续指令与上一代理的报告/分支；Fresh subagents 规则见 `throughput-checkpoint`），有依赖就串行，只有互不依赖且写域不重叠的任务才并行；强耦合改动（同一功能、一次迁移）归一个 owner 并在任务里内联 throughput-checkpoint 四项检查，父级并行只给能独立验收的分片（审计、交叉调查、独立产物）；协调者在派发任何写任务前用 `workspace_active_branches` 选好 base、调用官方 `enter_worktree` 进入唯一 worktree W 并开启编排；同一任务图的子代理继承 W，常规无需再 enter/exit（executor 仍保留官方 worktree 工具，兼容直派自行切换）；派发时写清〈任务单〉与回报模板、验收要求，收回来的报告只留对应模板的短字段结论与必要证据。

本技能只用于「先计划」档批准后的任务图波次派发、并发与续派；直接做档不加载本技能（判据与契约见协调者常驻四档表），由协调者直接 enter_worktree 后派一个 `orch-executor`。

## 首次派发前

先区分可分别验收的结果，再选代理。多份交付分别明确证据、依赖和写域，按下文分波，协调者汇总；不要把整段需求原样转派。例如核对接口与文档时，源码字段与文档声明可各自取证、互不等待，最后由协调者比对。单点修改和配套测试不强拆；只要方案不派实施，用户指定单代理时不额外新建。

## 默认新派 fresh worker；仅独有状态才续派

1. **默认新建**：修复、追问、重试、下一队列项都交给新的 `subagent`（fresh worker），prompt 附原任务单、后续指令与上一代理的报告路径/分支/改动摘要（只给指针，不粘贴大段原文）。
2. **只有工作依赖原代理会话里独有且难迁移的状态**（它的未提交 worktree 改动、占用的 checkout、仍在运行的进程）时才用 `send_message` 续派；先 `list_agents` 核实实际名称与状态。只为省「重读几个文件」不算理由——用 file:line 指针让新 worker 自己定位（Guard the Context Window / Fresh subagents）。
3. 续派失败（找不到、已归档、拒收）→ `subagent` 新建 fresh worker。

新建时若 `subagent` 支持 `name`，用「角色-主题」（如 `explorer-api`、`executor-ui`、`verifier-auth`），不替代 `agent_preset`。小写字母开头，仅用小写字母、数字和连字符，最长 32 字符，保留名 `lead` 不可用。同级同名时缩短主题并加序号（如 `executor-ui-2`）；不支持或无法构造合法名称就省略。续派不改名，消息和任务 owner 使用宿主返回并由 `list_agents` 核实的实际名称，不猜地址。

续派和新建一样要写清下面「派发 Prompt：任务单 + 回报模板」中的字段、写域、验收与回报要求——复用的是独有状态，不是省略要求。

## 波次派发规则

1. **只派发未阻塞任务**
   - 查看任务板（`team_task_list`），找出所有 `status === 'pending'` 且 `blockedBy` 已全部 `completed` 的任务，组成当前波次。
   - 依赖链上的任务等前置完成后再派；同一波次里只有互不依赖且只读的子代理，或写任务各用不同 worktree 时，才并发调用 `subagent`；同一 worktree 内写任务串行。
   - 互不依赖但写域重叠的任务不要并发：留到前一任务结束后再派下一个 worker；若后续工作依赖原执行者的未提交改动或 checkout 状态就续派它，否则新派 fresh worker 接手同一 worktree 的路径与分支指针。
   - 调研一次只派一个 `orch-explorer`；追问和深挖默认新派 fresh explorer（附原任务单、上轮发现/报告路径与 file:line），只有问题之间互不依赖、且每个问题都要读一批互不重叠的资料时，才并发多个。

2. **按角色选择 `agent_preset`（派发硬规则）**
   - 纯代码阅读/根因排查：`agent_preset: 'orch-explorer'`（挂载层默认只读；保留平台 Shell，写入不被写任务门禁或路径后检拦截，但真实改动使证据失效，受保护分支改动仍会判失败且不回滚）。
   - 代码实现/测试编写/重构：`agent_preset: 'orch-executor'`（完整读写 + Shell + 官方 worktree 工具；常规继承协调者的 worktree，无需再 enter/exit；直派任务可用自己的工具自行切换）。
   - 需要独立复核或高风险验收时：`agent_preset: 'orch-verifier'`（挂载层默认只读，只读文件与跑只读验证命令；保留平台 Shell，写任务门禁不检查只读角色，真实改动使证据失效，受保护分支改动仍会判失败且不回滚，详见 `orch-verify`）。
   - **模型路由**：`presetModels` 已为某角色配置完整静态路由时该角色优先，必须按运行时「预设模型路由」给出的 `provider`/`model`（该行列出了 `reasoning_effort` 的同时传）派发；`orch-assistant` 与 `orch-coordinator` 始终跟随部署默认。未配置静态路由的受管角色在新建 `subagent` 前按需加载 `orch-model-routing` 技能自评难度选型；`send_message` 续派沿用既有会话模型，不重新选型。
   - **每次新建角色子代理都必须在 `subagent` 顶层参数显式传 `agent_preset`**：探索 `orch-explorer`、计划 `orch-planner`、执行 `orch-executor`、验收 `orch-verifier`；不得只靠 `name` / `description` / `prompt` 或默认值。
   - 优先逐个直接调用，不要把子代理塞进可能丢可选字段的包装或并行调用；只读子代理或各用不同 worktree 的写任务确需并行时，逐个确认每次调用都带正确的 `agent_preset`。
   - 派发后、授权写文件前核对子代理实际 preset 或工具面（可让其用 `orch_mode status` 自报），不能凭工具返回名称或通知标题判定；若已错派为只读，立即停止，`send_message` 不能改角色，须换新名称新建并显式传正确 `agent_preset`。
   - 直接调用 / 续派 / 继承边界：默认 `subagent` 新建；只有命中独有状态（见上）才 `send_message` 续派，先 `list_agents` 核实；常规协调者派发的子代理继承你的 worktree 与工作目录，无需也不要再 `enter_worktree` / `create_worktree` / `exit_worktree`（直派 executor 仍保留工具可自行切换）；派发消息里写明任务范围与 advisory `write_scopes`、常规禁止二次往返，回报时核对实际分支与 worktree 路径。

3. **默认流程：协调者先进入一次；同一任务图共享 W**
   - 默认流程由协调者先进入：先用 `workspace_active_branches` 选 base（唯一候选可直接采用；多候选或不确定先问用户，用户指定优先，不猜；0 候选可基于当前 HEAD 或先问），再调用 `enter_worktree({ name, from })`（name 为 `<type>/<slug>`，同时是分支名和目录；复用已有同名 worktree 省略 from、只传 name；0.2.x 为 `create_worktree`）进入唯一 worktree W；协调者已在 linked worktree 时不得再次 enter/create。进入并核实路径/分支后，确认公开 `agentTeam` 投影可用、Team enabled 且本 Team 无遗留 `in_progress` 任务，再 `orch_mode({action:"start"})` 开启编排（`scope` 已删除，不再登记写域）；投影不可用、未启用或有遗留 in_progress 时 start 拒绝且不激活。orch_mode 写动作只能在 linked worktree 根执行；主仓/普通目录会被拒，`status` 只读可用，`cancel` 可从任意目录清理旧状态。
   - 子代理继承 W：协调者进入后 spawn 的子代理（explorer/planner/executor/verifier）工作目录默认都是同一 W；常规任务图不在任务消息里要求它们 enter/exit，executor 仍保留官方 worktree 工具（兼容助理直派自行进入或切换），只是默认流程无需再进一次。插件状态与证据相对 W 根；官方任务按 Lead root 存放在其会话日志，不在 `state.json`。超长报告：explorer/planner/verifier 用专用 `orch_write_report`（仅三者可见；slug 不含本角色前缀，自动生成 `<role>-<slug>.md`）写当前 W 根的 `.dsh-orch/reports/`，executor 用常规写文件工具写 `executor-*.md`，均不进源码树。
   - 并发规则：同一任务图内互不依赖且写域不重叠的只读子代理可并行，重叠或依赖串行；同一 worktree 内并发的执行者会互相作废证据，写任务在同一 worktree 串行，确需并行写时用不同 worktree；`write_scopes` 仅 advisory，插件不按路径拒绝或加锁，并发范围与互斥由协调者和执行者自律。不同独立顶层写任务各有唯一 name/W，同一 W 不被两个独立协调者并发占用；复用同一 W 先等前一个任务结束，再按 fresh worker 规则新派（或在该执行者持有未提交状态时续派它）。各 W 的 evidence/violations/state 独立，官方任务板按各自 Lead root 独立，失败不影响其它 W。
   - 主分支保护与写后证据守卫始终对受管子代理生效（除非显式关闭 `protectDefaultBranch`）；漏进 main/master 改文件会 `ORCH_WRITE_VIOLATION` 且不回滚。只读角色保留平台 Shell，其写入不被写任务门禁或路径后检拦截，是明确残余面。全局 ignore 由插件在 enter/start 前幂等补齐 `.agents/` 与 `.dsh-orch/`（不写 git 配置键）；ensure 失败时进入/start 会被拒，不静默退回本地 `.gitignore`。
   - **失败处理**：官方 worktree 工具报错（同名已存在、分支已存在但 worktree 不在等）时由模型换唯一 name 或回报，不自动清理半成品；实际分支/路径与预期不符时停下报告。执行者回报必须是实际结果：分支名、worktree 路径、改动文件列表、实测命令输出。

4. **派发 Prompt：任务单 + 回报模板**
   - `subagent` 的 `description` 是必填项：写 3–5 个词的派发标题（如 `修复导出重复`），与 `prompt` 分开。
   - **派发消息/非任务板下发用〈任务单〉模板**：字段顺序 任务（可选 task id，无任务板关联整项省略）/ 目标 / 范围 / 验收 / 边界（一行一项或行内均可）；派发消息正文尽量≤200字，命令/路径/退出码/短证据按原样保留，证据需要可略超。
   - **派发即上下文指针（Guard the Context Window 原则）**：任务单与任务卡只写 file:line、相对路径与命令，不粘贴大段源码、日志或历史台账；要求子代理先 glob/grep 定位再按范围切片读取，只回结论摘要、file:line 与关键输出，长细节落 `.dsh-orch/reports/` 并引相对路径；同一材料不重复读。
   - **团队任务板 `team_task_create` 用原生字段 + 角色任务卡约定，不再把 description 固定成任务单**：官方 `team_task_*` schema 不改、宿主无自定义字段。五张任务卡只是提示层写法（没有运行时选择器或渲染器，不解析不校验）：`explore` 探索任务→探索回报（问题/范围/证据要求/边界，边界可省，writeScopes `none`）；`plan` 计划任务→计划摘要（决策/约束/交付/边界，边界可省，`none`）；`execute` 执行任务→执行回报（目标/交付/验收/边界，边界可省，`scoped`）；`verify` 验收任务→验收回报（复核对象/通过标准/复现要求/边界，边界可省，`none`）；`general` 通用任务→通用回报（目标/范围/验收/边界，边界可省，`optional`）。**description** 按对应任务卡书写：首行 `【<中文任务卡名>｜回报：<回报模板中文名>（<report id>）】`，随后按模板字段顺序写 `字段：值`，空/缺省可选边界整项省略、未知 key 忽略；持久说明可保留必要验收/边界细节但精炼，卡片首行声明默认回报模板，任务显式其他模板仍以显式优先。
   - **原生字段职责（Team 板维护）**：`id` 由板生成，回报首字段 `任务：<id>` 关联；`subject` 写动作开头短标题，不写状态/owner/回报正文；`description` 按任务卡约定书写；`write_scopes` 是官方任务范围声明，仅 advisory 非锁，不再是插件授权来源——explore/plan/verify 建议 `[]`，execute/general 按任务填写；`blocked_by` 只放原生前置 task id，不重复进 description；`status`/`owner`/`ready`/`revision`/`writeScopeWarnings` 由 Team 板维护，不写进 subject/description，用 `claim`/`release`/`complete`/`edit`/`set_dependencies`/`reassign`/`delete` 等动作与 `expected_revision` CAS 更新。正式流程是 Lead `team_task_create` → `reassign` 给具名执行者成为其 `in_progress` 任务（或先 `edit`），执行者也可自建/claim；插件不再拒绝非 Lead 的 `claim` 或携带 `write_scopes` 的 edit。写任务门禁在 `tools/pre-execute` 要求本人 `in_progress`、任务 id 高于当前边界水位且 Team root 与边界一致；缺边界/Team root 不一致由当前执行者所属 Team 协调者用自身 root `orch_mode start/cancel` 重建（旧边界 Team 无效；被占先结束占用 Team），不要求 active/enabled，不按路径拦截，空/畸形 `write_scopes` 也合格；投影缺失/抛错/`failure`/`tasks` 非数组 fail-closed；任务 `complete`/`release`/改派/删除后下一次非豁免写调用即被拒且不执行。`write_scopes` 的官方 overlap warning 仅作提示，pending-pending、completed、大小写不同或路径别名等盲区不保证告警；插件不复制 warnings，也不能把无 warning 当授权。
   - **目标**：要达成的一句话可观测结果。
   - **范围**：任务范围/交付物与 advisory `write_scopes`（相对 W 根）；插件不按路径拦截，执行者应自律不越界、不顺手改无关文件；只读写「只读」。
   - **验收**：什么算通过 + 完成前必须实际运行的验收命令与需要回报的输出摘要。
   - **派发点名技能（写进既有字段，不增改字段）**：协调者在 execute 卡非空 `边界` 或〈任务单〉「边界」显式点名开工先 `skill` 加载的匹配工作流（bug 修复→`bug-fix`、重构→`refactor`、性能→`perf-issue`、原型→`prototype`；不匹配不硬套）和真正相关的 `principle-*` 叶子（如 bug 修复→`principle-fix-root-causes`、`principle-prove-it-works`；按触发场景只列与任务相关的，不硬塞无关原则）；目标仓库已有 `verify-<app>` 时，在 `验收`（或〈任务单〉「验收」）写明该技能的准确名称、要求先 `skill` 加载复跑，并给出其门禁主命令/功能旅程；任务确需项目级端到端验收且仓库缺对应 `verify-<app>` 时，点名 executor 先加载 `create-verification-skill` 生成并实跑。不强制署名（不要求「依据的原则」行）；续派或新派补流程/验收技能时同此。
   - **边界**：隔离要求、禁止事项、依赖与已知风险。常规任务图写明子代理继承协调者所在 W，**不需要再调用 enter_worktree/create_worktree/exit_worktree**；若确需直派 executor 独立作业，则按 `isolation`/`enter_worktree` 要求让执行者自己进入；需要核对时回报实际分支与 worktree 路径。
   - **回报模板**：角色默认汇报首字段为可选「任务」——任务板任务填实际 task id（如 `task-17`；多个汇总可写 `task-3`、`task-5`），无任务板关联整项省略；任务卡首行声明默认模板，任务显式指定（id 或中文名）仍以显式优先。角色默认：`orch-explorer`→探索回报（任务/发现/证据/建议，建议可省），`orch-planner`→计划摘要（任务/判断/依据/方案/待定，待定可省），`orch-executor`→执行回报（任务/改动/验证/风险，风险可省），`orch-verifier`→验收回报（任务/结论/证据/复现）；协调者→助理/用户最终总结用交付汇报（任务/交付/验证/风险/后续），进行中按需进度心跳（任务/阶段/进度/阻塞）。
   - **回报语义**：探索回报——发现写事实/根因/阻塞，证据写证据分级+file:line+复现，建议写下一步/待确认分叉（可省）；计划摘要——判断/依据/方案/待定，完整计划草稿交付物例外附后；执行回报——改动写实际改动/关键文件/分支与 worktree 路径（无改动或阻塞写明），验证写实际命令/退出码/关键输出（有验证动作必写），风险写未决/阻塞/待确认（无则省略）；验收回报——结论以 VERDICT: PASS / FAIL / ENV-BLOCKED 开头给一句判断/阻塞，证据写 diff 范围/阻塞 file:line/未覆盖项，复现写命令/退出码/关键输出。其他模板见 `src/roles/communication.ts` 目录；通用回报保留结论/改动/验证/风险。
   - 正文尽量≤200字；这是软约束，不设硬上限、不校验、不截断、不拒绝，也不为字数删证据。只报真堵塞项（验收不可达、需新授权、事实查不到）；进度与能自己判断的事按建议继续；权限/沙箱拒绝、环境阻塞必须写进对应模板的阻塞/风险/建议/边界字段。长详细版由 explorer/planner/verifier 用 `orch_write_report` 或 executor 用常规写盘落 `.dsh-orch/reports/` 后只给相对路径；assistant/coordinator 不写盘，只引用已有报告。

## 报告落点

- 子代理的**结束消息就是最终报告**，默认不落盘，只留其回报模板的短字段结论与必要证据（**Guard the Context Window**）；协调者据此更新任务板与汇总。
- 超过 200 字的详细版由有写权限的角色在回报前写成当前 worktree 根 W 的 Markdown：explorer、planner、verifier 用 `orch_write_report` 写 `.dsh-orch/reports/<role>-<slug>.md`，executor 用常规写文件工具写 `.dsh-orch/reports/executor-<slug>.md`；slug 用小写 ASCII 连字符，同 W 唯一。结算与消息只给短字段结论 + 相对路径引用（如 `.dsh-orch/reports/executor-login-retry.md`）。该目录已 gitignore、写后快照无条件豁免 `.dsh-orch` 路径段，不进 commit/tag/tarball。
- 只读边界与报告落点：assistant/coordinator/sentinel 不写盘，只引用已有报告或让 executor 写；explorer/planner/verifier 的源码、配置与状态仍只读、无 write/edit/apply_patch，仅可用 preset 级专用 `orch_write_report({slug,content})` 独占写当前 W 的 `.dsh-orch/reports/<role>-<slug>.md`（slug 1–64 位小写 kebab，不含角色/保留前缀与 .md；content 完整 UTF-8 Markdown、trim 非空、无 NUL、≤256KiB；返回相对 path/bytes/sha256）。工具拒绝 symlink/junction/穿越/同名且不改 state/证据/写域；正常受管快照豁免 `.dsh-orch`，报告写入不使证据 stale、不刷新 lastWriteAt、不记违规；executor 继续用常规写文件工具写 executor-*.md。planner 的完整计划草稿（plan-protocol）与 verifier 的完整独立验收报告仍是交付物例外，可超过 200 字但仍先给对应模板短摘要；不为字数删证据，也不要求非必要造文件。
- **不要**把报告写进 `src/`、`docs/`、`reports/` 等源码树；协调者与子代理都在同一 W 内，无需二次进入或迁移报告。

## 收到阻塞回报时

派发时要求受阻者按对应回报模板落位：探索回报写在发现/建议，计划摘要写在判断/待定，执行回报写在改动或风险，验收回报写在结论/证据；阻塞写明任务 ID（无任务板则用交付目标）、具体问题、卡点、所需决定与已查证据。结束消息不等于任务完成，空闲也不等于待答。

1. 先核对原任务、回报者和问题；查看已有消息与任务现状，同一问题已询问或已答复就不重复处理。交付走验收；即使附有问句，授权也只能走宿主审批，普通答复不授予权限。
2. 已知答案直接回传；可查事实默认新派 fresh worker 补查（附原问题与已查路径，规则见 throughput-checkpoint），只有原代理仍在运行或持有未提交改动/未交付产物等难迁移状态时才续派它。工具无返回先核对调用与错误证据，不让用户代查。只有影响产品或范围且确实未知的选择（如排序偏好）才用 `ask_user_question` 说明选项和影响。
3. 答复后重新核对任务归属：默认新派 fresh worker 接手（附任务标识、问题、决定与下一步），只有原代理仍在运行或持有未提交改动/未交付产物等难迁移状态时才用 `send_message` 发给它的实际名称；名称用宿主返回并经 `list_agents` 核实，不猜收件人。并发问题逐项对应；已失效、归属变化或无法寻址时暂停并说明。投递确认只表示送达，等后续回报确认恢复，再按交付证据结单。

## 执行期管理

- **每次回报后的动作**：收到任何子代理回报或用户消息后，必须落到三类动作之一：推进（新派 fresh worker、按独有状态 `send_message` 续派，或派下一波）、提问（`ask_user_question`，仅四类堵塞项与待拍板项）、结束（确实没有活跃任务和可推进动作）。禁止只输出一段汇报文字就停住，也不要轮询或空等。
- **阶段切换**：派发执行波次时调用 `orch_mode({action:"phase",phase:"execute"})`，派发验收前调用 `orch_mode({action:"phase",phase:"verify"})` 切到验收阶段；`complete` 通过后自己把 `phase` 置为 `deliver`，无需再调 `phase`。
- **用户追加需求**：先评估影响面（哪些任务、写域、证据、已交付结论会变），再决定：补细节默认交 fresh worker（附原任务单、后续指令与相关报告路径），原代理仍在运行或持有未提交改动/未交付产物等难迁移状态时再续派它；动范围或验收先确认；不可逆或推翻已交付结论先拍板。顺序不能换成先通知子代理。
- **写域变化**：不再向 `orch_mode` 登记。`write_scopes` 仅 advisory，可由 Lead 或执行者通过官方 `team_task_update` 的 `edit` 更新任务范围，并在完成后核对归属与 revision；插件不会因范围编辑放行或拒绝写工具，门禁按本人 `in_progress`、任务 id 高于边界水位且同 Team root 判定。任务 `complete`/`release`/改派/删除后下一次非豁免写调用即被拒；执行者可自行 `claim`/edit，范围自律由任务单约束。
- **开工后不 grill**：只在验收不可达、需要新授权、子代理卡住、事实查不到四类堵塞项或待拍板项上问用户；同一问题只问一次；用户没问进度就不主动汇报过程。
- **派发后结束回合**：`subagent` 调用会立即返回「started」，子代理完成时 DSH 自动投递 settlement 消息——父会话空闲时该消息开启新回合，忙碌时在下一步送达。当前波次派完后若只剩等结果，直接结束回合让完成消息接力，不要轮询。
- **不主动阻塞**：协调者工具面已禁用 `wait_agent`，用户随时可以输入新消息。需要查看全局活跃子代理时用 `list_agents`；确需在同一回合收齐结果时，结束回合让完成消息接力，不要把等待塞回工具调用。
- **追问与纠偏**：子代理汇报缺字段或证据、跑偏或需要补充测试时，默认新派 fresh worker（附原报告与缺口指针）；只有该代理有未提交改动或仍在运行的过程必须保留时才用 `send_message` 在原会话按对应回报模板补齐；明确走错方向且无法挽回时，用 `interrupt_agent` 及时止损。
- **同步任务板**：建卡用 `team_task_create`（subject/description/write_scopes/blocked_by），写任务由 Lead 用 `team_task_update` 的 `reassign` 给具名执行者，或由执行者自建/claim 获得本人 `in_progress` 任务；`team_task_*` 始终豁免写任务门禁。状态、完成/释放/改派/依赖用官方动作与 `expected_revision` CAS 维护，不把 status/owner/revision 写进 subject/description；每次派发/完成/失败后同步任务板，任务完成/释放/改派后下一次非豁免写调用被拒，新波次在当前边界后重新 create/claim/reassign 获得高于水位的新 `in_progress` 任务。
- **严防主会话 `read-only` 沙箱误伤**：若 `orch-executor` 回报 `sandbox: file access denied under read-only mode`，说明当前会话被切到了只读权限预设，请立刻提示用户将主会话切回 `workspace-write`（协调者自身只读由预设不挂写工具保证）。
- **沙箱拒绝不是代码失败**：执行者或验收者回报 `EPERM`、`Access is denied`、命名管道等拒绝时，不要重试或改代码绕过；用 `ask_user_question` 让用户把权限切到 `danger-full-access`（启动前设置 `DSH_PERMISSION_MODE=danger-full-access` 可覆盖新建子代理）或在本地终端重跑，再复验。
