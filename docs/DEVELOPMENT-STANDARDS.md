# 插件开发标准

> 适用范围：本插件的服务端、客户端、技能、提示词、测试、文档和发布工作。
> 本文是跨开发者协作的统一标准；运行时技能只描述流程，不能降低这里的要求。
> 配套：[DSH 内置机制与 Hook 速查](DSH-BUILTINS.md)（先查官方能力、事件与加载方式）· [架构与关键机制](ARCHITECTURE.md) · [测试指南](testing.md) · [贡献与发布](CONTRIBUTING.md)。

## 1. 总原则

本项目的目标是：在保证正确性和可验收性的前提下，**减少 token 消耗、提高任务完成效率**。做取舍时按以下顺序排序：

1. 需求覆盖与结果正确；
2. 依赖顺序、写域隔离和权限安全；
3. 上下文复用与精简，减少重复读取和无效 token 消耗；
4. 在前述条件不受损的前提下控制协作与并行成本。

运行时默认保持轻量：官方插件与工具能覆盖的，一律不自己实现；本插件只保留官方做不了的「执行期判定」与「每回合不丢的约束」。插件功能优先通过官方内置插件暴露的 hook/事件实现（如 tools 的 guard/pre-execute、tools/execute、tools/post-execute、subagent/*、systemPrompt.context 等），避免直接依赖内置插件 API：hook 的变动概率比 API 更低，界面更稳定。扩展前先走第 2 节的复用阶梯和第 3 节的 Stop Ladder。

任务派发与编排流程（任务拆分、续派、并行、派发 Prompt、复核、行为门禁）由协调者 persona 与随包技能描述，本文不重复。

## 2. 轻量运行时：先复用，再决定写在哪

### 2.1 复用阶梯

按顺序选择，上一级能解决就不做下一级：

| 需求形态 | 首选做法 | 例 |
|---|---|---|
| 官方工具已能做 | 写进角色提示、任务消息或技能，让模型直接调官方工具；不包装 | `subagent`、`team_task_*`、`session_send_message`、`enter_worktree` / `exit_worktree`、`skill`、`present` |
| 官方服务/事件可扩展 | 优先在官方内置插件暴露的 hook/事件上挂薄层（`tools/pre-execute`、`tools/execute`、`tools/post-execute`、`subagent/start` / `subagent/end`、`systemPrompt.context`、`tools.restrict`）；避免直接依赖内置插件 API（hook 变动概率比 API 更低、界面更稳定） | 本插件 `src/**` 的写任务门禁（`tools/pre-execute`）、受保护分支/证据后检、状态卡、看门狗；官方任务状态只读公开 `agentTeam` 投影而非 `agentTeams` 内部 API |
| 缺的是通用查询/计算 | 做一个轻量、通用、无状态（或只读）工具，参数显式、可被多个预设调用 | 按工作区 id 与时间范围查活跃分支 |
| 官方确实没有、且必须由宿主保证的正确性约束 | 才在插件里持有最小状态或串行化；在变更说明里写清官方为何不够、删除成本与失效边界 | `orch_mode` 的阶段/证据状态 |

能靠提示、技能或任务消息解决的一次性流程，不做服务端状态机；能用官方工具解决的生命周期、并发、创建/回收，不在插件里重造。确需越级时，先给出可到达的证据（失败用例、真实错误或用户明确场景），再写代码。

### 2.2 工具准入

新增或修改公共工具前逐项回答；答不上来就不加：

- **官方工具能做吗？** 能就不造 wrapper；也不造替官方工具做决策的管理接口。
- **只有单一角色用吗？** 是的话优先写进该角色的 persona 或随包技能；确需工具时再做通用化，不在名字和参数上锁死某个预设。
- **参数对别的调用方成立吗？** 用显式的 `workspace_id`、时间范围、分支名、路径等；不依赖「当前助理会话」「当前编排状态」这类隐式上下文才能工作。
- **需要跨调用保存状态吗？** 优先无状态。确需状态时只保留最小、可恢复、可解释的一份，写独立状态文件；不把并发正确性押在进程内 Map、队列或 TTL 上。
- **输出是否可追踪、够省？** 结构化、只返回决策需要的字段（分支、路径、id、时间）；不倾倒日志，不返回内部实现细节。
- **名字是否表达通用能力？** 用 `workspace_active_branches` 这类能力名，不用 `assistant_check_conflict` 这类私有流程名。
- **如何删除？** 变更说明里登记调用方与删除成本；没有实际调用方的工具直接不加。

### 2.3 判例：worktree 隔离下沉回官方工具（v1.8.1 过重）

v1.8.1 把「同工作区写冲突隔离」做成助理服务端逻辑，是反例：`assistant_create_coordinator` 在派发前查看 `agents.list()`，按硬编码的只读 preset 名单判断写会话，用进程内 `inFlightWriters` + TTL + 按工作区的串行队列防并发，再用 `git for-each-ref` / `worktree list --porcelain` 算近 7 日基准分支、做唯一/多候选/零候选决策，直接调 `worktrees.create` / `enter`。它重复实现了官方 worktree 已有的能力，把并发正确性押在进程内状态上，还留下一次性检查、只读名单硬编码、进入 worktree 不改 `header.cwd` 导致冲突判定失真、基准窗口写死 7 日等边界。

1.9.0（2026-12-16）先按 M1 落地；worktree-first 修订把默认编排改为协调者先进入一次、子代理继承同一 W，并同步状态按检出根隔离、全局 ignore ensure 与只读角色静态工具面收口；执行者的官方 worktree 工具保留以支持助理直派自行切换（见 [ROADMAP](ROADMAP.md)）：

- **只组织任务消息**：助理只选工作区、选 preset、写任务消息；`isolation?: { name, from? }` 是仅新建 `orch-coordinator` 或 `orch-executor` 可用的 transport-only 入参（不查 git、不校验分支、不预建、不挑 base、不发给 `sessionController.create`）。新建协调者时工具把准确的 `enter_worktree({ name, from? })` 前置块放在任务消息最前，无 `from` 只传 `name` 复用，未传 `isolation` 给通用兜底（先查 `workspace_active_branches` 选 base，base 以任务正文/用户确认为准，不猜，再进入一次），随后正文、汇报最后；新建执行者恢复 main 既有格式：正文开头、隔离要求居中（有 from 要求执行者自己 enter 新建，省略只传 name 复用，未传给 workspace_active_branches 兜底）、汇报最后。explorer 不追加进入块；reuse 不注入 enter；reuse/explorer/其它 preset 传 `isolation` 报参数错误；保留直派 executor 入口。重试文案不承诺自动带隔离。
- **协调者先进入一次（worktree-first / D2 修订，保留直派执行者能力）**：协调者与执行者预设都挂 `tool-worktree`（保留 `orch-worktree-service` 服务行），共享 deny 不含导航工具名；默认流程协调者在派发前先选 base 并调用 `enter_worktree` 一次进入唯一 W，已在 linked worktree 时二次 enter/create 被导航守卫拒，活动编排期间 exit 被拒（complete/cancel 后可退），该守卫仅作用于协调者 preset。同一任务图的子代理继承同一 W，常规无需再 enter/exit；executor 工具保留、不被硬禁，直派任务按 isolation 自行进入/切换。互不依赖且写域不重叠可并行，重叠或依赖串行；不同独立顶层写任务各有唯一 name/W，同一 W 不被两个独立协调者并发占用；复用先等前一任务结束续派。任何角色 enter/create 前都先 ensure 全局 ignore。插件不加锁、不维护 in-flight 表/串行队列、不直接调 `worktrees`；官方工具失败由模型换名/报告，失败可能留半成品不自动清理。
- **base 由用户选择**：唯一活跃候选可采用；多个候选或不确定先问用户，用户指定优先；官方 `from` 接受任意本地 commit/branch/tag，不把 7 日窗口当硬限制。
- **通用只读工具（M1.1）**：根作用域 `workspace_active_branches`（`src/worktree.ts` 的 `createActiveBranchesTool`）：`workspace_id?` / `workspace_path?` / `days?`（1–365 默认 7）；`workspace_path` 绝对或相对当前会话有效 cwd（都不传用有效 cwd），id+path 同时传按规范化绝对路径严格相等；`workspaceRegistry` 经 `ctx.get` 可选。只列近窗口本地 `refs/heads`（含边界），按最后提交降序并列按名称升序；第一块主检出分支不带 `worktreePath`，linked worktree 分支带路径且不排除；最多 50 条带 `truncated`；错误返回可读中文文本；不写状态，六个预设可见且不在任何 deny 名单。
- **写任务门禁与保留的后检（2026-12-18 修订，取代旧写域后检与 PR #62 方向）**：按用户原则「插件功能优先通过官方内置插件暴露的 hook/事件实现，避免直接依赖内置插件 API——hook 变动概率比 API 更低、界面更稳定」，写域强制改为官方 `tools/pre-execute` 轻量门禁：集中常量 `WRITABLE_PRESETS`（当前仅 `orch-executor`，测试与 `cordis.patch.yml` 挂载面对照防漂移）的写文件、Shell、程序执行与未知工具，在无合格团队任务时返回 `{kind:'deny', reason}`（`ORCH_TASK_REQUIRED`）且工具体不执行；合格谓词只有一条：官方 `agentTeam` 投影（`subagents.rootOf(caller)` → `sessionProjections.getProjections(root.session, ['agentTeam'])`）中存在 `status==='in_progress' && ownerId===exec.agent.id && writeScopes` 含至少一个非空字符串项的任务。preset 优先 `agentPresets.presetForSession(session)`、回退 header；不要求 orch_mode active，不要求 createdBy，不校验写入路径，不复制官方 advisory warning；投影缺失、key 缺失、`failure`、抛错 fail-closed，只读工具与 `team_task_*`、`orch_mode`、worktree、协作等非写控制工具始终放行。删除插件自实现的写域后检（outside-scope/readonly-repo-state、写域路径包含/规范化授权、动态无写域即只读、写域违规文案与回执）与受管非 Lead `claim`/携带 `write_scopes` 的 `edit` 自授权拒绝薄层（`ORCH_TEAM_WRITE_SCOPE_DENIED`）；`src/team.ts` 不再直调 `agentTeams`，executor 可自行 `team_task_create` + `claim`，由官方 Team 权限与 advisory 承担。保留：受保护分支检测与 `ORCH_WRITE_VIOLATION`/`ORCH_POSTCHECK_UNAVAILABLE` fail-closed、根锁、前后 Git 快照、证据 stale/`lastWriteAt`/`evidenceGate`；`state.violations` 仅保留 `protected-branch`（读取旧状态时丢弃写域历史）；程序工具守卫、worktree 导航、只读三角色静态无写文件工具与 `orch_write_report` 边界不变。只读三角色保留 Shell 用于验证命令、不纳入门禁：Shell 写入不被插件拦截，只靠静态工具面、persona/技能与写后证据失效，文档须诚实标注为残余风险。`orch_mode` 写动作仍只能在 linked worktree 根执行，`start` 改用同一官方投影且要求 `enabled===true`、无其他 `in_progress` 遗留任务；任何角色 enter/create 前与 W 内 orch_mode 写动作前仍幂等 ensure 全局 ignore，`state.requireWorktreeOnParallel` 为废弃持久化兼容位。
- **提问转发与助理只读技能**：仅主会话助理派发链上的会话提问被转发回源助理；归属只读派发账本/进程内待确认边 + 宿主 `parentSession`（仅 `origin:'subagent'`），不凭 preset 猜测；拦截装在 `tools/execute` 最外层且先于写域守卫，直接短路不取根锁，保持 `guards.ts` 单一职责；投递失败/超时/取消只返回“未回答”安全失败，不得伪造 `selected:[]` 或跳过；回传必须由源助理经 `assistant_answer_question` 整批结算，并逐题按 pending 原题 `options`/`multiSelect` 与宿主 Web/custom 语义校验（标签归属、去重、无 `options` 禁非空 `selected`、单选 ≤1、单选 `custom` 与 `selected` 互斥、多选允许补充、`custom` 去空白后非空；接受推荐后缀被原生剥离的值），任一题无效整批拒绝并保留 pending。助理权限面只增官方 `skill-filesystem`+`tool-skill` 与回传工具，不挂 `tool-fs`、不开放任意文件 `read`/写/Shell 工具（根继承的既有 `memory_*`/`plugin_manager` 不是本特性新增，文档须如实列完整允许清单而非称“零写工具”；要扩权须用户明确批准）。
- **验收**：`pnpm run typecheck`、`pnpm test`（含 pretest 全部静态门禁与全量 `node:test`）、`pnpm run probe`、`pnpm run check:version` 以最后一次改动后的输出为准；契约/度量基线按实际变化更新（只改 `tool-fs` 布尔不改变契约键；`toolMentions` 仍含两代导航名）。
### 2.4 插件依赖与加载

- 依赖官方插件时优先复用宿主共享服务，在根作用域补一行，不加 `isolate`；共享服务（`tools` / `agents` / `subagents` / `systemPrompt` / `worktrees` / `agentTeams`）重复注册同名 service 会让整行激活失败。细节见 [DSH-BUILTINS 的依赖与加载](DSH-BUILTINS.md#依赖与加载)。
- 用户已装同名官方插件时跳过本插件的补位行，未装时由本插件补齐：有 service 的（`dsh-experimental-worktree`）用 `ctx.loader.entries()` 在组合阶段判断已有行；无 service 的（`dsh-auto-memory`）用「已有行跳过 + `createRequire(baseUrl).resolve(...)` 可解析」的 `disabled` 条件。不要在其它行激活时用 `ctx.get(...)` 判断同级行。
- 硬依赖（缺了插件无法成立）写进 `inject`；可选增强/跨版本能力走 `ctx.get(...)`，缺失或失败只 `warn` 降级（`permissionPresets`、`worktrees`、`agents`、`workingDirectory` 按这个口径）；`auto-memory` 没有 service，靠 loader 条目/模块解析探测（`src/auto-memory.ts`），结果只影响状态卡提示与补位行是否启用。
- 新增依赖行必须说明：必需还是可选、谁提供、用户已装时如何避免重复、未装/版本不符时如何降级、由哪条测试或探针验证。

## 3. Stop Ladder：反臃肿与反造屎守则

准备扩大范围前逐项回答：

1. **Is it requested?** 用户、公开契约、失败测试或现有任务是否明确要求？没有可追溯需求，不主动实现。
2. **Is it necessary?** 不做会导致当前验收失败、现有行为回归或已证实的运维问题吗？“以后可能有用”不算。
3. **What reachable evidence proves that?** 必须指出失败用例、真实错误、调用路径、公开接口约束或用户明确场景；猜测与想象中的攻击面不算。
4. **Would omission fail the current acceptance?** 删掉它当前验收不会失败，就默认不做，记为后续建议而不是偷偷加入实现。
5. **What changes the next action?** 只有新证据改变需求、失败判据或风险边界，才允许扩大下一步范围。

守则：先做能通过当前验收的最小改动；不预先实现未请求的扩展点、配置项、Hook、适配器、缓存、重试、遥远兼容版本或“未来可能需要”的限制；每新增公开 API、配置键、状态、事件、抽象层或校验规则，都写出需求来源、失败证据、使用方和删除成本；仅在授权内删除死代码与只增加概念负担的包装；不把拦截覆盖率、提示词规则或静态扫描误称安全边界；不为想象中的极端情况牺牲主路径；范围膨胀时暂停并报告新增项、需求证据、遗漏时的失败、实际使用方与维护成本。未被当前验收、用户场景或公开契约消费的产出，应删除、降级为文档建议或放入未来任务。

## 4. 变更与交接

每个提交或交接报告说明：目标与非目标；实际改动范围；是否改变派发、权限、状态机或公开契约；运行过的命令与结果；未完成项、环境阻塞与需要用户决策的事项。设计变更（含把服务端逻辑下沉回官方工具）先说明旧行为、新行为、兼容影响与测试计划。不得擅自扩大写域、合并默认分支、推送远端或更新设计基线。

## 5. 最低验证矩阵

| 改动类型 | 最低验证 |
| --- | --- |
| 测试或服务端行为 | 先补会失败的行为用例，再运行相关测试与全量 `pnpm test` |
| `client/src/**` | 相关行为测试、`pnpm test`、`pnpm run check:client` |
| 技能/提示词 | 注册结构、派发行为与回归场景；不新增脆弱的逐字正文断言 |
| 工具 / Hook / 依赖行 / 预设 | 行为测试覆盖正常/拒绝/降级路径、契约与挂载结构；`pnpm test`、`pnpm run probe`（真机） |
| 文档 | `pnpm run check:docs`、`pnpm run check:docrefs`，并检查相对链接与锚点 |
| 发布相关 | `pnpm run prepublishOnly`，另加独立验收报告 |

具体测试入口以 [docs/testing.md](testing.md) 为准；本标准不复制测试命令细节。
