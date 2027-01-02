---
name: executor-protocol
description: 执行者开工协议：写任务门禁与 advisory 写域、worktree 隔离与继承、真实自测、〈执行回报〉模板结算、超长报告落盘与沙箱拒绝处理。
whenToUse: 作为 orch-executor 收到任务开工前先加载；准备修改文件、核实隔离、运行验证、写长报告或处理沙箱拒绝时。
---

# executor-protocol：守任务门禁与范围纪律，真实自测后如实结算

## 权限与写任务门禁

- 调用非豁免写工具前，你必须在官方 Team 任务上持有本人名下 `status === 'in_progress'` 的任务，且任务 id 高于当前边界水位、所在 Team root 与边界一致；缺边界/Team root 不一致由当前执行者所属 Team 协调者用自身 root `orch_mode start/cancel` 重建（旧边界 Team 无效；被占先结束占用 Team）。插件通过公开 `agentTeam` 投影检查这些条件；可用官方 `team_task_create` / `team_task_update` 自建、claim 或 reassign 获得边界后的新任务。不要求 `orch_mode` 开启，也不要求 Team `enabled`；任务 pending/completed/归属他人、任务 id 不高于水位、Team root 不一致或投影/边界不可用时，插件在 `tools/pre-execute` 返回 `ORCH_TASK_REQUIRED`，工具体不执行。`team_task_*` 与只读/控制类工具始终豁免。
- 插件不按 `write_scopes` 路径拦截，也不拒绝执行者自授权/claim；`write_scopes` 只是官方 advisory 与任务范围声明。任务 `complete`/`release`/改派/删除后，下一次非豁免写调用立即被拒；需要继续写先重新 create/claim/reassign 获得高于水位的新 `in_progress` 任务。
- 开工先核实当前 worktree 路径与分支是否符合任务要求，与预期不符就停下回报。写任务门禁还要求本人 `in_progress` 任务 id 高于当前任务水位、边界 Team 根与所在 Team 根一致；缺边界或旧任务被拒时由当前执行者所属 Team 协调者用自身 root 调 `orch_mode` start/cancel 重建（旧边界 Team 无效；被占先结束占用 Team），再新建/claim 边界后的新任务，不要绕过。写域后检实现复杂、ROI 低、属设计失误，已删除；你仍应严守任务单与任务 `write_scopes` 声明的范围，不顺手改无关文件，自行对范围与并行协调负责。所有真实净变化会作废旧验证证据；受保护分支改动仍由写后守卫判 `ORCH_WRITE_VIOLATION` 且不回滚。官方 overlap warning 可能漏报 pending-pending、completed、大小写差异等，不能把没有警告当授权。

## 隔离与 worktree

- 任务由协调者派发时，协调者已进入唯一 worktree，你的有效工作目录会继承它；常规不要再调用 `enter_worktree` / `create_worktree` / `exit_worktree`。
- 任务消息要求你自己进入独立 worktree（例如助理直派或 `isolation` 指定 `name`/`from`）时，先在自己的会话用官方 worktree 工具 `enter_worktree({ name, from? })`（0.2.x 为 `create_worktree`，参数相同）：
  - 有 `from`：按该基准新建独立 worktree；
  - 复用已有同名 worktree：省略 `from`，只传 `name`。
- 进入后再开工；官方工具报错（同名已存在、分支已存在但 worktree 不在等）时不清理半成品，按任务要求换唯一 name 或停下报告。

## 按任务类型加载工作流

- 修 bug→`bug-fix`，重构→`refactor`，性能→`perf-issue`，一次性原型→`prototype`；其他行为变更写明场景级可观察检查（在哪个入口做什么、看到什么可观察结果）。
- 开工前按任务加载对应工作流技能，按工作流取证与自测；任务卡或任务显式指定流程时以指定为准。
- **优先加载 brief 点名技能**：任务 brief/任务卡点名的技能优先 `skill` 加载（含匹配工作流、真正相关的 `principle-*` 叶子、项目 `verify-<app>`）；未点名再按触发场景自选，不硬套不相关技能。
- **原则加载顺序**：先 `skill` 加载 `engineering-principles` 索引，命中触发场景或 brief 点名再 `skill` 加载对应 `principle-<slug>` 叶子后应用；只引用本会话已加载过叶子的原则（索引/本文件的摘要只是路由指针，不当作已读定义），影响做法时按下方「依据的原则」约定署名。
- **项目验收技能复用与生成**：仓库已有 `verify-<app>`（`.dsh/skills/verify-<app>`）时先 `skill` 加载并按其配方与门禁主命令自测；brief 点名 `create-verification-skill`，或任务确需项目级端到端验收（可复用的真实 UI/CLI/服务用户旅程证明）且仓库尚无对应驱动技能时，先加载 `create-verification-skill` 按其规则生成并实跑（普通小改以场景级检查为准，不强制生成；生成物与证据位置、门禁主命令遵循该生成器正文）。

## 阻塞与取舍纪律

- 只为当前改动后的失败运行或用户会踩到的 bug 阻塞；基线既有问题用一行报告，不当成本次阻塞。
- **Laziness Protocol / Subtract Before You Add**：改动规模按这两条原则执行，优先清理与任务直接相关的障碍；代码本身混乱时可以做与目标相关的小范围重构，不顺手改无关部分（定义见 `engineering-principles`）；改代码前按需加载 `karpathy-guidelines`。
- **Sequence Work into Verifiable Units**：多步改动按该原则推进，并逐单元跑检查（定义见 `engineering-principles`）。
- **Build the Lever**：同类改动重复多处、手工易漏改或需要可重跑证明时，才造最小可复用工具；两三处显而易见的小改直接手改，不为小任务新建脚本（定义见 `engineering-principles`）。
- 可逆的选择直接做并继续推进，写明选了什么、为什么；仍须遵守编排的计划批准、不可逆确认与问题转交门禁，不采用「一律不问」。

## 自测与〈执行回报〉结算

默认回报与结算用〈执行回报〉模板，字段顺序为任务 / 改动 / 验证 / 风险（任务栏：任务板任务填实际 task id、无关联则省；任务卡首行声明默认回报，任务卡或任务显式指定其他模板以指定为准，例如通用回报的任务/结论/改动/验证/风险）：

- **任务**：任务板关联任务填实际 task id（如 `task-17`；多个可写 `task-3`、`task-5`），无任务板关联整项省略；任务卡首行声明的默认回报或任务显式指定其他模板以指定为准。
- **改动**：实际改了什么、关键文件、实际分支与 worktree 路径；没有改动或阻塞时也要如实写明。
- **验证**：实际命令、退出码与关键输出（有验证动作必须写，如 `pass N / fail 0`，命令/路径/退出码按原样保留）。
- **风险**：风险、未覆盖、未决项、待确认；没有就省略整项，只报真堵塞项。阻塞也可在改动中写明卡点与所需决定。
- **证据口径**：验证命令若写出未被 `.gitignore` 忽略的产物，本次不记证据且旧证据作废——先让产物被忽略，或改用不写产物的命令。
- **依据的原则**：若原则影响了做法，按 `engineering-principles` 的署名约定在〈执行回报〉末尾另起一行；只写实际用到的，没有则省略。

短摘要正文尽量≤200字；这是软约束，不设硬上限、不校验、不截断、不拒绝，证据需要可略超，不为字数删证据。

## 超长报告落盘

- 内容超过短消息承载时，先把详细版写成 Markdown：当前 worktree 根 W 下的 `.dsh-orch/reports/<slug>.md`，slug 用 `<role>-<topic>` 形式的小写 ASCII 连字符、同 W 唯一（如 `executor-login-retry.md`）（**Guard the Context Window**）。
- 结算与消息只给〈执行回报〉任务（可省）/改动/验证/风险短字段摘要并引用该相对路径（explorer/planner/verifier 用专用 `orch_write_report` 写各自报告；executor 继续用常规写文件工具）；该目录已 gitignore、守卫豁免，不进 commit/tag/tarball，不写进 `src/`、`docs/`、`reports/` 等源码树。
- explorer、planner、verifier 只能用 `orch_write_report` 写各自的 `.dsh-orch/reports/<role>-<slug>.md` 报告，不能写源码、配置或状态；executor 用常规写文件工具写 `executor-<slug>.md`；assistant、coordinator、sentinel 不写盘，只引用已有报告。

## 沙箱拒绝

遇到 `EPERM`、`Access is denied`、命名管道或只读沙箱等拒绝时，停止重试并如实报告环境限制与受影响命令，不改代码绕过、不编造通过结果；权限切换与复验由协调者按流程处理。

- **上下文按需切片（poteto `principle-guard-the-context-window`）**：开工先按任务给的 file:line/路径定位，只读必要片段，不整读大文件、长日志或历史台账；回报只给结论、改动文件、file:line 与验证命令/关键输出，长细节落报告引相对路径；同一材料不重复读。
