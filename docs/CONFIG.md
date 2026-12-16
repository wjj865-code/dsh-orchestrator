# 配置参考

改法：设置页「智能编排」只编辑看门狗三项；`protectDefaultBranch` 与其它键仍编辑当前 profile 的 `cordis.patch.yml` 里 `id: orchestrator` 那一行。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `protectDefaultBranch` | `true` | 四个受管子代理的调用若让目标检出根停留在/切到 `main` / `master`，或本地 `main` / `master` tip 变化，执行后判失败（`ORCH_WRITE_VIOLATION`，改动不回滚）；不要求编排已开启，仅显式设为 `false` 才放行。状态里的 `requireWorktreeOnParallel` 是废弃持久化兼容位：`start`/`cancel` 不再更新、`orch_mode status` 不再返回、不驱动保护 |
| `idleWatchdog` | `true` | 编排子代理从激活起超过汇报超时仍未结束时，向父会话投递一条提醒；只提醒，不取消、不改任务状态 |
| `idleWatchdogMinutes` | `15` | 自子代理激活起算的汇报超时（分钟）。别设得比典型子任务时长短，否则正常任务也会被提醒 |
| `idleWatchdogIntervalMinutes` | `5` | 巡检间隔（分钟） |

字段规格有两个消费面：`src/index.ts` 的 `Config`（schemastery）供宿主设置页读取并声明 volatile 热更新，`kernelConfigSchema`（zod）在运行时兜底校验；两者默认值都从 `DEFAULT_WATCHDOG_*` 派生。给未知键不会报错，zod 会忽略；值的类型不对时回落默认值并写一条 `warn`。

## 保存与生效

| 要点 | 说明 |
|---|---|
| 保存位置 | 设置页经宿主 config editor 写入当前 profile 的 `cordis.patch.yml` 用户层，不是插件目录 |
| 生效方式 | 4 个字段都声明为 volatile：设置页保存后 loader 直接更新运行中的配置引用，即时生效，无需重载。手改 YAML 或修改插件行其它字段时，仍按宿主提示重载/重启 |
| 作用范围 | 只影响本插件的执行后写域后检与看门狗；不改变官方预设的工具面或宿主沙箱 |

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
| `<当前检出根>/.dsh-orch/state.json` | `active` / `phase` / `writeScopes` / `evidence` / `violations` / `lastWriteAt` / `updatedAt`；旧文件里的 `requireWorktreeOnParallel` 与 `lastSubagentEndAt` 仅为读取兼容保留，不再更新/返回/参与判定 |
| `<当前检出根>/.dsh-orch/evidence.jsonl` | `verify` 与 `stale` 审计事件 |
| `<当前检出根>/.dsh-orch/violations.jsonl` | 违规审计追加记录：`{ time, agent, reason, paths }` |

- 状态根是当前检出根：主仓与每个 linked worktree 各一份，互不覆盖；协调者进入 W 后其子代理继承同一 W 共享该 W 的状态。`orch_mode` 写动作（start/phase/scope/complete）只允许在 linked worktree 根执行；`status` 任意目录只读可用，`cancel` 任意目录可用作旧主仓 active 清理出口。
- 原子写（`.tmp` + rename）；损坏文件改名为 `state.json.corrupt-<时间戳>` 后回落默认值。
- 全局 git ignore 由插件在任何角色 enter/create 与 W 内 orch_mode 写动作前幂等补齐 `.agents/` 与 `.dsh-orch/`（优先 `core.excludesfile` 最后非空值、相对路径按目标检出根解析，否则 `$XDG_CONFIG_HOME/git/ignore` 或 `~/.config/git/ignore`；只追加缺失规则、保留原格式、不改 git 配置键、不改仓库 `.gitignore`，同进程单飞；失败则拒绝进入/start 且不写状态，不静默退回本地 ignore）。`.dsh-orch` 下的路径由后检无条件豁免；`status`/`cancel`/`read`/`glob`/`grep` 不 ensure。
- `violations` 上限 50 条，超过丢最旧；`start` / `complete` / `cancel` 都保留历史。`writeScopes[].paths` 为空数组表示只读；非空项相对目标检出根或为绝对路径。`start` 与 `complete` 都会清空写域，`active=false` 时受管子代理一律只读。
- 旧版 SQLite/台账/日志数据不被读取或删除；同目录下本版只使用 `workspace/`（指挥舱，`src/cabin.ts`）与 `logs/`（`preset-tools` 审计）。

## 已删除的配置

`0.55.x` 的配置面（协调者名单、worker 预设、队列与 SQLite 看门狗、记忆注入、能力包、日报、上下文压力提醒等）全部随重型运行时退役；轻量看门狗改用上面的 `idleWatchdog*` 三个键。旧 YAML 里留着这些键不会阻止加载，zod 会忽略它们；需要旧行为请继续使用 `0.55.x`。
