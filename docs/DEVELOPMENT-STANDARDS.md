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

运行时默认保持轻量：官方插件与工具能覆盖的，一律不自己实现；本插件只保留官方做不了的「执行期判定」与「每回合不丢的约束」。扩展前先走第 2 节的复用阶梯和第 3 节的 Stop Ladder。

任务派发与编排流程（任务拆分、续派、并行、派发 Prompt、复核、行为门禁）由协调者 persona 与随包技能描述，本文不重复。

## 2. 轻量运行时：先复用，再决定写在哪

### 2.1 复用阶梯

按顺序选择，上一级能解决就不做下一级：

| 需求形态 | 首选做法 | 例 |
|---|---|---|
| 官方工具已能做 | 写进角色提示、任务消息或技能，让模型直接调官方工具；不包装 | `subagent`、`team_task_*`、`session_send_message`、`enter_worktree` / `exit_worktree`、`skill`、`present` |
| 官方服务/事件可扩展 | 在官方事件或服务上挂薄 Hook（`tools/execute`、`tools/post-execute`、`subagent/start` / `subagent/end`、`systemPrompt.context`、`tools.restrict`） | 本插件 `src/**` 的执行后写域后检、证据门禁、状态卡、看门狗 |
| 缺的是通用查询/计算 | 做一个轻量、通用、无状态（或只读）工具，参数显式、可被多个预设调用 | 按工作区 id 与时间范围查活跃分支 |
| 官方确实没有、且必须由宿主保证的正确性约束 | 才在插件里持有最小状态或串行化；在变更说明里写清官方为何不够、删除成本与失效边界 | `orch_mode` 的阶段/写域/证据状态 |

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

1.9.0（2026-12-16）已按以下形态落地（M1，见 [ROADMAP](ROADMAP.md)）：

- **只组织任务消息**：助理只选工作区、选 preset、写任务消息；`isolation?: { name, from? }` 是仅新建 `orch-executor` 可用的 transport-only 入参（不查 git、不校验分支、不预建、不挑 base、不发给 `sessionController.create`）。有 `from` 的任务消息要求 `enter_worktree({ name, from })` 新建；无 `from` 只传 `name` 表示复用已有同名 worktree。未传 `isolation` 的 executor 追加兜底要求（先查 `workspace_active_branches`，base 以任务正文/用户确认为准，不猜）；新建 coordinator 追加协调者隔离要求（自己不进入，每个写子任务写清 name/from 与复用规则）；explorer 不追加；reuse/coordinator/explorer 传 `isolation` 报参数错误。任务正文开头、汇报最后。
- **每个写执行者进入自己的 worktree（D2）**：当前只有执行者预设挂 `tool-worktree`（D5；保留 `orch-worktree-service` 服务行），所以每个执行者在自己的会话开工前调 `enter_worktree`；父会话先进入会让后续子代理共享同一 worktree 且被带入的子代理不能 `exit_worktree`。复用省略 `from` 只传 `name`；按选定 base 新建换唯一 name。插件不加锁、不维护 in-flight 表/串行队列、不直接调 `worktrees`；并行写任务 name 唯一、同一 worktree 不得并发写、复用先等前一任务结束再续派，靠任务消息、persona 与 `orch-execute` 技能约定。带 `from` 同名已存在或分支已存在但 worktree 不在由官方工具报错，模型换名/处理；失败可能留半成品，不自动清理。
- **base 由用户选择**：唯一活跃候选可采用；多个候选或不确定先问用户，用户指定优先；官方 `from` 接受任意本地 commit/branch/tag，不把 7 日窗口当硬限制。
- **通用只读工具（M1.1）**：根作用域 `workspace_active_branches`（`src/worktree.ts` 的 `createActiveBranchesTool`）：`workspace_id?` / `workspace_path?` / `days?`（1–365 默认 7）；`workspace_path` 绝对或相对当前会话有效 cwd（都不传用有效 cwd），id+path 同时传按规范化绝对路径严格相等；`workspaceRegistry` 经 `ctx.get` 可选。只列近窗口本地 `refs/heads`（含边界），按最后提交降序并列按名称升序；第一块主检出分支不带 `worktreePath`，linked worktree 分支带路径且不排除；最多 50 条带 `truncated`；错误返回可读中文文本；不写状态，六个预设可见且不在任何 deny 名单。
- **执行后写域后检与兼容（D1②/D3）**：受管子代理默认只读；每次根调用前后取 Git 快照，主分支保护始终生效（只看 `protectDefaultBranch`，默认 true，显式 false 才放行，不要求编排开启）；越界/只读/主分支/后检不可用会把调用判失败（`ORCH_WRITE_VIOLATION` / `ORCH_POSTCHECK_UNAVAILABLE`）但不回滚，违规入 `state.violations` 与 `violations.jsonl`；`.dsh-orch` 与 `.gitignore` 命中一律豁免。`state.requireWorktreeOnParallel` 是废弃持久化兼容位（schema 保留读旧 state，但 `start`/`cancel` 不更新、`orch_mode status` 不返回、不驱动保护）。`worktree_branch` / `base_branch` 入参与返回的 `worktree` 字段已移除，strict schema 拒绝旧字段。
- **验收**：`pnpm test` 210/210、`pnpm run probe` PASS；`NATIVE_TOOL_MENTIONS` 已加入 `workspace_active_branches`，契约/度量基线已更新；断言 raw 926 / adjusted 917，ledger `rewrite-removed` 95、`duplicate-scenario` 9（有效 1012 ≥ 下限 943）。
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
