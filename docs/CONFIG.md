# 配置参考

改法：设置页「智能编排」分看门狗、独立哨兵、进度心跳、派发并发四组，共 18 个可编辑字段，但按插件归属渲染为两张独立表单：根 `id: orchestrator` 管看门狗 3 键与派发并发 `maxActiveTaskSessions`（共 4 键），独立轻量插件 `id: orch-sentinel-runtime`（入口 `@wjj865-code/dsh-orchestrator/sentinel`）管哨兵 9 键与心跳 5 键（共 14 键）；两表各自保存、恢复默认，不合并提交。唯一不可编辑的是 `protectDefaultBranch`，仍手改当前 profile 的 `cordis.patch.yml` 里 `id: orchestrator` 那一行。哨兵默认关闭（`sentinel=false`），面向源主会话的知情提示默认关闭（`progressSourceNotice=false`）；默认开启（`progressHeartbeat=true`）的是纯本地进度心跳催办，不调用模型；派发并发默认上限 4（`maxActiveTaskSessions=4`）。旧 profile 写在 `orchestrator` 行的哨兵/心跳覆盖继续兼容：新行未显式写出的键回退读取旧 `orchestrator.config`，新行显式键优先；宿主提供 `configEditor` 时启动后自动把旧键迁到新行并清理旧行同名键（先写新行、后清旧行，失败只 warn 并继续兼容读取；无 `configEditor` 只兼容读取、不写盘）。新行手改示例：`- id: orch-sentinel-runtime`、`name: '@wjj865-code/dsh-orchestrator/sentinel'`、`config: { sentinel: true }` 与 `id: orchestrator` 行并列。

## 配置
| 字段 | 默认 | 说明 |
|---|---|---|
| `protectDefaultBranch` | `true` | 四个受管子代理的调用若让目标检出根停留在/切到 `main` / `master`，或本地 `main` / `master` tip 变化，执行后判失败（`ORCH_WRITE_VIOLATION`，改动不回滚，受保护分支违规记入 `violations`）；不要求编排已开启，仅显式设为 `false` 才放行。它不涉及写域路径校验。状态里的 `requireWorktreeOnParallel` 是废弃持久化兼容位：`start`/`cancel` 不再更新、`orch_mode status` 不再返回、不驱动保护 |
| `idleWatchdog` | `true` | 编排子代理从激活起超过汇报超时仍未结束时，向父会话投递一条提醒；只提醒，不取消、不改任务状态 |
| `idleWatchdogMinutes` | `15` | 自子代理激活起算的汇报超时（分钟）。别设得比典型子任务时长短，否则正常任务也会被提醒 |
| `idleWatchdogIntervalMinutes` | `5` | 巡检间隔（分钟） |
| `sentinel` | `false` | 独立哨兵开关；仅开启后才为已绑定的协调者调用模型 `orch-sentinel` 审视，默认关闭 |
| `sentinelIntervalMinutes` | `5` | 共享巡检间隔（分钟）：进度心跳与哨兵共用同一个 tick；即使 `sentinel=false`，默认开启的心跳也按它触发 |
| `sentinelMinAgeMinutes` | `10` | 新派发的协调者满该分钟数后才可首次审视 |
| `sentinelRecheckMinutes` | `15` | 上次审视后有新进展时，再次审视的最小间隔（分钟） |
| `sentinelStallMinutes` | `20` | 无进展静默满该分钟数时允许一次停滞审视（同一静默周期只一次） |
| `sentinelDuplicateMinutes` | `60` | 同一目标版本的同类发现冷却与精确指纹去重窗口（分钟）：同类别再次提醒受冷却，类别+证据集合相同的指纹不再重复提醒 |
| `sentinelMaxAuditsPerHour` | `6` | 全局滚动一小时最多真实模型审视次数（所有目标共用） |
| `sentinelMaxNoticesPerHour` | `3` | 每个目标滚动一小时内最多投递的哨兵提醒数 |
| `sentinelContextChars` | `16000` | 发给哨兵的原始日志数据包总字符预算（含协议头）；超出按配额截断并保留可引用编号 |
| `progressHeartbeat` | `true` | 本地进度心跳开关：纯读原始会话日志，不调用模型、不阻塞/取消/改任务状态；与 `sentinel` 任一开启即运行共享巡检，两者都关才停 |
| `progressHeartbeatMinutes` | `10` | 距派发或最近一次成功对外汇报满该分钟数，且有尚未催过的确认进展时，催协调者阶段汇报 |
| `progressStallMinutes` | `20` | 无确认进展满该分钟数时催一次说明卡点；不判定卡死或死锁 |
| `progressCooldownMinutes` | `15` | 同一无汇报间隔的冷却基数：第 1 次后等 15 分钟、第 2 次后等 30 分钟，最多 3 次；成功对外汇报才清零 |
| `progressSourceNotice` | `false` | 可选：仅在协调者催办成功入箱后，向仍绑定且精确在线的源主会话追加只读知情提示；不代表协调者已汇报，不冷恢复、不代派发 |
| `maxActiveTaskSessions` | `4` | 派发并发上限（正整数）：`assistant_create_coordinator` 新建或唤醒空闲/冷复用前，宿主内除当前主会话外所有 `status='running'` 的顶层普通会话（含手动打开的与 `side`/`rewind`，不含 `origin='subagent'`）加上本插件启动窗口内的暂占名额达上限即拒绝；只拒绝新增，不排队、不取消已有任务，向已运行会话续派不受限；每次派发热读，非法整份配置回落默认 |

字段规格按插件行各有一个消费面：根 `src/index.ts` 的 `Config`/`kernelConfigSchema` 含 `protectDefaultBranch`、看门狗 3 键与 `maxActiveTaskSessions`（`Config` 5 键全 volatile）；独立哨兵插件 `src/sentinel-plugin.ts` 的 `Config`（schemastery，14 键全部 volatile）/`sentinelConfigSchema`（zod，由既有默认值生成）含哨兵 9 键与心跳 5 键，由自己的 `apply` 解析并驱动运行时。默认值仍从 `DEFAULT_WATCHDOG_*`、`SENTINEL_DEFAULTS`、`PROGRESS_HEARTBEAT_DEFAULTS` 与 `DEFAULT_MAX_ACTIVE_TASK_SESSIONS` 派生。退避与冷却序列、提醒次数上限、置信度阈值等内部固定常量不是配置键。给未知键不会报错，zod 会忽略；值的类型不对时回落默认值并写一条 `warn`。哨兵/心跳配置经热更新生效；关闭 `sentinel` 会取消在飞审视，关闭 `progressHeartbeat` 立即停止新增心跳催办；并行上限每次派发经根 getter 热读，调高或恢复默认后下一次派发即可用，调低只阻止新增/唤醒，不取消或抢占已有 running。

## 保存与生效

| 要点 | 说明 |
|---|---|
| 保存位置、校验与提交 | 设置页经宿主 config editor 写入当前 profile 的 `cordis.patch.yml` 用户层，不是插件目录。根表单只读写 `orchestrator` 行的 4 键（看门狗与派发并发），哨兵表单只读写 `orch-sentinel-runtime` 行的 14 键；两张表单各自校验快照/revision、各自提交。分钟等数值字段须为有限正数，每小时审视/提醒上限、`sentinelContextChars` 与 `maxActiveTaskSessions` 四个整数字段须为正整数；只提交与当前快照不同的字段，不改其它键。「恢复默认」先暂存为编辑草稿，保存时只对本表所属行用 `unset` 让字段回落 schema 默认值，而不是把当前默认值写死；其它键手改仍可继续使用 |
| 生效方式 | 两张表单的字段都声明为 volatile：各自保存或宿主触发热更新时 loader 直接更新对应行运行中的配置引用，根看门狗/派发并发与独立哨兵/心跳各自热读；哨兵新行在事件服务不可用时 warn 降级不创建运行时。手改 YAML 或修改插件行其它字段时，仍按宿主提示重载/重启 |
| 作用范围 | 只影响本插件的写任务门禁、程序工具守卫、受保护分支/证据后检、看门狗、哨兵、进度心跳与助理派发准入；不改变官方预设的可见工具面或宿主沙箱。受限预设直接调用 `run_code`/`cua_run_code` 会被执行层拒绝，但模型仍可能看见 `cua_run_code` 的 schema（见[已知限制](LIMITATIONS.md#后检不是沙箱)）。模型调用只在 `sentinel=true` 时发生，心跳只读本地日志；并行上限不是安全或成本硬隔离，只约束助理这一工具入口所在宿主进程 |

示例：

```yaml
- id: orchestrator
  name: '@wjj865-code/dsh-orchestrator'
  config:
    protectDefaultBranch: false
```

## 状态文件

| 路径 | 内容 |
|---|---|
| `<当前检出根>/.dsh-orch/state.json` | `active` / `phase` / `evidence` / `violations` / `lastWriteAt` / `updatedAt`；不含写域。旧文件里的 `writeScopes` 读取时忽略、下次写入丢弃；`violations` 只保留受保护分支记录（旧写域历史读取时丢弃）；`requireWorktreeOnParallel` 与 `lastSubagentEndAt` 仅为读取兼容保留，不更新/返回/参与判定 |
| `<当前检出根>/.dsh-orch/evidence.jsonl` | `verify` 与 `stale` 审计事件 |
| `<当前检出根>/.dsh-orch/violations.jsonl` | 受保护分支违规审计追加记录：`{ time, agent, reason, paths }`（新的 `reason` 只有 `protected-branch`；旧写域记录不再新增） |
| `<当前检出根>/.dsh-orch/reports/sentinel-*.md` / `heartbeat-*.md` | 哨兵达标提醒的独占报告与心跳催办的本地证据报告（`wx` 不覆盖；报告写失败时心跳仍发无路径短提醒） |
| `$DSH_HOME/state/orchestrator/sentinel-bindings.jsonl` | 派发关联账本（派发侧中性模块 `src/dispatch-ledger.ts` 所有，助理新建/复用并投递成功后追加来源/目标会话、派发时间与目标日志水位；失败投递不入账；独立哨兵插件只读，文件名与格式沿用旧版） |
| `$DSH_HOME/state/orchestrator/sentinel-state.json` | 独立哨兵插件私有运行态：审视限频/退避/类别窗口/指纹与每目标可选 `heartbeat` 锚点（原子写，损坏回默认；旧版本无 `heartbeat` 仍可读；路径与字段不变） |

- 状态根是当前检出根：主仓与每个 linked worktree 各一份，互不覆盖；协调者进入 W 后其子代理继承同一 W 共享该 W 的状态。`orch_mode` 写动作（start/phase/complete）只允许在 linked worktree 根执行，`scope` 已删除；`status` 任意目录只读可用，`cancel` 任意目录可用作旧主仓 active 清理出口。
- 原子写（`.tmp` + rename）；损坏文件改名为 `state.json.corrupt-<时间戳>` 后回落默认值。
- 全局 git ignore 由插件在任何角色 enter/create 与 W 内 orch_mode 写动作前幂等补齐 `.agents/` 与 `.dsh-orch/`（优先 `core.excludesfile` 最后非空值、相对路径按目标检出根解析，否则 `$XDG_CONFIG_HOME/git/ignore` 或 `~/.config/git/ignore`；只追加缺失规则、保留原格式、不改 git 配置键、不改仓库 `.gitignore`，同进程单飞；失败则拒绝进入/start 且不写状态，不静默退回本地 ignore）。`.dsh-orch` 下的路径由受管快照无条件豁免；`status`/`cancel`/`read`/`glob`/`grep` 不 ensure。
- `violations` 上限 50 条，超过丢最旧；`start` / `complete` / `cancel` 都保留历史。只记录受保护分支违规（`reason: 'protected-branch'`）；写域不存状态文件，写任务门禁每次即时读官方 `agentTeam` 投影（经 `subagents.rootOf(caller)` → `sessionProjections.getProjections(root.session, ['agentTeam'])`），存在本人 `in_progress` 且 `write_scopes` 至少含一个非空项的任务即放行 executor 的写工具，不要求 `state.active`，不按路径校验，也不复制官方 advisory warning。任务 `complete`/`release`/`delete` 或 owner 变更后下一次写调用立即被拒；投影服务/ key 缺失、`failure` 或抛错 fail-closed。重启后凭官方投影中的既有任务仍可识别；`start` 要求 Team 可用且无遗留 in_progress 任务。
- 旧版 SQLite/台账/日志数据不被读取或删除；同目录下本版只使用 `workspace/`（指挥舱，`src/cabin.ts`）、`logs/`（`preset-tools` 审计）与 `sentinel-bindings.jsonl`/`sentinel-state.json`（哨兵/心跳）。

## 已删除的配置

`0.55.x` 的配置面（协调者名单、worker 预设、队列与 SQLite 看门狗、记忆注入、能力包、日报、上下文压力提醒等）全部随重型运行时退役；轻量看门狗改用上面的 `idleWatchdog*` 三个键。旧 YAML 里留着这些键不会阻止加载，zod 会忽略它们；需要旧行为请继续使用 `0.55.x`。
