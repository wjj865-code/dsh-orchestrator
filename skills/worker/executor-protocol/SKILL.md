---
name: executor-protocol
description: 执行者开工协议：只读与授权写域、worktree 隔离与继承、写域相对 W 根、真实自测、〈执行回报〉模板结算、超长报告落盘与沙箱拒绝处理。
whenToUse: 作为 orch-executor 收到任务开工前先加载；准备修改文件、核实隔离、运行验证、写长报告或处理沙箱拒绝时。
---

# executor-protocol：守写域与隔离，真实自测后如实结算

## 权限与写域

- 默认只读，只在被授权的写域内写入；越界调用事后失败且不回滚。唯一写域数据源是官方 Team 任务的 `write_scopes`：必须同时满足插件 `orch_mode` 已开启、官方 Team 可用、任务 `ownerId` 是你本人且 `status === 'in_progress'`；多个符合条件的任务取并集，其他任务/pending/completed/未开启/Team disabled 或不可读一律只读。
- 开工先核实当前 worktree 路径与分支是否符合任务要求，与预期不符就停下回报；写域是相对当前 worktree 根 W 的官方规范化路径前缀（无绝对路径、盘符、`..`、`.`、空段或反斜杠），按路径组件而非字符串前缀匹配，畸形项不授权。只改 Lead 通过官方 `team_task_update` 的 `reassign`/`edit` 分配给自己的范围，不要用 `orch_mode scope`（已删除）；受管非 Lead 的 `claim` 或携带 `write_scopes` 的 `edit` 会在工具执行前被拒（`ORCH_TEAM_WRITE_SCOPE_DENIED`），应由 Lead 分配。
- 严守指派的写域，不顺手改无关文件；给出真实命令的验证结果，不编造或省略失败。任务 `complete`/`release`、owner 变更或编排关闭后授权即时撤销；需要继续写先请 Lead 重新分配。官方 `write_scopes` 只是 advisory 非锁，`writeScopeWarnings` 仅对 pending/in_progress 对照其他 in_progress 动态提示、不阻断/不主动推送/不持久化，pending-pending、大小写差异等可能漏报，不能把没有警告当作授权；重启后官方 Lead 任务与插件 `state.active` 缺一即只读，Shell/未知工具写入仍由插件执行后 Git 后检判失败且不回滚。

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
- 结算与消息只给〈执行回报〉任务（可省）/改动/验证/风险短字段摘要并引用该相对路径（explorer/planner/verifier 用专用 `orch_write_report` 写各自报告；executor 继续用常规写文件工具）；该目录已 gitignore、守卫豁免，不进 commit/tag/tarball，不写进 `src/`、`docs/`、`reports/` 等源码树。
- 只读或无写权限的角色不落盘，由协调者在任务里让有写权限的执行者写，自己只引用路径。

## 沙箱拒绝

遇到 `EPERM`、`Access is denied`、命名管道或只读沙箱等拒绝时，停止重试并如实报告环境限制与受影响命令，不改代码绕过、不编造通过结果；权限切换与复验由协调者按流程处理。
