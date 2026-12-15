# 架构与关键机制

面向维护者。用户使用看 [README](../README.md)；工具面看 [TOOLS](TOOLS.md)；边界看 [LIMITATIONS](LIMITATIONS.md)；开发取舍看 [开发标准](DEVELOPMENT-STANDARDS.md)；官方机制与 Hook 契约看 [DSH-BUILTINS](DSH-BUILTINS.md)。

## 设计取舍

v1 只保留「官方插件做不了的编排正确性」这一层：

| 能力 | 归属 |
|---|---|
| 子代理生命周期、会话、模型选择 | 官方 `dsh-tool-subagent` / `dsh-tool-subagent-control` |
| 任务图、依赖、写域声明 | 官方 `dsh-agent-team` + `team_task_*` |
| worktree 创建与回收 | 官方 `dsh-experimental-worktree` / `dsh-experimental-tool-worktree` |
| 技能发现与加载 | 官方 `dsh-skill-filesystem` / `dsh-tool-skill` |
| 写域硬拦、主分支保护、证据门禁、状态卡 | 本插件 `src/**` |
| 任务台账、队列、面板、能力包、跨项目记忆 | **已删除**，不再提供 |

判断标准：官方能力能覆盖的，一律不自己实现；本插件只加「执行期判定」与「每回合不丢的约束」。

## 整体流程

从用户提需求到交付的完整链路（每条官方机制的契约见 [DSH-BUILTINS](DSH-BUILTINS.md)）：

1. **主会话助理**（`orch-assistant`）：用户消息进入后，助理按 persona 判级，调 `assistant_list_workspaces` 选工作区，再调 `assistant_create_coordinator`（`src/assistant.ts`）。默认新建 `orch-coordinator` 会话，简单任务可直派 `orch-explorer` / `orch-executor`；延续任务用 `reuse_session_id`。
2. **建会话与投递**：`ctx.sessionController.create({ workspaceId, agentPreset })` 建会话，`permissionPresets.setPreset(danger-full-access)` 切完整权限（失败只告警），`prompt(...)` 投递首条任务；任务尾部固定附「用 `session_send_message` 向助理汇报」。助理不拆任务、不写文件。
3. **派发隔离（下沉回官方工具）**：服务端不检测同工作区冲突、不预建 worktree、不挑 base。助理/协调者先用根工具 `workspace_active_branches` 看活跃分支并与用户确认 base，再把选定的隔离要求写进任务消息：新建 `orch-executor` 可传 `isolation?: { name, from? }`（transport-only），工具据此追加确定性的隔离块；每个执行者在自己的会话调用官方 `enter_worktree({ name, from })`（0.2.x `create_worktree`）进入独立 worktree 后再改。复用已有同名 worktree 时省略 `from` 只传 `name`；并行写任务 name 唯一、同一 worktree 不得并发写，全靠指令约定（插件不加锁）。
4. **协调者**（`orch-coordinator`）：`orch_mode({ action: "start" })` 开启编排 → `team_task_*` 建任务图（官方 Team 板）→ `orch_mode({ action: "scope" })` 登记全部写域 → 按角色用 `subagent` 派发（`allowedAgentPresets`：explorer / planner / executor / verifier），同角色同上下文用 `send_message` 续派。协调者无文件与 Shell 工具。
5. **子代理执行**：各角色预设挂自己的工具面；每个写执行者按任务消息里的隔离要求，先在自己的会话调用 `enter_worktree({ name, from })` 进入自己的 worktree 再改——已被父会话带进 worktree 时继承同一目录，再调用会在该 worktree 内建嵌套 pool。改动受 `tools.guard` 主分支保护（始终对执行者生效）与写域限制（仅编排开启时校验）；探索者、计划者只读；验收者只读加受限 Shell。子代理结果自动回投协调者。
6. **证据与状态**：`tools/result` 观察器（`src/observer.ts`）在成功 Shell 验证后记证据，源码写入让旧证据失效；`systemPrompt.context` 提供编排状态卡（`src/prompt.ts`）：宿主每步重新求值并重算整份 runtime context，只在首次非空或整份快照变化时追加一条 runtime-context 用户消息；`subagent/start` / `subagent/end` 驱动汇报超时看门狗（`src/watchdog.ts`）。
7. **回报与交付**：协调者验收后 `orch_mode({ action: "complete" })` 过证据门禁，用 `session_send_message` 向助理回报；助理向用户汇总。任何角色的完成回报都靠这条消息，宿主没有完成监听（[LIMITATIONS](LIMITATIONS.md)）。

## Bundle 拓扑

`cordis.patch.yml` 用一个 `cordis:group`（`dsh-orchestrator-bundle`）收口全部内容：

```text
dsh-orchestrator-bundle (cordis:group)
├─ orchestrator              package root，即 src/index.ts（唯一入口）
├─ orch-worktree-service     官方 worktree 服务（宿主已有同名行时 disabled），目录 .agents/worktrees
├─ orch-auto-memory          自动记忆（宿主已有行或模块不可解析时 disabled）
├─ orch-cabin                指挥舱工作区：启动时建目录并登记
├─ orch-assistant            静态预设（主会话助理）
├─ orch-coordinator          静态预设
├─ orch-explorer             静态预设
├─ orch-planner              静态预设（按需计划）
├─ orch-executor             静态预设
└─ orch-verifier             静态预设
```

顶层另有一行 `agent-team`，把官方 Team 板的 `defaultEnabled` 打开。整个 group 只安装/卸载一次；不要对共享宿主服务（`tools` / `agents` / `subagents` / `systemPrompt` / `worktrees`）加 `isolate`。worktree 与 auto-memory 两行带条件 `disabled`：用户已装/已挂时跳过补位，没装时由本插件补上（见[官方依赖的加载与降级](#官方依赖的加载与降级)）。

## 助理会话

`orch-assistant` 是主会话，不参与编排状态卡。本插件给它注册两个工具（另有 `ask_user_question` 等预设挂载的工具，以及未被 deny 的根全局工具，如 `memory_*`）：

- `assistant_list_workspaces`：把 `workspaceRegistry.list()` 的 `{ id, title, path }` 摊平给模型（最多 100 条），不做标题/路径匹配。
- `assistant_create_coordinator`：`task` + `workspace_id` 新建会话，`agent_preset` 可选 `orch-coordinator`（默认）/ `orch-explorer` / `orch-executor`；`task` + `reuse_session_id` 向已有会话投递（与 `agent_preset` 互斥）。`workspace_id` 必须是 `assistant_list_workspaces` 返回的 id，不合法时返回可选路径。

工作区归属、独立任务还是延续、何时问用户，全部由 persona 策略与模型判断；服务端没有启发式路由、没有会话映射表、没有完成监听。新建 `orch-executor` 可传 `isolation?: { name, from? }`，工具在任务正文后追加对应的隔离要求（未传也有兜底）；新建协调者追加协调者隔离要求；探索者不追加；最后固定附向助理会话的汇报要求。协调者、探索者与执行者用官方 `session_send_message` 把结论发回助理会话。掉这条汇报的风险见 [LIMITATIONS](LIMITATIONS.md)。

派发隔离全靠任务消息，服务端不查 git、不调 `ctx.worktrees`、不调 `agents.list`。新建 `orch-executor` 传 `isolation?: { name, from? }`（仅 transport-only，不发给 `sessionController.create`）时：有 `from` 生成 `enter_worktree({ name: "<name>", from: "<from>" })` 要求，省略 `from` 只传 `name` 表示复用已有同名 worktree；未传 `isolation` 也追加兜底要求（先查 `workspace_active_branches`，base 以任务正文或用户确认为准，不猜）。新建 `orch-coordinator` 追加协调者隔离要求（协调者自己不进入 worktree，每个写子任务写清 name/from 与复用规则）；`orch-explorer` 不追加；`reuse_session_id` / coordinator / explorer 传 `isolation` 返回参数错误。任务正文保持原样开头，隔离块居中，汇报要求最后。隔离消息同时提醒并行写任务 name 唯一、同一 worktree 不得并发写、复用先等前一任务结束、失败换唯一 name 或回报；prompt 失败时错误文案提示 reuse 重试必须把同样的隔离指令写进 task 正文。`isolation` 只影响任务文本，不校验分支存在性；失败由执行者模型换唯一 name 或回报，插件不自动清理半成品。

> v1.8.1 的「服务端冲突检测 + 预建 worktree」已在 1.9.0 按[开发标准 §2.3](DEVELOPMENT-STANDARDS.md#23-判例worktree-隔离下沉回官方工具v181-过重)下沉；当前只保留任务消息隔离要求与只读根工具 `workspace_active_branches`。

根工具 `workspace_active_branches`（`src/worktree.ts`，`createActiveBranchesTool`）只读查询近 N 日活跃本地分支：入参 `workspace_id?` / `workspace_path?` / `days?`（1–365，默认 7），`workspace_path` 支持绝对路径或相对当前会话有效 cwd（都不传用有效 cwd），两者同时传按规范化绝对路径严格相等；窗口含边界，只列 `refs/heads`，按 `lastCommitAt` 降序、并列按 `name` 升序，`worktree list --porcelain` 第一块主检出分支不带 `worktreePath`、linked worktree 检出的分支带路径且不排除，最多 50 条并带 `truncated`，错误返回可读中文文本。`workspaceRegistry` 经 `ctx.get` 可选读取，缺失只在按 id 调用时报错；不写状态，六个预设都可见。

宿主注入的 `ctx.sessionController` 是 Host 服务、同时是 Remote 门面（`ctx.remote.session`，同一实现）：`prompt(request, signal)` 的第二参是 **AbortSignal**，按 `user` 生成来源（`rpcId = requestId`）。投递失败与创建失败分开报告：创建成功但投递失败时返回 sessionId 并提示带 `reuse_session_id` 重试。

`session.create` 不接受权限参数，新会话按部署默认权限出生。助理在创建成功后、投递前调 `ctx.get('permissionPresets').setPreset({ sessionId, preset: 'danger-full-access' })`，让协调者派出的子代理能跑 `git` 等需要完整权限的命令（宿主在派发时把父会话的沙箱模式与 `approval: never` 写进子会话）。`permissionPresets` 不进 `inject`：宿主缺这个服务或切换失败时仍照常投递，结果里带 `permission: 'default'` 与 `permissionWarning`；`reuse_session_id` 沿用目标会话当前权限，不改写。

回报链路只有一条：协调者、探索者与执行者用 `session_send_message({ session_id, message })` 向助理会话发消息。宿主把它投递为 `agent-message`（relay）来源的 next-step 消息；助理会话空闲时立刻开启新回合，忙碌时在当前回合的下一步边界插入。助理没有完成监听，漏调即漏报。

「指挥舱」是固定的全局工作区：`src/cabin.ts` 在插件启动时 `mkdir` `$DSH_HOME/state/orchestrator/workspace`（默认 `~/.dsh/state/orchestrator/workspace`），再 `resolveByPath` / `create(path, '指挥舱')` 幂等登记。失败只 `warn`，下次启动重试。

左栏「主会话」是客户端入口：`client/src` 由 vite 打成 `dist/client.js`（classic script，React 由宿主平台模块表提供），注册 `main` 面板与 `sidebar.panellist`。点击后优先打开 `localStorage['dsh-orch.main-session.v2']` 记录的助理会话；打开失败（已删/归档）时按标题（兜底按路径后缀）在 `workspaces` 列表里找到指挥舱，用 `sessions.create({ workspaceId, agentPreset: 'orch-assistant' })` 重建，会话归属指挥舱；指挥舱未就绪时返回重试提示。服务端不提供额外 HTTP 路由。客户端还注册 `turnTail` 状态 chip（会话级五态）与 `settings.section`「智能编排」三项看门狗阈值入口，见 `client/src/`。

## 内核模块

| 文件 | 职责 | 依赖 |
|---|---|---|
| `src/context.ts` | 宿主 ctx 的类型面：`Context` / `Events` 由官方插件包声明合并提供，仅 0.2.x 的 `tools.view` 本地补合并（运行时仍是 duck-typing） | `@deepseek-ai/dsh-*` 类型（devDependency，钉 `0.3.0-rc.1`） |
| `src/index.ts` | `apply()`：解析配置、注册 guard、状态卡、观察器、汇报超时看门狗、`orch_mode`、`workspace_active_branches` | 其余内核模块、zod |
| `src/assistant.ts` | 助理工具：列工作区、创建/复用协调者会话并投递首条任务；`isolation` 只写进任务消息 | `tools` / `sessionController` / `workspaceRegistry`、zod |
| `src/worktree.ts` | 根作用域只读工具 `workspace_active_branches`：近 N 日本地分支发现、窗口/排序/截断与 linked worktree 标记 | `node:child_process` / `node:fs`、zod、context、guards |
| `src/cabin.ts` | 启动时创建并登记「指挥舱」工作区（幂等，失败只 warn） | `workspaceRegistry`、`node:fs` |
| `src/state.ts` | 状态 schema、`findRepoRoot` / `findStateRoot`、原子读写、损坏恢复 | `node:fs`、zod |
| `src/guards.ts` | `tools.guard` 的同步纯规则：验收者命令内容、主分支保护、写域 | `node:fs` / `node:path` |
| `src/observer.ts` | 订阅 `tools/result` 与 `subagent/end`，维护证据与失效标记 | state、guards 的工具名 |
| `src/prompt.ts` | 状态卡 provider（阶段 / 写域 / 证据 / 角色护栏）；宿主在首次非空或整份 runtime context 快照变化时追加 | state、guards |
| `src/watchdog.ts` | 汇报超时提醒：`subagent/start` 建档、`subagent/end` 销档，定时巡检后向协调者 `followup` | `agents`、state 无关、`timer` |
| `src/agents.ts` | 宿主 `agents` 服务与 `subagent/*` 载荷的通用反查（`agentById` / `parentSessionIdOf`） | 无（duck-typing） |
| `src/auto-memory.ts` | 运行期探测 `dsh-auto-memory` 是否加载（loader entries → `createRequire` 回退） | `loader`（可选）、`node:module` |

内核不注册任何 `task_*`、不写 SQLite、不维护队列、不监听 `agent/steer`。模块边界：`state` / `guards` 是同步纯判定加文件读写；`observer` / `watchdog` / `prompt` 是事件或每步接线；`assistant` / `worktree` / `cabin` 负责异步会话、git 与宿主服务调用。除 `orch_mode` 等显式入口外，失败只 `warn`，不阻断宿主工具链。

## 状态与状态根

```text
<repo>/.dsh-orch/
  state.json      # 阶段、开关、写域、证据、lastWriteAt、lastSubagentEndAt
  evidence.jsonl  # verify / stale 审计（追加写，失败忽略）
```

```ts
{ version: 1, active, phase, requireWorktreeOnParallel, writeScopes,
  evidence: [{ command, at, exitCode, stale }], lastWriteAt?, lastSubagentEndAt?, updatedAt }
```

- `phase`：`idle` / `plan` / `execute` / `verify` / `deliver`。`start` 把 `active` 置真并回到 `plan`，清空证据、`lastWriteAt` 与旧写域；`complete` 成功后 `active=false, phase=deliver`；`cancel` 重置为默认。`requireWorktreeOnParallel` 是废弃持久化兼容位：schema/类型/default/读取保留以兼容旧 state，但 `start`/`cancel` 不再更新、`orch_mode status` 不再返回、不驱动 guard，也不是保护开关。
- **状态根是主仓根**。`findRepoRoot` 向上找 `.git`；worktree 的 `.git` 是指向 `<主仓>/.git/worktrees/<name>` 的文件，`findStateRoot` 解析这个指针回到主仓。协调者与 worktree 里的执行者因此共享同一份状态与证据。
- 原子写：先写 `state.json.tmp` 再 `rename`。读失败或 schema 不合法时把原文件改名为 `state.json.corrupt-<ts>`，回落默认值，不抛错。
- 写域是 `{ agentPreset?, agentId?, paths[] }`，至少给一个匹配键；`paths` 相对仓库根。`orch_mode({ action: "scope" })` 只在编排开启时可用，并且**整表覆盖**——并行任务必须一次传入全部写域。
- 任务板任务里的 `writeScopes` 只是规划声明，运行期硬拦只读 `.dsh-orch/state.json` 的 `writeScopes`；两者由协调者在建图后显式同步。

## 护栏（`tools.guard`）

guard 是**同步**判定，只看工具名、入参与状态文件，不做 IO 之外的服务调用。返回字符串即拒绝。名称级边界（只读角色不暴露哪些工具）只在各预设的 `preset-tools` deny 里声明，guard 不重复。

| 预设 | 规则 |
|---|---|
| `orch-verifier` | Shell 命中破坏性模式拒绝（`git commit/push/pull/merge/rebase/reset/clean/checkout/switch/stash/apply/am/cherry-pick/tag`、`git branch -d/-D`、`rm -rf`、`sed -i`、`tee`、包管理器安装、`mv/cp/mkdir/touch`、`node -e`、`--fix`、写文件重定向） |
| `orch-executor` | 写工具：逐目标判分支（`apply_patch` 按官方头语法从 `input` 提取，含缩进头、Add/Update/Delete 与 `Move to` 目的；`write`/`edit` 同时收集 `file_path`/`path`/`filePath`），任一目标所在分支是 `main`/`master` 且 `protectDefaultBranch` 开启 → 拒绝并提示先用 worktree 工具（0.3.0+ `enter_worktree` / 0.2.x `create_worktree`），不看编排是否开启；显式 `false` 才放行。属于 git 仓库但当前分支无法解析（detached HEAD、HEAD 缺失/损坏）也拒绝（fail-closed），非 git 目录保持放行。编排开启且登记了匹配写域时逐目标校验写域，越界拒绝；目标全在仓库根/worktree 根的 `.dsh-orch/` 时两项豁免，嵌套 `src/.dsh-orch/` 不豁免 |

分支判定按**写入目标**所在仓库逐目标进行，而不是会话 cwd：worktree 子代理的会话 cwd 可能仍是主仓，但目标路径在 `.agents/worktrees/<name>` 下，分支必须以那份检出为准；多目标 `apply_patch` 只要有一个目标在受保护分支或分支不可解析就拒绝；有内容却提取不到目标的畸形/未来语法补丁在 git 工作区且保护开启时也 fail-closed（空 patch 与非 git 目录不拒绝）。主分支保护只由 `protectDefaultBranch`（默认 true）触发、始终对执行者写工具生效；`state.requireWorktreeOnParallel` 只是废弃持久化兼容位（不更新/不返回/不驱动 guard，不算保护开关）；写域校验仍只在 `state.active` 时生效。guard 的 `.dsh-orch/` 豁免只认仓库根与 linked worktree 根下的 `.dsh-orch/`（报告/状态可用，嵌套 `src/.dsh-orch/` 不豁免）；observer 仍用 `isStatePath` 识别证据写入。

`isDestructiveShell` 还有一条结构化规则：命令里出现 `>` 且目标不是 `&…`、`/dev/null`、`NUL`，即视为写文件。正则匹配的是命令文本，绕过方式客观存在，见 [LIMITATIONS](LIMITATIONS.md)。

## 证据观察器

`tools/result` 的折叠规则（`applyToolResult`）：

- 编排未开启、结果失败：不记。
- 成功写入源码（`WRITE_TOOLS`）：把所有未失效证据标 `stale`，更新 `lastWriteAt`。目标全在 `.dsh-orch/` 的写入（状态、证据、报告）不算源码改动，不使证据失效；混合或无法识别目标时保守失效。
- 成功 Shell 且调用方是执行者/验收者、命令命中验证模式：追加一条 `{ command, at, exitCode: 0, stale: false }`，最多保留 50 条。

识别的验证命令：`pnpm [-r|--recursive] [run] test|typecheck|build|lint`、`pnpm check:*`、`npm|yarn [run] test|typecheck|build|lint`、`bun [run] test`、`node --test`、`tsc`、`vitest`、`jest`、`pytest`、`cargo test`、`go test`（完整正则以 `src/observer.ts` 的 `VERIFY_PATTERNS` 为准）。

`evidenceGate` 要求存在「未失效且 `at >= lastWriteAt`」的证据；否则 `orch_mode complete` 拒绝，并区分「从未验证」与「最后一次写入后未重新验证」。证据写入失败只写日志，不影响工具结果。

`subagent/end` 只带 `parentSessionId`：观察器用宿主 `agents` 服务反查父 agent 的 cwd 定位状态根，更新 `lastSubagentEndAt` 供排查；不参与门禁，状态卡也不显示。查不到父 agent 时直接跳过，不写状态。

## 汇报超时提醒

`src/watchdog.ts` 只盯编排子代理（父会话预设是 `orch-coordinator`）：`subagent/start` 只带 `parentSessionId`，用宿主 `agents` 服务反查父 agent 建档（宿主事件没有第二个父对象参数），子代理预设也从 `agents.get(id)` 解析，取不到回退事件里的 `provider`。

表项存在 ⟺ 该子代理本次激活尚未结束：`subagent/end`（子代理结束/最终答复）是唯一的「已汇报」边，收到即删表项。定时器按 `idleWatchdogIntervalMinutes` 巡检，激活满 `idleWatchdogMinutes` 且未提醒过的表项，向父会话 `followup` 一条 `orchestrator-watchdog` 来源的 user 消息；每次激活最多一条。`agent/assistant-stream`、`tools/result`、`agent/status` 等活动事件不再参与判定。看门狗不取消子代理、不改 Team 板或 `.dsh-orch/state.json`。

## 状态卡

`systemPrompt.context` 以 `order: 134` 注册一条 `orchestrator:v1-status`。宿主每个模型步骤都重新调用它的 `text` 回调并重算整份 runtime context，但只在首次出现非空内容、或整份快照相对上次保留值发生变化时，才追加一条 runtime-context 用户消息——状态卡文本不变时不会每回合重复发送（其它 runtime context 贡献变化也会触发新快照）。回调只在编排开启且预设属于五个编排角色（`orch-coordinator` / `orch-explorer` / `orch-planner` / `orch-executor` / `orch-verifier`；`orch-assistant` 不在内）时返回非空状态卡，否则返回空串：

```text
## 编排状态（v1 Hook）
- 阶段：execute
- 写域：1 条
- 验证证据：0 条新鲜 / 2 条失效（最后一次写入后需重新验证）
- 本角色护栏：…
```

不在编排中、或预设不是五个编排角色时返回空串。流程细节不进系统提示，放在随包技能里；状态卡只负责压缩/重启后约束不丢。协调者 persona 另带常驻判级与技能路由（何时用 `skill` 加载 `grill-me` / `orch-plan` / `orch-execute` / `orch-verify`）：官方技能目录只有名称与描述，正文不会被自动读取，这句只负责提示主动加载，不复制流程。需求属于「先确认」时先加载 `grill-me`；`orch-plan` 只在「先计划」档位派 `orch-planner`，单点小改直接派执行者。

## 官方面与预设

| 预设 | 挂载要点（非穷举，以 `cordis.patch.yml` 与 `docs/TOOLS.md` 为准） |
|---|---|
| `orch-assistant` | persona、time-context、`ask_user_question`、本插件 `assistant` 模块、`preset-tools` deny（写工具 / Shell / 终端类 / `cua_run_code` / `wait_agent` / `orch_mode` / `team_task_*`） |
| `orch-coordinator` | persona、agent-instructions、time-context、`ask_user_question`、`schedule_*`、`present`、官方 `tool-session-control`（`session_send_message`）、`subagent`（spawn，允许四个子角色）、`subagent-control`、技能目录 `skills/coordinator` 与 `skills/planner`、compaction、`preset-tools` deny 名单 |
| `orch-explorer` | persona、agent-instructions、time-context、只读 `tool-fs`、`tool-fs-search`、`tool-web`、`tool-session-control`、`preset-tools` deny 名单、compaction |
| `orch-planner` | persona、只读 `tool-fs`、`tool-fs-search`、`tool-web`、技能目录 `skills/planner`、`tool-skill`、`preset-tools` deny 名单、compaction |
| `orch-executor` | persona、agent-instructions、time-context、`bash`（非 Windows）/ `pwsh`（Windows）、可写 `tool-fs`、`tool-fs-search`、`tool-jobs`、worktree 工具（0.3.0+ `enter_worktree` / `exit_worktree`，0.2.x `create_worktree`）、`tool-todo`、`tool-web`、技能目录 `skills/worker`、`tool-skill`、`present`、`tool-session-control`、compaction |
| `orch-verifier` | persona、agent-instructions、time-context、只读 `tool-fs`、`tool-fs-search`、`bash`/`pwsh`、`tool-jobs`、`preset-tools` deny 名单、compaction |

只读靠两层声明：挂载面不提供写路径（协调者没有任何文件读写或 Shell 工具；探索者、计划者、验收者只挂只读 `tool-fs`），`preset-tools` 再用遮挡式 `deny` 过滤 Agent 的可见工具——`restrict` 在 preset scope 生效，覆盖同一 preset 其它行注册的工具（协调者的 `wait_agent` 就这样被遮掉）以及宿主实际在根作用域注册的写/Shell/终端/插件管理类工具。四个只读角色共用一份名单：协调者行是唯一真源（`&readOnlyDeny`），探索者、计划者用 YAML 锚点引用，验收者去掉自己挂载的 `bash` / `pwsh`（否则自己的 Shell 也会被遮）；`test/platform/cordis-patch-yaml.test.ts` 解析锚点并锁定差集。0.2.x 宿主对晚注册的全局工具增量补遮，0.3.0 起一次 `restrict({ deny })` 即覆盖后续注册。`tools.guard` 不再重复这些名字。

## 随包技能

| 目录 | 技能 |
|---|---|
| `skills/coordinator` | `grill-me`（需求澄清）、`orch-plan`（按需计划与计划预算）、`orch-execute`（波次、worktree 与回报格式）、`orch-verify`（按证据验收，必要时独立复核） |
| `skills/planner` | `plan-protocol`（机制分析、不变量与入口矩阵、计划草稿与报告格式） |
| `skills/worker` | `karpathy-guidelines`（写码纪律）、`refactor`（结构重构） |

技能通过官方 `skill-filesystem` 的 `customSkillDirs` 指向包内目录，由 `tool-skill` 加载；插件不再自己解析 SKILL.md、不注册 `ctx.skills`。

## 失败与降级

- `tools.guard` 不可用：warn，执行者的分支/写域与验收者命令检查缺失，其余功能照常。
- `on` 不可用：warn，证据观察器与汇报超时看门狗都不注册；`complete` 会因无证据而拒绝。
- `systemPrompt` 不可用：warn，状态卡不注入。
- 状态文件损坏：改名留证并回落默认值，工具不报错。
- 任何观察器异常：warn，不影响 `tools/result` 返回。
- 宿主版本不在 `engines.dsh` 区间：宿主拒装或启动禁用，插件侧没有兜底。

## 官方依赖的加载与降级

- 共享宿主服务在根作用域补位，不加 `isolate`；用户已装同名插件时跳过本插件的行：`orch-worktree-service` 用 `ctx.loader.entries()` 在组合阶段判断（不能查 `ctx.get('worktrees')`：同级行并发激活，服务可能尚未注册）；`orch-auto-memory` 用「已有行跳过 + `createRequire(baseUrl)` 可解析才启用」，缺失时本插件照常加载，只在状态卡提示记忆未启用（`src/auto-memory.ts`）。`orch-auto-memory` 激活时若发现任一记忆工具已被其他插件注册，薄包装入口会回滚本次已注册工具并跳过整个插件（零工具、零面板路由、零监听），不做逐工具降级（`src/auto-memory-plugin.ts`）。
- 硬依赖进 `inject`（根 `tools` / `systemPrompt`；助理 `tools` / `sessionController` / `workspaceRegistry`；指挥舱 `workspaceRegistry`）；可选增强走 `ctx.get`：`agents`（观察器/看门狗）、`workingDirectory`（guard/新工具解析有效 cwd）、`permissionPresets`、`workspaceRegistry`（`workspace_active_branches` 按 id 查询，缺失只在按 id 调用时报可读错误）、`loader`，缺失或失败按模块降级/报错，但插件不崩。官方 `tool-worktree` 行自身 `inject: ['tools', 'worktrees']`，service 缺失时该 preset 行 pending（见 [DSH-BUILTINS](DSH-BUILTINS.md)）。
- `!!js` 求值、重复 service、预设内 `isolate`、手动排障与测试覆盖见 [DSH-BUILTINS 的依赖与加载](DSH-BUILTINS.md#依赖与加载)。
