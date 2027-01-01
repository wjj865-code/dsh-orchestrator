# 路线图

面向维护者与后续会话：按里程碑记录已排期的架构/产品工作、前置与验收。状态：✅ 已完成 · 🚧 进行中 · 📋 已排期 · 💡 候选。最后更新 2027-01-01。

已完成（2026-12-15）：[开发标准](DEVELOPMENT-STANDARDS.md)、[DSH 内置机制与 Hook 速查](DSH-BUILTINS.md)、[架构整体流程](ARCHITECTURE.md)。

> 相关：[开发标准](DEVELOPMENT-STANDARDS.md)（取舍与验收）· [DSH 内置机制与 Hook](DSH-BUILTINS.md)（官方契约）· [架构](ARCHITECTURE.md) · [工具](TOOLS.md) · [已知限制](LIMITATIONS.md)

## 排期总览

| 顺序 | 里程碑（建议版本） | 主题 | 状态 | 前置 / 说明 |
|---|---|---|---|---|
| 1 | M1（1.9.0） | 轻量 worktree 隔离 + `workspace_active_branches` 通用工具 | ✅ 已完成（2026-12-16） | 标准 §2.3；通用工具 + 删除派发期 worktree 逻辑均已落地 |
| 2 | M2（1.10.x） | 智能编排设置「预设模型」：按内置预设配置首选模型/思考强度 | ✅ 已完成（3.2.0；3.2.1 修复设置页字段重叠；3.3.0 增加提示层难度自选；3.4.0 统一显示名与原生分组选择器） | 五个预设静态配置生效（协调者提示非强制 + 哨兵直传），assistant/coordinator 跟随默认；3.3.0 加入协调者提示层按难度自选规程（静态优先、插件不强制/不自动回退）；3.4.0 使用宿主分组/模型/思考强度名称与原生分组 select/optgroup + 手填回退，raw id 不变；插件硬选型与性能学习仍后续，#77 仅部分覆盖 |
| 3 | M3（1.11.x） | 会话「任务关系图」tab | 📋 后续 | 基于 `conversation.view` slot 与当前会话 `agentTeam` 投影；展示逻辑参考旧任务组关系图 |
| 4 | M4（待定） | 按领域整理工程目录结构 | 📋 已排期 | 无前置，不依赖 M2/M3；仅调整目录/导入与同步文档，不改运行时行为 |
| 5 | M5（待定） | 重启恢复：主助理自动收到「继续未完成的任务」提示 | 📋 已排期 | 独立于 M2–M4；默认开启，仅对确有未完成待核对派发的主助理受控唤醒，可在设置关闭；官方恢复闸门与宿主能力待真机验证 |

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

- **任务消息**：助理只选工作区、preset、组织任务消息；新建 coordinator（显式或默认）与 executor 可传 `isolation?: { name, from? }`（transport-only，服务端不查 git、不校验分支存在性）；有 `from` 时任务消息要求进入者用 `enter_worktree({ name: "<name>", from: "<from>" })` 新建，省略 `from` 只传 `name` 表示复用已有同名 worktree。未传 `isolation` 的 executor 仍追加兜底隔离要求（先查 `workspace_active_branches`，base 以任务正文/用户确认为准，不猜）；未传 `isolation` 的 coordinator 由前置块先查 `workspace_active_branches` 选 base（多候选或不确定先问用户，不猜）再进入。新建 coordinator 的任务消息最前是确定性前置块：先 `enter_worktree`，进入成功后先完成 `orch_mode` 的 `start`，并通过官方 Team 创建/分配 in_progress 任务后再任何写工作（`write_scopes` 仅 advisory，不按路径拦截），不要再次 enter/create；常规子代理继承同一 worktree 无需再 enter/exit，直派 executor 保留自己的 worktree 工具可自行进入或切换（并行写任务 name 必须唯一，同一 worktree 不得并发写，复用已有 worktree 先等前一任务结束；失败时换唯一 name 或停下报告，不清理半成品）。explorer 不追加隔离；explorer / 其它 preset / reuse 传 `isolation` 报参数错误。任务正文保持原样开头，协调者隔离块在前、执行者在正文后汇报要求前，汇报要求最后。
- **交给官方语义（D2）**：只给 `name` 且同名已存在 → 进入（忽略 `from`）；带 `from` 同名已存在，或分支已存在但 worktree 不在 → 报错，由模型换名/处理；失败可能保留半成品产物。插件不加锁、不维护 in-flight 写者表或串行队列、不直接调 `worktrees` 预建、不替模型挑或校验 base；并行写任务 `name` 唯一、同一 worktree 不得并发写、复用先等前一任务结束再续派，全部靠任务消息、persona 与 `orch-execute` 技能约定。
- **删除范围**：`src/worktree.ts` 的冲突判定、在途登记、候选决策与预建放置全部删除，仅保留 `workspace_active_branches` 所需发现/解析；`src/assistant.ts` 删除 `DispatchState`、串行队列、`worktree_branch` / `base_branch` 参数与 `worktree` 返回字段，不再调用 `ctx.worktrees` / `agents.list`；连带删除 `src/context.ts` 的 `worktreesOf`。**保留** `orch-worktree-service` 服务行与协调者/执行者的 `tool-worktree` 挂载行。M1 自身源码行数记录为历史基线；后续 advisory 改造已移除写域后检/路径白名单/自授权拒绝，当前基线以 `metrics-baseline.json` 为准。
- **写任务门禁与写后守卫**：写域后检/路径白名单/自授权拒绝实现复杂、ROI 低、属设计失误，不符合插件轻量化核心设计，已改为官方团队任务写域 advisory + 最小写任务门禁：`tools/pre-execute` 只对当前有效 executor 的非豁免工具读取公开 `agentTeam` 投影，要求本人有 `in_progress` 官方任务、任务 id 高于当前边界水位且同 Team root（缺边界由当前执行者所属 Team 的协调者用自身 root 调 `orch_mode start/cancel` 重建；旧边界 Team 重建无效；目标被他 Team active 占用先结束占用 Team；不读 `write_scopes`、不查路径、不要求 active/enabled、允许自建/claim，投影不可用 fail-closed；`team_task_*` 豁免）；受保护分支改动与写后守卫不可用仍由前后 Git 快照发现，`tools/post-execute` 判失败但不回滚，违规条目只记录 `protected-branch` 并入 `state.violations` 与 `violations.jsonl`；任意路径真实净变化使旧证据失效；`.dsh-orch` 与 `.gitignore` 命中豁免。主分支保护始终生效（只看 `protectDefaultBranch`，默认 true，显式 false 才放行，不要求编排开启）。`state.requireWorktreeOnParallel` 是废弃持久化兼容位；`state.writeScopes` 已删除，旧 state 残留读取忽略。拒绝文案与报错使用 `ORCH_TASK_REQUIRED` / `ORCH_WRITE_VIOLATION` / `ORCH_POSTCHECK_UNAVAILABLE`。
- **已定结论**：D1② 始终保护；D2 指令约定无锁；D3 minor 直接移除 `worktree_branch` / `base_branch` / `worktree` 返回（strict schema 拒绝旧字段，`isolation` 取代，CHANGELOG 写明兼容影响）；D4 `workspace_path` 兼容路径 / 当前会话有效 cwd，`workspace_id` 经 `ctx.get` 可选；D5 `tool-worktree` 挂在协调者与执行者（两者可进入/切换自己的 worktree），助理 / 只读角色不挂（保留服务行）。
- **验收**：任务消息含 base 与 `enter_worktree` 前置/中置指令（协调者先进入一次，常规子代理继承同一 W；直派 executor 仍经官方工具进入指定 base）；受管子代理写任务门禁/写后守卫与主分支保护按当前契约由单测与 probe 验证；不再调用 `ctx.worktrees` 做冲突检测/预建；persona / 技能 / 文档 / CHANGELOG / TOOLS / ARCHITECTURE / LIMITATIONS 已同步；历史 M1 数字仅作当时记录，当前结果以最终门禁输出为准。
## M2 · 智能编排设置「预设模型」（已完成，3.2.0；3.2.1 修复设置页字段重叠；3.3.0 增加提示层难度自选；3.4.0 统一显示名与原生分组选择器）
目标：为内置预设配置首选供应商、模型与思考强度，降低每次手选模型的负担。**已落地**：根 `orchestrator` 行新增 volatile `presetModels`（record，键为七个 `orch-*` 预设全名，值 `{ provider?, model?, reasoningEffort? }`）；设置页「智能编排 → 预设模型」五个预设可编辑（探索者/规划者/执行者/验收者/哨兵），`orch-assistant`/`orch-coordinator` 锁定跟随默认（DSH 0.4.0-rc.2 顶层会话不支持按预设指定模型）。3.4.0 起显示名使用宿主分组/模型/思考强度名称（`deepseek-account`→「DeepSeek 账号」，缺名/旧值回退 raw id），模型用原生 `<optgroup>` 按当前 provider 分组并保留「手动填写…」回退，保存/派发仍用 raw id。字段/继承、目录降级与示例见[配置参考](CONFIG.md#预设模型)。
- **生效方式（非强制）**：协调者每步按根配置重算并追加路由指引：静态已配置角色必须按对应值，未配置或未成对则继承默认；未配置静态路由的角色也可按 `orch-model-routing` 提示层规程，由协调者（默认模型）自评难度并经 `list_subagent_models` 自选便宜/均衡/强模型与相应思考强度，查不到或不确定则继承默认。宿主按 `allowedModels`/授权校验并可能拒绝；静态已配置角色被拒须如实报告，动态自选被拒可由模型按技能改选列表内可用路由或回退继承默认，但插件不能强制、不自动改选或回退，模型也可能不遵守。哨兵由插件每次启动前重读根配置并直传 `agentOptions`（camelCase），继承时不传；被拒时本次启动失败并走既有退避。原计划中的 `subagent-model-selection-settings` 候选过滤与独立 runtime context entry 未采用，以本节为准。
- **未覆盖（后续）**：#77 的核心诉求现由静态角色偏好（优先）与 `orch-model-routing` 提示层的难度自选规程（仅未配置角色，插件不强制/不自动回退）**部分覆盖**，仍保持 OPEN、本 PR 只 `Refs #77`；插件内置的自动难度选型与硬回退、按 `(provider, model)` 记录速度/质量/稳定性并反馈选型（#7/#8）未实现；`assistant_create_coordinator` 创建时钉住模型（原 M2.2）与 assistant 自身按偏好选择也未实现。
## M3 · 会话「任务关系图」tab

目标：在会话页 tab 行（对话 / 轨迹 / 上下文 / 编队）新增「任务关系图」，只读展示**当前会话（子会话时上溯到其 Team 根）**的官方 Team 任务依赖与负责人。展示逻辑参考旧任务组关系图，但数据直接取当前会话的 `agentTeam` 投影，不重建旧台账/工作台；核心范围零宿主改动。调研证据见 `reports/research/roadmap-client-tabs.md`。

- **接入（纯插件）**：`conversation.view` 是公开的 `list` slot（scope=session）：`ctx.slots.inject('conversation.view', () => ctx.slots.register({ name: 'conversation.view', id: 'orch-task-graph', order: 40, label: () => '任务关系图' }, TaskGraphView))`。`order: 40` 排在「编队」后（窄窗最先折进「…」More，仍可点）；若更常驻可选 15（会先挤掉「上下文/编队」）。无 icon，`label` 文本/thunk；不替换 `chat` / `trajectory`；空白会话不显示 tab 栏、右侧栏 subagent chat 不显示；主区域子会话会显示 → 需上溯 Team 根。注册是全局的（无按会话隐藏谓词），无任务时用空态/降级。
- **数据**：`props.sessionId` + `useProjection('agentTeam')` → `{ enabled, tasks: TeamTaskView[], failure? }`（`tasks` 已过滤 deleted；字段 `id / revision / subject / description / status(pending|in_progress|completed) / blockedBy[] / writeScopes[] / ownerId? / ownerName? / ready / writeScopeWarnings[]`）。`agentTeam` 只在 Team 根（Lead）会话日志：沿 `useSessions(s => s.byId)` 的 `parentId` 且在 `origin === 'subagent'` 时上溯到 `rootId`，再读 `projectionsBySession[rootId]?.values.agentTeam ?? byId[rootId]?.projectionValues?.agentTeam`；缺失 ≠ 空板（可能能力缺失或未加载），必要时按需 `ctx.sessions.refreshProjections(rootId)` 一次，不轮询。`useProjection` 返回 `undefined` 表示能力缺失/首帧未到。客户端不读原始 `team/task` 事件、不调 `agentTeams`（Host 服务；Remote 只有 `setEnabled`）→ 本 tab 只读、无写/认领按钮。**负责人/委派树**：`useProjection('subagentCatalog')`（或 `sessions.projectionsBySession[id].values.subagentCatalog`）前序遍历得到 agent 树（`{ id, mode, label?, name? }`；visited 防环，external 为静态叶子）；`ownerId` 映射到节点显示 `ownerName ?? ownerId`，找不到用「历史/外部负责人」伪节点；`useSessionStatus` 给 running/completionFailed，`subagentTiming` 可选。无 Team 任务但有子代理时降级画委派树。
- **展示（移植旧图）**：旧 `client/src/workbench/graph.tsx` 与 `logic.ts` 的 `dependencyGraph` / `impactOf` / `edgeShape`（git `5278744^`；旧测试 `test/client/client-workbench.test.ts:217-285`）可移植：把 `dependsOn` 映射为 `blockedBy`、节点字段换 TeamTaskView，保留竖向分层 DAG（前置在上、下游在下）、DFS 最长路径分层、层内重心排序+换行、父卡居中、干道最长链、4 色分支（宿主状态 token）、直连 S 曲线（官方保证闭合 DAG，右侧通道/环红虚线只留防御）、hover/键盘 focus 高亮上下游闭包、只读详情（subject/description/状态/ready/owner/blockedBy 跳转/writeScopes/writeScopeWarnings/revision；可选「打开负责会话」走 `ctx.uiWorkspace.openSession`）。节点状态：待认领（pending+ready+无 owner）/等前置（pending+!ready）/进行中/已完成 + 写域警告角标；摘要条显示总数/各状态计数/警告数。**不重建**旧图的优先级、分组/归档、交付/验收/产物、失败态、耗时/时间戳——官方 `agentTeam` 没有这些数据；要就需宿主/官方扩展，另立前置。
- **空态/降级**：能力缺失（中性空态，不报错）；`enabled=false` 无任务（提示开启 Agent Teams）；`enabled=false` 有历史任务（只读显示 +「编队已关闭」提示，产品取舍）；`enabled=true` 无任务；仅子代理无任务（委派树）；`failure` 非空（warning banner + 保留最后有效任务）；根投影 loading / migration-required / error（对应文案/重试/打开主会话，不显示假空态）。
- **验收**：`pnpm run build:client` + 真机出现 tab / 顺序 / 切换 / More 折叠；空白会话隐藏；子会话上溯根；真实流程（协调者 `team_task_*` 建/认领/完成后图实时变化）；空态矩阵、owner/warnings、删除任务无悬挂边、256 任务性能、浅深色/窄窗无横向滚动、无轮询与写请求、卸载后无残留。风险：`conversation.view` 非永久稳定 API，DSH 升级需真机回归；与 dsh-context「编队」Fleet 有重叠——本图聚焦任务依赖 DAG/就绪与阻塞/负责人，不重复消息时间线与事件检查；实现与发布前按[兼容性说明](compat.md)核对目标宿主。粗估 2–3 个开发波次。
## M4 · 按领域整理工程目录结构
目标：按工程最佳实践为 `src/` 做轻量、按领域/分层的目录划分，让每项职责有清晰归属和模块边界，降低定位、评审、测试与并行修改成本；独立于 M2/M3，可单独排期验收。
- **现状问题**：`src/` 仍是 22 个文件的扁平布局——`index.ts`、`assistant.ts`、`guards.ts`、`sentinel.ts` 等全部平铺在同一层；入口接线、会话派发、执行后守卫、状态与 gitignore、提示词/看门狗、哨兵/心跳、报告写盘等职责混在同一命名空间，文件多、职责混杂，维护者只能通读全文辨认模块边界与依赖方向，增加维护、评审和并行修改成本。
- **建议划分（按当前职责举例，目录名待实现时定）**：入口与宿主适配（`index`、`context`、`cabin`）；角色交互与报告（`assistant`、`communication`、`agents`、`report-write`）；守卫、状态与仓储（`guards`、`state`、`gitignore`、`worktree`）；提示与提醒（`prompt`、`watchdog`）；哨兵与心跳（`sentinel*`、`progress-watch`）。按职责与依赖方向分层，不为每个文件建目录，不引入新框架或抽象层。
- **范围与原则**：只移动/归组文件并同步内部相对导入、构建入口与测试引用，保持包入口、预设/工具注册名与调用方式兼容既有导入与构建；保持轻量，不新增运行时状态、服务、持久化或配置，继续复用官方 worktree、Team、技能与工具注册等机制；不改变运行时行为，不做无关重构（不同时改逻辑、重命名导出或替换依赖）；全量测试与门禁保持通过。
- **验收（逐项勾验，不依赖 M2/M3）**：□ `src/` 目录按领域分层，树形结构与命名规则清晰，新增文件能按规则归类；□ 每个模块职责明确、依赖方向可读，无职责混杂的杂物目录；□ 迁移仅含目录、导入/路径及必要文档变更，运行时行为、包入口与对外契约不变；□ 迁移后全量 `pnpm test`（含 typecheck、构建、check:metrics/boundaries/contracts/docs/docrefs）通过；□ `ARCHITECTURE.md` 的内核模块/路径表等涉及目录结构的文档已同步，`check:docs`/`check:docrefs` 绿。
## M5 · 重启恢复：主助理自动收到「继续未完成的任务」提示
目标：DSH 重启后，仍有未结清派发的 `orch-assistant` 主会话无需用户先打开会话，自动收到一条含「继续未完成的任务」的系统提示并自行核对续办；只负责唤醒，不代替模型判断，也不保证其一定行动。
- **现状与触发（选 B）**：官方会话续跑只恢复上一 Host 中仍在运行的普通会话回合（默认关闭、排除子代理），无法唤醒正常 idle 等回报的主助理。本项不依赖真实 `resume` 事件或用户先打开会话，而由插件在宿主启动后经受控冷恢复主动投递（B）；仅指向当前确为普通根会话且有效 preset 为 `orch-assistant` 的既有会话，普通会话、子/协调会话及其他角色零投递。
- **未结清判定**：由插件维护最小持久“待核对派发”记录，在成功派发时登记主会话与任务代际，仅在观察到明确终态回传、用户取消、派发失败或会话归档时结清；不得把旧追加派发账本、`state.json`、看门狗/心跳内存或自然语言当完成真源。该记录只表示“需重启自查”，不等于真实完成：漏回报会多提醒，未观察到终态则下次重启仍提醒，由主助理核对后收束，不自动重派或改任务状态。
- **受控唤醒与官方保护**：开关默认开启；开启状态下只在宿主启动稳定窗口检查待核对记录一次，仅对待核对记录命中的主助理逐个经官方会话服务受控冷恢复后投递，无命中不冷恢复、不调用模型；不在创建 Hook 内同步驱动、不热循环拉起。官方 auto-resume 开启时以其裁决为准：要求用户确认（ask）、因反复崩溃暂停/退避，或会话 running、writer-held、已归档、身份有歧义、通道缺失时均不抢占、不强发，只保留待核对并告警；若运行版没有可接入的官方恢复/占用判定，就不能交付自动冷唤醒，应停在等待用户打开的降级态，禁止绕过保护。
- **投递与安全边界**：命中的主会话经官方通道入箱恰好一条含固定句「继续未完成的任务」的说明（自定义 `source` 的 notice，不伪装用户发布）；说明这是重启后的系统提示而非用户新指令，先核对会话、未结清派发、被中断工具与子代理状态，勿重复盲投。它不代答未回答的提问、不视为授权/审批、不新增或放宽权限、不自动派单/结单/改 Team 任务与 `state/evidence/violations`，只读核对后仍按原角色权限行动。
- **幂等、共存与降级**：以“启动代际 + 主会话”为幂等键，同一主会话同次启动至多一条，多个待核对派发合并提醒；先持久认领再投递，窗口重连、重复启动事件/tick、热重载与失败均不重发，失败只告警且保留待核对，不无限重试、不伪造成功；崩溃窗口选至多一次（可漏一次，下一次重启才可再投）。官方 auto-resume 已投递则跳过；本插件先唤醒时官方须视作已运行而不追加，该竞争须真机验证。开关关闭时零扫描、零唤醒、零投放，不调用模型；开启但无待核对记录时同样零冷恢复、零模型调用、零投递。
- **开关与代价**：开关默认开启（out-of-box），只有确有未完成待核对派发的主助理才受控冷恢复并收到提示；用户可在设置中关闭，关闭后不唤醒、不投放、不发起模型调用，关闭期间不补发。开启说明须告知：命中待核对记录时会冷恢复会话、开启模型回合并可能消耗额度，无待核对记录时不会调用模型。新键不改既有配置默认值，但须同步 schema、设置页、配置/限制文档与测试；不改官方实验性 bundle 为硬依赖。粗估 2–3 个开发波次，主要成本在最小持久状态与幂等、官方恢复闸门接入及真机验证。
- **验收（逐项，不依赖 M2–M4 完成）**：①伪宿主以新插件实例+同一持久状态模拟重启：默认开启且有待核对记录、已 idle 等回报的主助理未收到 resume 事件仍最终收到恰一条含「继续未完成的任务」的非用户 notice，下一次模型步骤可见并据此自查续办（真实模型是否完成任务只作观察）；无记录/已结清/普通新建/子·协调会话/其他角色均零冷恢复、零模型调用、零投递；关闭开关时零唤醒、零投放、零模型调用。②同一主会话重复启动事件、窗口重连、并发 tick、热重载、投递失败均不产生第二条，无无限重试或伪成功；认领后崩溃按至多一次断言。③官方 auto-resume 开/关各一态：开时同次恢复只一条；官方 ask/退避、running、writer-held、归档、身份歧义、通道缺失均不抢占且保留待核对/告警。④监听、启动与投递失败不抛穿宿主启动或会话恢复，不阻塞主会话；投递本身不改 Team 任务、`state/evidence/violations`、权限/工具面，未回答的提问不被代答。⑤真机 rc.2 隔离 profile 由用户实际重启（不杀宿主）：验证默认开启时有待核对派发的主助理自动送达并能自查续办，无待核对记录不调用模型/不发送；在设置中关闭后不唤醒、不投放；未跑真机不得写已验证。
- **风险/待验证**：开关默认开启后，只要有待核对记录，即使任务实际已结束但终态未被观察到，也会在重启时触发一次模型调用/额度消耗；漏回报越多，多提醒与额外调用越多，开启说明须明确此边界。rc.2 上冷恢复后自定义来源入箱能否稳定起回合并落历史、官方 ask/退避与占用是否可接入、插件先唤醒与官方恢复的竞态、唤醒对派发并发名额的影响、writer-held/多窗口边界均未真机证实，未证实前不宣称 B 可用；模型也可能忽略或误判。实现先行宿主能力探针，若不能同时满足官方保护与幂等，不得以默认开启交付，也不以绕过保护交付；回退需用户打开会话的 A 须另行确认，不能冒充满足自动。
## 💡 候选方向（未编号，未排期）
- **复用与补投消息**：新建的 coordinator/executor 会话首条投递失败后，按工具重试指引复用同一会话时仍应得到与正常新建同源的确定性隔离块及对应回报模板；普通复用按目标当前有效 preset 选模板并保留探索者原生回传指引，查不到回退〈通用回报〉。只在消息组织层处理：不新建、不改权限/角色/模型、不自动重试，普通复用不注入 enter/隔离块。验收：伪宿主下协调者/执行者 × 带/不带 `isolation` 重试只产生一条最终任务消息，不再调用 `create`/`setPreset`/`rename`/`model.select` 且隔离块与〈交付汇报〉/〈执行回报〉正确；普通复用对 live 的 coordinator/explorer/executor/planner/verifier 给出同一渲染器的对应模板（explorer 含回传段），服务缺失、异常或非 live 回退〈通用回报〉；`pnpm test` 绿并同步相关文档。与 M2.2 同改 `assistant_create_coordinator` 入参，可同波但独立验收、不改复用会话模型；代价中。
- **子会话工具失败提醒（独立插件，候选）**：新增 `packages/tool-failure-advice`：只观察 DSH 0.4 `tools/result`，仅当 `exec.agent` 是本地 `subagent/start` 登记的子会话，且结果为允许清单内的拒绝码（`FS_SANDBOX_DENIED`/`SANDBOX_DENIED`/`APPROVAL_REJECTED`/`APPROVAL_UNAVAILABLE`/`SANDBOX_ESCALATION_REJECTED`/`SANDBOX_ESCALATION_UNAVAILABLE`）或 `pwsh`/`bash` 前台成功结果的 `sandbox.denied===true` 时，经官方 `Agent.followup` 向**直接父会话**投一条自定义 `source.kind='tool-failure-advice'`、`form:'notice'` 的提醒；按 `(父会话, 工具, 码)` 10 分钟内存去重，重启/重载可再提醒一次；提醒只含清洗后的工具名与允许码，不含工具参数、输出、错误正文、路径或任务；不判断协调者/Team 任务、不读台账/状态、不写日志/文件、不改权限/工具面/任务，缺 `ctx.on`/`agents`/父 `followup` 时静默跳过，不回落根会话。文本通道、guard 字符串拒绝、环境类、`runnerFailed`、取消/中断、后台任务后续失败不告警。验收：新包 `node:test` 覆盖授权/负例/去重/降级且 `pnpm run test:tool-failure-advice`、根 `pnpm test`、`check:docs` 通过；隔离 profile 真机确认子会话沙箱拒绝后父会话收到恰一条 notice、窗口内重复不追加、非拒绝不提醒；未真机不得写已验证。根只增该测试脚本与 CI 步骤，不改 workspace/锁文件/根运行时或发布流程；npm 发布另行决策。
- **后检按副作用放行纯外工具（已因 advisory 方向撤销）**：写域后检已删除，不再做路径授权后检优化；仅保留受保护分支写后快照、写任务门禁中 `team_task_*`/控制/只读工具的显式豁免与只读白名单，避免把已删除的路径锁定为未来方向。
