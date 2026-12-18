# 已知限制

本文件只记录 v1 当前实现的真实边界，不是待办清单。改实现前先读对应章节。

## 单仓同根

- 编排状态落在**当前检出根**的 `.dsh-orch/`：主仓与每个 linked worktree 各自一份，互不覆盖；协调者进入 W 后其子代理继承同一 W 共享该 W 的状态与证据。写域不存这里，唯一来源是官方 Team 任务板（每个 root 自有任务图，不随 W 状态文件复制）。不同独立顶层任务各占唯一 W，并行互不影响；同一 W 被两个独立协调者并发占用不在支持范围内（约定 + 二次 enter 守卫拒绝）。
- 状态根从有效 cwd（`workingDirectory` 投影优先于 `header.cwd`）向上找 `.git`，命中 linked worktree 根就是该 W，不折回主仓。子目录会话能找到根；不在任何 git 仓库内的目录会退回起始目录，状态就落在那里（只能 `status`/`cancel`，写动作被拒）。
- 非 Git 目录（或 Git 不可用）：受管子代理的非白名单根调用在 before 快照就失败，工具不执行并返回 `ORCH_POSTCHECK_UNAVAILABLE`（fail-closed）；`read`/`glob`/`grep` 白名单不取快照，空写域也成功。普通目录/主仓不能作为 orch_mode 写动作的状态根，也不降级回共享主仓状态。
- 裸仓库（`.git` 是目录但没有 `HEAD` 或是 bare 布局）只做到不抛错，不保证 worktree/分支判定可用。

## 后检不是沙箱

- 写域与主分支保护是**执行后 Git 净变化后检**，不是前置拦截、不撤改：越界或只读时调用已经执行，文件、提交与其它副作用都保留，只是调用结果被改成失败（`ORCH_WRITE_VIOLATION`）。真正的安全边界仍是宿主权限与沙箱；本插件只保证“事后能发现并在结果里判失败”。官方 `write_scopes` 本身仅是 advisory，官方 `writeScopeWarnings` 不授权也不阻断，强制来自本插件后检。
- 只覆盖**本 Git 仓库内可见的净变化**：被跟踪/未跟踪且未忽略的路径内容、HEAD、index、本地 `main` / `master` tip。不覆盖仓外文件、网络、`git push` 或远端、包管理器全局安装、派生后台进程/守护进程、其它分支引用的单独变化、子模块内部改动、`.git` 内部秘密/配置，以及调用返回后才落的异步副作用。四个受管子代理关闭了 Shell 后台与 `tool-jobs`，但 `node -e` 等脚本自行派生的进程仍可能在调用返回后改仓库，后检只看到调用当时的快照。
- **`.gitignore` 忽略的文件一律豁免**（对 status 条目 `check-ignore --no-index`）：这包括已跟踪但匹配 ignore 规则的文件——按用户口径，只要匹配 ignore 就不计受管写入，即使它曾被 force-add 或属于源码/测试。不要用 ignore 规则来“保护”必须受管的文件。
- 路径段含 `.dsh-orch` 的文件**永远豁免**（不论仓库是否忽略该目录）：插件状态、证据、违规日志与子代理报告都不进写域、不使证据失效；每个 W 的 `state.json` 只影响该 W。`read`/`glob`/`grep` 白名单直接 `next()`，不取状态、不加锁、不快照、不检查变化；其余工具（Shell/写/未知）仍前后快照后检。
- **全局 git ignore**：插件在**任何角色** `enter_worktree`/`create_worktree` 与 W 内 `orch_mode start/phase/complete` 前幂等 ensure 全局 ignore 含 `.agents/` 与 `.dsh-orch/`，不改用户 git 配置键、不改仓库本地 `.gitignore`：优先用 `git config --global --includes --type=path --get-all core.excludesfile` 的最后非空值（相对路径按目标检出根解析），未设置则回落 `$XDG_CONFIG_HOME/git/ignore` 或 `~/.config/git/ignore`；只追加缺失规则，保留 BOM/CRLF/无尾换行/注释/负向规则，同进程单飞。ensure 失败时进入/start 被拒，不静默退回本地 ignore；`status`/`cancel`/只读工具不 ensure。
- 写域比较按字面路径，不解析符号链接、bind mount、Windows junction；指向同一实体的两个路径会被当成不同目标。
- 只在根调用结束后比较：一次调用期间的中间状态不回放，看不到的副作用（见上）不抓；快照指纹只覆盖 `git status` 列出的路径与内容。
- `preset-tools` 的 deny 是**预设层名称过滤**，不是权限锁。四个受管角色与协调者只遮住已知根作用域外部工具（`&managedRootDeny` 不含任何写文件工具名，也不含执行者自己挂载的 worktree 工具；executor 保留 `tool-worktree`，协调者也挂一行，其余角色不挂）。只读三角色在 `tool-fs` 挂载层关闭 `write`/`edit`/`apply_patch`（静态不可见），但仍保留平台 Shell（`pwsh`/`bash`，探索与验证必需）；Shell 写入、未知/新工具仍只靠执行后 Git 后检发现，它不是前置阻止。executor 保留写文件工具，由 `state.active` + 官方 Team 任务即时授权，空写域/未 active/Team 不可用不能靠静态 deny 表达。
- PTC 与程序工具执行边界：原生 PTC 程序入口 `run_code` 属官方 `@deepseek-ai/dsh-tool-registry-ptc`；Desktop 上真实可见的 `cua_run_code` 则来自 dsh-cua 私有 PTC runtime，经 agent-own scope include 注册，不是根作用域继承工具。平台 `restrict` 不能命名或 deny `run_code`，也遮不住 agent-own 注册的 `cua_run_code`。assistant/coordinator/explorer/planner/verifier/sentinel 六个受限预设各条件挂官方 `@deepseek-ai/dsh-tool-registry-native`，启用条件改为探测 Loader 可观测的宿主 native 行（顶层宿主行 `@deepseek-ai/dsh-tool-registry-native`），避免依赖条件处模块解析；有该行的 0.3+ 宿主以自身 scope 的最近 native 根隐藏原生 `run_code`（默认 native 与隔离 PTC overlay 实测），缺该宿主行时条件禁用、保留 0.2.x 兼容，不宣称修复该层。executor 有意保留宿主根：默认 native 宿主下直接写/Shell，真实桌面 request/header 与其他五受限一样无原生 `run_code`；外层 unscoped PTC overlay 时才继承原生 `run_code`，保留脚本执行能力。dsh-cua 的 `cua_run_code` 不受预设 `deny`/`restrict` 影响，五个受限助手预设的模型仍可见其 schema（真实桌面会话 request/header 与大量调用实测）；插件没有宿主过滤 agent-own 工具的 API，所以模型可见不等于可执行：`tools/execute` 最前层的程序工具守卫对六个受限预设直接调用 `run_code` 或 `cua_run_code` 返回失败（错误码 `ORCH_PROGRAM_TOOL_DENIED`，文案说明受限预设不得直接调用程序执行工具；不执行 `next()`、无副作用），executor/非编排预设放行。它是 native 根之外的额外执行层防线，不改变可见工具面。只读三角色仍保留平台 Shell，禁的是 PTC/程序执行入口而非移除 Shell；Shell 写入仍靠后检发现而非前置阻止。`orch-sentinel` 用条件 native 根加 `sentinel-surface` 的 `restrict({ allow: [] })` 隐藏全部继承工具、工具表为空，程序工具守卫同样覆盖它。
- `block` 会用 `ORCH_WRITE_VIOLATION` / `ORCH_POSTCHECK_UNAVAILABLE` 覆盖原工具错误的结构化 `info`（反馈正文仍保留原结果状态与输出）；依赖原错误码的分支拿不到原码。程序工具守卫不依赖宿主 `post-execute`，直接返回 `ORCH_PROGRAM_TOOL_DENIED`。
- 有效写域只取官方 Team 任务板：仅 `state.active` 且服务可用时，取 `ownerId === 调用者 id && status === 'in_progress'` 的多个任务 `write_scopes` 并集；pending/completed/他人任务不授权，`[]` 只读。仅接受官方已规范化的相对 W 根前缀，畸形、绝对、盘符、`..`、空段、反斜杠或非字符串项不授权。授权按调用者 Session id，不按 preset 默认；同一调用者多个 in_progress 任务取并集。
- **官方 advisory 告警的盲区**：`writeScopeWarnings` 只对 pending/in_progress 任务对照其他 `in_progress` 任务动态派生，不比较 pending-pending、completed，也不比较未来才会并行的声明；`scopesOverlap` 按字符串前缀/路径组件做 ASCII 字面比较，大小写不同、`a/../b` 类语义等价、符号链接/Windows 别名、未规范化历史数据等可能不告警。官方仅 advisory：不阻断保存/认领、不主动推送、不持久化 warning，插件不复制也不把 warning 当授权；重叠是否并行仍由 Lead/执行者按提示自行串行，真正越界由插件后检发现。`release`/`complete`/owner 变更后授权即时撤销；服务缺失、disabled、isEnabled/listTasks 抛错、未建板或无本人 in_progress 一律只读。重启需同时恢复官方 Lead 日志中的任务与插件 `state.active`，缺一只读；`start` 仅在本 Team 无遗留 in_progress 且 Team 可用时允许，避免旧任务写域复活。
- 角色判定（`src/guards.ts` 的 `presetOf`，供 `orch_mode`、worktree 导航、程序工具/自授权/写域后检与证据资格、状态卡、报告通道、看门狗使用）优先读 `agentPresets.presetForSession(session)` 的有效投影；服务或方法缺失、返回 null/空/非字符串、读取抛错时回退 `session.header.agentPreset` 这一创建时值，这类降级场景仍可能按旧 preset 判定、不能反映之后切换。哨兵保留自身独立的严格投影门禁，取不到有效值即跳过或取消，不继承 header 回退；提问转发的主助理身份与来源标签仍读创建头（PR #63 原实现，未纳入本次修复）。

## 证据门禁

- 只认可白名单里的验证命令（`pnpm test|typecheck|build|lint`、`pnpm check:*`、`npm/yarn test`、`node --test`、`tsc`、`vitest`、`jest`、`pytest`、`cargo test`、`go test`）。自定义脚本名不在名单里，即使它跑了完整测试也不会产生证据。
- 证据依据工具名与命令文本判定，不解析输出；前台、未超时、未中止且 `exitCode === 0` 即记录。命令内部吞掉失败（`|| true`）仍会被当成通过。
- 只有 `orch-executor` / `orch-verifier` 调用 `bash` / `pwsh` 才记证据；协调者或其他预设跑同样的命令不记。`run_in_background: true`、超时、中止或工具自身失败都不记证据。
- 任何非豁免的真实净变化都会让旧证据失效，包括删除、提交、越界改动或无意义写入（改注释、格式化）；同内容重写与 `.dsh-orch/`、ignore 文件不算。门禁只保证“写入或违规之后重新验证过”，不保证验证覆盖了改动。
- 证据最多保留 50 条；`lastWriteAt` 之后的证据才算新鲜。`subagent/end` 只用于看门狗销档，不更新状态（`lastSubagentEndAt` 仅为旧文件兼容保留）。

## 消息模板与团队任务卡

- 消息模板与团队任务卡目录/选择/渲染（8 模板、5 型 explore/plan/execute/verify/general 任务卡）、可选任务 id、正文尽量≤200字与超长转 `.dsh-orch/reports/<slug>.md` 都只是编排插件内部提示词、persona、技能、工具描述与文档里的软约束，不是新协议、新服务或官方 Team schema 变更：服务端不解析、不校验、不截断、不拒绝，也不会因超长、选错模板/任务卡或漏字段拦消息；模型仍可能不按卡片/模板或漏报、漏调 `session_send_message`。任务板 `description` 只是按任务卡渲染的持久草案，`subject`/`description`/`write_scopes`/`blocked_by`/status 等原生字段仍由宿主 Team 板维护，卡片不强制、不校验；旧四字段仅通用回报/回退，生产运行时不解析任务正文或读 `state.phase` 选模板（见[消息模板与团队任务卡](ARCHITECTURE.md#消息模板与团队任务卡)）。verifier 新增的改动量评估与项目规范符合度审查由常驻 persona、运行时状态卡护栏（`src/prompt.ts` 的 ROLE_HINT 输出稳定维度 `change-size` / `project-standards`，仅 verifier 携带）与技能引用共同承载，仍只是提示软约束：不解析 diff 指标或规范条文、不校验也不硬门禁，模型仍可能漏审或只列观察不判 FAIL；只读边界不变。
- 只读与报告写盘边界：assistant/coordinator/sentinel 不写报告或项目文件，只能引用已有报告或让 executor 写（助理根继承的既有 `memory_*` 只写宿主记忆存储；`plugin_manager` 等根工具取决于宿主组合，见 [TOOLS](TOOLS.md#助理工具orch-assistant)）；explorer/planner/verifier 仍无 write/edit/apply_patch、源码/配置/状态只读，唯一新增通道是 preset 级专用 `orch_write_report({slug,content})`：仅这三者工具面可见且执行时按真实 preset 再校验；自动独占写当前 W 的 `.dsh-orch/reports/<role>-<slug>.md`（slug 1–64 位小写 kebab，不含角色/保留前缀与 .md、非 Windows 设备名；content 完整 UTF-8 Markdown、trim 非空、无 NUL、≤256KiB，原样写入），返回相对 path/bytes/sha256；临时文件完整写入后用同目录硬链接原子发布最终名，同名/链接/穿越拒绝且清理临时名。报告仅 md、位于 gitignore 的 `.dsh-orch`，不进 commit/tag/tarball；正常写域后检豁免 `.dsh-orch`，报告写入不使证据 stale、不刷新 lastWriteAt、不记违规，也不产生写域授权，不能写 state/evidence/violations/源码/配置；executor 继续用常规写文件工具写 `executor-*.md`。工具在进程内串行受根锁保护；残余 TOCTOU（同用户恶意并发替换父目录）不是沙箱边界。planner 完整计划草稿与 verifier 完整独立验收报告仍可超 200 字但仍先给短摘要（任务板任务首字段可填实际 task id，无关联省略）；不为字数删证据。

## 编排边界

- 插件状态只有 `active`、`phase`、证据与违规记录（`state.writeScopes` 已删除，旧文件残留只读忽略、不迁移），没有任务队列、自动派发、重试或看板；任务图与写域归官方 Team 板，进度仍靠协调者自己读板与子代理结果。本地进度心跳与默认关闭的独立哨兵提醒只是日志驱动的只读催办/建议，不写入任务状态，也不能替代协调者汇报。
- `phase` 是提示与状态卡字段，不产生额外拦截；忘记切换阶段不会阻止工具调用。
- `start` 会清空旧证据与 `lastWriteAt`，并要求官方 Team 可用且无遗留 in_progress 任务；`complete` 置 `active=false`、`phase=deliver`；`cancel` 重置其余插件状态；三者都保留 `violations` 历史（`state.violations` 与 `.dsh-orch/violations.jsonl` 追加，上限 50，超过丢最旧）。三者都不维护写域。没有历史状态回放或自动清理审计。
- 每个检出根一个编排状态：同一 W 内的并行子代理共享 `active` 与证据（不按任务再分）；不同 W 各自独立。写域由官方 Team 任务归属即时决定，可按任务并存但相邻/重叠任务会影响同一仓库；没有按任务的插件状态隔离。
- 没有自动合并：worktree 里的改动不在用户工作树，是否合并、何时合并由人和协调者决定。官方 worktree 插件不提供合并工具。

## 官方插件依赖

- 子代理、任务板、worktree、技能、文件与 Shell 工具全部来自官方插件。某个官方插件被裁掉或版本不兼容时，对应能力直接消失；本插件没有替代实现。
- `team_task_*` 需要官方 `dsh-agent-team`。Team 未启用时协调者没有任务板，只能靠 `subagent` 直接派活；此时 `orch_mode start` 拒绝，受管子代理即使 `state.active=true` 也一律只读（fail-closed）。官方 Team 工具结果里的 owner 名仅是 `ownerId` 的展示映射，插件授权比较原始 `ownerId`。
- worktree 工具挂载在协调者与执行者预设（0.3.0+ 为 `enter_worktree` / `exit_worktree`，0.2.x 为 `create_worktree`）；默认流程协调者先进入一次、常规派发的 executor 继承 W 无需再 enter/exit，但 executor 仍保留工具以支持助理直派自行进入/切换，导航守卫不 blanket 拒绝受管子代理。协调者已在 linked worktree 时二次 enter/create 被拒，活动编排期间 exit 被拒（complete/cancel 后可退出），该守卫仅作用于协调者 preset，不误伤直派 executor。任何角色 enter/create 前都先 ensure 全局 ignore；本包配置目录 `<repo>/.agents/worktrees`（宿主可改），由全局 ignore ensure 保护。Git 缺失、权限不足或路径冲突时由官方插件报错，本插件不降级。
- 技能目录指向 npm 包内 `skills/`。插件被 `link:` 安装、包被移动或文件缺失时技能目录为空，编排仍可用。verifier 的 `skill` 工具也依赖官方 `skill-filesystem`/`tool-skill` 与随包 `karpathy-guidelines`，缺失时只是无法加载，不扩大写权限。

## 助理与会话入口

- 完成回报完全依赖模型遵守首条任务里的固定要求：协调者必须调用 `session_send_message`。漏调时助理会话不会自动收到结论；服务端没有完成监听、看门狗或重试桥。助理会话已归档时宿主直接拒收。
- 完整权限只在**新建**协调者会话时设置，复用已有会话沿用其当前权限；手动新建的协调者会话也是默认权限，需要在会话权限里自行切到 `danger-full-access`。
- 完整权限对协调者自身没有直接作用（它没有 Shell 与写工具），实际影响的是它派出的子代理：子代理拿到 `danger-full-access` 沙箱与 `approval: never`，不再弹审批。只读三角色挂载层没有写文件工具但保留 Shell；executor 保留写文件工具，主分支保护始终生效（仅 `protectDefaultBranch: false` 关闭），写域按 `state.active` 与本人 in_progress 官方任务即时授权并在执行后判定，不是权限隔离。
- 助理只判断「哪个工作区、复用还是新建、要不要问用户」，不做任务拆解；任务图仍归协调者与官方 Team 板。
- 服务端不检测同工作区写冲突、不排队也不预建 worktree：`isolation?: { name, from? }` 可用于新建协调者或执行者且是 transport-only（不查 git、不校验分支存在性）。新建协调者的任务消息最前是前置 `enter_worktree` 块（先进入、再 `orch_mode start`，并在官方 Team 任务 `write_scopes` 记录写域、再任何工作），正文随后、汇报最后；新建执行者沿用既有格式（正文开头、隔离要求居中、汇报最后），要求执行者用自己的 worktree 工具进入。协调者先行进入一次是默认编排流程；同一任务图内子代理继承同一 W，常规无需也不应再 enter/exit，但 executor 工具保留、不被硬禁。互不依赖且写域不重叠可并行，重叠或依赖串行。不同独立顶层写任务各有唯一 name/W，同一 W 不被两个独立协调者并发占用；复用先等前一任务结束。官方工具失败由模型换唯一 name 或报告，失败可能留下半成品，不自动清理。投递失败的重试文案不承诺自动带隔离。派发并发上限只是 `assistant_create_coordinator` 的准入，不是安全或成本硬隔离：只约束本宿主进程经该工具的派发，其他工具、直接创建、手动操作与其他 host/进程都可超过上限；按宿主全局运行态计数，用户或其他助理手动打开、唤醒、`side`/`rewind` 的普通顶层 running 会话也占名额（只排除当前 caller 与 `origin='subagent'`）。只读官方 `Agent.status`，完成回报可能先于宿主转 idle 到达，名额要等会话真正空闲才释放；调低上限不终止、不抢占已有任务，但会阻止新建与唤醒空闲/冷复用，向 running 目标续派仍放行。`agents` 缺失、方法不可用、抛错或返回畸形时 fail-closed 拒绝，不退回账本计数或默认放行。瞬时 token 只在进程内、不持久化、无 TTL、不排队也无公平承诺，启动窗口极短时可能保守多计而暂时误拒；重启清空，不跨进程聚合。不约束官方每树 `maxActiveSubagents`，也不做同工作区写冲突锁。
- 左栏「主会话」仍只在浏览器 `localStorage` 记一个会话 id；自动恢复保守校验目录 ready、未归档、顶层与精确 `orch-assistant` 投影，读/写/目录/投影/打开异常或目标失效均保留原记录并提示重试或从侧栏选择，不自动新建或覆盖（只防入口调用失败，不捕获后续历史加载；本版无确认替换按钮，旧记录需自行清除）。仅从未有记录且目录 ready 时才复用唯一助理候选或确认零候选后新建，打开且写入回读成功才生效；多候选不猜最新，换浏览器/清缓存的多历史会话需从侧栏选择，极端跨标签同时首次打开仍可能各建一条。
- 「指挥舱」是全局固定目录（`~/.dsh/state/orchestrator/workspace`），所有主会话共用；服务端启动时登记，登记失败只 `warn`，此时左栏显示重试提示，不会回落到当前会话 cwd。
- `assistant_create_coordinator` 的任务投递走宿主远程门面 `prompt(request, AbortSignal)`，来源显示为 `user`，不是 agent relay；仅提问转发的通知优先 `agents.get` / `resolveAgent` + `agent.steer`，以保留 `orchestrator-question-forward` 自定义来源。
- 客户端产物 `dist/client.js` 依赖宿主的 `window.__ModuleLoader__` 与 `react` / `react/jsx-runtime` 平台模块表；宿主不提供这些入口时侧栏入口不会渲染。

## 提问转发

- 可见面变化：explorer/planner/executor/verifier 现在都挂官方 `tool-ask-user`，用户手工开的这些根会话也能原生提问；只有主会话助理派发链（派发账本最新直接边或进程内待确认边命中，或 `origin:'subagent'` 后沿 `parentSession` 追到）的调用被转交。主助理自身、非派发根、`side`/`rewind`、无账本/坏账本/父链断均不拦（子代理仍得到 `DELEGATED_CALLER`）；账本粘滞于最近派发、不按任务代际，旧会话被另一助理 reuse 后问题归最新助理；插件未加载或缺 `ctx.on` 时转发不生效。
- 待答只在进程内存、不跨重启/热重载；主会话不答默认 30 分钟超时（内部常量，不是用户配置），取消/投递失败/主会话关闭/插件卸载都返回 `isError` 未回答，不伪造 `selected:[]`。回传按 pending 原题逐题校验：`selected` 标签必须属于原题 `options`（并接受 Web 原生剥离的推荐后缀值）、不得重复、无 `options` 禁非空 `selected`、单选 ≤1、单选 `custom` 与 `selected` 互斥、多选 `custom` 可与已选并存、`custom` 去首尾空白后必须非空；任一题无效整批拒绝并保留 pending。超时/取消会中止该次投递信号并在 `steer` 前复查 settled，但宿主 `controller.prompt` 只在入口检查 signal：若已跨过入口、在准入中途超时，宿主仍可能稍后把通知入箱且插件无撤回 API，形成无效的幽灵通知（不会伪造答案或结算已失败的调用）。转发是模型驱动：主助理可能忘记先问用户或忘记回传，插件只硬保证“未合法回传就没有答案”，不保证模型先问用户；自定义 source 通知在第三方 UI 的展示取决于宿主。不兼容把预设 `tool-ask-user` 改成 timed 模式（仍阻塞到回传/超时），不做跨调用去重/限流，同一子会话可重复提问产生多个 pending。
- 助理只通过官方 `skill-filesystem`+`tool-skill` 按名加载用户/项目技能正文；`skill` 返回的 `resourceBase` 只是位置，没有 `read` 不能打开技能目录附属文件，也不提供任意文件读写或 Shell 工具。但助理根作用域仍继承既有的 `memory_*`（含 `memory_write`/`memory_delete`/`memory_delete_all`，只操作宿主记忆存储）与宿主/探针根实际注册的 `plugin_manager` 等管理工具，故不再称“零写工具”；本特性只新增 `skill` 与 `assistant_answer_question`，未改这些既有能力。

## 协调者能力面

- 协调者没有 `read` / `glob` / `grep`，也没有写工具、Shell 与终端类工具；它挂 worktree 导航工具并默认先进入 W 再 `orch_mode` 写动作；执行者也保留 worktree 工具以支持直派自行切换。要看代码必须派 `orch-explorer`；要独立复核才派 `orch-verifier`，执行者自证充分的验证证据可直接采信。
- `working_directory` 被 `preset-tools` 遮掉（协调者与四个受管子代理），避免会话 cwd 漂移。
- 助理、探索者、计划者、执行者、验收者与零工具哨兵的工具面由静态预设决定；`preset-tools` 挂在除哨兵外的六个静态预设上：助理与协调者保留原完整遮罩，四个受管子代理共用窄名单（只挡根作用域外部工具，不遮执行者实挂的 worktree 导航工具）；哨兵用专用 `sentinel-surface` 的 `restrict({ allow: [] })`，无自有工具。只读三角色静态不挂 `write`/`edit`/`apply_patch`，保留 `read`/`glob`/`grep` 与 Shell；executor 全开写文件工具，写权限由 `state.active` + 官方 Team 任务即时派生并在执行后判定；受管 non-Lead 的 `team_task_update` 自授权 `claim`/携带 `write_scopes` 的 `edit` 在 `next()` 前返回 `ORCH_TEAM_WRITE_SCOPE_DENIED`（官方任务工具与 schema 不变）。空写域/未 active/Team 不可用是动态状态，不改变工具可见性。改预设需要改 `cordis.patch.yml` 并重启。

## 哨兵审视与进度心跳
- 进度心跳默认开启但纯本地：共享 tick（默认 5 分钟，由 `sentinelIntervalMinutes` 控制）读取已绑定协调者的原始日志，只在协调者由助理派发、仍精确在线且编排 active 时催办；不调用模型、不取消/阻塞任务、不写任务状态、证据或代码。
- 心跳是日志启发式而非任务理解：确认进展只认成功且非沟通/控制类工具结果与 `completed` 子代理结算；assistant 文本、工具调用、失败、重试、启动子代理与本插件通知都不算；未知或新命名的控制工具可能被误计为进展，因此可能漏催或误催。失败、工具调用与心跳通知不刷新锚点。
- 心跳不判定卡死或死锁；同一无汇报间隔最多 3 次，冷却 15→30 分钟，新确认进展只开新无进展周期，只有成功对外汇报才清零次数/冷却/阶段与卡点标记；关闭或目标离开 active 后停止新增。心跳只向协调者发四字段短提醒，不含详情或报告路径，也不写报告文件。
- 哨兵默认关闭，仅开启后按策略调用模型；它只收到截断后的来源/目标原始日志数据包（默认上限 16000 字符），含任务原文、工具参数摘要与子代理汇报，可能涉及敏感信息并产生模型调用费用；数据包不是完整日志。缺 `subagents.startActivation`、`sessionQuery.readSession`、`agents.get` 或 `agentPresets.presetForSession` 时 warn 一次并降级跳过，不发起调用；心跳缺后三项同样跳过。独立入口 `src/sentinel-plugin.ts` 与根插件同包、不是可单独发布或独立版本的 npm 包；旧 `orchestrator.config` 中的 13 键仅在新行缺键时兼容生效，宿主无 `configEditor` 或迁移写入失败时只告警、不自动改写 profile，设置页仍只显示新行自身配置（此时旧值运行时有效但表单不回显，需手改到新行）；运行时仍用原账本/状态路径，不迁移或删除旧数据。
- 哨兵只读零工具，输出经严格 JSON/引用编号校验；只报 `instruction`（指令）/`route`（路线）/`drift`（漂移）三类发现，只是基于日志证据的疑似建议，非实跑证明，可能误报或缺少上下文，不替代用户审批、授权或决定，也不会自动修改任务状态、证据、代码或取消任务。子代理不计入看门狗，不进协调者/助理白名单与受管写域角色集合。
- 只有 `confidence>=0.75` 且 medium/high 的发现才有资格提醒；每次审视最多挑一条，high 优先再置信度；同目标版本同类别在 `sentinelDuplicateMinutes` 内冷却，精确指纹（类别+证据集合）去重，每目标与全局滚动小时限额，失败按 15→30→60 分钟退避封顶；单飞且超时/取消/过期结果丢弃，不保证每个问题都会提醒或必被采纳。提醒正文含结论、证据编号、置信度、风险与建议，不含详情路径，也不再生成 `.dsh-orch/reports/sentinel-*.md`；心跳同样不生成 `heartbeat-*.md`，旧报告文件原样保留、不迁移或删除。删除秒级在飞监视后，已失效目标的结果在返回时重验丢弃，调用可能持续到返回或 5 分钟超时（超时按现状记退避）；最近审视结果诊断字段不再写入私有状态，旧 v1 文件仍可读、下次写入自然丢弃。

## 平台与 Windows

- 本包配置的 worktree 路径是 `<repo>/.agents/worktrees/<name>`（`directory` 可被宿主配置）。Windows 长路径、杀毒软件句柄与文件锁可能导致建树或清理失败；失败由官方 worktree 插件报错。并发 `git` 写操作会争 `.git` 锁；多个 worktree 各自提交时可能偶发锁冲突，需要重试或串行。
- `bash` 与 `pwsh` 按平台二选一挂载（Windows 只有 `pwsh`）；四个受管子代理都能跑 Shell（只读三角色验证/探索必需），后端没有按命令内容的前置拦截，Shell 写入与未知工具仍只靠执行后 Git 后检（覆盖不到的副作用见上）。
- `workspace-write` 的 Windows ACL 受限令牌会拒绝命名管道和管道 stdio：tsgo 的 `\\.\pipe\tsgo-sync-*` 报 `Access is denied`，`child_process.spawn(..., { stdio: 'pipe' })` 报 `EPERM`。这类失败是环境限制，不是代码回归；切到 `danger-full-access`（启动前设置 `DSH_PERMISSION_MODE=danger-full-access`）或在本地终端重跑，再复验。
- 状态、证据、违规日志与报告写在当前 worktree 内，会被某些工具链的 watcher 观察到；全局 ignore ensure 负责 `.agents/` 与 `.dsh-orch/`（失败会拒绝进入/start），后检对 `.dsh-orch` 另有无条件豁免。若不希望改全局 ignore，可自行在 git 配置里指定受控的 `core.excludesFile`，插件不会写入配置键。

## 数据与迁移

- 旧 `$DSH_HOME/state/orchestrator`（SQLite、日志、交接 JSONL、能力包）不读取、不迁移、不删除。继续用 `0.55.x` 才能访问旧数据。
- 旧工具名（`task_create`、`task_query`、`task_message`、`task_report`、`plan_save`、`artifact_save` 等）不存在，调用会得到未知工具错误。
- `.dsh-orch/` 没有备份与快照；损坏文件会被改名为 `.corrupt-<ts>` 后回落默认值，原内容可人工查看但不会自动恢复。
- 状态文件可能含验证命令与违规路径（不再含写域）；不要在里面写凭据或敏感数据。官方任务板由宿主保存 `description`、`write_scopes` 等，按官方数据边界管理。
