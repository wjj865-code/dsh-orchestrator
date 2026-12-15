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
| `0.2.2-rc.5` | 本机 Desktop 真机：插件安装、静态预设加载（当时四个，现为六个）、`orch_mode`、guards、worktree E2E | v1 首个验收版本 |
| `0.3.0-rc.1` | 本机 Desktop 真机：同一套 probe 全绿（安装、当时四个静态预设、工具面、worktree E2E、guards、证据门禁）；现 probe 验证六个静态预设 | 当前基线；见下方契约差异 |
| `0.2.2-rc.3` / `rc.4` | 未单独复测 | 同 minor，按区间内声明，不承诺逐项验证 |

## 2.1 `0.3.0` 与 `0.2.x` 的宿主契约差异

| 宿主面 | `0.2.x` | `0.3.0+` | 插件处理 |
|---|---|---|---|
| 工具名视图 | `ctx.tools.view()` | 移除 | 无 `view` 时改走一次 `restrict({ deny })` |
| `restrict` 语义 | 只收已注册名字；`tools/change` 异步补遮 | 接受未注册名字，一次覆盖；`tools/change` 同步发出 | 同一入口；先置位再 `restrict`，避免重入 |
| worktree 工具 | `create_worktree` | `enter_worktree` / `exit_worktree` | 提示写两代名字；probe 按工具表选择 |
| `subagent/end` 载荷 | 带 `agent` / `session` | 只带 `runId` / `parentSessionId` / `id` | 观察器按 `parentSessionId` 反查父 agent 写 `lastSubagentEndAt`；不参与门禁 |
| 宿主自带 worktree 行 | forge bundle 会插入 | 同左 | `disabled: !!js` 用 `ctx.loader.entries()` 在组合期去重 |
| 类型声明面 | `@deepseek-ai/dsh-*` < 0.3.0 | `0.3.0-rc.1` | typecheck 的 devDependencies 钉 `0.3.0-rc.1`；0.2.x 才有的成员（`tools.view`）在 `src/context.ts` 本地补合并，其余字段靠运行期 duck-typing |

## 3. 冒烟

```bash
pnpm test            # 单元 / 架构 / 发布包测试
pnpm run check:version
pnpm run probe       # 真机 E2E：workspace_active_branches → 直派主分支保护 → plan → 并行 worktree 执行 → 独立验收 → complete
```

`probe` 用隔离的 `DSH_HOME` 加载桌面安装包，创建临时会话与 worktree 并在结束时清理；任一步报错都视为基线不成立，先核对宿主版本与安装副本再改断言。它验证六个静态预设加载且都能看到根工具 `workspace_active_branches`、协调者真机调用它返回含 `main` 的合法 JSON、无编排时直派执行者写 `main` 也被拒、`orch_mode` start 后写 `main` 被拒、执行者进入 worktree 后写入成功、验收者跑 `node --test` 取证后 `complete` 通过、取消后状态干净并单次卸净。

## 4. 宿主能力依赖

| 能力 | 用途 | 缺失时 |
|---|---|---|
| `tools`：`register` / `guard` | `orch_mode` 注册、分支/写域硬拦、验收者命令检查 | `inject` 硬依赖，插件不激活；仅 `guard` 缺失时 warn，护栏缺失 |
| `systemPrompt` 与 `systemPrompt.context` | 编排状态卡（宿主每步重算整份 runtime context，首次非空或整份快照变化时追加 runtime-context 消息） | `inject` 硬依赖；方法缺失时 warn，状态卡不注入 |
| `on`（事件）＋`tools/result`、`subagent/start`、`subagent/end` | 证据观察、汇报超时看门狗 | `on` 不可用 warn，观察器/看门狗不注册，`complete` 因无证据拒绝 |
| `sessionController`、`workspaceRegistry` | 助理建会话/投递、指挥舱 | 对应模块 `inject` 硬依赖，不激活 |
| `permissionPresets`、`agents`、`workingDirectory`、`workspaceRegistry`、`loader` | 完整权限、父会话反查、会话目录投影、按 id 解析工作区、记忆探测 | 运行时 `ctx.get` 可选，缺失只 warn/按模块降级（`workspaceRegistry` 缺失仅在 `workspace_active_branches` 按 id 调用时报可读错误） |
| `dsh-auto-memory`（普通依赖包） | 跨会话记忆工具 | 随包 `dependencies` 安装；宿主已有行时跳过本插件补位行；模块缺失时补位行 disabled、状态卡提示；任一记忆工具与本行激活时已注册的同名全局工具冲突时回滚已注册工具并跳过整个插件安装 |
| 官方插件（subagent、agent-team、worktree、skill、fs、shell、web、compaction） | 工具与能力 | 由 `cordis.patch.yml` 随包声明或条件补位（`agent-team` 仅按 id 覆盖宿主行 config）；宿主版本不符时按各自规则禁用，本插件没有第二套实现 |

完整机制、降级路径与事件契约见 [DSH-BUILTINS](DSH-BUILTINS.md)。升级 DSH 后先跑 `pnpm run probe`，失败优先怀疑平台契约漂移。
