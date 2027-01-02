# 配置参考

改法：设置页「智能编排」分看门狗、独立哨兵、进度心跳、派发并发四组共 17 个可编辑字段，另设「预设模型」组（见[预设模型](#预设模型)）；按插件行与保存面渲染为三张表单：根 `id: orchestrator` 的看门狗/并发表单管看门狗 3 键与派发并发 `maxActiveTaskSessions`（共 4 键），同根行的「预设模型」表单只读写 `presetModels` 1 键，独立轻量插件 `id: orch-sentinel-runtime`（入口 `@wjj865-code/dsh-orchestrator/sentinel`）管哨兵 9 键与心跳 4 键（共 13 键）；三表各自保存、恢复默认，不合并提交。唯一不可编辑的是 `protectDefaultBranch`，仍手改当前 profile 的 `cordis.patch.yml` 里 `id: orchestrator` 那一行。哨兵默认关闭（`sentinel=false`），默认开启（`progressHeartbeat=true`）的是纯本地进度心跳催办，只提醒协调者、不调用模型；派发并发默认上限 4（`maxActiveTaskSessions=4`）。旧 profile 写在 `orchestrator` 行的哨兵/心跳覆盖继续兼容：新行未显式写出的键回退读取旧 `orchestrator.config`，新行显式键优先；宿主提供 `configEditor` 时启动后自动把旧键迁到新行并清理旧行同名键（先写新行、后清旧行，失败只 warn 并继续兼容读取；无 `configEditor` 只兼容读取、不写盘）。新行手改示例：`- id: orch-sentinel-runtime`、`name: '@wjj865-code/dsh-orchestrator/sentinel'`、`config: { sentinel: true }` 与 `id: orchestrator` 行并列。

## 配置
| 字段 | 默认 | 说明 |
|---|---|---|
| `protectDefaultBranch` | `true` | 四个受管子代理的调用若让目标检出根停留在/切到 `main` / `master`，或本地 `main` / `master` tip 变化，执行后判失败（`ORCH_WRITE_VIOLATION`，改动不回滚）；不要求编排已开启，仅显式设为 `false` 才放行。状态里的 `requireWorktreeOnParallel` 是废弃持久化兼容位：`start`/`cancel` 不再更新、`orch_mode status` 不再返回、不驱动保护 |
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
| `maxActiveTaskSessions` | `4` | 派发并发上限（正整数）：`assistant_create_coordinator` 新建或唤醒空闲/冷复用前，宿主内除当前主会话外所有 `status='running'` 的顶层普通会话（含手动打开的与 `side`/`rewind`，不含 `origin='subagent'`）加上本插件启动窗口内的暂占名额达上限即拒绝；只拒绝新增，不排队、不取消已有任务，向已运行会话续派不受限；每次派发热读，非法整份配置回落默认 |
| `presetModels` | `{}` | 按预设指定首选路由：键为七个宿主预设全名 `orch-assistant` / `orch-coordinator` / `orch-explorer` / `orch-planner` / `orch-executor` / `orch-verifier` / `orch-sentinel`，值为 `{ provider?, model?, reasoningEffort? }`（字符串去首尾空白，空串/缺省=继承）。只有 `provider` 与 `model` 同时非空才产生路由，`reasoningEffort` 为空表示模型默认；字段类型错误的条目、未知键与旧短名键被忽略，`presetModels` 非对象按 `{}` 处理、不触发整份配置回落或告警。只有五个预设可生效，见[预设模型](#预设模型) |

字段规格按插件行各有一个消费面：根 `src/index.ts` 的 `Config`/`kernelConfigSchema` 含 `protectDefaultBranch`、看门狗 3 键、`maxActiveTaskSessions` 与 `presetModels`（`Config` 6 键全 volatile；`kernelConfigSchema` 对 `presetModels` 单独宽松归一化，坏条目只降级为继承，不触发整份配置回落）；独立哨兵插件 `src/sentinel/sentinel-plugin.ts` 的 `Config`（schemastery，13 键全部 volatile）/`sentinelConfigSchema`（zod，由既有默认值生成）含哨兵 9 键与心跳 4 键，由自己的 `apply` 解析并驱动运行时。默认值仍从 `DEFAULT_WATCHDOG_*`、`SENTINEL_DEFAULTS`、`PROGRESS_HEARTBEAT_DEFAULTS` 与 `DEFAULT_MAX_ACTIVE_TASK_SESSIONS` 派生。退避与冷却序列、提醒次数上限、置信度阈值等内部固定常量不是配置键。给未知键不会报错，zod 会忽略；值的类型不对时回落默认值并写一条 `warn`。哨兵/心跳配置经热更新生效；关闭 `sentinel` 会取消在飞审视，关闭 `progressHeartbeat` 立即停止新增心跳催办；并行上限每次派发经根 getter 热读，调高或恢复默认后下一次派发即可用，调低只阻止新增/唤醒，不取消或抢占已有 running。

## 预设模型
- **入口与七预设**：DSH 设置页「智能编排 → 预设模型」逐行列出主会话助手 `orch-assistant`、协调者 `orch-coordinator`、探索者 `orch-explorer`、规划者 `orch-planner`、执行者 `orch-executor`、验收者 `orch-verifier`、哨兵 `orch-sentinel`。探索者/规划者/执行者/验收者/哨兵五行各有「提供商 / 模型 / 思考强度」原生选择器（目录可用时显示宿主名称，`deepseek-account` 显示「DeepSeek 账号」，缺名/旧 id/自定义值回退原始 id；保留「手动填写…」输入回退），留空或点「跟随默认」即继承（页面另有「全部跟随默认」）；主会话助手与协调者两行锁定只读「跟随默认（宿主暂不支持按预设指定）」。配置存于根 `id: orchestrator` 行的 `presetModels`（不是 `orch-sentinel-runtime` 行）。
- **字段与继承**：`provider` 与 `model` 必须成对，只填一项或只填思考强度时设置页字段级报错并阻止保存（运行时也不产生路由、按继承处理）；`reasoningEffort` 为空=模型默认。设置页只读写五个可编辑预设：清空某预设保存时整条 `unset ['presetModels', 预设]`，只清思考强度发 `unset ['presetModels', 预设, 'reasoningEffort']`，assistant/coordinator 永不写入；字段 trim，坏条目、未知预设与旧短名键忽略，不拖累其它配置。
- **生效时机**：`presetModels` 是根行 volatile 键（默认 `{}`），设置页保存或宿主热更新后无需重启宿主：协调者指引在同一 `orchestrator:v1-status` 运行时上下文每步按最新根配置重算，下一步生效；哨兵每次 `startActivation` 前重读根行配置，下一次哨兵启动生效；静态已配置的预设按对应值优先；未配置的预设默认继承，也可由协调者按 `orch-model-routing` 技能提示层自评难度并经 `list_subagent_models` 自选，不确定时继承默认。手改 YAML 或修改插件行其它字段时，仍按宿主提示重载/重启。
- **协调者派发（非强制）**：探索者/规划者/执行者/验收者由协调者经官方 `subagent` 派发。插件只在协调者的 `orchestrator:v1-status` 上下文（状态卡之后；无配置时提示词不变）追加「预设模型路由」段，按固定顺序列出已配置且成对的条目，要求调用 `subagent` 时传 `provider`、`model`、`reasoning_effort`（工具参数为 snake_case；`reasoningEffort` 为空则省略该参数；未列出的预设没有静态路由，可省略三者继承默认，或按 `orch-model-routing` 技能自评任务难度并经 `list_subagent_models` 自选可用路由）。模型可能不遵守；宿主按 `allowedModels`、授权与模型可用性校验，可能拒绝所选路由，插件不能强制，也不自动改选或回退。规程要求动态自选被拒时改选列表内可用路由或回退继承默认后重试，不卡死、不谎称成功；静态已配置角色仍必须按给定值，被拒或未按指定模型启动时如实报告，不得声称已按指定模型成功。
- **哨兵直传与顶层限制**：`orch-sentinel` 由插件直接启动，每次把解析出的路由作为 `agentOptions`（camelCase：`provider`、`model`、可选 `reasoningEffort`；继承时不传该键）传给 `subagents.startActivation`；未授权或不支持的模型/思考强度会使本次哨兵启动失败并走既有失败记录与退避，不静默成功。`orch-assistant` 与 `orch-coordinator` 在 DSH `0.4.0-rc.2` 的顶层会话不支持按预设指定模型，核心永不为其产生路由，始终跟随部署默认。
- **模型目录降级与 #77 边界**：设置页经可选宿主模型目录接口给出「提供商 → 模型 → 思考强度」联动选择（模型按 provider 用原生 `<optgroup>` 分组；显示名仅用于展示，保存与派发仍用原始 `provider`/`model`/`reasoningEffort` id），仍可手填任意值；接口缺失、读取失败或响应畸形时提示仍可手动填写，部分提供商失败时其余目录可用，均不阻断保存。保存不校验目录或授权列表，实际可用性由派发/启动时宿主校验。本功能包含按角色预设的静态首选路由（优先）与协调者技能/提示层的难度自选规程（仅未配置角色，由协调者自评并经目录查询自选，插件不强制、不自动改选/回退），不包含插件内置的难度分类或自动路由、硬回退，也不记录/学习各模型速度、质量、稳定性等表现（#7/#8）；因此 issue #77 仅部分覆盖并保持 OPEN，顶层会话按预设指定模型（原 M2.2 设想）与 assistant 自身按偏好选择亦未实现。

## 保存与生效

| 要点 | 说明 |
|---|---|
| 保存位置、校验与提交 | 设置页经宿主 config editor 写入当前 profile 的 `cordis.patch.yml` 用户层，不是插件目录。根行看门狗/并发表单只读写 `orchestrator` 行的 4 键，同根行的预设模型表单只读写 `presetModels` 1 键（按五个可编辑预设 path set/unset，不写 assistant/coordinator），哨兵表单只读写 `orch-sentinel-runtime` 行的 13 键；三张表单各自校验快照/revision、各自提交。分钟等数值字段须为有限正数，每小时审视/提醒上限、`sentinelContextChars` 与 `maxActiveTaskSessions` 四个整数字段须为正整数；预设模型校验 provider/model 成对与孤立思考强度，只提交与当前快照不同的字段，不改其它键。「恢复默认」先暂存为编辑草稿，保存时只对本表所属行用 `unset` 让字段回落 schema 默认值，而不是把当前默认值写死；其它键手改仍可继续使用 |
| 生效方式 | 三张表单的字段都声明为 volatile：各自保存或宿主触发热更新时 loader 直接更新对应行运行中的配置引用，根看门狗/派发并发、presetModels（协调者下一步、哨兵下一次启动）与独立哨兵/心跳各自热读；哨兵新行在事件服务不可用时 warn 降级不创建运行时。手改 YAML 或修改插件行其它字段时，仍按宿主提示重载/重启 |
| 作用范围 | 只影响本插件的写任务门禁、程序工具守卫、受保护分支写后守卫、看门狗、哨兵（含模型路由透传）、进度心跳、助理派发准入与协调者提示中的预设模型路由指引；不改变官方预设的可见工具面或宿主沙箱。受限预设直接调用 `run_code`/`cua_run_code` 会被执行层拒绝，但模型仍可能看见 `cua_run_code` 的 schema（见[已知限制](LIMITATIONS.md#后检不是沙箱)）。模型调用只在 `sentinel=true` 时发生，心跳只读本地日志；并行上限不是安全或成本硬隔离，只约束助理这一工具入口所在宿主进程 |

下面是当前 profile 的 `cordis.patch.yml` 里已有 `id: orchestrator` 行的 `config` 片段，手改时合并进该行，不是独立文件，也不要覆盖该行其它配置：

```yaml
- id: orchestrator
  name: '@wjj865-code/dsh-orchestrator'
  config:
    protectDefaultBranch: false
    presetModels:
      orch-explorer: { provider: deepseek, model: deepseek-chat }
      orch-verifier: { provider: deepseek, model: deepseek-reasoner, reasoningEffort: high }
      orch-sentinel: { provider: deepseek, model: deepseek-chat }
```

## 状态文件

| 路径 | 内容 |
|---|---|
| `<当前检出根>/.dsh-orch/state.json` | `version` / `active` / `phase` / `evidence` / `violations` / `taskBoundary` / `lastWriteAt` / `updatedAt`；`taskBoundary` 可选，形如 `{ teamRoot, watermark }`；不再含写域。旧文件里的 `writeScopes` 读取时忽略、下次写入丢弃；`requireWorktreeOnParallel` 与 `lastSubagentEndAt` 仅为读取兼容保留，不更新/返回/参与判定 |
| `<当前检出根>/.dsh-orch/evidence.jsonl` | `verify` 与 `stale` 审计事件 |
| `<当前检出根>/.dsh-orch/violations.jsonl` | 违规审计追加记录：`{ time, agent, reason, paths }` |
| `$DSH_HOME/state/orchestrator/sentinel-bindings.jsonl` | 派发关联账本（派发侧中性模块 `src/guard/dispatch-ledger.ts` 所有，助理新建/复用并投递成功后追加来源/目标会话、派发时间与目标日志水位；失败投递不入账；独立哨兵插件只读，文件名与格式沿用旧版） |
| `$DSH_HOME/state/orchestrator/sentinel-state.json` | 独立哨兵插件私有运行态：审视限频/退避/最近错误/类别窗口/指纹与每目标可选 `heartbeat` 锚点（原子写，损坏回默认；旧版本无 `heartbeat` 或含已删诊断字段仍可读，旧诊断键下次写入自然丢弃；路径与版本不变） |

- 状态根是当前检出根：主仓与每个 linked worktree 各一份，互不覆盖；协调者进入 W 后其子代理继承同一 W 共享该 W 的状态。`orch_mode` 写动作（start/phase/complete）只允许在 linked worktree 根执行，`scope` 已删除；`status` 任意目录只读可用，`cancel` 任意目录可用作旧主仓 active 清理出口。
- 原子写（`.tmp` + rename）；损坏文件改名为 `state.json.corrupt-<时间戳>` 后回落默认值。
- 全局 git ignore 由插件在任何角色 enter/create 与 W 内 orch_mode 写动作前幂等补齐 `.agents/` 与 `.dsh-orch/`（优先 `core.excludesfile` 最后非空值、相对路径按目标检出根解析，否则 `$XDG_CONFIG_HOME/git/ignore` 或 `~/.config/git/ignore`；只追加缺失规则、保留原格式、不改 git 配置键、不改仓库 `.gitignore`，同进程单飞；失败则拒绝进入/start 且不写状态，不静默退回本地 ignore）。`.dsh-orch` 下的路径由写后快照无条件豁免；`status`/`cancel`/`read`/`glob`/`grep` 不 ensure。
- `violations` 上限 50 条，超过丢最旧；`start` / `complete` / `cancel` 都保留历史。写域不在状态文件；写任务门禁只读官方公开 `agentTeam` 投影中 `ownerId===调用者 id && status==='in_progress'` 且数字 task id 高于当前检出根 `taskBoundary.watermark`、边界 Team 根一致的本人任务，空/畸形 `write_scopes` 也合格，不要求 `state.active` 或 Team enabled，不按路径拦截。投影不可用/缺失/failure/tasks 非数组、无本人 `in_progress` 任务、任务 id ≤ 水位或边界缺失/Team 根不一致时 executor 的非豁免写工具在 `tools/pre-execute` 被拒（`ORCH_TASK_REQUIRED`）；缺边界/旧任务/Team 根不一致由当前执行者所属 Team 的协调者用自身当前 Team root 调 orch_mode start/cancel 重建边界（旧边界 Team 重建无效；目标被他 Team active 占用先结束占用 Team），已在 linked worktree 内连续直接做先 cancel。`complete`/`release`/owner 变更/删除后下一次调用即拒写，工具体不执行。重启读取当前 state 的任务边界；`start` 另要求投影可用、enabled=true 且无遗留 in_progress。
- 旧版 SQLite/台账/日志数据不被读取或删除；同目录下本版只使用 `workspace/`（指挥舱，`src/host/cabin.ts`）、`logs/`（`preset-tools` 审计）与 `sentinel-bindings.jsonl`/`sentinel-state.json`（哨兵/心跳）。

## 已删除的配置

3.0 不再读取旧 `orch-auto-memory` 行的配置。手写挂载旧入口时见[旧配置与宿主回退](compat.md#旧配置与宿主回退)。

`0.55.x` 的配置面（协调者名单、worker 预设、队列与 SQLite 看门狗、记忆注入、能力包、日报、上下文压力提醒等）全部随重型运行时退役；轻量看门狗改用上面的 `idleWatchdog*` 三个键。旧 YAML 里留着这些键不会阻止加载，zod 会忽略它们；需要旧行为请继续使用 `0.55.x`。
