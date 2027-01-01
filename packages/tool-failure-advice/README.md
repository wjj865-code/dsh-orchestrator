# @wjj865-code/dsh-tool-failure-advice

DeepSeek Harness（DSH）0.4 的独立轻量插件：只读观察 `tools/result`，当**子会话**的工具调用被宿主结构化拒绝时，经官方 `Agent.followup` 向**直接父会话**投一条自定义 `notice`。它不阻断或改写工具结果，不自动重试、不升级权限、不写文件或任务状态。

## 适用范围与形态

- 零运行时依赖的纯 ESM 包（`src/index.js`），无构建步骤、无配置键、无工具/服务/提示词/定时器/持久状态；不 import 主包 `src/*`，不依赖 `@wjj865-code/dsh-orchestrator`。
- 默认包名 `@wjj865-code/dsh-tool-failure-advice@0.1.0`、`private: true`：**未发布 npm**，只保证可用 `pnpm pack` 打成 tarball 供隔离 profile 本地验证；正式发布另行决策。
- 不在根 pnpm workspace、根 tsconfig、根 `files` 白名单或根发布流程内；根 `pnpm test` 不覆盖本包，需运行根脚本 `pnpm run test:tool-failure-advice`（CI 有独立一步）。
- 宿主契约依据：DSH `0.4.0-rc.1` 仓库开发依赖类型与 `0.4.0-rc.2` 安装宿主源码只读核对（`tools/result`、`Agent.followup`、`subagent/start|end`、`SubagentRunInfo`、shell 结果 `sandbox.denied`）。**隔离 profile 真机未验**，在真机确认前不得视为已验证。

## 启用与停用

本包 `cordis.patch.yml` 只在 profile 追加一行插件：

```yaml
- id: tool-failure-advice
  name: '@wjj865-code/dsh-tool-failure-advice'
```

本地启用（不要对现有用户 profile 直接试）：

```powershell
pnpm --dir packages/tool-failure-advice pack --pack-destination <输出目录>
# 在隔离的 DSH profile / 临时 DSH_HOME 中：
dsh plugin add <packed-tarball.tgz>
```

停用：在 profile 移除该行或 `dsh plugin remove @wjj865-code/dsh-tool-failure-advice`。卸载时监听器随 Cordis 作用域释放，内存映射与去重表随实例丢弃。

## 何时提醒

只认以下两类宿主信号，不看退出码、不扫文本：

1. `tools/result` 失败结果（`isError: true`）的 `error.info.code` 属于允许清单：
   `FS_SANDBOX_DENIED`、`SANDBOX_DENIED`、`APPROVAL_REJECTED`、`APPROVAL_UNAVAILABLE`、`SANDBOX_ESCALATION_REJECTED`、`SANDBOX_ESCALATION_UNAVAILABLE`。
2. 工具名恰为 `pwsh` 或 `bash` 的成功结果（`isError: false`）：`value.kind === 'foreground'`、无中断标志（`timedOut`/`aborted` 不为 `true`，`stopped` 未定义，`signal` 为空），且 `value.sandbox.denied === true`，记为 `SANDBOX_DENIED`。退出码不参与（0 或非 0 都可能提醒）；`sandbox.runnerFailed` 本身不触发提醒。

触发还要求调用者 `exec.agent.id` 是本实例看到 `subagent/start` 后登记的子会话；根会话、未登记/外部调用者直接忽略。每个子只提醒 `subagent/start` 给出的直接父会话；嵌套子不冒泡到根。

## 何时不提醒（盲区与降级）

- 不在允许清单的码：环境类（`SANDBOX_UNAVAILABLE`、`SANDBOX_PREPARATION_FAILED`、`SANDBOX_ESCALATION_INVALID_ARGUMENT` 等）、取消/中断（`ABORTED`、`APPROVAL_CANCELLED`、`SANDBOX_ESCALATION_CANCELLED`、`APPROVAL_INVALID`）、`TOOL_CONTEXT_UNAVAILABLE`、未知码与普通工具失败。
- 无结构化码的失败、仅 `content`/`error.message`/`stderr`/退出码像权限拒绝（如 `permission denied`、“拒绝访问”）——不猜文本。
- shell 结果非前台、仅 `runnerFailed`、有 `timedOut`/`aborted`/`stopped`/`signal`，或非 `pwsh`/`bash` 工具的成功结果带 `sandbox.denied`。
- 父会话非 live（`agents.get(parentSessionId)` 取不到）、`agents` 服务或 `followup` 缺失、`followup` 抛错：静默跳过，**不回退到根会话/主协调者/用户通道**。
- 插件加载/重载前已开始的外部 provider 子会话、PTC 内部嵌套调用是否都会发射 `tools/result` 未在真机证实；后台任务后续读取失败不在观察范围。
- `ctx.on` 缺失时 `apply` 直接返回不崩溃；畸形载荷与监听器内部异常被吞掉，不外溢到工具链。

## 提醒形状与去重

- 提醒是自定义 `UserMessage` 兼容形状：`role: 'user'`、一个 text block、`source: { kind: 'tool-failure-advice', form: 'notice', summary }`、`id` 为 `randomUUID()`；`summary` 不超过 120 字符。
- 正文只含**清洗控制字符并截断到 64 字符的工具名**与允许清单内的错误码；不含工具参数、stdout/stderr、`error.message`、路径、任务或会话 id。
- 去重键为 `(父会话, 工具, 码)`，窗口固定 10 分钟（内存 `Date.now()`）：窗口内重复只提醒一次且不刷新计时；满 10 分钟再提醒并重新计时。投递失败/父缺失也占用该窗口，不重试；进程重启或插件重载后去重表清空，可再提醒一次。表软上限 500 键，超出先清过期项再按插入顺序淘汰最旧项。
- 已知代价：提醒以 user followup 进入父会话并可能唤醒一个模型回合、消耗额度；无法按配置关闭，只能停用整行。

## 验证

```powershell
# 新包行为测试（node:test，真实 Cordis 作用域 + 最小 agents 替身；零外部运行时依赖）
pnpm run test:tool-failure-advice

# 根回归（包含根 typecheck/构建/文档门禁与根测试）
pnpm test

# 只读打包冒烟：检查 tarball 只含 package.json/src/index.js/cordis.patch.yml/README.md/LICENSE
pnpm --dir packages/tool-failure-advice pack --dry-run
```

隔离 profile 真机验收（尚未执行，完成前保持“机制已核、真机未验”）：

1. 在隔离 DSH profile 安装本地 tarball 并启用该行，确认插件加载不崩。
2. 由子会话执行会被宿主结构化拒绝的命令/写入，确认：子会话工具结果未被改写；父会话收到恰一条 `source.kind='tool-failure-advice'` 的 notice；10 分钟内同父/工具/码重复失败不追加，过期后可再收到。
3. 普通非零退出、命令文本含 `permission denied` 但无结构化拒绝不提醒；停用整行后不再提醒且不崩；父会话收到 notice 后模型是否照做仅作观察。
