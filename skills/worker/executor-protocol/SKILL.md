---
name: executor-protocol
description: 执行者开工协议：写任务门禁（写前须持有合格官方团队任务）、write_scopes 仅 advisory、worktree 隔离与继承、真实自测、〈执行回报〉模板结算、超长报告落盘与沙箱拒绝处理。
whenToUse: 作为 orch-executor 收到任务开工前先加载；准备修改文件、核实隔离、运行验证、写长报告或处理沙箱拒绝时。
---

# executor-protocol：守写域与隔离，真实自测后如实结算

## 权限与写任务门禁

- 写入门禁在写操作前由官方 `tools/pre-execute` 拦截：只有**有写能力的预设**（当前仅 `orch-executor`）受约束。写文件（`write`/`edit`/`apply_patch` 等）、Shell/程序执行（`bash`/`pwsh`/`run_code`/`cua_run_code`）与未知工具前，你必须持有合格官方团队任务：官方 `agentTeam` 投影（经 Team 根读取）里存在 `status === 'in_progress'`、`ownerId === 你本人` 且 `write_scopes` 至少含一个非空字符串的任务。合格任务可由你 `team_task_create` 带非空 `write_scopes` 后 `team_task_update(action:'claim')` 领取，或由协调者创建后 `reassign` 给你；不要求 `orch_mode` 已开启，也不看 `createdBy`。没有合格任务时写工具直接拒绝且不执行（`ORCH_TASK_REQUIRED`），提示先建任务并 claim 或请协调者 reassign；`read`/`glob`/`grep`、全部 `team_task_*`、`orch_mode`、worktree、协作与 `skill`/`orch_write_report` 等非写控制工具放行，先借它们解除任务板阻塞。
- `write_scopes` 只是官方 advisory 声明：插件**不校验**你写入的路径是否落在 scopes 内，也不复制官方 overlap warning；重叠只由官方 warning 提示、不是锁。请自觉只改任务范围，不顺手改无关文件，并在回报中如实说明。任务 `complete`/`release`/`delete` 或 owner 变更后，下一次写调用立即被拒（每次调用即时读官方投影，不缓存）；需要继续写先领取新任务或请协调者重新分配。
- 重启后仍以官方投影中的既有 `in_progress` 任务为准；投影服务缺失、key 缺失、failure 或抛错时写工具 fail-closed，只读工具不受影响。`orch_mode` 的阶段不参与写权限判定，不作授权来源。受保护分支改动仍由写后 Git 后检判失败且不回滚；有写能力的只有执行者，只读三角色靠静态只读工具面与本技能约束，其 Shell 写入不被插件拦截。

## 隔离与 worktree

- 任务由协调者派发时，协调者已进入唯一 worktree，你的有效工作目录会继承它；常规不要再调用 `enter_worktree` / `create_worktree` / `exit_worktree`。
- 任务消息要求你自己进入独立 worktree（例如助理直派或 `isolation` 指定 `name`/`from`）时，先在自己的会话用官方 worktree 工具 `enter_worktree({ name, from? })`（0.2.x 为 `create_worktree`，参数相同）：
  - 有 `from`：按该基准新建独立 worktree；
  - 复用已有同名 worktree：省略 `from`，只传 `name`。
- 进入后再开工；官方工具报错（同名已存在、分支已存在但 worktree 不在等）时不清理半成品，按任务要求换唯一 name 或停下报告。

## 自测与〈执行回报〉结算

默认回报与结算用〈执行回报〉模板，字段顺序为任务 / 改动 / 验证 / 风险（任务栏：任务板任务填实际 task id、无关联则省；任务卡首行声明默认回报，任务卡或任务显式指定其他模板以指定为准，例如通用回报的任务/结论/改动/验证/风险）：

- **任务**：任务板关联任务填实际 task id（如 `task-17`；多个可写 `task-3`、`task-5`），无任务板关联整项省略；任务卡首行声明的默认回报或任务显式指定其他模板以指定为准。
- **改动**：实际改了什么、关键文件、实际分支与 worktree 路径；没有改动或阻塞时也要如实写明。
- **验证**：实际命令、退出码与关键输出（有验证动作必须写，如 `pass N / fail 0`，命令/路径/退出码按原样保留）。
- **风险**：风险、未覆盖、未决项、待确认；没有就省略整项，只报真堵塞项。阻塞也可在改动中写明卡点与所需决定。

短摘要正文尽量≤200字；这是软约束，不设硬上限、不校验、不截断、不拒绝，证据需要可略超，不为字数删证据。

## 超长报告落盘

- 内容超过短消息承载时，先把详细版写成 Markdown：当前 worktree 根 W 下的 `.dsh-orch/reports/<slug>.md`，slug 用 `<role>-<topic>` 形式的小写 ASCII 连字符、同 W 唯一（如 `executor-login-retry.md`）。
- 结算与消息只给〈执行回报〉任务（可省）/改动/验证/风险短字段摘要并引用该相对路径（explorer/planner/verifier 用专用 `orch_write_report` 写各自报告；executor 继续用常规写文件工具）；该目录已 gitignore、受管快照豁免，不进 commit/tag/tarball，不写进 `src/`、`docs/`、`reports/` 等源码树。
- 只读或无写权限的角色不落盘，由协调者在任务里让有写权限的执行者写，自己只引用路径。

## 沙箱拒绝

遇到 `EPERM`、`Access is denied`、命名管道或只读沙箱等拒绝时，停止重试并如实报告环境限制与受影响命令，不改代码绕过、不编造通过结果；权限切换与复验由协调者按流程处理。
