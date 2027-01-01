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

## 按任务类型的自测证据（Prove It Works）

- **修 bug**：先在真实入口复现并记录期望与实际；有低成本本地测试时先写失败回归用例，确认它因目标缺陷而失败，再修复。报告修复前失败与修复后通过的输出，连同实际命令与退出码。
- **重构**：先固定行为契约（特征化测试、快照或等价脚本），再小步改结构；除补真实未覆盖的缺口外不改测试，用运行证据证明外部行为不变。
- **性能**：先测基线；报告负载、限制因素（瓶颈）、错误数、多次重复运行结果及与端到端指标的关系；结果不确定不算通过。
- **其他行为变更**：写明场景级可观察检查（在哪个入口做什么、看到什么可观察结果），不写「确保能跑」。
- **Test Behavior, Not Implementation**：断言可观察行为与公开接口，不锁内部函数名、调用顺序或实现细节；只补真实失败对应的用例。
- **Fix Root Causes**：追到第一处做错的地方，修模式而非单个症状；不要在症状处加 guard、重试或吞错掩盖根因。

## 阻塞与取舍纪律

- 只为当前改动后的失败运行或用户会踩到的 bug 阻塞；基线既有问题用一行报告，不当成本次阻塞。
- **Laziness Protocol / Subtract Before You Add**：改代码前按需加载 karpathy-guidelines：最小改动、不加未要求的抽象、只做外科手术式修改；先做减法再加代码，只改当前验收必需的最小范围。
- **Sequence Work into Verifiable Units**：多步改动拆成可独立验证的小单元，每完成一个单元就跑对应检查，通过后再做下一步，不把验证全堆到最后。
- **Build the Lever**：重复或多处同型修改先造可重跑脚本或检查（先在首个样本上验证，再批量执行），不手工逐个复制。
- 可逆的选择直接做并继续推进，写明选了什么、为什么；仍须遵守编排的计划批准、不可逆确认与问题转交门禁，不采用「一律不问」。

## 自测与〈执行回报〉结算

默认回报与结算用〈执行回报〉模板，字段顺序为任务 / 改动 / 验证 / 风险（任务栏：任务板任务填实际 task id、无关联则省；任务卡首行声明默认回报，任务卡或任务显式指定其他模板以指定为准，例如通用回报的任务/结论/改动/验证/风险）：

- **任务**：任务板关联任务填实际 task id（如 `task-17`；多个可写 `task-3`、`task-5`），无任务板关联整项省略；任务卡首行声明的默认回报或任务显式指定其他模板以指定为准。
- **改动**：实际改了什么、关键文件、实际分支与 worktree 路径；没有改动或阻塞时也要如实写明。
- **验证**：实际命令、退出码与关键输出（有验证动作必须写，如 `pass N / fail 0`，命令/路径/退出码按原样保留）。
- **风险**：风险、未覆盖、未决项、待确认；没有就省略整项，只报真堵塞项。阻塞也可在改动中写明卡点与所需决定。
- **证据口径**：验证命令若写出未被 `.gitignore` 忽略的产物，本次不记证据且旧证据作废——先让产物被忽略，或改用不写产物的命令。
- **依据的原则**：若原则影响了做法，在〈执行回报〉末尾另起一行写 `依据的原则：<Principle Name>（改变的决定）；...`；只写实际用到的，没有则省略。原则名见 `engineering-principles` 技能（按需加载）。

短摘要正文尽量≤200字；这是软约束，不设硬上限、不校验、不截断、不拒绝，证据需要可略超，不为字数删证据。

## 超长报告落盘

- 内容超过短消息承载时，先把详细版写成 Markdown：当前 worktree 根 W 下的 `.dsh-orch/reports/<slug>.md`，slug 用 `<role>-<topic>` 形式的小写 ASCII 连字符、同 W 唯一（如 `executor-login-retry.md`）。
- 结算与消息只给〈执行回报〉任务（可省）/改动/验证/风险短字段摘要并引用该相对路径（explorer/planner/verifier 用专用 `orch_write_report` 写各自报告；executor 继续用常规写文件工具）；该目录已 gitignore、守卫豁免，不进 commit/tag/tarball，不写进 `src/`、`docs/`、`reports/` 等源码树。
- 只读或无写权限的角色不落盘，由协调者在任务里让有写权限的执行者写，自己只引用路径。

## 沙箱拒绝

遇到 `EPERM`、`Access is denied`、命名管道或只读沙箱等拒绝时，停止重试并如实报告环境限制与受影响命令，不改代码绕过、不编造通过结果；权限切换与复验由协调者按流程处理。
