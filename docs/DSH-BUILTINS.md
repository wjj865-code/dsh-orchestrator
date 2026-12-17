# DSH 内置机制与 Hook 速查

面向本仓库开发者的速查：协调插件依赖的官方机制——预设（preset）、工具、subagent、会话（session）、worktree、事件/Hook、依赖与加载——都按「结论 + 最小签名 + 源码位置 + 坑」整理，免得每次重读官方源码。协调插件自身的端到端流程见 [ARCHITECTURE](ARCHITECTURE.md)，该不该写代码的判断标准见 [开发标准](DEVELOPMENT-STANDARDS.md)。

**版本与取证**：运行中的 Desktop DSH 为 `0.3.0-rc.2`；仓库 `devDependencies` 类型钉 `0.3.0-rc.1`；`0.2.x` 差异单独标注。官方源码在 `DSH_INSTALL_DIR/node_modules/@deepseek-ai/<包>/src`（Desktop 在 `resources/app.asar/dsh/...` 内，用 read 工具读，原生 shell 不能直接列目录）。运行中契约以 `cordis_inspect` 为准：`Event.listEvents`（传 `event` 展开类型）、`Service.listService`（传 `service`）、`Tool.listTools`、`Config.listConfigs`。版本核对：devDeps 里存在的 `dsh-agent`、`dsh-api-session-controller`、`dsh-experimental-worktree`、`dsh-permission-presets`、`dsh-session`、`dsh-subagent`、`dsh-system-prompt`、`dsh-tools`、`dsh-working-directory`、`dsh-workspace` 在 `rc.1` 与运行中的 `rc.2` 源码仅两处非语义差异（一处注释链接、一个客户端文件）；其余包（`dsh-tool-subagent`、`dsh-agent-preset-registry`、`dsh-tool-session-control` 等）不在仓库 devDeps，行号仅对应 `rc.2`；`dsh-experimental-tool-worktree` 的 `rc.1` 与 `0.2.2-rc.5` 工具参数经 npm 发布包核对。

## 核心流程

```mermaid
sequenceDiagram
  participant A as orch-assistant 会话
  participant SC as ctx.sessionController
  participant P as agentPresets
  participant C as orch-coordinator 会话
  participant S as ctx.subagents（spawn）
  participant E as 执行者子代理会话
  participant W as ctx.worktrees
  A->>SC: create({ workspaceId, agentPreset })
  SC->>P: 按 preset 挂载 persona + 工具 + Hook（独立 scope）
  SC-->>A: { sessionId }
  A->>SC: prompt({ requestId, sessionId, mode: 'queue', content }, signal)
  SC->>C: 首条任务入箱（最前进入 worktree 块、尾部汇报要求）
  C->>W: enter_worktree({ name, from }) 进入唯一 W（先 ensure 全局 ignore）
  C->>C: orch_mode start（Team 可用且无遗留 in_progress）；team_task_create(write_scopes) → reassign 给具名执行者
  C->>S: subagent({ description, name?, prompt, agent_preset? })
  S->>P: 子代理按选中 preset 或父 preset 组装
  S-->>C: { kind: 'activation', name }（结果完成后自动回投）
  Note over E: orch-coordinator 与 orch-executor 都挂 tool-worktree；默认协调者先进入，子代理继承 W 常规无需再 enter/exit
  C->>W: exit_worktree（complete/cancel 后）
  C->>A: session_send_message({ session_id: A, message })
```

- **会话创建时选 preset**：preset 决定 agent 的 persona、工具面与 Hook 作用域；一个 preset revision 只挂载一次、由同 preset 的 agent 共享，修改定义只影响之后新建的 agent。
- **子代理 = 新 session + 选定 preset**：独立上下文、独立 session 日志，结果由 runtime 自动回投父代理；`send_message` 是续派/协调，不是取结果。
- **worktree 改的是 workingDirectory**：`enter_worktree` 经 `workingDirectory.set` 追加会话的 `workspace-root/change` 事件并注入 `working-directory` 通知（投影随之更新），不改 `session.header.cwd`；父进入 worktree 后新 spawn 的子代理继承父**当前** workingDirectory。因此 worktree-first 默认由协调者先进入一次，同一任务图的子代理继承同一 W 常规无需再 enter/exit；executor 仍保留 worktree 工具以支持助理直派时自行进入/切换（不被导航守卫硬禁）。状态卡/写后快照/状态文件都按 `workingDirectory` 投影定位当前检出根。
- **Hook 分强弱**：`tools.restrict` 只隐藏工具；`tools.guard` 只能拒绝且同步；`tools/pre-execute` 等 waterfall 可 allow/deny/ask/cancel 或等待，只有 `tools/post-execute`（结果）与 `agent/pre-step`（步进消息）能改写对应数据，且不拥有决定时必须 `return next()`；`tools/result`、`subagent/*`、`worktree/cleanup` 只观察。

## 预设（Agent Preset）与工具作用域

`@deepseek-ai/dsh-agent-preset` 声明在 bundle patch 里，一行一个 preset：

| 字段 | 必填 | 说明 |
|---|---|---|
| `config.id` | 是 | 会话记录与 `agent_preset` 使用的稳定 id（文档约定小写字母、数字、连字符；代码只校验非空与唯一） |
| `config.plugins` | 是 | 该 preset 的 Cordis 子插件列表（persona、工具、Hook、技能、压缩） |
| `config.name` / `description` / `order` | 否 | 选择器显示名、描述、排序 |

- Loader 行 `id`（惯例 `preset-<id>`）用于 profile patch 覆盖，与 `config.id` 不是一回事；本仓库是 `orch-assistant-preset` / `orch-assistant` 这类成对命名。
- preset 的 `plugins` 挂载成一个独立 scope：里面的 `tool-*` 注册只对该 preset 的 agent 可见，Hook 也只作用于它们；预设 revision 急切加载、被同 preset 的 agent 共享（`agent-preset-registry/src/mount.ts:204`）。preset 内某行挂载失败只会把该 preset 记入 roster 的 `broken` 诊断，不会让声明行整体失败。已运行的 agent 保持原 composition；无进行中 turn 且尚未以已记录的 preset 开跑（`agentPresetSelectable !== 'started'`）的会话可切换 preset 并写 `agent-preset/selected`（从未记录 preset 的会话跑过 turn 仍可补记；`agent-preset-registry/src/session.ts`）。
- 坑：`session.header.agentPreset` 只是**创建时**的值；空白会话被复用并切换 preset 时写的是 `agent-preset/selected` 事件，header 不变。当前 preset 以 `agentPreset` 投影或 `ctx.agentPresets.presetForSession(session)` 为准；不要用 header 做角色判定（本插件 `src/guards.ts` 的 `presetOf` 与看门狗目前仍读 header，属已知偏差）。
- 会话/子代理怎样选中 preset：`sessionController.create({ agentPreset })`；`subagent({ agent_preset })` 或 tool-subagent 的 `config.agentPreset` 默认；未选且未配默认时子代理继承父 agent 当时的 preset。
- **工具可见性三层**：
  1. 挂载面：preset 里没挂的插件就不会有对应工具（协调者没挂 read/write/Shell，挂 `tool-worktree`；executor 也挂 `tool-worktree` 且 `tool-fs` 全开；只读三角色 `tool-fs` 仅 `read: true`）。
  2. 继承与按 Agent 下发：根作用域注册的全局工具对所有 preset 可见（如 `orch_mode`、`workspace_active_branches`、`memory_*`；助理预设未 deny `memory_*` 与 `plugin_manager`，实际可见面包含既有记忆读写删与探针根夹具，见 TOOLS；终端类与插件管理类是否在根注册取决于宿主版本与组合——当前 Desktop DSH 0.3.0-rc.2 的 Web 组合在根禁用 `tool-plugin-manager`，终端工具只由默认未加载的可选 bundle `dsh-experimental-terminal-bundle` 声明，不能从安装目录存在源码推定当前根注册）；`team_task_*` 不是根作用域常驻工具，而是 `dsh-tool-agent-team` 用 `AgentToolRegistry` 按 Agent 下发——根会话 Team 模式开启时（本仓库 `agent-team` 行 `defaultEnabled: true`）根及其后代子代理都可见，preset 的 `deny` 仍可遮掉（助理行就显式 deny 了 `team_task_*`）。`ask_user_question`、`present`、`schedule_*` 由各自 preset 的行挂载，只出现在挂了它的预设里。
  3. 遮挡：`ctx.tools.restrict({ deny })` 在当前 preset scope 过滤该 preset 下 Agent 可见的**继承工具**——包括同一 preset 其它行注册的工具（Agent 的 scope 是 preset scope 的子 scope，preset 层 registrations 在 Agent 视图里算 inherited；`dsh-tools/src/index.ts:305-321`），但不影响由 agent-own scope include 直接注册的私有工具（如 dsh-cua 私有 PTC runtime 的 `cua_run_code`，五个受限助手预设仍可见它，预设 deny/restrict 遮不住）。`deny` 可点名尚未注册的工具（0.3.0 起一次 `restrict` 覆盖后续注册；0.2.x 需先读 `tools.view().restrictableNames` 再随 `tools/change` 增量补）；`allow` 只能列已继承的名字（不能列 preset 自己挂的工具名），且会隐藏未列出的工具；`allow: []` 合法，隐藏全部继承工具且不注册自有工具（`orch-sentinel` 的 `src/sentinel-surface.ts` 就用它，无需抄全平台工具名；不点名保留入口 `run_code` 所以 `restrict` 接受）。本仓库 `preset-tools.ts` 的静态预设只用 `deny` 遮挡（名单短、0.2.x 也能增量补）；实现里另保留 `allow`（兼容旧 profile 与探针）和 `keep`（仅声明与审计，当前没有预设配置它），名单收敛在 `cordis.patch.yml` 的两个 YAML 锚点：`&readOnlyDeny` 只给协调者（原完整遮罩，顺带遮掉同预设 `subagent-control` 的 `wait_agent`）；`&managedRootDeny` 给四个受管子代理共用，只遮根作用域外部工具（`exec_command`、`write_stdin`、`terminal_*`、`user_terminal_*`、`cua_run_code`、`wait_agent`、`working_directory`、`plugin_manager`），不遮自己挂的 `read`/Shell/`tool-worktree` 工具，也不含任何写文件工具名；名单里的 `cua_run_code` 只能遮根作用域继承的同名根工具，遮不住 dsh-cua 经 agent-own scope include 注册的私有工具。只读三角色写文件工具在挂载层关闭，executor 保留完整写文件和 worktree 能力。
- PTC / native 根：`ctx.tools.setRoot()` 按调用 scope 登记工具根，`selectBaseRoot` 选最近根；`@deepseek-ai/dsh-tool-registry-native` 的 `apply` 只在挂载 scope 安装 `NativeToolRegistry`，`@deepseek-ai/dsh-tool-registry-ptc` 是只直接暴露 `run_code` 的 PTC 根（native 根注册表从 0.3.0-alpha.1 起才有；0.2.x 走旧 executor 机制）。本插件五个受限助手预设（assistant/coordinator/explorer/planner/verifier）及零工具哨兵各条件挂 native 根，启用条件改为探测 Loader 可观测的宿主 native 行（顶层宿主行 `@deepseek-ai/dsh-tool-registry-native`），避免依赖条件处模块解析；缺该宿主行时条件禁用、保留 0.2.x 降级。启用后，自身 scope 的最近 native 根隐藏原生 PTC `run_code`（默认 native 实测五受限预设与 executor 的 request/header 均无它）。executor 有意继承宿主根保持脚本执行能力；`run_code` 是平台保留的 PTC 程序入口，`restrict` 不能命名或 deny 它。Desktop 实测另有 dsh-cua 私有 PTC runtime 经 agent-own scope include 注册的 `cua_run_code`：它不是继承工具，`preset-tools` deny/restrict 遮不住，五个受限助手预设仍看得到其 schema 且实际大量调用；本插件在 `tools/execute` 最前层对六个受限预设直接拒绝 `run_code` 与 `cua_run_code`（`ORCH_PROGRAM_TOOL_DENIED`，受限预设不得调用程序执行工具；失败且不执行、无副作用），executor/非编排预设放行，这是 native 根之外的额外执行层防线，不改变可见工具面。只读三角色的平台 Shell 仍保留，被隐藏的只是原生 PTC 入口。
- 角色差异用 preset 的 `plugins` 行表达（挂哪些工具、config、persona、compaction、技能目录），不要给工具写「仅某角色可调」的分支；某角色不该有某工具，优先不挂那一行，或在 preset scope 里 `deny` 点名。
- 新增角色 preset：在 `dsh-orchestrator-bundle` 下加 `@deepseek-ai/dsh-agent-preset` 行 → 挂 persona、所需工具、按角色复用对应 deny 锚点（协调者 `&readOnlyDeny`；四个受管子代理 `&managedRootDeny`）、需要时挂 `compaction` 组 → 同步 `allowedAgentPresets`（协调者行）与助理的 preset 白名单 → 要显示状态卡/护栏就改 `src/prompt.ts`、`src/guards.ts` → 更新 `docs/TOOLS.md` 与契约/度量基线 → `pnpm run probe` 真机确认工具表。内部零工具哨兵是例外：不挂 `preset-tools`/工具插件，不进 `allowedAgentPresets`、助理白名单或 `MANAGED_PRESETS`，只由运行时 `startActivation` 调用。

## 工具与 Hook

注册：`ctx.tools.register(defineTool({ name, description, parameters, output, execute, guidance?, ... }))`（`dsh-tools/README.md`）。注册落在调用者所在 scope：根 ctx 注册为全局工具，preset ctx 注册只对该 preset 可见。`parameters` 用统一 schema DSL，`execute(args, exec)` 返回声明的 JSON value；普通抛错会变成模型的 `Error: <message>`。本仓库现有工具用低层 `ToolDefinition`（JSON Schema + `output.render`）并自行 zod 校验，两种都可行。`exec.agent` 是调用者（可能为 undefined，需要时显式检查），`exec.signal` 取消信号，`exec.arguments` 原始参数。

同一 scope 重复注册同名工具会抛错（不覆盖）；根层与 preset 同名是近层 shadow 远层，合法（`dsh-tools/src/index.ts:60-64,168-174`）。

执行流水线（`dsh-tools/README.md`、运行中事件契约）：

`tools/pre-execute`（waterfall，可返回 `allow`/`deny`/`ask`/`cancel`，可异步；**不能改 `exec.arguments`**）→（`ask` 时经审批）→ `ctx.tools.guard(fn)`（同步、单调，返回原因字符串或 `{ reason, info? }` 即拒绝，后序无法翻案；抛错会变成该调用失败，应自行 try/catch 收敛）→ `tools/execute`（around dispatch，只能替换 signal）→ 工具本体 → `tools/post-execute`（可替换 content/value、block、附加上下文）→ `finalizeContent` → `tools/result`（emit；冻结的最终结果，只读观察）。`tools/execute` wrapper 可**不调用 `next()`** 直接返回自造结果短路：成功 `{isError:false,value}` 仍按该工具 output schema 校验并重新 render（不合约定会报错），失败 `{isError:true,error:{message,info?},content}` 保留错误结构；`pre-execute`/`guard` 的拒绝或 post-execute 改写都在工具本体之后，不能替代在宿主本地提问前截获。

| 想做什么 | 用哪个 | 说明 |
|---|---|---|
| 按角色隐藏工具 | 预设挂载面 + `ctx.tools.restrict({ deny })` | 预设 scope 内调用，过滤该 preset 下 Agent 的全部可见工具（含同预设其它行注册的）；返回 disposer；不要用 allow 抄全平台工具名 |
| 同步、单调的前置拒绝 | `ctx.tools.guard(fn)` | 只拿 `exec`（name/arguments/agent/signal）；不能 await、不能调服务；本插件不用它，改用异步 waterfall `tools/pre-execute` 以便即时读官方投影 |
| 需异步或询问用户的放行策略 | `tools/pre-execute` | 不拥有决定时 `return next()`；不适合做本插件的同步硬拦 |
| 只观察最终结果 | `tools/result` | emit 只读，不能阻断；本插件已不订阅（证据/失效在 `tools/execute` 后自行提交） |
| 需要改写/补充工具结果 | `tools/post-execute` | 会改变模型看到的结果；本插件把受保护分支违规/后检不可用 `block` 成 `isError`（`src/guards.ts`） |
| 写前拒绝工具且可异步读宿主投影 | `tools/pre-execute` | waterfall `(exec,next)→PreToolDecision`；在 guards、审批与 `tools/execute` 之前执行；本插件用它做写任务门禁：仅 `WRITABLE_PRESETS`（当前仅 `orch-executor`）的非放行工具在无合格官方 Team 任务时返回 `{kind:'deny',reason,info}`（`ORCH_TASK_REQUIRED`），工具体不执行；只读工具、`team_task_*`、`orch_mode`、worktree、协作等非写控制工具与其它预设 `next()` |
| 围绕调用做前后处理 | `tools/execute` | around dispatch；本插件按检出根串行、取前后 Git 快照并提交证据/违规（`src/guards.ts`），提问转发在写域守卫之前安装并对 `ask_user_question` 按名短路（`src/question-forward.ts`） |
| 每回合不丢的约束 | `ctx.systemPrompt.context({ name, order, text })` | 每步组装时重算整份 runtime context；宿主只在首次非空或整份快照相对上次保留值变化时追加一条 runtime-context 用户消息，整份内容不变不重复发送；本插件状态卡 `order: 134`；不要用 `system-prompt/assemble` 改文本/工具 |
| 工具常驻说明 | `defineTool({ guidance })` | 工具被遮时 guidance 一起消失；不鼓励新增 guidance |
| 全局工具注册变化 | `tools/change`（emit） | 0.2.x `preset-tools` 增量补 deny 用；0.3.0 起基本不需要 |

本插件实际组合：`tools/pre-execute` 对写任务门禁在被拒时直接返回 `deny`（不执行工具体、不写状态）；`tools/execute` 最前层做程序工具守卫，之后包住受管 `next()`，before 快照失败直接返回失败结果；after 快照后提交证据与受保护分支违规，并把要 block 的反馈记在 `WeakMap<ToolExecution, Receipt>`；`tools/post-execute` 取回执返回 `{ kind: 'block', feedback, info }`。`ctx.tools.guard` 未使用。

取工作目录用 `ctx.get('workingDirectory').get(session)`（投影），不要用 `session.header.cwd`：后者是会话创建时的原始项目，`enter_worktree` 不会改它（见下）。

## Subagent：派生、preset、继承、结果与事件

配置（`@deepseek-ai/dsh-tool-subagent`，本仓库协调者行）：`provider: spawn`（`dsh-subagent-spawn-in-process` 注册，同进程、独立上下文、可续派 `continuable: true`）、`toolName: subagent`、`modelSelection: true`、`modelDiscovery: true`、`agentPreset: orch-explorer`（模型不传 `agent_preset` 时的默认）、`allowedAgentPresets: [orch-explorer, orch-planner, orch-executor, orch-verifier]`（决定 `agent_preset` 的 enum 白名单，必须包含默认值）。

模型参数（`dsh-tool-subagent/src/index.ts:235-274`）：

| 参数 | 必填 | 规则 |
|---|---|---|
| `description` | 是 | 3–5 词展示标签（`list_agents` 里的 description） |
| `name` | 否 | 小写字母/数字/连字符、字母开头、≤32、`lead` 保留；省略自动 `agent-1`… |
| `prompt` | 是 | 自包含任务；spawn 子代理不共享父对话，没给全就自己查 |
| `agent_preset` | 否 | 仅当配置了 `allowedAgentPresets` 才暴露；必须在白名单内，否则 `PRESET_NOT_ALLOWED`；未暴露时传它报 `PRESET_SELECTION_DISABLED`；省略用 `config.agentPreset`，再没有就继承父当前 preset |
| `provider` / `model` / `reasoning_effort` | 否 | `modelSelection: true` 时暴露；`model` 需同时给 `provider`；`reasoning_effort` 需两者 |

返回 `{ kind: 'activation', name }` 后立即结束工具调用，不等子代理跑完；runtime 负责把子代理最终结果自动回投父代理（`delivery: 'parent'`）。

- 不经工具直启：`ctx.subagents.startActivation({ provider: 'spawn', agentPreset: 'orch-sentinel', label: 'sentinel', parent, prompt, delivery: 'caller', signal })` 启动零工具临时子代理，`label`/`signal` 必填，返回的 activation 以 `result: Promise<SubagentResult>` 交回 `{ output, structured?, diagnostic?, stopReason }`；`delivery:'caller'` 不回投父代理 inbox，由调用方读取结果，正常由管理器清理、取消/超时由运行时额外 dispose。本插件哨兵用它（正常只接受 `stopReason:'completed'` 的 `output` 文本）且不把它加入工具白名单；缺 `subagents.startActivation` 时审视降级跳过、不调用模型。

子会话创建与继承（`dsh-subagent/src/manager.ts:347-436`、`child-agent.ts:127-275`）：

- 新随机 `childId`、独立 session 日志；`origin: 'subagent'`、`parentSession` = 父 `header.id`、`delegationDepth` = 父 + 1、`agentPreset` = 选中的 preset 或父当前 composed preset；`spawn` 不继承父对话历史（fork 后端是另一个包 `dsh-subagent-fork-in-process`，本插件未用）。`SessionHeader.origin` 是宿主持久的顶层/子代理分类：`'subagent'` 为子代理，缺省以及 `'side'`/`'rewind'` 都是普通顶层会话；单有 `parentSession` 不能判子代理。`Agent.status` 只有 `idle|running`：`running` 从唤醒输入同步开始并持续到 driver 排空/收尾，`idle` 表示无 driver，完成后 Agent 仍 live；销毁则移出 registry，没有第三态。
- **工作目录**：`resolveDirectory` = `workingDirectory.ensure(parent)`（`manager.ts:510-516`），即父**当前有效目录**；子 agent setup 时调 `workingDirectory.set(child, cwd)`（`manager.ts:1032-1036`）——只有 cwd 与子 `header.cwd`（= 父 `header.cwd`）不同时才追加 `workspace-root/change`，相同时是 no-op；子有效目录仍以 `workingDirectory` 投影为准。所以：父进入 worktree 后再 spawn 的子代理在 worktree 里；之前已 spawn 的子代理不动。
- **多个子代理的隔离含义**：父先 `enter_worktree` 再 spawn 的**所有**后续子代理共享父所在的那个 worktree（每个子不各自复制）；要让并行写任务各占一个 worktree，就让每个子代理在自己的会话里开工前调用 `enter_worktree`（工具用 `exec.agent`，只移动子自己；`subagent` 工具没有 `cwd` 参数），或由宿主在 spawn 后显式对子 agent 调 `workingDirectory.set` / `worktrees.create`。子若已在父的 worktree W 内再 `enter_worktree`，pool 相对当前 checkout 根解析，会在 W 内建嵌套 worktree `<W>/.agents/worktrees/<name>`。**被父带进 W 的子代理不能 `exit_worktree`**（`plugin:worktree/created|entered` 记录只在父会话日志，子会话的 worktree 投影为空，`exit` 报 `WORKTREE_NOT_ENTERED`），也进不了主仓池里的既有 worktree；要能独立进退，执行者须从主仓自己 `enter_worktree`。
- **权限**：委托权限在 spawn 第一个 `await` 前同步捕获——父当前 `permissionPresets`（仅 `auto` / `danger-full-access` 会继承）、`sandboxPolicy` 的显式 override；`approval` 固定为 `'never'`（子代理内不能扩权）。父之后再 `setPreset` 不影响已创建的子代理，所以必须在派发前切好：父先被 `setPreset({ preset: 'danger-full-access' })`，子代理才有完整权限——助理创建协调者后立刻做这一步。
- **工具面**：由子代理自己的 preset 独立挂载；显式选定 preset（配置默认或模型传 `agent_preset`）时 `applyChildComposition` 走 `agentPresets.mount(childCtx, preset)`（即使 id 与父相同也独立挂载当前 revision），不从父 scope 继承工具表（根作用域全局工具仍可见）。省略 `agent_preset` 时子代理加入父的精确旧 revision（`composeFrom`），不是最新定义；改 preset 后要新子代理生效，得显式选 preset 或新建父会话。`fork` 后端（`dsh-subagent-fork-in-process`）继承父对话，不支持独立 preset 选择。
- **结果与续派**：结果自动回投；`send_message({ agent, message })` 往同一子代理树里的成员投递（`agent` 取 `list_agents` 的名字或 session id），返回的 `messageId` 只表示入箱，不是回复；`list_agents({})` → `{ running, limit, agents: [{ name, status, description? }] }`（根是 `lead`）；`interrupt_agent` 只能打断后代；`wait_agent({ timeout_ms })` 等调用者自己下一步输入（默认 30000，范围 10000–3600000，pending 立即返回，不要轮询）。本仓库协调者遮掉了 `wait_agent`，派发后结束回合等自动回投。官方子代理并发上限 `maxActiveSubagents` 默认 8、正整数且可热改；每个顶层 root 各自的 ActivationPool 预留名额，满额抛 `ACTIVATION_LIMIT_REACHED` 且不排队，池只算子代理并排除 root。顶层会话各自是树根、不占 assistant 树的子代理池，所以该上限不能限制兄弟顶层任务，其 `capacityOf` 只观察不预留、也不可复用为顶层准入；本插件只在 `assistant_create_coordinator` 自建顶层瞬时名额。
- **事件**（emit，只读）：`subagent/start` → `{ runId, provider, parentSessionId, id, local }`；`subagent/end` → 同上 + `{ stopReason, lastAssistantMessage? }`；`subagent/provider-added` / `subagent/provider-removed` 用于工具随 provider 注册/卸载。事件只带 `parentSessionId`（不传父对象），要父 agent 用 `ctx.get('agents').get(parentSessionId)` 反查（本插件 `src/agents.ts`、`watchdog.ts` 的做法）；作用域按子树根过滤，根 scope 监听能看到整棵子树。没有可阻止派发的 subagent 专属 Hook（`subagent/start` 只读）——要限制角色/模型只能靠配置白名单与提示；不过含子代理在内的 `agent/created` 监听器抛错会让创建失败。`workflow/agent-start|end` 只属于 workflow 工具，不覆盖普通 subagent。

## 会话创建与投递

`ctx.sessionController`（`@deepseek-ai/dsh-api-session-controller`，Host service，Remote namespace `session`；`src/types.ts:211-282`）：

| 方法 | 请求 → 返回 | 要点 |
|---|---|---|
| `create` | `{ workspaceId?, cwd?, sessionId?, agentPreset? }` → `{ sessionId, agentPreset? }` | create/fork 新建 Agent；`prompt` / `rename` / `selectModel` / `updateQueue` 会先 `resolveAgent`，冷会话因此被 resume 成 live Agent；`workspaceId` 与 `cwd` 互斥；`sessionId` 在空白可复用时复用；`agentPreset` 覆盖（被复用会话的）preset，**省略时按部署默认重新选择**——复用空白会话应显式传 `agentPreset`，否则可能被切到部署默认；preset 变更在发布前写 `agent-preset/selected`；**不接受权限参数** |
| `prompt` | `{ requestId, sessionId, mode: 'queue' \| 'steer', content, clientTimeZone? }, signal` → `{ accepted: true }` | Remote 方法；第二参是 `AbortSignal`；`requestId` 幂等（同 id 重试不重复入箱）；非空 content：`source.kind = 'user'`、`rpcId = requestId`（steer 走 `agent.steer`，否则 `followup`）；`content: []` 是续接失败 idle 会话，`source.kind = 'retry'`、仅 `queue` 合法、走 `followup`；只表示入箱受理，不是执行完成 |
| `rename` | `{ sessionId, title }` → `{ title, seq }` | 显示用；失败不影响投递 |

本插件助理路径：`create({ workspaceId, agentPreset })` → `ctx.get('permissionPresets')?.setPreset({ sessionId, preset: 'danger-full-access' })` → `rename`（可选）→ `prompt(...)`。创建失败与投递失败分开报告；`reuse_session_id` 只 `prompt`、不改权限。主管道只写 `sessionController`；`ctx.get('agents')` 是官方只读运行态：`agents.list()` 按登记顺序返回全部 live Agent（含 idle），`agents.get(id)` 返回 live Agent 或 `undefined`（冷会话）。本插件派发并发只同步读这两个方法与 `Agent.status`、`session.header.origin`：除当前 caller 外所有 `running` 且 `origin !== 'subagent'` 的 live 会话计入，idle 与子代理不计；不订阅 `agent/status`、不镜像 running 集合、不把账本当运行态。缺 `agents`、缺/坏 `list`/`get`、调用抛错或返回畸形时 fail-closed，拒绝新建与唤醒空闲/冷复用，不退回无限制；该能力读取失败不改变现有其他路径的 warn 降级策略。

- 原始日志读取：`ctx.sessionQuery.readSession(sessionId)` 返回 `{ session, inheritedEventCount, events }`，事件为 `{ seq, time, type, data }`；`user/message` 的 `data` 即 UserMessage（`source.kind` 在顶层），`assistant/message` 在 `data.message.content`，工具调用/结果在 `data.name`/`data.arguments`/`data.message.isError`。本插件哨兵与进度心跳只读来源/目标原始事件，不写日志；读不到时 warn 一次并跳过本轮，缺 `sessionQuery.readSession` 时哨兵与心跳都降级跳过。
- 直接 `followup`：看门狗、哨兵、心跳与可选源提示在目标精确 live 时向 `agent.followup(userMessage)` 入箱一条只读用户消息（`source.kind` 分别为 `orchestrator-watchdog` / `orchestrator-sentinel` / `orchestrator-progress`，后两者 `form: 'notice'`）；只是入箱，不代表模型已经读或执行，也不取消、不阻塞、不改任务状态。缺少 `agents.get`/`agentPresets.presetForSession` 或目标 not live/inactive 时心跳与哨兵降级跳过；可选源提示只对精确 live 源会话入箱，失败不回滚已成功的协调者催办。

- `ctx.workspaceRegistry`（`@deepseek-ai/dsh-workspace`）：`list(): Workspace[]`（`{ id, title, path }`）、`resolveByPath(path)`、`create(path, title?)`。`assistant_list_workspaces` 来自 `list()`；指挥舱来自 `resolveByPath` / `create`。
- `ctx.get('permissionPresets').setPreset({ sessionId, preset })` → `{ currentValue }`；本插件用 `danger-full-access`。只对 live session 生效，未知 preset/非 live 报 `gateway/bad-request`；不在 `inject` 里，缺失只 warn/降级。
- 跨会话消息 `session_send_message({ session_id, message }) → { message_id }`（`dsh-tool-session-control`，仅 Web 组合）：投递为 `agent-message`（relay）来源的 steering user 消息，文本前缀 `Session <caller session id> sent a message: `；运行中在下一步边界读取，空闲的会开启回合，冷会话先恢复；子代理不作为目标；只确认入箱，不是回复或完成。本插件协调者/探索者/执行者用它向助理回报。
- 常用事件：`session/created`（emit）、`session/event`（每次 durable append 后 emit）、`session/flush`（parallel，等落盘）、`api-session/added|removed|status|activity|error`（列表/活动，emit）、`agent-preset/selected`（emit，`(sessionId, agentPreset)`，空白会话切换时也触发）。本插件只靠上面的服务方法路由，不订阅这些事件。

### 提问与回答回流（宿主无跨会话回填）

- `ctx.userQuestions.ask`（`dsh-tool-ask-user` legacy 本体）在 `user-questions/request` waterfall **之前**先校验 live root，并对 `origin==='subagent'` 抛 `DELEGATED_CALLER`；服务层 answerer Hook（dsh-im 以 `{global:true,prepend:true}` 把 IM 与 `next()` 竞速）只能看到根会话，到不了子代理。`userQuestions.answer(agent, callId, …)` 只接受本 root 的 timed pending（`continued`），不能结算另一个会话阻塞中的原调用；dsh-im 的自有 correlation id + pending + 强校验答案可借鉴，但不能直接复用为跨会话回填。证据：`.dsh-orch/reports/explorer-host-ask-user.md`（宿主 0.3.0-rc.2 源码只读解包；不入库）。
- 子会话提问要真正回流，只能在 `tools/execute` 最外层自持挂起 Promise，并把问题投给源助理：`agents.get(id)` 只返回 live Agent；`sessionController.resolveAgent(id)` 可冷恢复普通根会话并返回 `{agent}` 或 `{error}`（`origin:'subagent'` 拒绝 resume）。直接 `agent.steer(message)` 可传自定义 `source:{kind,form:'notice',summary}`（`Agent.steer` idle 开一轮、running 在下一边界读；`followup` 另起一轮），而 `sessionController.prompt` 的 source 固定为 `user`；因此先 live/`resolveAgent` + `steer`，仅 resolve 不可用或报错才退回 `prompt(mode:'steer')`。`steer`/`followup` 只代表入箱，不代表模型已读或回答。宿主 Remote `prompt` 只在入口 `signal.throwIfAborted()` 后转 commands、准入中的 await 不再复查 signal，所以插件只能在超时/取消时中止自己的投递信号并在 `steer` 前复查，跨过入口后的消息无法撤回。`parentSession` 仅当 `origin:'subagent'` 表示委派，`side`/`rewind` 不继承归属。宿主 Web `QuestionComposer.submittedAnswer`/`recordedOptionLabel` 的提交语义是回传校验依据：选项 label 的 `(Recommended)`/`(推荐)` 后缀会剥离为提交值（若剥离值与另一选项精确 label 冲突则保留原 label）；单选 `custom` 覆盖 `selected`（提交 `selected:[]`），多选 `custom` 可与 `selected` 并存；`custom` 去首尾空白，空白即省略；`selected:[]` 且无 `custom` 表示跳过。
- `skill-filesystem` 只提供技能发现/读取面（`customSkillDirs` 可省，默认用户/项目目录），`tool-skill` 只注册按名加载正文的 `skill`；两者都不注册文件工具。`tool-fs` 即使 `write:false` 也会注册 `read`（及可能的 `read_image`），配置没有“仅技能目录”路径白名单；`skill` 返回的 `resourceBase` 只是位置，读附件需要额外的 `read` 能力，主助理默认不挂。

## Worktree：服务、工具与目录语义

服务 `ctx.worktrees`（`@deepseek-ai/dsh-experimental-worktree`；`src/index.ts:102-162`）。配置：`directory` 默认 `.agents/worktrees`（相对当前 checkout 根；拒绝绝对路径、`.`/`..`、反斜杠、冒号），`namePrefix` 默认 `dsh-`（本插件 `orch-`；**只用于自动生成名**，显式 `name` 原样使用），`retainOnArchive` 默认 `false`（volatile），`gitCommand` / `nodeCommand` / `timeoutMs`（默认 300000）/ `graceMs` / `maxOutputBytes`。硬依赖 `workingDirectory`、`fs`、`subprocess`、`sandbox`、`sandboxPolicy`、`sessionProjections`；归档清理额外需要 `workspaceRegistry`、`sessionQuery`、`sessions`（`workingDirectory` 已是硬依赖），缺失时只是不安装清理：`create` / `enter` / `exit` / `restore` 仍可用，`cleanupOf` 恒 `null` 且不发 `worktree/cleanup`。

| 方法 | 语义 |
|---|---|
| `create(agent, { name?, from?, fetch? }, signal?, onPhase?)` → `{ path, branch, baseCommit, repositoryRoot }` | 从本地 commit/branch/tag（`from`，默认 `HEAD`，不 fetch；`fetch: true` 时 `from` 必须是 `refs/remotes/<remote>/<branch>` 且只 fetch 该分支）建新分支与 checkout，成功后经 `workingDirectory.set` 进入；未提交改动留在源 checkout，不复制 staged/unstaged/untracked/ignored 文件；不初始化子模块；分支或目录已存在报 `WORKTREE_ALREADY_EXISTS`；目录分配之后才失败会保留分支与半成品 checkout（不自动清理），同名重试会再报已存在；`from` 解析失败发生在分配前，不留产物 |
| `enter(agent, { name }, signal?)` → `{ path, branch?, repositoryRoot }` | 只进入当前 checkout 的 pool 内**已注册**的既有 worktree；找不到报 `WORKTREE_NOT_FOUND`；不做 git 写 |
| `exit(agent, signal?)` → 记录 | 退回 `repositoryRoot`；worktree 与分支保留；未进入报 `WORKTREE_NOT_ENTERED` |
| `restore(agent, { path, branch, baseCommit, repositoryRoot }, ...)` | 恢复被清理的 worktree；分支不存在时在 `baseCommit` 重建（`branchRecreated`）；不恢复未提交改动 |
| `cleanupOf(sessionId, revision)` | 查询归档清理状态 |

- **路径与名字**：新建在 `<当前 checkout 根>/<directory>/<name>`；`name` 同时是新分支名与相对目录。`create` 做相对路径校验（允许 `/`，如 `fix/login-retry`；拒绝 `\`、`:`、空段、`.`/`..`、以 `-` 开头）加 `git check-ref-format refs/heads/<name>`，空串不算省略，不合法报 `WORKTREE_INVALID_ARGUMENT`；`enter` 只做相对路径加「在当前 pool 内且已登记」检查，不跑分支名校验。pool 首次创建时写入内容为 `*` 的 `.gitignore`（之后该目录下的未跟踪文件不算「不干净」）。官方工具描述建议用连字符名（`fix-login-retry`），但本仓库 `<type>/<slug>` 在 0.3.0 上可用。
- **工具**（`@deepseek-ai/dsh-experimental-tool-worktree`；`src/index.ts:44-85`）：`enter_worktree({ name?, from? })` → `{ path, branch?, baseCommit?, repositoryRoot, created }`。仅给 `name`：先 `worktrees.enter({ name })`，`WORKTREE_NOT_FOUND` 时回退 `create({ name })`（`created: true`）；给了 `from` 或没给 `name`：直接 `create({ name?, from })`（同名已存在则失败，**不会**自动 enter 旧 worktree）。`exit_worktree({})` → `{ path, branch?, baseCommit?, repositoryRoot }`。`from` 在 `0.3.0-rc.1`、`0.3.0-rc.2` 以及 `0.2.2-rc.5` 的 `create_worktree({ name, from })` 中都存在（npm 包核对；0.2.x 无 `exit_worktree`）。工具没有暴露 `fetch`。工具行挂在 `orch-coordinator` 与 `orch-executor` 两个预设（默认流程协调者先进入；执行者保留工具有助于直派自行进入/切换，常规继承 W 无需再进）。本插件不直接调 `ctx.worktrees`：`workspace_active_branches` 只跑 `git` 只读查询，默认由协调者先调官方工具一次（无锁）。
- **对会话/子代理的影响**：`enter_worktree` / `exit_worktree` 只经 `workingDirectory.set` 改当前会话的目录投影（追加 durable `workspace-root/change` + 注入 `working-directory` 通知），`session.header.cwd` 不变；之后 spawn 的子代理继承父当前 workingDirectory（见 Subagent 节）；已派出的子代理不受影响。写后快照以 `workingDirectory.get(session)` 取当前检出根，`findStateRoot` 就是该 W 根（不再回主仓共享）；状态卡同样按投影定位。任何角色 enter/create 前与 W 内写动作前幂等 ensure 全局 ignore（`.agents/`、`.dsh-orch/`，不改 git 配置键，失败拒绝、不退回本地 `.gitignore`）。导航守卫在 `tools/execute` 只限制协调者：二次 enter/create 与活动编排期间 exit 拒绝（complete/cancel 后可退），不 blanket 拒绝受管子代理，直派执行者可用自己的工具进入/退出。worktree 内 `git add` / `git commit` 会写共享 git 目录，官方靠 `sandbox-policy-git` 的 linked-worktree grant 放行（Windows 进程忽略该 grant，需要完整权限）。
- **清理与事件**：归档会话且 `retainOnArchive=false` 时，服务只考察该会话**自己创建的第一个**（owned，非 fork 继承）`create` 记录并登记后台清理；`entered` 进来的 worktree 不会因归档被删；仍被未归档会话引用、git 工作区不干净、有子模块、locked、detached HEAD、分支不匹配或池外路径时保留；只非 force `git worktree remove`，不删分支和提交，失败可能留半成品。**「不干净」看不到 ignored 文件与 skip-worktree/assume-unchanged 改动**，归档清理会连同目录一并删除（分支仍在）——别把 ignored 文件当安全。`worktree/cleanup`（emit）载荷 `{ sessionId, path, cleanup: { revision, status: 'scheduled' | 'retained' | 'removed' | 'failed' } }`：有候选时准入发一次 `scheduled`、结算再发最终态（无候选或 `retainOnArchive=true` 不发）。**没有 worktree 开始/进入事件**；要感知目录变化用 `working-directory/access`（`set`/`ensure` 时的 waterfall，但每次 fs/Shell 的 `ensure` 都会触发，别当变更通知或做重活）或 `session/event` 里的 `workspace-root/change`。同名 worktree 并发创建没有按路径的锁，可能一成一败，失败落在 `WORKTREE_ALREADY_EXISTS` 或 `WORKTREE_COMMAND_FAILED`（推断），需要重试或串行。

## 事件与 Hook 速查

运行中事件目录（`cordis_inspect`）中与编排相关的常用项。订阅方式：`ctx.on(name, listener)` 返回 disposer；在 `ctx.effect` 里注销。观察型监听器请自行 `try/catch`，不要让异常影响宿主工具链。

| 事件 | 模式 | 载荷 / 关键签名 | 能拦？ | 典型用途与本插件用法 |
|---|---|---|---|---|
| `tools/pre-execute` | waterfall | `(exec, next) → PreToolDecision` | 可 allow/deny/ask/cancel | 异步策略、询问用户；不拥有决定时 `return next()` |
| `ctx.tools.guard(fn)` | 同步单调 | `(exec) → string \| { reason, info? } \| undefined` | 拒绝后不可翻案 | 官方前置同步拒绝；本插件未用 |
| `tools/execute` | waterfall | `(exec, next) → ToolExecutionResult` | 包装 dispatch | 有序流水线：worktree 导航策略/ensure → parent/preset 直通 → `read`/`glob`/`grep` 白名单直接 `next()` → 其余受管工具按检出根串行、前后 Git 快照、证据与违规提交（`src/guards.ts`） |
| `tools/pre-execute` | waterfall | `(exec, next) → PreToolDecision` | 可 allow/deny/ask/cancel；在 guards 前执行 | 写任务门禁：仅 `orch-executor` 的非放行工具在无合格官方 Team 任务时 `deny`（`ORCH_TASK_REQUIRED`、工具体不执行）；只读工具/控制工具/team_task_* 放行 |
| `tools/post-execute` | waterfall | `(exec, result, next) → PostToolDecision` | 可改写/阻断 | 受保护分支违规/后检不可用 `block` 成 `isError`（`src/guards.ts`） |
| `tools/result` | emit | `(exec, result)`，冻结的最终结果 | 否，只观察 | 本插件已不订阅 |
| `tools/change` | emit | 无载荷 | 否 | 工具注册/遮挡变化；0.2.x `preset-tools` 增量补 deny |
| `subagent/start` | emit | `{ runId, provider, parentSessionId, id, local }` | 否 | 汇报超时看门狗建档（`src/watchdog.ts`，排除 `orch-sentinel`）；哨兵/心跳仅内存记录活跃直接子代理（排除哨兵） |
| `subagent/end` | emit | 同上 + `{ stopReason, lastAssistantMessage? }` | 否 | 看门狗销档（不再写 `lastSubagentEndAt`）；哨兵/心跳清内存运行迹象，不写任务状态 |
| `subagent/provider-added` / `-removed` | emit | `SubagentProvider` / `name` | `provider-added` 同步抛错会使 provider 注册失败并回滚；`-removed` 否 | tool-subagent 随 provider 注册/卸载工具 |
| `agent/created` | serial | `{ agent, source, signal? }` | 可 await | per-agent 初始化（在 `agent.ctx` 注册行为，建议按 practices 包装 effect） |
| `agent/status` | emit | `{ agent, status: 'idle' \| 'running' }` | 否 | 只观察；不要轮询。哨兵/心跳仅用它维护内存运行迹象，不进判定、不落盘；派发并发不订阅该事件，每次派发同步读 `agents.list/get` |
| `agent/turn-stopping` | serial | `{ agent, turn, signal }` | 可 await，但不能否决收尾；要继续须 `agent.steer()`（抛错会走错误路径） | 回合收尾前检查/补通知 |
| `agent/pre-step` | waterfall | `({ agent, messages, turn, step, signal, modelSelection }, next) → PreStepDecision` | 可拒绝；可改步进消息 | `next()` 已含 runtime context（工作目录/时间等），改写请基于 `await next()` 的结果展开保留字段；`next()` 只能调一次 |
| `agent/assistant-stream` | emit | `{ agent, frame }` | 否 | 流式 UI/进度，不做持久状态 |
| `session/created` / `session/event` / `session/flush` | emit / emit / parallel | `session`；`(session, event)`；`session` | `created` 同步抛错可 veto 创建；`event` 否；`flush` 等待落盘（拒绝会传给调用方） | 日志观察、落盘检查点；`session/created` 时 Agent 尚未注册、不能 append |
| `agent-preset/selected` | emit | `(sessionId, agentPreset)` | 否 | 记录 preset 变更（projection `agentPreset` 同源） |
| `working-directory/access` | waterfall | `({ agent, path, signal }, next)` | 可等待/拒绝 | 目录校验与 worktree 清理的协调点；`workingDirectory.ensure/set` 触发 |
| `worktree/cleanup` | emit | `{ sessionId, path, cleanup }` | 否 | 观察归档清理；无 start/enter 事件 |
| `workspace/session-activity` / `session-archived` / `session-stop` / `session-unarchiving` | waterfall / parallel | `SessionActivityRequest` | 可协作停止/跟随 | 归档生命周期；worktree 清理由它驱动 |
| `system-prompt/assemble` | waterfall | `(assembly, context, next)` | 可整份替换 | 不要用来改工具或加文本；用 `systemPrompt.context`/`section` |
| `loader/volatile-update` | 本地订阅 | — | 否 | 配置热更新后取最新 volatile 快照：根 `src/index.ts` 的 `Config` 5 键（看门狗/派发并发热读，派发每次经根 getter 读上限）与独立 `src/sentinel-plugin.ts` 的 `Config` 14 键（哨兵/心跳热启停）均全部 volatile，宿主只向 owning fiber 派发；设置页保存/恢复默认逐项写入对应行，直接更新该行运行配置引用。新哨兵行经 `ctx.fiber.entry.options.config` 读显式原始层，缺键回退同组 `orchestrator` 旧覆盖；宿主提供 `configEditor` 时 `editRow` 先写新行再清旧行键（缺失或失败只 warn，兼容回落继续生效），无则只兼容读取不迁移 |

> 事件模式：`emit` 只通知；`serial` 依次 await；`parallel` 并行 await；`waterfall` 可拦截/改写，不拥有决定时必须 `return next()`。完整列表以 `cordis_inspect` 的 `Event.listEvents` 为准。`tools/pre-execute` 不能改 `exec.arguments`；`tools.guard` 不能异步；没有 subagent 专属的可否决开始事件（`subagent/start` 只读），但 `agent/created`（含子代理创建）抛错可让创建失败；worktree 没有开始/进入事件。
> serial 事件要谨慎：`agent/created` 抛错会让 Agent 创建失败，`agent/turn-stopping` / `agent/created` 返回非空值会跳过后续监听器；`tools/change` 监听器抛错会回滚触发它的注册/限制；`session/created` 的同步抛错可 veto 创建（异步拒绝不行），且此时 Agent 尚未注册、不能 append。订阅者不要做无界或阻塞的工作。

## 依赖与加载

**组合模型**（dsh-doc `references/composition-reference.md`、`dsh-agent-preset` README、本仓库 `cordis.patch.yml`）：

- bundle = npm 包 + `package.json` 的 `dsh.bundle.patch`；安装时包的 `dependencies` 一起进 profile（`dsh-auto-memory` 就是这样随本包安装的）；DSH 安装自带的官方包由安装目录提供，**不要**写进 dependencies；需要单独安装的官方 bundle 由其安装流程写入 profile；第三方/自有依赖写进 dependencies 随包安装。
- `cordis.patch.yml` 是组合层：`insert: [rows]` 追加行；带 `id` 的 patch 覆盖已有行的字段，**`config` 整体替换、不深合并**；`name: cordis:group` + `group: true` 把多行收成一个可整体装卸的组（`dsh-orchestrator-bundle`）。`disabled` 接受布尔、null 或 `!!js` 表达式，**每次挂载决策都在 Loader 上下文求值**；在 `config` 里的 `!!js` 是在该行注入激活后针对插件 ctx 求值。YAML 单引号内单引号写两遍（`''`）。
- 共享宿主服务（`tools` / `agents` / `subagents` / `systemPrompt` / `worktrees` / `agentTeams`）只放根作用域、**不加 `isolate`**；`isolate` 只用于预设内需要私有实例的 service（如 compaction 组的 `compaction`、`toolResultPruner`）。Cordis 不允许同名 service 重复注册：`reflect.provide` 抛错使该行 fiber 失败（不覆盖旧实现；rc.2 里激活失败只把安装标为 failed，不回滚已写入的 profile 文件——只有 pnpm 阶段失败才恢复文件）；预设内插件若把 service 泄漏到根 realm，挂载审计会报 `Preset services require isolate realms`（`agent-preset-registry/src/mount.ts:204-213`）。
- 硬依赖写进 `inject`：缺服务时该行保持不激活（不抛错，工具/能力直接缺失）；跨版本或增强能力用 `ctx.get('agents' | 'workingDirectory' | 'permissionPresets' | 'workspaceRegistry')` 运行时取，缺失或失败按模块降级（`workspace_active_branches` 按 id 调用缺 registry 时返回可读错误）；`loader` 则 duck-type 读 `ctx.loader?.entries?.()` 并用 try/catch 收敛（失败回退 `createRequire`），不算 `ctx.get` 服务。官方 `practices.md` 也建议：可选服务放 `inject` 或 `ctx.inject([...], fn)` 让插件在缺它时保持非激活，而不是抛错。

**用户已装 / 未装时怎么补齐**（本仓库两个现实样例）：

| 依赖 | 形态 | 用户没装 / 没挂 | 用户已经装了 / 挂了 | 本仓库写法 |
|---|---|---|---|---|
| `@deepseek-ai/dsh-experimental-worktree` | 提供 Cordis service `worktrees` 的根插件 | 本插件 `orch-worktree-service` 行启用，提供 service | 跳过本行，用宿主已有的 service | `disabled: !!js 'ctx.loader.entries().some((entry) => entry.options.name === ''@deepseek-ai/dsh-experimental-worktree'' && entry.options.id !== ''orch-worktree-service'')'` |
| `dsh-auto-memory` | 普通模块插件，**没有** Cordis service | 由本包 `dependencies` 装进 profile；本插件 `orch-auto-memory` 补位行直接加载上游整包 `dsh-auto-memory`。上游 `apply` 注册记忆工具，同一活跃行所属包的上游 `dsh.client` 也让记忆页面与侧栏入口进入浏览器模块图；不默认经过本包薄包装 | 不再挂第二行（已有上游 `dsh-auto-memory` 行或旧包装入口行时本补位行让位，避免重复注册） | `disabled: !!js '已有上游或旧包装 name 且 id 不是本行 || createRequire(baseUrl).resolve("dsh-auto-memory") 抛错'`（示意，原文见 `cordis.patch.yml`） |

- **为什么用 `ctx.loader.entries()` 而不是 `ctx.get('worktrees')`**：同一 group 的行 `Promise.all` 并发激活，判断时服务可能还没注册完；`loader.entries()` 在组合阶段就能看到同树内已创建的 entry（含 group 子行，也含 disabled/失败行；同一 group 里排在当前行之后、或更晚创建的嵌套组里的宿主行不一定可见）——Desktop 的 forge bundle 排在 orchestrator 之前，所以能看见它的 `worktree` 行（`cordis.patch.yml:26-33` 注释；运行态实测 `include:worktree` 活跃、`include:orch-worktree-service` inactive）。对没有 service 的 `dsh-auto-memory` 更是只能用「已有行 + 模块可解析」判断：Loader 表达式里用 `process.getBuiltinModule('node:module').createRequire(baseUrl).resolve('dsh-auto-memory')`，`baseUrl` 是 profile 目录的 file URL，能解析到本包 dependencies。
- **`disabled` 表达式的边界**：它拿到的是 Loader 级 `ctx`，只能用 `ctx.loader`、`baseUrl`、`process` 等 Loader 可见项，**不能**写 `ctx.tools` / `ctx.worktrees` 这类注入后的服务；表达式抛错会被记为 entry 失败（`disabled expression failed`），不是 disabled，所以应自带 try/catch（本仓库 auto-memory 行假定 `ctx.loader` 存在且模块解析项自带 try/catch；native 根行改为探测 Loader 可观测的宿主 native 行——顶层宿主行 `@deepseek-ai/dsh-tool-registry-native`，避免依赖条件处模块解析，缺该行或探测异常时条件禁用、保留 0.2.x 降级）。`Entry.disabled` 每次访问都重新求值：行激活后若条件翻为 `true`，会 dispose 已有 fiber（停掉服务）——所以条件行依赖的行顺序与值要稳定，调整 bundle 顺序或宿主行所在的嵌套组后，必须用 `Config.listConfigs` 复验 active/inactive。`disabled: true` 的行仍在 `entries()` 里、不导入不激活。判据是「存在同名宿主行就让位」：若宿主行本身 disabled 或导入失败，本插件也会跳过，最终没有 worktree 服务（协调者与执行者预设的 `tool-worktree` 行都会 pending、`enter_worktree` 不出现，属可接受取舍——存在即让位）。
- **运行期再确认**：`src/auto-memory.ts` 的 `autoMemoryLoaded(ctx)` 先 duck-type 读 `ctx.loader?.entries?.()` 找 name：`dsh-auto-memory` 或旧包装入口 `@wjj865-code/dsh-orchestrator/auto-memory`（兼容仍显式挂旧入口的 profile）都算已加载；拿不到条目时回退 `createRequire(import.meta.url).resolve('dsh-auto-memory')`，任何异常都算未加载。未加载时只在状态卡附一行提示并 `warn`，插件照常加载。默认记忆工具由补位行直接加载的上游 `apply` 注册，本插件不实现记忆；默认路径不再经过 #36 薄包装，同名工具冲突按上游原生行为处理。`src/auto-memory-plugin.ts` 与 `./auto-memory` 导出保留为显式备用，只有显式引用该导出的消费者才获得「回滚本次已注册工具并跳过整个插件、`warn` 点名冲突工具」的整插件降级。
- **本机隔离真机 probe（2026-12-18）**：`include:orch-worktree-service` inactive（forge bundle 先提供 service）；未列上游 bundle 的隔离 profile 中 `include:orch-auto-memory` 活跃且 name 为 `dsh-auto-memory`，真实 `ctx.clientModules.graph()` 含上游 `dsh-auto-memory`，初始 application batch 覆盖它，取到的 bundle 来自 `node_modules/dsh-auto-memory/lib/client.js` 并注册模块与 `sidebar.panellist` 记忆入口。这只证明仓库修法在隔离 profile 生效，不等于已更新或重启用户的 Desktop 宿主。
- **工具行与 service 行的分工**：`dsh-experimental-tool-worktree` 挂在协调者与执行者预设行，`inject: ['tools', 'worktrees']`；它依赖根作用域 `worktrees` service（本插件补位或宿主提供）。service 缺失时该 preset 行会 pending（`waiting for worktrees`），`enter_worktree` 不出现——这是配置错误或依赖缺失，不是运行时降级；插件其余部分仍加载。
- **排障与验证边界**：看 Plugins 页该行的 `enabled` / `fiberPhase`，或 `cordis_inspect` 的 `Config.listConfigs`；`pnpm run probe` 覆盖真机装载/卸载、7 个预设（含零工具 `orch-sentinel` 空工具表与白名单排除）、独立哨兵行 `orch-sentinel-runtime` 激活与 `settings.describe` 的表单归属（`checks.sentinelRuntime`/`checks.settingsForms`）、`workspace_active_branches` 六个非哨兵预设可见与真机调用、自动记忆 loader 身份/真实 clientModules 图/初始 batch/bundle 与记忆工具、窄 deny、写任务门禁（无合格任务拒绝/有任务放行、声明外路径 advisory 放行、release/complete 后立即拒写）与受保护分支/证据后检 E2E；`test/platform/cordis-patch-yaml.test.ts` 用 loader 的真实 `interpolate` 求值记忆补位行 `disabled`（自有行、已有上游或旧包装行、模块不可解析）并锁 preset 挂载、deny 名单/锚点复用；`test/kernel/index.test.ts` 覆盖根服务缺失时的 warn 降级，`test/kernel/sentinel-plugin.test.ts` 用真实 Cordis Loader 覆盖独立入口、volatile 热更新启停、旧配置兼容/迁移/失败韧性；`test/kernel/auto-memory-degrade.test.ts` 用真实 Cordis + `ToolsService` 与真实上游覆盖显式包装导出的同名冲突整插件跳过与回滚、正常路径与卸载清理。**已知边界**：probe 只走隔离 profile 未列上游 bundle、由本插件补位且不制造工具冲突的路径；两处 `!!js` 条件的宿主已装分支由单测求值，probe 不在真实 Desktop 切换 profile bundles。改条件行或升级宿主后，用 `Config.listConfigs` 确认实际 active/inactive，并补相应测试。新增依赖行时补对应断言，并在文档里登记。

## 常用内置插件速查

| 包 | 在本仓库的用途 | 关键配置 / 产出 |
|---|---|---|
| `@deepseek-ai/dsh-agent-preset` | 声明 7 个静态预设（含零工具哨兵） | `config.id/plugins/name/description/order`；见 `cordis.patch.yml` |
| `@deepseek-ai/dsh-persona` | 各角色 persona | `prefix`；只留核心决策、安全不变量与流程路由，细节下放随包技能或工具 description（assistant 无技能，细则在 `src/assistant.ts` 工具描述与 schema），不复制技能正文 |
| `@deepseek-ai/dsh-agent-instructions` | 读取 `AGENTS.md` 等指令 | `maxBytes: 65536` |
| `@deepseek-ai/dsh-time-context` | 时间上下文 | 无配置 |
| `@deepseek-ai/dsh-tool-fs` | 文件工具 `read` / `write` / `edit` / `apply_patch` | `read/write/edit/applyPatch` 布尔；只读三角色只开 `read`，executor 全开（写前受 `tools/pre-execute` 写任务门禁约束，不校验路径） |
| `@deepseek-ai/dsh-tool-fs-search` | `glob` / `grep` | `sampleOverCapGlobResults: false` |
| `@deepseek-ai/dsh-tool-bash` / `dsh-tool-pwsh` | Shell | 按平台 `disabled` 二选一（Windows 只有 pwsh） |
| `@deepseek-ai/dsh-tool-jobs` / `dsh-tool-todo` | 后台任务 `jobs`（本插件不挂）/ 待办 `todo`（仅执行者） | `todo.allowParallelInProgress: true`；受管子代理 Shell 后台与 `promoteOnTimeout` 关闭 |
| `@deepseek-ai/dsh-tool-web` | `web_search` / `web_fetch` | `fetch: true`、`searchTimeoutMs: 60000` |
| `@deepseek-ai/dsh-skill-filesystem` + `dsh-tool-skill` | 技能目录与 `skill` 工具 | `customSkillDirs` 指向包内 `skills/<group>`；助理不传，使用默认用户/项目目录；目录只露名称/描述，正文按需加载 |
| `@deepseek-ai/dsh-tool-session-control` | `session_send_message` | 见「会话创建与投递」 |
| `@deepseek-ai/dsh-subagent` + `dsh-subagent-spawn-in-process` + `dsh-tool-subagent` + `dsh-tool-subagent-control` | 子代理运行、派生与树内协作 | `provider: spawn`、`agentPreset`、`allowedAgentPresets`、`interrupt: true`；工具 `subagent` / `list_agents` / `send_message` / `interrupt_agent` / `wait_agent` |
| `@deepseek-ai/dsh-tool-ask-user` | `ask_user_question` | 决策询问；本插件五个编排角色均挂，仅主会话助理派发链的调用被转发到源助理，其余走宿主原生 |
| `@deepseek-ai/dsh-tool-present` | `present` 交付文件 | 协调者/执行者用 |
| `@deepseek-ai/dsh-tool-schedule` | `schedule_*` | 协调者用 |
| `@deepseek-ai/dsh-agent-team` + `dsh-tool-agent-team` | 官方 Team 任务板 `team_task_*` | 顶层行 `id: agent-team`（`defaultEnabled: true`、`maxTasks: 256`）；工具由 `dsh-tool-agent-team` 注册；任务图唯一真源 |
| `@deepseek-ai/dsh-experimental-worktree` + `dsh-experimental-tool-worktree` | worktree 服务与 `enter_worktree` / `exit_worktree` | 根行 `directory: .agents/worktrees`、`namePrefix: orch-`、`retainOnArchive: false`；工具挂在协调者与执行者预设（其余角色不挂）；协调者任务消息最前（`isolation`/兜底）要求其先调用 `enter_worktree` 一次，常规执行者继承 W 无需再进入；直派执行者可用 isolation 要求其自行进入/切换 |
| `@deepseek-ai/dsh-compaction-basic` + `dsh-command-compact` + `dsh-compaction-tool-result-pruner` | 压缩组 | 预设内 `cordis:group` + `isolate: { compaction: true, toolResultPruner: true }`；`thresholdChars: 8192`、`headChars: 4096`、`tailChars: 1024` |
| `dsh-auto-memory` | 跨会话记忆（`memory_*` 工具与侧栏记忆入口） | 随包依赖；`orch-auto-memory` 补位行直接加载上游整包，使 server `apply` 与上游 web client 同源；本插件只探测是否加载并在状态卡提示；默认路径无 #36 整插件回滚，原回滚仅保留在显式引用的 `./auto-memory` 薄包装 |

## 源码索引

- 预设：`@deepseek-ai/dsh-agent-preset/src/index.ts`、`dsh-agent-preset-registry/src/{mount,index,session,definition}.ts`
- 工具与 Hook：`dsh-tools/src/{index,pipeline,events,contracts}.ts`；运行中契约 `cordis_inspect` 的 `Event` / `Service`
- 子代理：`dsh-tool-subagent/src/{index,preset-selection}.ts`、`dsh-subagent/src/{manager,child-agent}.ts`、`dsh-subagent-spawn-in-process/src/index.ts`、`dsh-tool-subagent-control/README.md`
- 会话：`dsh-api-session-controller/src/{index,commands,types}.ts`、`dsh-tool-session-control/README.md`、`dsh-workspace` 的 `workspaceRegistry`
- 目录：`dsh-working-directory/src/index.ts`、`dsh-experimental-worktree/src/{index,types,archive}.ts`、`dsh-experimental-tool-worktree/src/index.ts`
- 加载：`@deepseek-ai/cordis-plugin-loader`、`dsh-app-boot`、dsh-doc `references/composition-reference.md` / `plugin-development.md` / `practices.md`；本仓库 `cordis.patch.yml`、`preset-tools.ts`、`src/auto-memory.ts`

> 更新约定：升级 DSH 版本或新增官方 Hook 依赖时同步本文，并用 `cordis_inspect` 复核事件/签名；文档门禁 `pnpm run check:docs` 与 `pnpm run check:docrefs` 必须通过。
