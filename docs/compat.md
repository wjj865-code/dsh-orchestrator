# 宿主兼容性

> 适用：`@wjj865-code/dsh-orchestrator` 4.x。本文件随包发布。

## 用户升级指引

面向升级与回退的使用者，说明声明的宿主版本范围、旧配置处理与回退宿主前的备份要求。

## 1. 声明基线

`package.json` 的 `engines.dsh` 声明 `>=0.2.2-rc.2 <0.3.0 || >=0.4.0-rc <0.4.0-rc-`。宿主将预发布版本纳入比较：旧范围包含 `0.3.0-rc.*`，不包含 `0.3.0` 正式版；`rc-` 是严格上界，只允许首个预发布标识为 `rc` 的 `0.4.0`，不包含正式版（未核实，仓库内无证据）。范围外安装、激活会被宿主拒绝，受支持版本不需要豁免。

### 旧配置与宿主回退

- 只覆盖旧 `id: orch-auto-memory` 的配置不再生效（旧行已不存在，Loader 会告警并跳过）。若曾在 profile 的 `cordis.patch.yml` 中手写完整挂载行，指向 `@wjj865-code/dsh-orchestrator/auto-memory`，请手动移除该行，或改用独立安装的上游兼容版本及其配置。3.0 不自动改动这些行，也不迁移、删除记忆数据；[上游 #37](https://github.com/AskTheWay/dsh-auto-memory/issues/37) 跟踪 0.4.0-rc.1 适配。
- **升级 DSH 自身**会将 `workspace` 和 `schedule` 存储迁到 v3；旧宿主不能读取改写后的存储。这与更换编排插件版本无关。若可能回退宿主，首次启动新版 DSH **之前**备份 `<DSH_HOME>/storages/` 下的 `workspace.json` 和 `schedule.json`（SQLite 部署备份存储数据库），回退时先退出 DSH 再恢复备份。恢复会丢掉备份后的工作区和定时任务变更，也不能让旧宿主打开已写入 `environment/change` 的会话。详见 DSH 随包升级指南「工作区拥有一个环境，不再记目录」「定时任务和 webhook 规则用 id 指定工作区」。

## 维护者宿主矩阵

面向维护者，列出真机验证范围、新旧宿主契约差异、冒烟命令与宿主能力依赖。

## 2. 验证范围

| 宿主 | 核实方式 | 结论 |
|---|---|---|
| `0.4.0-rc` / `0.4.0-rc.*` | 类型基线为 `0.4.0-rc.1`；真机验证以探针报告为准 | 整个 RC 系列通过版本门禁，不等于逐版真机复验 |
| `0.2.2-rc.2`、`0.2.2-rc.5`、`0.3.0-rc.1` / `rc.2` | 历史版本曾执行不同范围的真机检查，见 [CHANGELOG](../CHANGELOG.md) | 保留原声明，不视为 4.x 逐版复验 |

## 2.1 新旧宿主契约差异

| 宿主面 | `0.2.x` | `0.3.0+` | 插件处理 |
|---|---|---|---|
| 工具名视图 | `ctx.tools.view()` | 移除 | 无 `view` 时改走一次 `restrict({ deny })` |
| `restrict` 语义 | 只收已注册名字；`tools/change` 异步补遮 | 接受未注册名字，一次覆盖；`tools/change` 同步发出 | 同一入口；先置位再 `restrict`，避免重入 |
| worktree 工具 | `create_worktree` | `enter_worktree` / `exit_worktree` | 提示写两代名字；probe 按工具表选择 |
| `subagent/end` 载荷 | 带 `agent` / `session` | 只带 `runId` / `parentSessionId` / `id` | 看门狗以 `id` 销档；`parentSessionId` 只在 `subagent/start` 用来反查父 agent 建档；不写状态、不参与门禁 |
| 宿主自带 worktree 行 | forge bundle 会插入 | 同左 | `disabled: !!js` 用 `ctx.loader.entries()` 在组合期去重 |
| PTC / 工具根注册表 | 旧 `setExecutor` 机制，无 native 根插件 | `setRoot` 按 scope 取最近的 native / PTC 根；`0.4.0-rc.1` 的 native `allow` 也过滤 agent-own 工具 | 受限预设条件挂 native 根以遮住原生 `run_code`，执行者继承宿主根。哨兵的 native `allow: []` 隐藏包括私有 CUA 在内的全部工具；无此能力的旧宿主仍由 `sentinel-surface` 遮继承工具。执行限制见[已知限制](LIMITATIONS.md#后检不是沙箱) |
| 工作区主目录 | `Workspace.path` | 旧版 `Workspace.path`；`0.4.0-rc.1` 用 `Workspace.defaultEnvironmentId` 指向默认环境 | `src/host/context.ts` 用 `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)`，旧宿主回退 `path`；对外工具名及字段不变 |
| 类型声明面 | 0.2.x 的 `tools.view` | typecheck 的 DSH devDependencies 钉 `0.4.0-rc.1` | `src/host/context.ts` 本地补合并 `tools.view`；可选能力仍按运行时形状读取 |

## 3. 冒烟

以下命令需仓库检出，npm 包不含 `scripts/` 与 `test/`：

```bash
pnpm test            # 单元 / 架构 / 发布包测试
pnpm run check:version
pnpm run probe       # 真机 E2E：工具面/导航/主仓拒绝 → 临时全局 ignore → 协调者进入 W → 两 W 生命周期与隔离
```

`probe` 在临时 `DSH_HOME` 与 HOME/GIT_CONFIG_GLOBAL/XDG 中运行，检查真实装载、按工作区 ID 派发和跨 cwd 查分支、工具可见与执行边界，以及 worktree 隔离。以本次报告为准，覆盖范围见[真机 E2E](testing.md#4-真机-e2epnpm-run-probe)；报错先核对宿主版本与安装副本。

## 4. 宿主能力依赖

| 能力 | 用途 | 缺失时 |
|---|---|---|
| `tools`：`register` | `orch_mode`、`workspace_active_branches` 注册与工具 Hook 注册面 | `inject` 硬依赖，插件不激活 |
| `systemPrompt` 与 `systemPrompt.context` | 编排状态卡（宿主每步重算整份 runtime context，首次非空或整份快照变化时追加 runtime-context 消息） | `inject` 硬依赖；方法缺失时 warn，状态卡不注入 |
| `on`（事件）＋`tools/pre-execute`、`tools/execute`、`tools/post-execute`、`subagent/start`、`subagent/end` | executor 写任务门禁（公开 `agentTeam` 投影）、受保护分支写后守卫与证据/违规提交、协调者 worktree 导航守卫与任意角色 enter/create 前全局 ignore ensure、汇报超时看门狗 | `on` 不可用 warn，写任务门禁/写后守卫/导航守卫/ensure 流水线/看门狗不注册，executor 写工具不会被门禁拦截、受保护分支违规不会被发现，`complete` 因无证据拒绝 |
| `sessionController`、`workspaceRegistry` | 助理建会话/投递、指挥舱 | 对应模块 `inject` 硬依赖，不激活 |
| `permissionPresets`、`agents`、`workingDirectory`、`workspaceRegistry` | 完整权限、父会话反查、目录投影、按 id 查询活跃分支 | 运行时 `ctx.get` 可选，缺失按模块 warn/降级；`agents` 是 `assistant_create_coordinator` 验证派发并发的硬前提，无法读取时拒绝新建与唤醒空闲/冷复用，不取消已有任务 |
| `agentPresets.presetForSession`、`subagents.rootOf`、`sessionProjections.getProjections`、`subagents.startActivation`、`sessionQuery.readSession`、`configEditor` | 有效角色判定、写任务门禁/start 读公开 `agentTeam` 投影、哨兵与心跳、旧哨兵配置迁移 | 主插件读取有效角色失败时回退创建头 `session.header.agentPreset`；写任务门禁 `subagents.rootOf`/`sessionProjections.getProjections` 缺失、抛错、投影缺失/`failure`/`tasks` 非数组一律 fail-closed（`ORCH_TASK_REQUIRED`），`start` 拒绝；助理普通复用只读 live 目标的有效预设，缺失或异常回退通用回报而不读创建头（无法通过 `agents` 并发准入时仍不投递）；哨兵、心跳缺各自所需能力时只告警并跳过；`configEditor` 缺失或写入失败时旧配置仍兼容读取、不强制迁移，详见 [LIMITATIONS](LIMITATIONS.md) |
| 官方插件（subagent、agent-team、worktree、skill、fs、shell、web、compaction） | 工具与能力 | 由 `cordis.patch.yml` 随包声明或条件补位（`agent-team` 仅按 id 覆盖宿主行 config）；宿主版本不符时按各自规则禁用，本插件没有第二套实现 |

完整机制、降级路径与事件契约见 [DSH-BUILTINS](DSH-BUILTINS.md)。升级 DSH 后先跑 `pnpm run probe`，失败优先怀疑平台契约漂移。
