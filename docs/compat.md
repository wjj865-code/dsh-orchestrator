# 宿主兼容性

> 适用：`@wjj865-code/dsh-orchestrator` 1.x。本文件随包发布。

## 1. 声明基线

| 项 | 值 | 真源 |
|---|---|---|
| 兼容区间 | `>=0.2.2-rc.2 <0.3.0` | `package.json` 的 `engines.dsh` |
| 人类可读 | `0.2.2-rc.2` – `0.3.0-rc.*` | 真机验证于 `0.2.2-rc.5` 与 `0.3.0-rc.1` |
| 上界写法 | `<0.3.0` | 与 `dsh-auto-memory` 的 peer 声明一致；`0.3.0` 正式版及之后拒绝 |

区间外**不是只 warn**：宿主按 `engines.dsh` 做硬闸门，安装时拒绝、启动时禁用该 profile 行。想越界只能给 profile 的 `compatibility.json` 精确豁免（`dsh plugin allow-version … --accept-risk`），风险自担。

预发布版本参与比较，所以区间内包含 `0.2.2-rc.2` 起与 `0.3.0-rc.*`；`0.2.2-rc.1`、`0.2.1`、`0.3.0` 及之后一律拒绝。

## 2. 已核实版本

| 宿主 | 核实方式 | 结论 |
|---|---|---|
| `0.2.2-rc.2` | 历史 Web 全链路（0.55.x 重型运行时） | 声明下限；v1 未在本版复测全链路 |
| `0.2.2-rc.5` | 历史 v1 本机真机：插件安装、静态预设加载、`orch_mode`、前置 guard、worktree E2E | v1 首个验收版本；本轮执行后写域后检未在 0.2.x 复测 |
| `0.3.0-rc.1` | 类型声明基线；历史 probe 全绿（当时的前置 guard 实现） | 声明面基线，见下方契约差异 |
| `0.3.0-rc.2` | 本机 Desktop 真机（2026-12-17）：当前 probe 覆盖七预设（含 `orch-sentinel` 空工具表、无 `run_code`、不在协调者/助理白名单）、只读三角色静态无写文件工具 + 平台 Shell、窄 deny 与协调者独挂 worktree 导航、六受限预设 native 根屏蔽 PTC `run_code` + 内置 `ptc` 正控制、可选 `--ptc-root` overlay 的 executor `run_code` 读写绑定、主仓 start 拒绝、临时 HOME 全局 ignore ensure、两协调者 worktree 状态隔离、写任务门禁（无任务拒绝、有 `in_progress` + 非空 write_scopes 任务放行、声明外路径 advisory 放行）、证据 stale 与 complete；真实桌面会话 request/header 复核五受限预设与 executor 均无原生 `run_code`，五个受限助手预设均可见 dsh-cua 的 `cua_run_code` 且被大量调用（agent-own scope include 注册，不是继承工具；工具面仍可见，直接调用由 `ORCH_PROGRAM_TOOL_DENIED` 执行层守卫拒绝）；哨兵/心跳运行时核心为行为单测，独立插件入口/volatile 热更新/旧配置兼容与模拟宿主 `configEditor` 迁移见 `test/kernel/sentinel-plugin.test.ts`（真实 Cordis Loader）；真实桌面 configEditor 落盘、真实模型审视与 web-test 验证方法见 [testing](testing.md) | 当前真机基线 |
| `0.2.2-rc.3` / `rc.4` | 未单独复测 | 同 minor，按区间内声明，不承诺逐项验证 |

## 2.1 `0.3.0` 与 `0.2.x` 的宿主契约差异

| 宿主面 | `0.2.x` | `0.3.0+` | 插件处理 |
|---|---|---|---|
| 工具名视图 | `ctx.tools.view()` | 移除 | 无 `view` 时改走一次 `restrict({ deny })` |
| `restrict` 语义 | 只收已注册名字；`tools/change` 异步补遮 | 接受未注册名字，一次覆盖；`tools/change` 同步发出 | 同一入口；先置位再 `restrict`，避免重入 |
| worktree 工具 | `create_worktree` | `enter_worktree` / `exit_worktree` | 提示写两代名字；probe 按工具表选择 |
| `subagent/end` 载荷 | 带 `agent` / `session` | 只带 `runId` / `parentSessionId` / `id` | 看门狗以 `id` 销档；`parentSessionId` 只在 `subagent/start` 用来反查父 agent 建档；不写状态、不参与门禁 |
| 宿主自带 worktree 行 | forge bundle 会插入 | 同左 | `disabled: !!js` 用 `ctx.loader.entries()` 在组合期去重 |
| PTC / 工具根注册表 | 旧 `tool-executor-native/ptc` `setExecutor` 机制；无 `@deepseek-ai/dsh-tool-registry-native` | `@deepseek-ai/dsh-tool-registry-native`（0.3.0-alpha.1 起）与 `@deepseek-ai/dsh-tool-registry-ptc`；`setRoot` 按调用 scope 登记、就近取根；unscoped native 默认、unscoped PTC 默认 disabled；`restrict` 不能命名 `run_code`，也只过滤继承工具，遮不住 agent-own 注册的 `cua_run_code` | assistant/coordinator/explorer/planner/verifier/sentinel 六受限预设各条件挂 native 根：条件改为探测 Loader 可观测的宿主 native 行（顶层 `@deepseek-ai/dsh-tool-registry-native`），避免依赖条件处模块解析；有该行时以自身 scope 的最近 native 根隐藏原生 `run_code`（默认 native 与隔离 PTC overlay 实测），缺该行时条件 disabled 保留 0.2.x 兼容、不宣称在该层硬禁。executor 不挂该行、继承宿主根：默认 native 直接写/Shell，真实桌面 request/header 五受限与 executor 均无原生 `run_code`；外层 unscoped PTC overlay 时 executor 继承原生 `run_code` 并保留执行能力。Desktop 的 dsh-cua 私有 PTC runtime 经 agent-own scope include 注册 `cua_run_code`，不是继承工具，五个受限助手预设仍可见其 schema 且实际大量调用；`tools/execute` 最前层程序工具守卫对六个受限预设直接拒绝 `run_code` 与 `cua_run_code`（`ORCH_PROGRAM_TOOL_DENIED`），executor/非编排预设放行，是额外执行层防线而非隐藏工具。sentinel 另挂专用空工具面 `restrict({ allow: [] })` 且同样受程序工具守卫约束 |
| 类型声明面 | `@deepseek-ai/dsh-*` < 0.3.0 | `0.3.0-rc.1` | typecheck 的 devDependencies 钉 `0.3.0-rc.1`；0.2.x 才有的成员（`tools.view`）在 `src/context.ts` 本地补合并，其余字段靠运行期 duck-typing |

## 3. 冒烟

```bash
pnpm test            # 单元 / 架构 / 发布包测试
pnpm run check:version
pnpm run probe       # 真机 E2E：工具面/导航/主仓拒绝 → 临时全局 ignore → 协调者进入 W → 两 W 生命周期与隔离
```

`probe` 用隔离的 `DSH_HOME` 与临时 HOME/GIT_CONFIG_GLOBAL/XDG 加载桌面安装包，创建临时会话与 worktree 并在结束时清理；任一步报错都视为基线不成立，先核对宿主版本与安装副本再改断言。它验证七个静态预设加载、`orch-sentinel` 工具表为空且不在协调者/助理白名单、独立哨兵行 `orch-sentinel-runtime` 激活且宿主表单为 `orchestrator` 5 键 / 新行 14 键、根工具 `workspace_active_branches` 仅六个非哨兵预设可见且协调者真机调用返回含 `main` 的合法 JSON、只读三角色静态无 write/edit/apply_patch 但保留 read/glob/grep/Shell、executor 写文件工具与 worktree 工具齐全、协调者也挂 worktree 工具（其余角色不挂）、主仓 `orch_mode start` 被拒且零副作用、首次 enter 前临时全局 ignore 生效、协调者二次 enter 被导航守卫拒绝、两协调者各自 worktree 的 state/evidence 与官方 Team 任务写域隔离（确定性 fixture 经宿主 `tools.execute`，不声称完整多会话模型调度已实跑）、直派 executor 可自行 enter/exit worktree、写任务优先 `tools/pre-execute` 拒绝/放行（`ORCH_TASK_REQUIRED`）与官方 advisory 声明外路径仍执行、release/complete 后立即拒写且不回滚、证据 stale 与 complete 拒绝/复验通过/退出、受保护分支后检。

## 4. 宿主能力依赖

| 能力 | 用途 | 缺失时 |
|---|---|---|
| `tools`：`register` | `orch_mode`、`workspace_active_branches` 注册与工具 Hook 注册面 | `inject` 硬依赖，插件不激活 |
| `systemPrompt` 与 `systemPrompt.context` | 编排状态卡（宿主每步重算整份 runtime context，首次非空或整份快照变化时追加 runtime-context 消息） | `inject` 硬依赖；方法缺失时 warn，状态卡不注入 |
| `on`（事件）＋`tools/pre-execute`、`tools/execute`、`tools/post-execute`、`subagent/start`、`subagent/end` | 写任务门禁（有写能力预设必须有合格官方团队任务）、受保护分支/证据后检、程序工具守卫、协调者 worktree 导航守卫与任意角色 enter/create 前全局 ignore ensure、汇报超时看门狗 | `on` 不可用 warn，门禁/后检/导航守卫/ensure/看门狗都不注册，受管工具调用不会被拦截，`complete` 因无证据拒绝 |
| `subagents.rootOf`、`sessionProjections.getProjections`、`agentPresets.presetForSession` | 写任务门禁与 `orch_mode start` 读官方 `agentTeam` 投影；识别调用者当前 preset | 经 `ctx.get` 可选读取；投影服务/root 缺失、key 缺失、`failure` 或抛错时写工具 fail-closed 拒绝（`ORCH_TASK_REQUIRED`），preset 回退 header，只读工具不受影响 |
| `sessionController`、`workspaceRegistry` | 助理建会话/投递、指挥舱 | 对应模块 `inject` 硬依赖，不激活 |
| `permissionPresets`、`agents`、`workingDirectory`、`workspaceRegistry`、`loader` | 完整权限、父会话反查、目录投影、工作区解析、记忆探测 | 运行时 `ctx.get` 可选：`permissionPresets`/`workingDirectory`/`workspaceRegistry`/`loader` 缺失按模块 warn/降级；`agents` 对哨兵/心跳/看门狗缺失仍只 warn/降级，对 `assistant_create_coordinator` 的派发并发则是硬前提——运行时只读 `agents.list()`/`get()` 与 `Agent.status`、`session.header.origin`，服务或方法缺失、调用抛错、返回畸形一律 fail-closed 拒绝新建与唤醒空闲/冷复用，不退回无限制或账本计数，也不取消已有任务；现有其他路径的降级不变 |
| `subagents.startActivation`、`sessionQuery.readSession`、`agentPresets.presetForSession`、`configEditor` | 哨兵直启零工具子代理、读取原始会话日志、心跳与哨兵校验精确 live/当前 preset；旧配置迁移 | 运行时 `ctx.get` 可选；哨兵缺任一项 warn 一次并降级跳过，不调用模型；心跳只需后两项与 `agents.get`，缺失同样 warn 一次并跳过；`configEditor` 缺失或 `editRow` 失败只 warn、兼容回落继续生效不写盘；不抛错、不冷恢复、不写任务状态。当前硬验证基线为 0.3.0-rc.2，0.2.x 不做保证 |
| `dsh-auto-memory`（普通依赖包） | 跨会话记忆工具与上游侧栏记忆入口 | 随包 `dependencies` 安装；`orch-auto-memory` 补位行直接加载上游整包，上游 `apply` 与上游 web client 同源；已有上游行或旧包装行时让位；模块缺失时补位行 disabled、状态卡提示；默认路径不提供 #36 整插件回滚（同名工具冲突按上游原生行为处理），原回滚只保留在显式引用的 `./auto-memory` 薄包装 |
| 官方插件（subagent、agent-team、worktree、skill、fs、shell、web、compaction） | 工具与能力 | 由 `cordis.patch.yml` 随包声明或条件补位（`agent-team` 仅按 id 覆盖宿主行 config）；宿主版本不符时按各自规则禁用，本插件没有第二套实现 |

完整机制、降级路径与事件契约见 [DSH-BUILTINS](DSH-BUILTINS.md)。升级 DSH 后先跑 `pnpm run probe`，失败优先怀疑平台契约漂移。
