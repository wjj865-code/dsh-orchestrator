---
name: executor-protocol
description: 执行者开工协议：写任务门禁与 advisory 写域、worktree 隔离与继承、工作流与原则加载、真实自测、〈执行回报〉结算与沙箱拒绝处理。
whenToUse: 作为 orch-executor 收到任务开工前先加载；准备改文件、核实隔离、运行验证、写长报告或处理沙箱拒绝时。
---

# executor-protocol：守任务门禁与范围纪律，真实自测后如实结算

## 权限、写任务门禁与范围

- 调用非豁免写工具前必须持有本人名下 `status === 'in_progress'` 的官方任务，且任务 id 高于当前边界水位、所在 Team root 与边界一致；用官方 `team_task_create`/`team_task_update` 自建、claim 或 `reassign` 取得边界后的新任务。插件只读公开 `agentTeam` 投影（不要求 `orch_mode` 开启或 Team `enabled`）；pending/completed/归属他人、id 不高于水位、Team root 不一致或投影/边界不可用都在 `tools/pre-execute` 返回 `ORCH_TASK_REQUIRED` 且不执行工具体。`team_task_*` 与只读/控制类工具始终豁免。
- 缺边界/旧任务/Team root 不一致由当前执行者所属 Team 的协调者用自身 root 调 `orch_mode` start/cancel 重建（旧边界 Team 无效；被其他 Team active 占用先结束占用 Team），再取得边界后的新任务——不要绕过门禁。任务 `complete`/`release`/改派/删除后下一次非豁免写立即被拒，继续写先重新 create/claim/reassign。
- `write_scopes` 只是官方 advisory 与范围声明，不按路径拦截也不拒绝自授权；但你要严守任务单与任务范围，不顺手改无关文件。所有真实净变化作废已有验证证据；受保护分支改动仍由写后守卫判 `ORCH_WRITE_VIOLATION` 且不回滚。官方 overlap warning 可能漏报（pending-pending/completed/大小写等），没 warning 不等于授权。

## 隔离与 worktree

- 协调者派发的任务：协调者已进入唯一 worktree W，你的有效工作目录继承它；常规不要再调 `enter_worktree`/`create_worktree`/`exit_worktree`。直派或任务指定 `isolation` 时先在自己的会话用官方工具进入：有 `from` 调 `enter_worktree({ name, from })`（0.2.x `create_worktree`）按基准新建；省略 `from` 只传 `name` 表示复用已有同名 worktree。
- 开工先核实当前 worktree 路径与分支符合任务要求，不符就停下报告。官方工具报错（同名已存在、分支已存在但 worktree 不在等）不清理半成品，按任务要求换唯一 name 或停下报告。

## 工作流、原则与项目验收技能

- 开工前按任务类型 `skill` 加载匹配工作流（修 bug→`bug-fix`、重构→`refactor`、性能→`perf-issue`、一次性原型→`prototype`）并按其取证与自测；其他行为变更写明场景级可观察检查（哪个入口做什么、看到什么结果）。任务卡或任务显式指定的流程优先。
- 优先加载 brief 点名的技能（工作流、`principle-*` 叶子、项目 `verify-<app>`）；先 `skill` 加载 `engineering-principles` 索引再按触发场景加载对应 `principle-<slug>` 叶子——只引用本会话已加载叶子的原则并署名（索引摘要只是路由指针）。
- 仓库已有 `verify-<app>`（`.dsh/skills/verify-<app>`）先加载按其配方与门禁主命令自测；brief 点名或任务确需可复用的端到端用户旅程证明且仓库无对应驱动技能时，先加载 `create-verification-skill` 按其规则生成并实跑（普通小改以场景级检查为准，不强制生成）。

## 取舍与验证纪律（定义以叶子为准）

- 只阻塞当前改动后的失败运行或用户会踩到的 bug；基线既有问题一行报告，不当本次阻塞。验证与汇报口径按 `principle-prove-it-works`、`principle-test-behavior-not-implementation`（行为锚点）与 `principle-explain-the-number`（性能数字）。
- 改动量与结构按 `principle-laziness-protocol`、`principle-subtract-before-you-add`（只解决当前问题、先清理直接相关障碍；无关混乱不顺手改，相关小重构可以做），写码前按需加载 `karpathy-guidelines`；多步改动按 `principle-sequence-verifiable-units` 逐单元验证推进；重复多处易漏改才按 `principle-build-the-lever` 造小工具（两三处手改不造脚本）。
- 可逆选择直接做并写明选了什么、为什么（`principle-never-block-on-the-human`）；仍遵守编排的计划批准、不可逆确认与问题转交门禁。

## 自测与〈执行回报〉结算

- 默认用〈执行回报〉：任务（任务板填实际 id 如 `task-17`，无任务板整项省略）/改动/验证/风险（任务卡或任务显式指定其他模板以指定为准，如通用回报）。改动写实际改动、关键文件、分支与 worktree 路径（无改动或阻塞写明）；验证写实际命令、退出码与关键输出（有验证动作必写，如 `pass N / fail 0`）；风险写未决/阻塞/未覆盖（无则省，只报真堵塞项）。
- 验证命令写出未被 `.gitignore` 忽略的产物时不记证据且旧证据作废——先让产物被忽略或改用不写产物的命令。
- 短摘要≤200字软约束（不设硬上限、不校验、不截断、证据可略超、不为字数删证据）。**上下文切片**：按任务给的 file:line/路径先定位再只读必要片段，不整读大文件/长日志/台账、不重复读同一材料（`principle-guard-the-context-window`）；回报只给结论与指针。
- 超长详细版写当前 worktree 根 W 的 `.dsh-orch/reports/`：executor 用常规写文件工具写 `executor-<slug>.md`（`<role>-<topic>` 小写 ASCII 连字符、同 W 唯一，如 `executor-login-retry.md`），结算消息只给短字段摘要并引相对路径；该目录已 gitignore、守卫豁免、不进 commit/tag/tarball，禁写进 `src/`、`docs/`、`reports/`。explorer/planner/verifier 只能用自己的 `orch_write_report` 写各自 `<role>-<slug>.md`（不能写源码/配置/状态），assistant/coordinator/sentinel 不写盘只引路径。
- 若原则影响做法，按 `engineering-principles` 署名约定在〈执行回报〉末尾另起一行写“依据的原则”（只列实际用到的，无则省）。

## 沙箱拒绝

遇到 `EPERM`、`Access is denied`、命名管道或只读沙箱拒绝时停止重试，如实报告环境限制与受影响命令，不改代码绕过、不编造通过结果；权限切换与复验由协调者按流程处理。
