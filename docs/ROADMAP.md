# 路线图

面向维护者与后续会话：按里程碑记录已排期的架构/产品工作、前置与验收。状态：✅ 已完成 · 🚧 进行中 · 📋 已排期 · 💡 候选。最后更新 2026-12-16。

已完成（2026-12-15）：[开发标准](DEVELOPMENT-STANDARDS.md)、[DSH 内置机制与 Hook 速查](DSH-BUILTINS.md)、[架构整体流程](ARCHITECTURE.md)。

> 相关：[开发标准](DEVELOPMENT-STANDARDS.md)（取舍与验收）· [DSH 内置机制与 Hook](DSH-BUILTINS.md)（官方契约）· [架构](ARCHITECTURE.md) · [工具](TOOLS.md) · [已知限制](LIMITATIONS.md)

## 排期总览

| 顺序 | 里程碑（建议版本） | 主题 | 状态 | 前置 / 说明 |
|---|---|---|---|---|
| 1 | M1（1.9.0） | 轻量 worktree 隔离 + `workspace_active_branches` 通用工具 | ✅ 已完成（2026-12-16） | 标准 §2.3；通用工具 + 删除派发期 worktree 逻辑均已落地 |
| 2 | M2（1.10.x） | 智能编排设置「预设组」：每个内置预设的优先模型/思考强度 | 📋 后续 | 依赖子智能体模型选择设置；非强制，只注入系统 runtime 上下文 |
| 3 | M3（1.11.x） | 会话「任务关系图」tab | 📋 后续 | 基于 `conversation.view` slot 与当前会话 `agentTeam` 投影；展示逻辑参考旧任务组关系图 |

> 版本号只是顺序建议（minor）；每项完成并过验收后再发版，CHANGELOG 记录旧/新行为与兼容影响。粗估为开发波次参考，不是承诺。

## M1 · 轻量 worktree 隔离与活跃分支通用工具（1.9.0，2026-12-16 已完成）

目标：把「同工作区写冲突隔离」从助理服务端状态下沉回官方 worktree 工具，同时把「近 N 日活跃分支发现」抽成任何预设都能调的通用只读工具。对应[开发标准 §2.3](DEVELOPMENT-STANDARDS.md#23-判例worktree-隔离下沉回官方工具v181-过重)。

### M1.1 `workspace_active_branches` 通用只读工具（已完成）

- **用途**：回答「这个工作区近 N 日哪些本地分支活跃」——助理/协调者据此选 worktree 的 base 分支并写进隔离指令；其他预设的只读任务想读特定分支时也可用。不限于写冲突场景。
- **入参**（strict object，无必填）：`workspace_id?`（宿主 `workspaceRegistry` id）或 `workspace_path?`（绝对路径，或相对当前会话有效 cwd；都不传用有效 cwd）；两者同时传按规范化绝对路径严格相等，否则报错。`days?` 为整数 1–365，默认 7；窗口 `lastCommit >= now - days*86400000`（含边界）。`workspaceRegistry` 不加入 `inject`，经 `ctx.get` 可选读取（缺失仅在按 id 调用时报可读错误）。
- **输出**：JSON 字符串 `{ workspace: 规范化绝对路径, branches: [{ name, lastCommitAt, worktreePath? }], truncated?: true }`；只列本地 `refs/heads`，`lastCommitAt` 为 ISO8601 UTC；按 `lastCommitAt` 降序、并列按 `name` 升序；`git worktree list --porcelain` 第一块主检出的分支不带 `worktreePath`，被 linked worktree 检出的分支带该路径且**不排除**；上限 50 条，超过取最新 50 并带 `truncated: true`，≤50 不出现该字段；0 分支 / 空仓库 / 窗口内无匹配返回 `branches: []`。
- **错误**：非 git、路径不存在 / 不是目录、未知工作区、registry 缺失或不支持查询、id 与 path 不一致、git ENOENT / 超时 / 非零退出等返回可读中文错误文本，不抛堆栈；沿用 `execFile git -C ... for-each-ref` 与 `worktree list --porcelain`，timeout 5000ms、`windowsHide`、`maxBuffer` 1MB，不写状态。
- **实现与挂载**：`src/worktree.ts` 的 `createActiveBranchesTool`（`now` / `runGit` 可注入供测试）；注册在根作用域（`src/index.ts` 与 `orch_mode` 同级），六个预设（助理 / 协调者 / 探索者 / 计划者 / 执行者 / 验收者）默认可见，不在任何 `preset-tools` deny 名单；不改 preset-tools deny。
- **验收**：`test/kernel/workspace-active-branches.test.ts` 12 个真实临时 git 仓行为测试（时间范围与边界、排序与并列、linked worktree、截断、路径与 id 解析、错误 seam）；`pnpm test` 210/210；probe 真机六预设可见并真实调用。

### M1.2 worktree 隔离下沉（已完成）

> 后续 worktree-first 修订（2026-12-16，同一 1.9.0）：默认编排流程改为「协调者先进入一次、常规子代理继承同一 W 无需再 enter/exit」，但执行者保留官方 worktree 工具以支持助理直派自行进入/切换（原「每个写执行者各自进入」不再是默认流程）；同时状态/证据按检出根隔离，`orch_mode` 写动作仅 linked worktree 根可用，进入/start 前幂等 ensure 全局 ignore，只读三角色静态关闭写文件工具，详见 [CHANGELOG](../CHANGELOG.md) 与 [ARCHITECTURE](ARCHITECTURE.md)。

- **任务消息**：助理只选工作区、preset、组织任务消息；新建 `orch-executor` 可传 `isolation?: { name, from? }`（transport-only，服务端不查 git、不校验分支存在性）；有 `from` 时任务消息要求执行者 `enter_worktree({ name: "<name>", from: "<from>" })` 新建，省略 `from` 只传 `name` 表示复用已有同名 worktree。未传 `isolation` 的 executor 仍追加兜底隔离要求（先查 `workspace_active_branches`，base 以任务正文/用户确认为准，不猜）；新建 coordinator 追加协调者隔离要求（自己不进入、每个写子任务写清 name/from 与复用规则）；explorer 不追加；reuse / coordinator / explorer 传 `isolation` 报参数错误。任务正文保持原样开头，隔离块居中，汇报要求最后。
- **每个写执行者进入自己的 worktree**：并行写任务不能靠父会话先进入一次（父进入后派出的子代理共享该目录，被带入的子代理不能 `exit_worktree`）；每个执行者在自己的会话开工前调用官方 `enter_worktree({ name, from })`（0.2.x `create_worktree`）再改。复用已有 worktree 省略 `from` 直接 `enter_worktree({ name })`；按选定 base 新建则换唯一 name。`from` 只在新建生效，执行者须核实实际分支并回报。
- **交给官方语义（D2）**：只给 `name` 且同名已存在 → 进入（忽略 `from`）；带 `from` 同名已存在，或分支已存在但 worktree 不在 → 报错，由模型换名/处理；失败可能保留半成品产物。插件不加锁、不维护 in-flight 写者表或串行队列、不直接调 `worktrees` 预建、不替模型挑或校验 base；并行写任务 `name` 唯一、同一 worktree 不得并发写、复用先等前一任务结束再续派，全部靠任务消息、persona 与 `orch-execute` 技能约定。
- **删除范围**：`src/worktree.ts` 的冲突判定、在途登记、候选决策与预建放置全部删除，仅保留 `workspace_active_branches` 所需发现/解析；`src/assistant.ts` 删除 `DispatchState`、串行队列、`worktree_branch` / `base_branch` 参数与 `worktree` 返回字段，不再调用 `ctx.worktrees` / `agents.list`；连带删除 `src/context.ts` 的 `worktreesOf`。**保留** `orch-worktree-service` 服务行与执行者 `tool-worktree` 行。M1 自身源码代码行 1496 → 1451；合入执行后写域后检重写（#42）后当前全仓 1517。
- **强制力兜底（D1②）**：主分支保护与写域判定改为**执行后 Git 净变化后检**（`src/guards.ts`）：四个受管子代理默认只读，每次根调用前后取快照，`tools/post-execute` 把越界/只读/主分支/后检不可用判为失败但不回滚，违规入 `state.violations` 与 `violations.jsonl`；主分支保护始终生效（只看 `protectDefaultBranch`，默认 true，显式 false 才放行，不要求编排开启），detached HEAD / HEAD 不可读 fail-closed（非 git 不误伤）；`.dsh-orch` 与 `.gitignore` 命中豁免；`start` 与 `complete` 清空写域，未开启编排默认只读。`state.requireWorktreeOnParallel` 是废弃持久化兼容位（schema 保留读旧 state；start/cancel 不更新、status 不返回、不驱动保护）。拒绝文案与报错使用 `ORCH_WRITE_VIOLATION` / `ORCH_POSTCHECK_UNAVAILABLE`；旧前置 `tools.guard` 与 `observer.ts` 已删除。
- **已定结论**：D1② 始终保护；D2 指令约定无锁；D3 minor 直接移除 `worktree_branch` / `base_branch` / `worktree` 返回（strict schema 拒绝旧字段，`isolation` 取代，CHANGELOG 写明兼容影响）；D4 `workspace_path` 兼容路径 / 当前会话有效 cwd，`workspace_id` 经 `ctx.get` 可选；D5 默认只执行者挂 `tool-worktree`，协调者 / 只读角色不挂（保留服务行）。
- **验收**：任务消息含 base 与 `enter_worktree` 指令；执行者经官方工具进入指定 base；受管子代理默认只读、主分支保护始终生效（probe 验证无写域写入与授权覆盖主分支均 `ORCH_WRITE_VIOLATION`）；不再调用 `ctx.worktrees` 做冲突检测/预建；persona / 技能 / 文档 / CHANGELOG / TOOLS / ARCHITECTURE / LIMITATIONS 已同步；`pnpm test` 210/210、`pnpm run probe` PASS、`contracts.toolMentions` 与 metrics 基线已更新（断言 raw 926 / adjusted 917，ledger `rewrite-removed` 95、`duplicate-scenario` 9，有效 1012 ≥ 下限 943）。
## M2 · 智能编排设置「预设组」

目标：在「智能编排」设置页新增「预设组」卡片，为 6 个内置预设（`orch-assistant` / `orch-coordinator` / `orch-explorer` / `orch-planner` / `orch-executor` / `orch-verifier`）配置优先的供应商、模型、思考强度。**非强制**：只作为预设优先配置注入系统 runtime 上下文，模型可以不遵守；当前不可用时可选其他模型或省略路由继承默认，不阻断会话。候选与子智能体插件已配置的「可选模型列表」同源。调研证据见 `reports/research/roadmap-preset-models.md`。

- **同源候选**：客户端 `ctx.configForms.get('subagent-model-selection-settings').getSnapshot().value` → `{ enabled, allowedModels: [{ provider, model }], defaultModel? }`（与「插件 → 官方插件 → 子智能体 → 模型选择」同一命名空间）；供应商/模型展示名与思考强度来自 `ctx.remote.models.catalog()`（`groups[].models[].reasoning.efforts[]`；`remote.models` 可选读取，缺失不阻塞客户入口）；Host 侧校验用 `ctx.get('subagentModelSelection')?.allowedRoutes()` / `defaultRoute()`（`enabled=false` 返回 `undefined`；`enabled` 但列表空/非法会抛 `INVALID_MODEL_SELECTION_SETTINGS`，必须 try/catch）。本插件**只读**该命名空间，不写它（避免与官方页双写冲突）。
- **配置**：`orchestrator` 行新增 volatile 字段 `presetModels`（数组 `[{ preset, provider?, model?, reasoningEffort? }]` 或等价 record；整值 set）。`Config`（schemastery、根 `.loose()`、volatile）与运行时读取分离：`kernelConfigSchema` 会 strip 未知键，`presetModels` 单独宽松解析（坏条目丢弃并 warn，不影响四个看门狗/分支保护键）；历史 profile 无此键按空；未知 preset 保留、不渲染、不删除；`docs/CONFIG.md` 同步。
- **注入方式（runtime 上下文）**：用 `ctx.systemPrompt.context({ name: 'orchestrator:preset-models', order: 135, interpolate: false, text: ({ agent }) => ... })`（状态卡 134 之后；独立 entry，不塞进状态卡）；**不要用** `agent.inject` / `system-prompt.assemble`。每步重算、仅在文本变化时追加一次 `<system-reminder>` 快照；必须确定性序列化（固定预设/字段顺序、无时间戳），配置热更新下一步生效；`interpolate: false` 防配置值含 `{{...}}` 抛错；provider 全程 try/catch（`allowedRoutes()` 会抛），无偏好返回空串。
- **文本内容与非强制语义**：只列已配置条目与降级说明——每个可行动预设的优先 provider / model / reasoning_effort；未授权或当前不可用的条目标「当前不可用」并提示：改用 `list_subagent_models` 返回的其他已授权模型，或省略路由字段走默认/继承；可写出子智能体默认模型（`defaultRoute()`）以补信息差；`enabled=false` 或列表空时不推荐任何显式路由，只提示省略/默认。**不强制**：不要在 `agent/created` 等 hook 强制改子模型（与用户/父级显式选择冲突），不要求模型必须遵守；被拒（`MODEL_ROUTE_NOT_ALLOWED` / `MODEL_SELECTION_DISABLED` / 模型不存在或 effort 不支持）由工具返回错误，模型换授权模型或省略后重试。**生效范围必须写进 UI**：runtime 文本 + 现成 `subagent` 工具只能让**协调者派发的 4 个子角色**（explorer / planner / executor / verifier）按偏好传 `provider/model/reasoning_effort` 生效；`orch-coordinator` 与 `orch-assistant` 不走 `subagent` 工具，提示词改不了它们自己的会话模型 → 见 M2.2；首版（M2.1）在 UI 标注这两行「由会话模型选择器管理」。
- **设置页 UX**：在现有 `client/src/settings-panel`（`configForms.get('orchestrator')`、`ConfigForm.mutate(ops, revision)` 批量保存、冲突提示）新增「预设组」卡片：六行预设（中文名 + id），每行 供应商 / 模型 / 思考强度 三个紧凑下拉（首项「不指定（继承默认）」；选它 = 该预设移除偏好；思考强度仅当模型目录声明 efforts 时可选，首项「模型默认」）；供应商/模型候选取自 `allowedModels` 去重，目录只提供展示名/可用性/efforts；已保存但当前不在目录的路由保留并标「当前不可用」；只读 / loading / 冲突沿用现有交互。与看门狗字段同一次 `mutate` 或同页两张卡片共用底栏；volatile 不重挂插件，提示「下一步生效」；样式沿用 `--dsw-*` token、720px 单列。
- **前置提示与跳转（纯插件）**：检测 `subagent-model-selection-settings` 状态——`unavailable`（部署未提供：卡片可保存但不生效、下拉禁用、按能力提示）；`enabled=false`（提示「请先在 子智能体 → 模型选择 开启『允许 Agent 为子智能体选择模型』并勾选可选模型」+ 按钮「打开子智能体设置」）；`enabled && allowedModels.length === 0`（错误提示、禁用下拉）；目录部分失败/缺失、路由不在目录（对应提示、不阻塞保存）；可选提示 `subagent` 的 `maxDepth === 0` 子智能体被禁用。按钮先调设置页 owner prop `close()` 关闭设置模态，再 `ctx.get('pluginNavigation')?.openItem('subagent')`（`pluginNavigation` 由插件页客户端提供，打开「插件 → 官方插件 → 子智能体」详情；**不要写进 cordis `inject`**，只能 `ctx.get` / `ctx.inject` 可选读取，缺失时按钮降级为文字路径）。不存在 `openSettings('subagent')`——子智能体页是 `plugins.item` 不是 `settings.section`；本页不直接写该命名空间。
- **分期与验收**：**M2.1（3–5 个开发波次）** 交付配置读取 + 设置页卡片 + 状态检测/跳转 + runtime context（仅 4 个可委派预设与派发提示生效；UI 标明 assistant/coordinator 由会话模型选择器管理）+ 测试/文档/真机。**M2.2（2–4 个开发波次）** 补全「每个内置预设」：扩展 `assistant_create_coordinator` 可选 `provider/model/reasoning_effort`，创建会话后先校验再 `ctx.agents.get(sessionId)?.model.select(...)`（**不要用** `sessionController.selectModel`，它会保存全局默认）；非法/不可用则忽略并回退默认；不改 `reuse_session_id` 会话的模型；assistant 侧 runtime 文本按可创建预设输出偏好表；`orch-assistant` 自身是否自动套偏好需产品决策（建议由会话模型选择器管理，或 launcher 创建时按偏好选择）。验收：六行候选与 `allowedModels` 逐项一致、思考强度与目录 efforts 一致；保存只改 `orchestrator` 行（不动子智能体行）、revision 冲突不覆盖、历史 profile 无键正常、未知 preset 保留；`enabled=false` / 空列表 / namespace 不可用 / 目录失败 / 已保存路由不可用各有降级且不崩；runtime 文本：协调者输出已配置且已授权的偏好 + 默认/继承/降级说明，其它 preset 空串；`allowedRoutes` 抛错 / 返回 undefined / 服务缺失不抛；相同配置连续两步文本完全相同（不刷快照），改配置下一步只新增一条快照；真机：配置首选路由后协调者按提示传参成功、不传路由仍走默认/继承、不可用首选被拒后换模型或省略可继续；跳转按钮关闭设置并打开子智能体详情，导航缺失时降级为文字。
- **风险/待验证**：模型可能不遵守（非强制）与预期差（M2.1 只有 4 个子角色生效）；runtime 快照文本不稳定会每步追加消息；`interpolate:false` 与 `allowedRoutes()` 抛错必须处理；`remote.models` 可选读取避免阻塞客户入口；`pluginNavigation` 不可注入；`defaultModel` 本身不可用会让省略路由也失败（需提示）；现有测试锁定 prompts 恰好一条与 Config 4 键，需要同步更新；真机验证 `close()` + `openItem('subagent')`、volatile 读写热更新、模型目录刷新、`agent.model.select` 效果。

## M3 · 会话「任务关系图」tab

目标：在会话页 tab 行（对话 / 轨迹 / 上下文 / 编队）新增「任务关系图」，只读展示**当前会话（子会话时上溯到其 Team 根）**的官方 Team 任务依赖与负责人。展示逻辑参考旧任务组关系图，但数据直接取当前会话的 `agentTeam` 投影，不重建旧台账/工作台；核心范围零宿主改动。调研证据见 `reports/research/roadmap-client-tabs.md`。

- **接入（纯插件）**：`conversation.view` 是公开的 `list` slot（scope=session）：`ctx.slots.inject('conversation.view', () => ctx.slots.register({ name: 'conversation.view', id: 'orch-task-graph', order: 40, label: () => '任务关系图' }, TaskGraphView))`。`order: 40` 排在「编队」后（窄窗最先折进「…」More，仍可点）；若更常驻可选 15（会先挤掉「上下文/编队」）。无 icon，`label` 文本/thunk；不替换 `chat` / `trajectory`；空白会话不显示 tab 栏、右侧栏 subagent chat 不显示；主区域子会话会显示 → 需上溯 Team 根。注册是全局的（无按会话隐藏谓词），无任务时用空态/降级。
- **数据**：`props.sessionId` + `useProjection('agentTeam')` → `{ enabled, tasks: TeamTaskView[], failure? }`（`tasks` 已过滤 deleted；字段 `id / revision / subject / description / status(pending|in_progress|completed) / blockedBy[] / writeScopes[] / ownerId? / ownerName? / ready / writeScopeWarnings[]`）。`agentTeam` 只在 Team 根（Lead）会话日志：沿 `useSessions(s => s.byId)` 的 `parentId` 且在 `origin === 'subagent'` 时上溯到 `rootId`，再读 `projectionsBySession[rootId]?.values.agentTeam ?? byId[rootId]?.projectionValues?.agentTeam`；缺失 ≠ 空板（可能能力缺失或未加载），必要时按需 `ctx.sessions.refreshProjections(rootId)` 一次，不轮询。`useProjection` 返回 `undefined` 表示能力缺失/首帧未到。客户端不读原始 `team/task` 事件、不调 `agentTeams`（Host 服务；Remote 只有 `setEnabled`）→ 本 tab 只读、无写/认领按钮。
- **负责人/委派树**：`useProjection('subagentCatalog')`（或 `sessions.projectionsBySession[id].values.subagentCatalog`）前序遍历得到 agent 树（`{ id, mode, label?, name? }`；visited 防环，external 为静态叶子）；`ownerId` 映射到节点显示 `ownerName ?? ownerId`，找不到用「历史/外部负责人」伪节点；`useSessionStatus` 给 running/completionFailed，`subagentTiming` 可选。无 Team 任务但有子代理时降级画委派树。
- **展示（移植旧图）**：旧 `client/src/workbench/graph.tsx` 与 `logic.ts` 的 `dependencyGraph` / `impactOf` / `edgeShape`（git `5278744^`；旧测试 `test/client/client-workbench.test.ts:217-285`）可移植：把 `dependsOn` 映射为 `blockedBy`、节点字段换 TeamTaskView，保留竖向分层 DAG（前置在上、下游在下）、DFS 最长路径分层、层内重心排序+换行、父卡居中、干道最长链、4 色分支（宿主状态 token）、直连 S 曲线（官方保证闭合 DAG，右侧通道/环红虚线只留防御）、hover/键盘 focus 高亮上下游闭包、只读详情（subject/description/状态/ready/owner/blockedBy 跳转/writeScopes/writeScopeWarnings/revision；可选「打开负责会话」走 `ctx.uiWorkspace.openSession`）。节点状态：待认领（pending+ready+无 owner）/等前置（pending+!ready）/进行中/已完成 + 写域警告角标；摘要条显示总数/各状态计数/警告数。**不重建**旧图的优先级、分组/归档、交付/验收/产物、失败态、耗时/时间戳——官方 `agentTeam` 没有这些数据；要就需宿主/官方扩展，另立前置。
- **空态/降级**：能力缺失（中性空态，不报错）；`enabled=false` 无任务（提示开启 Agent Teams）；`enabled=false` 有历史任务（只读显示 +「编队已关闭」提示，产品取舍）；`enabled=true` 无任务；仅子代理无任务（委派树）；`failure` 非空（warning banner + 保留最后有效任务）；根投影 loading / migration-required / error（对应文案/重试/打开主会话，不显示假空态）。
- **验收**：`pnpm run build:client` + 真机出现 tab / 顺序 / 切换 / More 折叠；空白会话隐藏；子会话上溯根；真实流程（协调者 `team_task_*` 建/认领/完成后图实时变化）；空态矩阵、owner/warnings、删除任务无悬挂边、256 任务性能、浅深色/窄窗无横向滚动、无轮询与写请求、卸载后无残留。风险：`conversation.view` 非永久稳定 API，DSH 升级需真机回归；与 dsh-context「编队」Fleet 有重叠——本图聚焦任务依赖 DAG/就绪与阻塞/负责人，不重复消息时间线与事件检查；`package.json engines.dsh` 与运行版 `0.3.0-rc.2` 的兼容声明需在实现/发布前厘清（当前安装可加载，但重装/发布可能被门禁拦）。粗估 2–3 个开发波次。
