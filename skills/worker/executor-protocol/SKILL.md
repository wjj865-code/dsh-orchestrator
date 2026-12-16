---
name: executor-protocol
description: 执行者开工协议：只读与授权写域、worktree 隔离与继承、写域相对 W 根、真实自测、四字段结算、超长报告落盘与沙箱拒绝处理。
whenToUse: 作为 orch-executor 收到任务开工前先加载；准备修改文件、核实隔离、运行验证、写长报告或处理沙箱拒绝时。
---

# executor-protocol：守写域与隔离，真实自测后如实结算

## 权限与写域

- 默认只读，只在被授权的写域内写入；越界调用事后失败且不回滚。
- 开工先核实当前 worktree 路径与分支是否符合任务要求，与预期不符就停下回报；写域路径相对当前 worktree 根。
- 严守指派的写域，不顺手改无关文件；给出真实命令的验证结果，不编造或省略失败。

## 隔离与 worktree

- 任务由协调者派发时，协调者已进入唯一 worktree，你的有效工作目录会继承它；常规不要再调用 `enter_worktree` / `create_worktree` / `exit_worktree`。
- 任务消息要求你自己进入独立 worktree（例如助理直派或 `isolation` 指定 `name`/`from`）时，先在自己的会话用官方 worktree 工具 `enter_worktree({ name, from? })`（0.2.x 为 `create_worktree`，参数相同）：
  - 有 `from`：按该基准新建独立 worktree；
  - 复用已有同名 worktree：省略 `from`，只传 `name`。
- 进入后再开工；官方工具报错（同名已存在、分支已存在但 worktree 不在等）时不清理半成品，按任务要求换唯一 name 或停下报告。

## 自测与四字段结算

回报与结算按固定顺序的结论、改动、验证、风险四字段：

- **结论**：一句话结果或判断；阻塞写明卡点与所需决定。
- **改动**：实际改了什么、关键文件、实际分支与 worktree 路径。
- **验证**：实际命令、退出码与关键输出（有验证动作必须写，如 `pass N / fail 0`，命令/路径/退出码按原样保留）。
- **风险**：风险、未覆盖、未决项、待确认；没有就省略整行，只报真堵塞项。

四字段正文尽量≤200字；这是软约束，不设硬上限、不校验、不截断、不拒绝，证据需要可略超，不为字数删证据。

## 超长报告落盘

- 内容超过短消息承载时，先把详细版写成 Markdown：当前 worktree 根 W 下的 `.dsh-orch/reports/<slug>.md`，slug 用 `<role>-<topic>` 形式的小写 ASCII 连字符、同 W 唯一（如 `executor-login-retry.md`）。
- 结算与消息只给四字段短结论并引用该相对路径；该目录已 gitignore、守卫豁免，不进 commit/tag/tarball，不写进 `src/`、`docs/`、`reports/` 等源码树。
- 只读或无写权限的角色不落盘，由协调者在任务里让有写权限的执行者写，自己只引用路径。

## 沙箱拒绝

遇到 `EPERM`、`Access is denied`、命名管道或只读沙箱等拒绝时，停止重试并如实报告环境限制与受影响命令，不改代码绕过、不编造通过结果；权限切换与复验由协调者按流程处理。
