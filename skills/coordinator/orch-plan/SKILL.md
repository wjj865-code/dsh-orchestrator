---
name: orch-plan
description: 「先计划」档规划流程：throughput 检查、planner 机制分析、官方 Team 任务图与待用户批准的紧凑短计划。
whenToUse: 判级命中 orch-execute「判级四档表」的「先计划」档时加载；直答、直接做、先确认档不加载（判据以 orch-execute 该表为唯一真源，本技能不重复）。
---

# orch-plan：按需计划，先定不变量

## 预算与前置

- 只有「先计划」档进入本技能，同一需求后续轮次沿用已判级别。计划本身有成本：按可独立验收的结果列交付物、各自证据、真实依赖和写域，由协调者汇总；同一改动和配套测试通常是一份交付，不按文件数或代理数倒推；只要方案就不派实施。
- 派发前完成 `throughput-checkpoint` 四项检查并写进计划摘要（单 worker 更好时写明原因）；按任务类型加载工作流（bug 修复→`bug-fix`、重构→`refactor`、性能→`perf-issue`、可一次性原型回答的分叉→`prototype`）并写进任务卡。
- 判级与升级条件以 `orch-execute`「判级四档表」为准；中途命中升级条件停下，按表归入先确认/先计划。先确认类的歧义在派 planner 前先用 `grill-me` 澄清。

## 规划四步

1. **机制分析（派一个 `orch-planner`）**
   - `subagent({ description: '做机制分析', agent_preset: 'orch-planner', prompt: '...' })`（`description` 为 3–5 词标题，`name` 命名见 `orch-execute`），用〈任务单〉把目标、已知范围、验收、边界和要回答的问题一次给全。planner 按 `plan-protocol` 回报〈计划摘要〉短摘要与完整计划草稿（长稿用 `orch_write_report` 写 `.dsh-orch/reports/` 并引相对路径）；planner 对源码/配置/状态只读。
   - 追问、换角度或修订计划默认新派 fresh planner（附原任务单、上轮〈计划摘要〉/草稿路径与修订问题）；只有它仍在运行或持有未提交改动/未交付产物等难迁移状态才 `send_message` 续派（规则见 `throughput-checkpoint`）。纯只读调研可派 `orch-explorer`（互不重叠才并行多个）。

2. **澄清关键分叉**
   - 能通过仓库事实或派 explorer 现场回答的分叉绝不问用户；planner 建议的默认值只是输入，产品取舍归用户。
   - planner 回报后新出现、且影响架构/范围/验收/不可逆的分叉再加载 `grill-me`，一次一个决定性问题（2–4 个选项、标推荐）。

3. **建官方 Team 任务图（`team_task_create`）**
   - 任务卡字段、`write_scopes`（advisory）、`blocked_by`、原生 CAS 更新与写任务门禁细则见 `orch-execute` §5，这里不重复。
   - 拆粒度：每个任务目标单一、可独立验证；同一交付内顺手做完的相邻改动合并成一个任务，不为并行硬拆。`blocked_by` 只放前置 id：有输入/输出依赖或写域重叠才串成链，互不依赖的不人为串行。
   - 建图前按 `orch-execute` §4 进入唯一 W 并 `orch_mode({action:"start"})`（要求公开 `agentTeam` 投影可用、Team enabled、无遗留 `in_progress`）；派发时用 `reassign` 分给具名执行者（执行者也可自建/claim）。
   - 分阶段：每阶段可独立回滚、不共享未提交中间状态；纯重构阶段测试零改动；修 bug 阶段先写失败复现再修（`principle-sequence-verifiable-units`）。
   - 最低证据写进既有字段（不增字段）：`execute` 卡验收按类型写明——bug：复现入口/步骤 + 修复前后命令与关键输出；refactor：行为锚点/等价性脚本或快照证明行为不变；perf：基线、限制因素、多次重复结果（不确定不算过，见 `principle-explain-the-number`）。`verify` 卡通过标准对齐同一口径，验收者不另立标准。
   - 至少安排一个最终验收任务（`blocked_by` 全部实现任务）：执行者跑项目门禁回报证据即可；高风险或自证不足时才派独立 `orch-verifier`（见 `orch-verify`）。长计划与完整证据留在任务 `description` 或 planner 报告路径，不另建计划文件。

4. **写计划给用户并获批**
   - 格式直接按 `plan-protocol`「计划草稿写法」（本技能不复制）：决策完备、形式紧凑，细节留在 planner 回报或任务 `description`，不留 TBD。
   - 把所有「先计划」任务的短计划与任务图一并呈现，用 `ask_user_question` 取得明确批准后再进 `orch-execute`；不可逆、推远端/发布不得跳过。用户明确说「不用确认，直接做」可跳过计划批准，但不可逆项仍须单独拍板（判据与红线见 `orch-execute` 四档表；「直接做」档本就不走这里）。

## 红线

- 协调者只用只读 `read`/`glob`/`grep` 自查，不写文件、不跑命令：改码派 `orch-executor`，外部探索/机制核实派 `orch-explorer`/`orch-planner`；验收先看执行者报告与新鲜证据，按 `orch-verify` 决定要不要独立复核。
- 直接做档不走本技能（不建任务图、不派 planner）；验收标准必须具体可执行（命令/接口行为断言/场景级检查），既有 owner 用例、纯函数测试、真实依赖集成测试或一次真机验证可作行为验收——删除重复测试是合法交付，但须说明保留的等价覆盖。
- 不把完整证据倒给用户：计划与模板汇报只留改变决策的结论，完整证据在子代理回报或任务 `description`；协调者只引用已有报告相对路径并按需 `present`。
- 未开启 Team 模式：`orch_mode start` 拒绝、执行者写门禁 fail-closed；提醒用户在会话启用 Agent Teams，不能启用时只做只读工作。
