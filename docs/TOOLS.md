# 工具与能力面

本插件注册 `orch_mode`、`workspace_active_branches`、三个助理工具与受限报告工具 `orch_write_report`；其余工具由宿主组合提供。日常使用看 [README](../README.md)，机制看 [ARCHITECTURE](ARCHITECTURE.md)，官方机制与 Hook 契约看 [DSH-BUILTINS](DSH-BUILTINS.md)。

## `orch_mode`

查询、开启、切换与结束编排，并在结单前校验新鲜证据；**不登记写域**。`write_scopes` 仅作官方 advisory，不限制写入路径；写任务门禁由 `tools/pre-execute` 在调用时只读官方公开 `agentTeam` 投影，要求 executor 本人有 `in_progress` 任务、任务 id 高于当前边界水位且同 Team root。**写动作（`start` / `phase` / `complete` / `cancel`）仅 `orch-coordinator` 可执行**；其中 `start`/`phase`/`complete` 只能在协调者已进入的 linked worktree 根执行（主仓/普通目录拒绝且不写状态，文案引导先用 `workspace_active_branches` 选 base 再 `enter_worktree`），执行前会在该检出根幂等 ensure 全局 git ignore（`.agents/`、`.dsh-orch/`；失败则拒绝且不写状态）。`status` 在任意目录只读可用；`cancel` 是任意目录可用的逃生口，可清理升级前主仓旧 active，不依赖 ensure。四个受管子代理只能 `status`，返回阶段、预设/身份与近期违规摘要（不再派生写域）；其它预设调用的写动作与 `status` 都返回拒绝提示且不改状态。写任务门禁另校验任务 id 高于当前检出根的**任务水位**（`state.taskBoundary`，按 Team 根匹配）：`start`/`complete`/`cancel` 与 `enter_worktree`/`create_worktree` 成功都会按当时 Team 投影的最大数字 task id 推进水位。

| `action` | 参数 | 行为 |
|---|---|---|
| `status` | — | 任意目录只读；协调者返回 `active` / `phase` / 证据（含 `stale`）/ `violations` 数量与 `lastWriteAt`；受管子代理返回 `active` / `phase` / `preset` / `agentId` / 最近 5 条违规，不含 `writeScopes` / `writablePaths` / `readOnly` / `teamAvailable`；不写、不缓存官方任务 |
| `start` | — | 仅 linked worktree 根；要求公开 `agentTeam` 投影可用、Team `enabled=true` 且本 Team 无 `in_progress` 遗留任务，否则拒绝且不激活；当前 active 边界属于其他 Team 时拒绝；成功后 `active=true`、`phase=plan`、清空证据与 `lastWriteAt`，并把任务边界水位刷到当前 Team 投影最大数字 task id；保留历史违规；不维护插件写域 |
| `phase` | `phase`: `plan` / `execute` / `verify` / `deliver` | 编排开启时切换阶段；未开启时返回提示 |
| `complete` | — | 要求最后一次改动或违规后有新鲜验证证据；当前 active 边界属于其他 Team 时拒绝；通过后 `active=false`、`phase=deliver`，并按当前 Team 投影刷新任务边界水位，投影不可用时清除任务边界；历史违规保留并提示条数；写任务门禁不依赖 `active` |
| `cancel` | — | 任意目录可用（不 ensure）；当前 active 边界属于其他 Team 时拒绝；重置为默认状态（关闭编排、清空证据），并按当前 Team 投影记录任务边界水位（可在 worktree 内重建边界），投影不可用时清除任务边界；历史违规保留 |

`complete` 的拒绝文案区分两种情况：从未有任何验证证据；最后一次改动或违规之后没有新的验证证据。状态、任务边界、证据与违规按**当前检出根**落盘，主仓与各 linked worktree 各一份互不覆盖；只写 `.dsh-orch/` 下的报告、状态或证据不会让验证证据失效；其它被 `.gitignore` 忽略的文件同样豁免，见 [LIMITATIONS](LIMITATIONS.md)。`orch_mode` 公开 schema 已删除 `scope` 与 `writeScopes`，`state.writeScopes` 也已删除；旧 state 残留字段读取时忽略，下次写入自然丢弃。**写任务门禁**：仅 `orch-executor` 的非豁免工具在 `tools/pre-execute` 被检查，调用者本人须在公开 `agentTeam` 投影中有 `status === 'in_progress'` 的官方任务，且其数字 task id 大于当前检出根 `taskBoundary.watermark`、边界 `teamRoot` 与调用者所在 Team 根一致；缺边界、无高于水位的合法数字新任务、Team 根不匹配均 fail-closed 拒绝（`ORCH_TASK_REQUIRED`），旧 `in_progress` 任务不能授权新任务写入（历史非数字 id 不否决同批合法新任务）；旧 state 缺 `taskBoundary` 仍可读取，但写工具缺边界即拒绝。恢复：Team root 不一致/缺边界/旧任务时由当前执行者所属 Team 的协调者用自身当前 Team root 调 `orch_mode start`/`cancel` 按当前 Team 投影最大数字 task id 重建边界与水位（旧边界 Team 重建无效；目标被他 Team active 占用先结束占用 Team），再新建/claim 新任务；已在 linked worktree 内连续直接做先由协调者 `cancel` 建新边界。`write_scopes` 不参与判断（空/畸形也合格），不要求 `state.active` 或 Team `enabled`，不按路径拦截；执行者可自建/claim 任务。投影服务缺失、抛错、快照 `error`、`failure`、视图缺失或 `tasks` 非数组均 fail-closed 拒绝（`ORCH_TASK_REQUIRED`），`team_task_*` 与只读/控制类工具豁免。任务 `complete`/`release`/owner 变更/删除后下一次写调用立即拒绝且工具体不执行。`write_scopes`/官方 `writeScopeWarnings` 仅 advisory，不阻断、不授权、不限制路径，插件不复制 warnings。受保护分支改动仍由写后快照判失败（`ORCH_WRITE_VIOLATION`）且不回滚；其它路径的真实净变化只使旧证据失效。`read`/`glob`/`grep` 是只读白名单，直接透传不取快照/锁；其余受管工具默认写后快照。`status` 不返回 `requireWorktreeOnParallel`。
## `workspace_active_branches`

根作用域只读工具：回答「这个工作区近 N 日哪些本地分支活跃」。除零工具 `orch-sentinel` 外的六个预设（助理 / 协调者 / 探索者 / 计划者 / 执行者 / 验收者）都可见，不在任何 `preset-tools` deny 名单；哨兵的工具表为空所以看不到；不写任何状态，不依赖当前编排或助理会话。

- **入参**（strict object，无必填）：`workspace_id?` 为宿主工作区 id，解析为默认环境主目录（旧宿主取 `Workspace.path`）；`workspace_path?` 为绝对路径，或相对当前会话有效 cwd（`workingDirectory` 投影优先于 `header.cwd`）；两者都不传用有效 cwd；两者都传必须为同一规范化绝对路径，否则报错。`days?` 为整数 1–365，默认 7；窗口为 `lastCommit >= now - days*86400000`（含边界）。
- **输出**（成功为 JSON 字符串）：`{ workspace: 规范化绝对路径, branches: [{ name, lastCommitAt, worktreePath? }], truncated?: true }`。只列本地 `refs/heads`；`lastCommitAt` 为 ISO8601 UTC（提交者时间）；按 `lastCommitAt` 降序，并列按 `name` 升序；`git worktree list --porcelain` 第一块为主检出，主检出上的分支不带 `worktreePath`，被 linked worktree 检出的分支带该路径且**不排除**；最多 50 条，超过时取最新 50 并带 `truncated: true`，≤50 不出现该字段；0 分支 / 空仓库 / 窗口内无匹配返回 `branches: []`。
- **错误**：非 git、路径不存在 / 不是目录、未知 `workspace_id`、registry 缺失或不支持 `list` 查询、`workspace_id` 与 `workspace_path` 不一致、git 可执行文件缺失 / 超时 / 非零退出等全部返回可读中文错误文本，不抛堆栈。git 调用沿用 `execFile('git', ['-C', repo, ...])`，timeout 5000ms、`windowsHide`、`maxBuffer` 1MB。
- **实现与依据**：`src/guard/worktree.ts` 的 `createActiveBranchesTool`（`now` / `runGit` 可注入供测试）；分支取自 `for-each-ref --sort=-committerdate --format=%(refname:lstrip=2)%09%(committerdate:unix) refs/heads`。助理/协调者用它选 worktree 的 base 并写进任务消息；只读任务也可用它确认要读的分支。`workspaceRegistry` 不加入 `inject`，经 `ctx.get` 可选读取。

## 助理工具（`orch-assistant`）

| 工具 | 参数 | 行为 |
|---|---|---|
| `assistant_answer_question` | `question_id`：主会话通知里的待答问题 id；`answers`：`[{ id, selected: string[], custom?: string }]`，必须覆盖每个原问题且每问恰一项，未知字段/类型/重复或缺失整批拒绝；逐题按 pending 原题校验：`selected` 只能取原题 `options[].label`（并接受 Web 原生剥离的推荐后缀值，如 `方案甲 (Recommended)` 提交 `方案甲`）、不得重复或选选项外标签，无 `options` 的题 `selected` 必须为空，单选 `selected` ≤1，单选 `custom` 与 `selected` 互斥、多选 `custom` 可与已选并存，`custom` 按原生 trim 后必须非空 | 把用户对转发问题的**真实**回答回传并结算原 `ask_user_question` 调用；仅源助理会话、仅一次；未知/过期/非本会话统一报“不存在、已回答或已过期”，不泄露原题；未知字段/类型/重复/缺失或任一题违反原题选项与选择模式规则时整批拒绝、不部分结算并保留 pending 可重试；`custom` 按 Web 原生去首尾空白后回流，用户跳过的 `selected:[]`（无 custom）原样保留，插件不自行生成 |
| `assistant_list_workspaces` | — | 返回有可用目录的已登记工作区 `{ id, title, path }`，最多 100 条；`path` 为默认环境主目录，旧宿主回退 `Workspace.path` |
| `assistant_create_coordinator` | `task`；`workspace_id`（新建必填）；`title?`；`reuse_session_id?`；`agent_preset?`（默认 `orch-coordinator`；纯只读查证传 `orch-explorer`；直接做档传 `orch-executor` 并优先传 `isolation`，未传按 `workspace_active_branches` 兜底；其余写任务省略交协调者）；`isolation?`（仅新建 `orch-coordinator` 或 `orch-executor`：`{ name, from? }`） | 新建指定 preset 的会话、切到完整权限并投递任务，或向已有会话投递；新建协调者时把准确的 `enter_worktree({ name, from? })` 前置块放最前（先进入，再按四档表：直接做档跳过 `orch_mode start/complete`、直接派一个 executor，仍受写任务门禁、主分支/写后守卫与验证约束；其余计划态先 `orch_mode start`，并在官方 Team 创建/分配任务、确保执行者持有本人 `in_progress` 任务后再任何写工作；`write_scopes` 仅 advisory，不按路径拦截）、正文随后；新建执行者时正文开头、隔离要求居中；最后按同一渲染器动态追加向助理会话的回报模板要求：新建 coordinator→〈交付汇报〉（任务可省/交付/验证/风险/后续）、explorer→〈探索回报〉（任务/发现/证据/建议）、executor→〈执行回报〉（任务可省/改动/验证/风险），只有挂载 `session_send_message` 的 coordinator/explorer/executor 得到必须调用句；普通复用按目标 live 当前有效 preset（`agents.get` + `agentPresets.presetForSession(agent.session)`，不读 `session.header.agentPreset`）选 coordinator/executor/planner/verifier/assistant 对应模板，explorer 另保留原生回传段，非 live、未知、缺失或异常回退〈通用回报〉（任务/结论/改动/验证/风险）；未挂载该工具的 planner、verifier、assistant 等复用只给模板字段说明（planner 与 verifier 的子代理结果经结算回投，assistant 与 coordinator 不写盘）；显式补投按失败信封的原创建 preset 还原同一模板与隔离块。任务正文传什么仍逐字投递，正文尽量≤200字，超长详细版由执行者落盘并只引用相对路径（见[消息模板与团队任务卡](ARCHITECTURE.md#消息模板与团队任务卡)）。派发前按根配置 `maxActiveTaskSessions`（默认 4）做并发准入：新建与唤醒空闲/冷复用各占一个名额，向已 running 会话续派不占；参数/工作区/preset/isolation/补投信封校验先于准入，拒绝时不创建、不切换权限、不改名、不投递、不写账本 |

新建成功时返回 `{ sessionId, cwd, permission: 'danger-full-access', title?, reused: false }`，不再有 `worktree` 字段。宿主缺 `permissionPresets` 或切换失败时 `permission` 为 `default` 并带 `permissionWarning`，任务照常投递。`reuse_session_id` 路径不改权限，返回 `{ sessionId, reused: true }`。入参用 zod 可辨识联合校验：复用、新建写会话、新建只读会话三种形态互斥，`agent_preset` 只能是白名单值，互斥参数、未知字段（含旧 `worktree_branch` / `base_branch`）直接由 zod 报错并列出允许值。满额返回**普通文本**而非成功 JSON，以「已达并行任务会话上限（已占用 used/limit）。」开头，说明未创建/未投递/不自动排队、可向运行中任务续派，并指引等已有任务空闲后重试或请用户到「设置 → 智能编排 → 派发并发」调高「并行任务会话上限」，不要立即重试或换会话绕过；`agents` 运行态缺失、方法不可用、抛错或返回畸形时 fail-closed，返回「宿主运行态不可用，无法校验并行任务会话上限，本次未创建会话、未投递任务。」，同样零副作用。

`isolation` 是 transport-only 入参，仅新建 `orch-coordinator` 或 `orch-executor` 可用：服务端不查 git、不预建 worktree、不挑 base、不校验分支存在性，只把模型选定的 `name` / `from` 写进任务消息。新建协调者：有 `from` 的任务消息最前是协调者本人调用官方 `enter_worktree({ name, from })` 新建，省略 `from` 只传 `name` 表示复用已有同名 worktree，未传 `isolation` 给通用兜底（先查 `workspace_active_branches` 选 base，base 以任务正文或用户确认为准，不猜，再 `enter_worktree` 一次）；进入后按四档表决定直接做跳过 `orch_mode start/complete` 或计划态先 `orch_mode start`（直接做仍受写任务门禁、主分支/写后守卫与验证约束），随后才是正文，汇报最后。新建执行者沿用 main 既有格式：正文开头、隔离要求居中（有 `from` 要求执行者自己的会话调用 `enter_worktree({ name, from })` 新建；省略 `from` 只传 `name` 复用；未传给 `workspace_active_branches` 兜底），汇报最后。`orch-explorer`、planner、verifier 不追加；`reuse_session_id`、explorer 或其它不支持 preset 传 `isolation` 报参数错误。普通复用永不注入 enter/隔离块（即便目标当前 preset 是 executor 也不追加兜底隔离）；只有显式补投按失败信封里的原创建角色与坐标调用同一 `isolationInstruction`，还原与原新建同源的隔离块、顺序和回报模板。助理文本约定直接做档优先传 `isolation`，未传时由代码按 `workspace_active_branches` 兜底，不做参数强制校验。每个独立顶层写任务用唯一 name/worktree，同一 worktree 不得被两个独立协调者并发占用；常规协调者派发的子代理继承同一 W 无需再 enter/exit，直派 executor 保留自己的 worktree 工具可自行进入/切换；失败由模型换唯一 name 或处理，不自动清理。工作区写入仍不加锁；并发准入的瞬时名额只保护启动窗口，不是 worktree/文件锁，也不排队。

**复用与补投消息（仅消息组织层）**：新建 coordinator/executor 的会话已创建但首条 `prompt` 失败（返回错误或抛错）时，失败文案保留原错误文本并追加一行确定性补投信封 `[dsh-orch-retry:v1:<base64url(UTF-8 JSON)>]`；载荷只有 `v:1`、原创建 `preset`（`orch-coordinator` 或 `orch-executor`）与可选的 `isolation:{name}` / `isolation:{name,from}`——无 `isolation` 键、仅 `name`、`name+from` 三种形态可区分，`from` 省略不会被补成空串；不含 task、标题、工作区、权限、模型、时间或助理 id。它只生成给模型的可复制用法，不落盘、不建重试表、不自动重试；explorer 首投失败仍只有原通用重试句。显式补投是普通复用调用的一个分支：`reuse_session_id` 不变、仍不能传 `isolation`/`agent_preset`，调用方把整行信封放在 `task` 第一行，换行（`\n` 或 `\r\n`）后原样接原任务正文。助理只在 `reuse` 分支检查 `task` 是否以保留前缀 `[dsh-orch-retry:v1:` 开头：不是则整段按普通复用；是则必须整行匹配、base64url 可严格解码为 UTF-8 JSON、zod strict 校验通过（`v=1`、两写角色之一、`isolation` 仅允许非空 `name` 与可选非空 `from`、无额外键）且剩余正文非空白，否则返回参数错误，先于并发准入、零占位/零 prompt/零账本，不降级为普通投递。合法时只剥外层信封一次，剩余正文不 trim、不转义、不重排、不二次解析（正文自己首行也像信封仍原样保留）。准入通过后显式补投把原创建 preset 与隔离意图交回同一 `taskMessage`/`isolationInstruction`：coordinator 隔离块前置、executor 正文后隔离块居中、最后同源回报模板；不读目标 live 当前 preset、不调用 create/setPreset/rename/model.select/agent_presets.select，只发一条 `mode:'queue'` prompt。显式补投再次失败时本次仍只尝试一次，返回文案再次携带同一可复制信封，允许调用者手动再试；普通无信封复用失败不生成补投意图。信封自描述、无签名、非一次性、不构成鉴权或防重放，只保证「原样带回则确定性还原」，不承诺模型一定照抄或跨失败恰好一次送达。普通复用组装时只读一次 live 当前有效 preset（准入成功后的 `agents.get(id)` → `agentPresets.presetForSession(agent.session)`，异常/缺失/非 live/非字符串/空串/未知均回退〈通用回报〉；`agents` 本身缺失或恒抛错仍由既有 `admitDispatch` fail-closed 拒绝、零投递，不能断言已发通用回报）。

`workspace_id` 必须是 `assistant_list_workspaces` 返回的列表里的原样 id；非法时返回可选路径，不创建会话；`workspace_active_branches` 不在任何 deny 名单，除零工具哨兵外六个预设都可见。工作区选择、复用/新建、preset 分级与是否追问都由模型决定，工具不做启发式匹配。助理预设的 `preset-tools` deny 名单原样保留：写工具、Shell、终端类工具（`terminal_*` / `user_terminal_*` / `exec_command` / `write_stdin` / `cua_run_code`）、`wait_agent`、`orch_mode` 与 `team_task_*`；协调者的 `&readOnlyDeny` 名单也原样保留（写与 Shell、终端类、`wait_agent`、`working_directory`、`plugin_manager`），协调者与执行者都挂官方 `tool-worktree`。四个受管子代理共用窄名单 `&managedRootDeny`，只遮根作用域里的 `exec_command` / `write_stdin` / `terminal_*` / `user_terminal_*` / `cua_run_code` / `wait_agent` / `working_directory` / `plugin_manager`，不遮 `read` / `bash` / `pwsh`，也不遮执行者自己挂载的 worktree 工具；`run_code` 是平台保留传输，不能 deny。名单里的 `cua_run_code` 只针对根作用域继承的同名工具；Desktop 中 dsh-cua 私有 PTC runtime 经 agent-own scope include 注册的 `cua_run_code` 不受 deny/restrict 影响，五个受限助手预设仍可见其 schema，但受限预设直接调用会被程序工具守卫拒绝（见下）。只读三角色与协调者在挂载层只开 `read`（关闭 `write`/`edit`/`apply_patch`，见下表），executor 保留写工具与 `tool-fs` 全开及 worktree 工具；哨兵工具面见下文。助理预设另挂官方 `skill-filesystem` 与 `tool-skill`：只注册 `skill` 按名加载技能正文（默认用户/项目技能目录），不挂 `tool-fs`、没有任意 `read`/写/Shell；`assistant_answer_question` 仅助理可见。工具数量与名单由 `test/platform/cordis-patch-yaml.test.ts` 锁定，真机由 `pnpm run probe` 复核。

`orch-assistant` 的默认工具面：上表三个自有工具、预设挂载的 `skill` 与 `ask_user_question`、根继承的 `workspace_active_branches`。其他根工具（如探针夹具的 `plugin_manager` 或独立插件注册的 `memory_*`）取决于实际宿主组合，编排不提供记忆工具。助理没有任意文件或 Shell 工具，`team_task_*` 与 `orch_mode` 也不可用；Desktop 专属程序工具的可见与执行边界见下文。

## 子会话提问转发（`ask_user_question`）

主会话助理派发链上的会话（直派协调者/探索者/执行者，以及它们经官方 `subagent` 派出的探索者/计划者/执行者/验收者和更深后代）调用 `ask_user_question` 时，插件在 `tools/execute` 最外层截住：不调用宿主 ask 本体、不弹本地卡片、不拿受管根锁，而是把原题（标题、正文、全部选项及说明、多选、来源 preset 与会话 id、`question_id`）作为 `orchestrator-question-forward` 通知投递给源助理，并明确标注“不是用户指令、回答或授权”。归属取派发账本最新直接边（进程内待确认边优先）；祖先只在 `origin:'subagent'` 时沿宿主 `parentSession` 上溯，`side`/`rewind`、手工根、无账本/坏账本、主助理自身都不拦，原样走宿主原生路径（子代理仍得到 `DELEGATED_CALLER`）。主助理收到通知后用自己的原生 `ask_user_question` 向用户确认，再用 `assistant_answer_question` 回传真实回答；插件只结算源助理一次合法整批，成功结果与原生的 `{answers}` 同形。投递失败、超时（默认 30 分钟）、`AbortSignal` 取消、主会话销毁或插件卸载一律返回 `isError` 的“未得到用户回答/未转发，不得视为同意、跳过或授权”，绝不生成 `selected:[]` 冒充用户跳过；超时/取消会中止投递信号以阻止迟到通知，已跨过宿主 `controller.prompt` 入口检查的消息仍可能稍后入箱，见 [LIMITATIONS](LIMITATIONS.md#提问转发)。待答只在进程内存、不跨重启，也不兼容把 `tool-ask-user` 改成 timed 模式。

协调者、探索者与执行者因此都挂载官方 `dsh-tool-session-control`，用 `session_send_message` 向发起任务的助理会话回报。8 种回报模板的目录/选择/渲染在纯模块 `src/roles/communication.ts`：均以可选「任务」（实际 task id 如 `task-17`，多任务如 `task-3`、`task-5`，无关联省略）为首字段——`task-brief` 任务单（任务/目标/范围/验收/边界，派发/非任务板）、`exploration-report` 探索回报（任务/发现/证据/建议）、`plan-summary` 计划摘要（任务/判断/依据/方案/待定）、`execution-report` 执行回报（任务/改动/验证/风险）、`verification-report` 验收回报（任务/结论/证据/复现，结论含 `VERDICT`）、`progress-heartbeat` 进度心跳（任务/阶段/进度/阻塞）、`delivery-report` 交付汇报（任务/交付/验证/风险/后续）、`general-report` 通用回报（任务/结论/改动/验证/风险，回退/显式通用）。五型团队任务卡只是提示层的 `description` 写法约定（没有运行时目录、选择器或渲染器）：explore/plan/execute/verify/general 分别对应 exploration-report/plan-summary/execution-report/verification-report/general-report，首行 `【<中文任务卡名>｜回报：<模板名>（<report id>）】` 后按字段顺序输出，空可选边界省略，按角色默认（explorer/planner/executor/verifier→explore/plan/execute/verify，其余→general）；模板/任务卡/≤200字均为提示软约束，不解析不校验不截断，超长报告由 explorer/planner/verifier 用 preset 级专用 `orch_write_report({slug,content})` 写当前 W 根 `.dsh-orch/reports/<role>-<slug>.md`（仅三者可见、执行时按真实 preset 再校验、独占不覆盖、防穿越/链接、仅写报告），executor 继续用常规写文件工具写 `executor-*.md` 并只引相对路径；assistant/coordinator 不写报告或项目文件；详见[消息模板与团队任务卡](ARCHITECTURE.md#消息模板与团队任务卡)。

## 各角色工具面

| 工具 | 协调者 | 探索者 | 计划者 | 执行者 | 验收者 | 来源 |
|---|:-:|:-:|:-:|:-:|:-:|---|
| `orch_mode` | ✓ | ✓ | ✓ | ✓ | ✓ | 本插件（五个编排角色都能看到；仅协调者可写，四个受管子代理仅 `status`） |
| `workspace_active_branches` | ✓ | ✓ | ✓ | ✓ | ✓ | 本插件（根作用域只读工具；除零工具 `orch-sentinel` 外六个预设含助理都可见，不在任何 deny 名单） |
| `orch_write_report` | — | ✓ | ✓ | — | ✓ | `src/roles/report-write.ts` 预设级插件（仅 explorer/planner/verifier；参数只有 `slug`/`content`，自动独占写当前 W `.dsh-orch/reports/<role>-<slug>.md`，不覆盖/防穿越链接/≤256KiB；仅报告，不改源码/配置/状态；非全局根工具） |
| `subagent` / 子代理控制 | ✓ | — | — | — | — | `dsh-tool-subagent` / `dsh-tool-subagent-control`（协调者遮掉 `wait_agent`，派发后结束回合） |
| `team_task_*` | ✓ | ✓ | ✓ | ✓ | ✓ | `dsh-agent-team` + `dsh-tool-agent-team`：Team 模式开启时按 Agent 下发，根与全部后代子代理可见（`defaultEnabled`）；助理行单独 deny |
| `session_send_message` | ✓ | ✓ | — | ✓ | — | `dsh-tool-session-control`（向助理会话回报） |
| `ask_user_question` | ✓ | ✓ | ✓ | ✓ | ✓ | `dsh-tool-ask-user`（五个编排角色均挂；仅助理派发链的调用被转发到源助理，主助理自身/手工根/无归属沿用宿主原生语义） |
| `schedule_*` | ✓ | — | — | — | — | `dsh-tool-schedule` |
| `present` | ✓ | — | — | ✓ | — | `dsh-tool-present` |
| `read` / `write` / `edit` / `apply_patch` | 仅 `read` | 仅 `read` | 仅 `read` | 四者 ✓ | 仅 `read` | `dsh-tool-fs`（协调者与只读三角色在挂载层只开 `read`、关闭写文件工具；executor 全开，写前检查本人 `in_progress` 任务、任务水位与 Team 根，路径不拦，受保护分支靠写后快照） |
| `glob` / `grep` | ✓ | ✓ | ✓ | ✓ | ✓ | `dsh-tool-fs-search`（协调者与只读三角色同构，`sampleOverCapGlobResults: false`） |
| `bash` / `pwsh` | — | ✓ | ✓ | ✓ | ✓ | `dsh-tool-bash` / `dsh-tool-pwsh`（按平台二选一；后台与超时转后台关闭） |
| 终端类、`exec_command`、`write_stdin`、`wait_agent`、`working_directory`、`plugin_manager` | — | — | — | — | — | 根作用域外部工具（是否在根注册取决于宿主版本与组合）；协调者与四个受管子代理用 `preset-tools` deny 遮掉；名单里的 `cua_run_code` 只遮继承的同名根工具 |
| `cua_run_code`（Desktop `0.4.0-rc.1`） | 可见，执行被拒 | 可见，执行被拒 | 可见，执行被拒 | 不受编排守卫限制 | 可见，执行被拒 | dsh-cua 注册在 Agent 自身作用域，非继承工具；助理同样可见但不能执行，哨兵由空 native 根隐藏 |
| `enter_worktree` / `exit_worktree`（0.2.x：`create_worktree`） | ✓ | — | — | ✓ | — | `dsh-experimental-tool-worktree`（协调者与执行者各挂一行；其余角色默认不挂） |
| `web_fetch` / `web_search` | — | ✓ | ✓ | ✓ | — | `dsh-tool-web` |
| `skill` | ✓ | — | ✓ | ✓ | ✓ | `dsh-tool-skill`（助理预设另挂 `skill-filesystem`+`tool-skill`，仅加载技能正文；验收者只读加载随包 `skills/worker`（`verifier-protocol`）、`skills/principles` 与 `skills/workflows`） |
| `todo` | — | — | — | ✓ | — | `dsh-tool-todo`（四个受管子代理都不挂 `tool-jobs`，无 `job_*` 与后台 Shell） |

协调者挂只读 `tool-fs`（`read`）与 `tool-fs-search`（`glob`/`grep`），仍不挂写/编辑/Shell/`wait_agent`：读代码可自查；追问或深挖默认新派 fresh 探索者（附原任务单、上轮发现报告路径与 file:line）；需要先计划时派 `orch-planner`。判级四档表与直接做/计划态契约以协调者开工加载的 `orch-execute`「判级四档表」为唯一真源（直接做＝一份交付/一处连贯改动/无设计取舍/一个明确验收命令/范围有界，跳过 `orch_mode start/complete`、不建任务图、不加载 `orch-plan`，但仍受写任务门禁、主分支/写后守卫与真实验证约束）。**直接做边界与破坏性**：不 `start`/`complete` 时任务水位靠 `enter_worktree` 成功建立（在进入目标根时按当时 Team 投影最大数字 task id 记 `taskBoundary`）；已在 linked worktree 内无法再 enter 时先 `orch_mode cancel`（任意目录可用，按当前 Team 投影刷新水位）再派新任务；同一 worktree 连续第二个直接做前先 `cancel` 建新水位，否则旧任务 id ≤ 水位、缺边界均 fail-closed 拒写；缺边界/旧任务/Team 根不一致时由当前执行者所属 Team 的协调者用自身当前 Team root 调 `orch_mode start`/`cancel` 重建边界与水位（旧边界 Team 重建无效；目标被他 Team active 占用先结束占用 Team），再新建/claim 新任务。默认流程协调者先 `workspace_active_branches` 选 base 再 `enter_worktree` 一次进入唯一 W，活动编排期间 exit 被拒，complete/cancel 后放行；协调者已在 linked W 时二次 enter/create 被拒。执行者同样保留官方 worktree 工具，常规由协调者派发时继承同一 W 无需再 enter/exit，助理直派（含直接做）时用 `isolation` 要求执行者自己进入/切换；任何角色 enter/create 前都先 ensure 全局 ignore。探索者、计划者与验收者不挂 `write`/`edit`/`apply_patch`（仅 `read` + `glob`/`grep` + 平台 Shell 探索/验证）；它们保留平台 Shell，写入不被写任务门禁或路径后检拦截（只读角色残余面），但真实净变化使旧证据失效、受保护分支改动由写后快照判失败且不回滚；它们不是安全沙箱。执行者始终保留写文件工具与 Shell；调用非豁免写工具前须持有本人 `in_progress` 官方任务（可自建/claim）且其数字 task id 高于当前任务水位、边界 Team 根一致，缺边界/旧任务/投影缺失时在 `tools/pre-execute` 拒绝且不执行（`ORCH_TASK_REQUIRED`），有任务时可写任意路径，`write_scopes` 仅 advisory。主分支保护始终对受管子代理生效（仅 `protectDefaultBranch: false` 关闭）。`read`/`glob`/`grep` 白名单跳过快照/锁；其余默认写后快照。`working_directory` 对协调者与四个受管子代理都遮掉，避免会话 cwd 漂移。

**原生 PTC 与 Desktop CUA 是两个入口。** `run_code` 来自官方 PTC 根；六受限预设在 Loader 可见宿主 native 行时挂更近的 native 根，隐藏原生 `run_code`。执行者继承宿主根：默认 native 有直接文件和 Shell 工具，PTC 根下由 `run_code` 提供绑定。`preset-tools` 不过滤 Agent 自身注册的 `cua_run_code`；六受限预设的执行守卫限制两种入口，错误码和哨兵的可见性见[已知限制](LIMITATIONS.md#后检不是沙箱)。

## `orch-sentinel` 零工具审视者
独立临时预设不注册自有工具。DSH `0.4.0-rc.1` 用官方 native 根的 `allow: []` 隐藏所有工具（含 Agent 自身的 CUA）；旧宿主无此能力时 `sentinel-surface` 仅遮继承工具。它不在协调者或助理派发白名单、受管子代理集合或看门狗表内，只由独立运行时 `orch-sentinel-runtime` 经 `subagents.startActivation(..., delivery:'caller')` 启动。它仅输出严格 JSON 发现，不面向用户、不调工具、不改任务；运行时插件不注册模型工具，也不同于该预设。

## 官方 Team 板工具

协调者用官方 Team 工具维护任务图，插件不包装、不存储：

| 工具 | 用途 |
|---|---|
| `team_task_create` | 建任务：`subject` / `description` / `blocked_by` / `write_scopes` 等原生字段（schema 不改）；`subject` 写动作开头短标题；`description` 按角色五型任务卡约定书写（explore 问题/范围/证据要求/边界→探索回报；plan 决策/约束/交付/边界→计划摘要；execute 目标/交付/验收/边界→执行回报；verify 复核对象/通过标准/复现要求/边界→验收回报；general 目标/范围/验收/边界→通用回报），首行 `【中文卡名｜回报：模板名（report id）】`，边界可省、未知 key 忽略；`write_scopes` 是官方任务范围声明，仅 advisory（不是锁，也不是插件授权来源），探索/计划/验收建议 `[]`，执行/通用按任务填写；`blocked_by` 只放前置 task id；派发消息仍≤200字软约束 |
| `team_task_update` | 用原生动作维护状态/owner/依赖：claim、release、complete、edit、set_dependencies、reassign、delete 等；带 `expected_revision` 做 CAS。Lead 用 `reassign`（可先 `edit`）把任务交给具名执行者；执行者可通过官方 claim/create/reassign 自授权，插件不再以 `claim`/`write_scopes` edit 或 Lead 身份拒绝，`team_task_*` 在写任务门禁中豁免。任务 `complete`/`release`/改派/删除后，下一次非豁免写工具调用被 `ORCH_TASK_REQUIRED` 拒绝且不执行。status/owner/ready/revision/writeScopeWarnings 由 Team 板维护，不写进 subject/description |
| `team_task_list` / `team_task_get` | 读任务板或单任务的任务视图：`id` / `revision` / `subject` / `description` / `status` / `owner` / `blockedBy` / `writeScopes` / `ready` / `writeScopeWarnings`；`blocked_by` 与 `write_scopes` 是写工具入参；插件不镜像任务板 |

任务板是任务图与任务范围的唯一真源；官方 `team_task_*` schema 不改、无自定义字段，任务卡只是 description 的提示层写法约定（没有运行时渲染器）。`write_scopes` 的官方重叠 warning 只对 pending/in_progress 对照其他 in_progress 动态派生，可能漏报 pending-pending 或大小写等价路径，不阻断、不主动推送、不持久化；插件不复制告警、不按路径拦截、也不以 warning 当授权。写任务门禁只从公开 `agentTeam` 投影检查调用者本人是否有 `in_progress` 任务、任务 id 高于当前边界水位且同 Team root（投影读取链与 fail-closed 见 [ARCHITECTURE](ARCHITECTURE.md#状态与状态根)）；插件 state 只存 `active` / `phase` / 任务边界 `taskBoundary` / 证据与违规。

## 技能

| 预设 | 技能目录 | 技能 |
|---|---|---|
| 协调者 | `skills/coordinator`、`skills/planner`、`skills/worker` | `orch-execute`（开工先加载：四档判据唯一真源、波次、fresh worker/续派、任务板与回报路由）、`grill-me`、`orch-memory`（仅可见 `memory_*` 工具时）、`orch-plan`（先计划档规划流程）、`orch-model-routing`（未配置静态路由时按任务难度自选模型与思考强度，按需加载）、`orch-verify`（按需复核与交付汇报，验收口径引用 `verifier-protocol`）、`plan-protocol`、`executor-protocol`（核对执行者门禁/自测）与 `verifier-protocol`（验收口径） |
| 计划者 | `skills/planner` | `plan-protocol`（机制分析、不变量、计划草稿） |
| 执行者 | `skills/worker` | `executor-protocol`（写任务门禁、隔离、真实自测、〈执行回报〉结算与长报告落盘） |
| 验收者 | `skills/worker`、`skills/principles`、`skills/workflows` | `verifier-protocol`（开工先加载：审查维度、证明口径与〈验收回报〉）；按需加载 `principle-laziness-protocol` 等原则与工作流，并用 `skill` 加载项目 `.dsh/skills/verify-<app>` 复跑 |
| 协调者 / 计划者 / 执行者 / 验收者 | `skills/principles`、`skills/workflows` | principles：`engineering-principles`（原则索引与署名约定）与 24 个 `principle-*` 叶子原则；workflows：`bug-fix`、`perf-issue`、`prototype`、`throughput-checkpoint`、`refactor`、`create-verification-skill` 及 poteto 原版辅助技能 `architect`、`tdd`、`benchmark-checklist`、`why`、`typescript-best-practices`（按任务或需要加载） |

技能由官方 `skill-filesystem` 发现、`skill` 工具按需加载；正文不进系统提示，只有名称与描述出现在技能目录。用户本地技能（`~/.agents/skills`、项目 `.agents/skills` 等）仍按宿主规则合并。

七个预设的 persona 只留核心决策与安全不变量，细节下放：assistant 不随包专属技能，但挂官方 `skill-filesystem`+`tool-skill`（默认用户/项目技能目录）只读加载技能正文，不挂 `tool-fs`、无文件读写/任意 `read`/Shell 工具（额外根工具取决于实际宿主组合），返回的 `resourceBase` 只是位置不能打开附件；分级、工作区/base、isolation、续派与汇报细则都在 `src/roles/assistant.ts` 的工具 description 与 schema；协调者挂载 `skills/coordinator`、`skills/planner`、`skills/worker` 与共享目录，判级四档表与执行契约统一在开工加载的 `orch-execute`，执行者门禁在 `executor-protocol`、验收口径在 `verifier-protocol`，协调者与计划者共用 `plan-protocol`；explorer 不挂技能，只读检索/证据分级核心自含 persona；verifier 挂官方 `skill-filesystem`+`tool-skill` 只读加载随包 `skills/worker`、`skills/principles` 与 `skills/workflows`（不新增写文件/Shell 能力），审查维度、证明口径与回报规则统一在 `verifier-protocol`（persona 要求开工先加载），最小改动参考 `principle-laziness-protocol`（非体量阈值），技能不可用时不假装已加载；sentinel 不挂技能，只保留三把尺与 JSON 纪律，协议细则随运行时数据包发送。

## 旧工具

`task_create` / `task_query` / `task_message` / `task_report` / `plan_save` / `artifact_save` / `memory_note` / `read_workspace` / `capability_pack` 等旧工具**已删除**。任务图改用 `team_task_*`，派发改用 `subagent`，执行者回报用子代理自身结果；迁移说明见 [README「从 0.55.x 升级」](../README.md#从-055x-升级)。
