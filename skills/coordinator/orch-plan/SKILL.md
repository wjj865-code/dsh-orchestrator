---
name: orch-plan
description: 「先计划」档的按需编排规划流程（四档判据以协调者常驻 persona 为唯一真源，本技能不重复枚举）：派一个 orch-planner 按 plan-protocol 做机制分析，先给〈计划摘要〉任务（可选 task id）/判断/依据/方案/待定短回报（完整计划草稿是交付物例外），回报后建带 blocked_by 与 write_scopes 的官方任务 DAG（按探索/计划/执行/验收/通用五型任务卡填写原生 subject/description/write_scopes），最后把结论压成决策完备、形式紧凑的短计划并取得批准。
whenToUse: 判级命中协调者常驻四档表的「先计划」档时加载；直答、直接做、先确认档不加载本技能。
---

# orch-plan：按需计划，先定不变量

目标：在派发任何子代理之前，把仓库事实、不变量、依赖顺序、写域边界与验收标准明确下来；并按「最少子代理」原则决定每个任务由谁做、哪些能并行。探索先于实现，是为了让隐藏问题在计划阶段暴露，而不是在改完之后返工。

**计划本身也有成本**：不是每个任务都值得探索、建图和审批。先按协调者常驻 persona 的四档表判级，只有「先计划」档才进入本技能。

## 计划预算：不是每个任务都要计划

先按可分别验收的结果列出交付物、各自证据、真实依赖和写域，由协调者汇总。不要按文件数或代理数倒推交付物；同一改动和配套测试通常是一份交付。只要方案就不派实施，用户指定单代理时按约束安排。

**判级只以协调者常驻 persona 的唯一四档表为真源**，本技能不再重复枚举直答/直接做/先确认的判据：只在「先计划」档加载；同一需求后续轮次沿用已判级别，不重复判；中途命中四档表里的升级条件时停下，按表归入先确认或先计划。

## 派发前检查

- 派发前按 poteto `feature` playbook 的 throughput checkpoint 完成四项检查并写进计划摘要；单 worker 更好时说明原因。
- 按任务类型读取 poteto playbook（read 打开 pstack 包内 `poteto-mode/playbooks/<name>.md`：bug 修复→`bug-fix`，重构→`refactoring`，性能→`perf-issue`，一次性原型→`prototype`）；任务卡与计划写明所用工作流。

## 规划四步

1. **机制分析（派一个 `orch-planner`）**
   - 调用 `subagent({ description: '做机制分析', name: 'planner-api', agent_preset: 'orch-planner', prompt: '...' })`，把〈任务单〉目标、已知范围、验收与边界约束和要回答的问题一次问完；`description` 是工具必填的 3–5 词标题，示例名按实际主题替换，探索者同理（如 `explorer-api`）；同级重名加短序号，不支持 `name` 就省略，续派认宿主返回名。planner 会按 `plan-protocol` 先给〈计划摘要〉判断/依据/方案/待定短摘要；完整计划草稿作为交付物例外，不受 200 字软约束，保持原协议的分级证据、不变量/入口矩阵与决策完备内容。
   - 追问、换角度或修订计划：等它结束后用 `send_message` 续派同一个 planner（文件它已读过），不新建。
   - 纯「先确认」的只读调研可派 `orch-explorer`；只有问题互不依赖、且每个问题都要读一批互不重叠的资料时，才并行多个探索者。
   - 要求回报用〈计划摘要〉任务（任务板任务填实际 task id，无则省）/判断/依据/方案/待定并带 `file:line` 与证据分级；任务卡指定默认回报或任务显式指定其他模板以指定为准；planner 源码/配置/状态只读、不改写；超长回报/计划草稿用 `orch_write_report` 写当前 W 的 `.dsh-orch/reports/planner-<slug>.md` 并引相对路径，其余长细节留在回报或由执行者落盘，不复述整文件、不贴长日志。

2. **澄清关键分叉（如有歧义）**
   - 先确认类的歧义在派 planner **之前**用 `grill-me` 澄清；planner 回报后新出现、且影响架构/范围/验收/不可逆操作的分叉，再加载 `grill-me` 续问，一次一个决定性问题（2–4 个选项，标出推荐项）。
   - planner 已列出、且能通过仓库事实现场回答的分叉，绝不问用户；planner 的建议默认值只是输入，取舍仍归用户。

3. **建立官方 Team 任务图（`team_task_create`）**
   - 把任务拆成粒度清晰的子任务（每个子任务目标单一、可独立验证），通过官方 `team_task_create` 录入任务板：
     - `subject`：简短祈使句标题
     - `description`：按任务类型的任务卡约定书写（提示层写法，没有运行时选择器或渲染器）——`explore` 探索任务→探索回报（问题/范围/证据要求/边界，边界可省）；`plan` 计划任务→计划摘要（决策/约束/交付/边界，边界可省）；`execute` 执行任务→执行回报（目标/交付/验收/边界，边界可省）；`verify` 验收任务→验收回报（复核对象/通过标准/复现要求/边界，边界可省）；`general` 通用任务→通用回报（目标/范围/验收/边界，边界可省）。首行 `【<中文卡名>｜回报：<模板名>（<report id>）】`，随后按字段顺序写 `字段：值`，空可选整项省略、未知 key 忽略，不校验不截断；持久说明可精炼保留必要验收/边界细节。任务卡首行声明默认回报模板，显式指定其他模板仍优先；派发消息用〈任务单〉并遵守正文尽量≤200字软约束，必要证据可略超
     - `write_scopes`（工具参数为相对 W 根的路径前缀，如 `["src/auth","test/auth"]`；官方会规范化为无尾 `/`）：官方任务范围声明，仅 advisory 非锁，不再是插件授权来源——explore/plan/verify 建议 `[]`，execute/general 按任务填写。写门禁要求本人 `in_progress`、任务 id 高于边界水位且同 Team root；缺边界/Team root 不一致由当前执行者所属 Team 协调者用自身 root `orch_mode start/cancel` 重建（旧边界 Team 无效；目标被占先结束占用 Team）。不按路径拦截、允许自建/claim；完成/释放/改派/删除后下一次写调用即被拒。官方 `writeScopeWarnings` 只对 pending/in_progress 对照其他 in_progress 动态提示，不阻断、不授权、不主动推送、不持久化；pending-pending、completed、大小写不同等可能不告警，不能把“没有 warning”当授权。`blocked_by` 只放原生前置 task id，不写进 description；status/owner/ready/revision 由 Team 板维护，用 claim/release/complete/edit/set_dependencies/reassign/delete 与 `expected_revision` CAS 更新，subject 只写动作开头短标题。职责细节见 orch-execute 任务卡约定
     - `blocked_by`：有输入/输出先后依赖、或写域重叠的任务填前置任务 ID，串成链；互不依赖且写域不重叠的任务**不要**人为串行
     - `write_scopes` 与 `blocked_by` 均使用官方原生字段：写域是 advisory 非锁、仅作任务范围声明，不再是插件运行时授权来源；前置只放 task id；不要把它们或 status/owner/revision 抄进任务卡 description
   - 任务板是规划与任务范围的唯一真源；插件不再有 `state.writeScopes`/`orch_mode scope`，旧 state 残留被忽略。协调者先按 `orch-execute` 用 `workspace_active_branches` 选 base 并 `enter_worktree` 一次进入唯一 W（同一任务图默认只进一次，子代理继承 W 常规无需再 enter/exit；executor 仍保留 worktree 工具可直派切换），确认公开 `agentTeam` 投影可用、Team enabled 且无遗留 in_progress 后 `orch_mode({action:"start"})`；建任务时把每个任务的相对 W 根 `write_scopes` 写在官方 `team_task_create`/`edit` 上作为 advisory。派发时再 `reassign` 给已具名的执行者，执行者也可自建或 claim。受管 non-Lead 的 `claim`/edit 不再被插件拒绝；执行者调用非豁免写工具前须持有本人 `in_progress`、任务 id 高于边界水位且同 Team root（缺边界先由当前执行者所属 Team 协调者重建），任务范围超出自负协调责任。插件不按路径拦截、不拒绝自授权，主分支保护与证据 stale 不变。
   - 分阶段：每阶段可独立回滚、不共享未提交的中间状态；纯重构阶段测试零改动；修 bug 阶段先把失败复现成用例再修。
   - 任务类型最低证据写进既有字段（不增改任务卡字段）：`execute` 卡的 `验收` 必须按类型写明——bug：复现入口/步骤加命令与关键输出（修复前失败、修复后通过）；refactor：行为锚点/等价性脚本或快照证明行为不变；perf：基线、限制因素、多次重复结果，且结果不确定不算通过。`verify` 卡的 `通过标准` 对齐同一验收口径，验收者按同一验收逐项核查，不另立标准。
   - 同一交付内、同一角色和上下文顺手就能做完的相邻改动，合并成一个任务；不要为了并行把它们拆成多个任务各派一个子代理。
   - 长计划与完整证据写进任务 `description`（v1 的落盘处），不另建计划文件。
   - 至少安排一个最终验收任务，由 `blocked_by` 依赖全部实现任务：执行者跑项目门禁并回报证据即可；高风险或报告自证不足时才由独立验收者复核。

4. **写计划给用户（决策完备、形式紧凑）**
   - 目标不是「写短」，而是**决策完备、形式紧凑**：实现者拿到不用再做决定，审阅者只读高信号信息。
   - 一句话标题 + 3–5 个短小节：`概要 / 关键改动 / 验证 / 假设与默认值`；范围边界确实影响决策才单列。
   - 关键改动按子系统或行为归并，写清接口、数据、默认值与迁移决策；路径最多点 3 个且只在能避免误改时点，不逐文件罗列。
   - **移除不改变决策的内容**：完整证据、不变量表、入口矩阵、逐分支逻辑、不受影响清单、发布细节都留在 planner 回报或任务 `description` 里；不贴代码、不留 TBD。
   - 假设与默认值单列：没被问到的取舍直接给默认值并写明。
   - 验证写场景级检查（行为/场景），不写「跑测试」这类空话；每条实现任务的验收命令在 `description` 里。
   - 所有「先计划」任务都要把上面的短计划与任务图一并呈现，用 `ask_user_question` 取得明确批准后再进入 `orch-execute`；不可逆、推远端/发布尤其不得跳过。用户明确说「不用确认，直接做」才可跳过，且不可逆项仍须单独拍板（“直接做”任务从一开始就不走这里）。

## 红线

- **禁止协调者自己写文件或跑命令**：协调者只用只读 `read`/`glob`/`grep` 自查，所有改码一律派 `orch-executor`；需要外部探索或独立核实时派 `orch-explorer`/`orch-planner`；验收先看执行者报告与新鲜证据，高风险或自证不足时才派 `orch-verifier`。
- **禁止小改动走计划**：直接做档不建任务图、不派 planner（判据与契约见协调者常驻四档表）——计划成本会超过改动本身。
- **禁止空泛验收标准**：每个实现任务必须给出具体检查项（如项目已有的测试/类型检查命令、接口行为断言），不能只写“确保能跑”；既有 owner 用例、纯函数测试、复用真实依赖的集成测试或一次真机验证可作行为验收，删除重复测试属于合法交付（须说明保留的等价覆盖）。
- **禁止把证据倒给用户**：计划与模板化汇报只留改变决策的结论，完整证据在子代理回报或任务描述里。
- **报告落点与只读边界**：计划在对话里给用户，协调者只读不写盘；planner 的源码/配置/状态只读，超长计划草稿/回报用专用 `orch_write_report({slug,content})` 写当前 W 根 `.dsh-orch/reports/planner-<slug>.md` 并引相对路径（slug 不含 planner- 前缀，UTF-8 非空 ≤256KiB，独占不覆盖）；explorer/verifier 同理写各自 `<role>-<slug>.md`，executor 用常规写文件工具写 `executor-*.md`。报告仅 md、位于 gitignore 的 `.dsh-orch`，不进 commit/tag/tarball；写后快照豁免 `.dsh-orch`，报告写入不使证据 stale/不计违规。完整计划草稿与独立验收报告仍是交付物例外，不受 200 字软约束但仍先给短摘要，不写源码/配置/状态；协调者只引用相对路径并按需 `present`。
- **如果当前会话未开启 Team 模式**：无 Team 时 `orch_mode start` 拒绝，执行者写门禁 fail-closed。先提醒用户在会话中启用 Agent Teams，不能启用时只做只读工作。
