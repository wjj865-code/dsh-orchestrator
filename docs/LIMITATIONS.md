# 已知限制

本文件只记录 v1 当前实现的真实边界，不是待办清单。改实现前先读对应章节。

## 单仓同根

- 编排状态落在**一个** `<仓库根>/.dsh-orch/`。协调者、worktree 执行者、验收者共享同一份；跨仓库协作不在支持范围内，多个仓库各自独立编排。
- 状态根从会话 cwd 向上找 `.git`，再解析 worktree 指针回主仓。子目录会话能找到根；不在任何 git 仓库内的目录会退回起始目录，状态就落在那里。
- 非 Git 目录（或 Git 不可用）：受管子代理的根调用在 before 快照就失败，工具不执行并返回 `ORCH_POSTCHECK_UNAVAILABLE`（fail-closed）；不是放行，worktree 也无法创建。
- 裸仓库（`.git` 是目录但没有 `HEAD` 或是 bare 布局）只做到不抛错，不保证 worktree/分支判定可用。

## 后检不是沙箱

- 写域与主分支保护是**执行后 Git 净变化后检**，不是前置拦截、不撤改：越界或只读时调用已经执行，文件、提交与其它副作用都保留，只是调用结果被改成失败（`ORCH_WRITE_VIOLATION`）。真正的安全边界仍是宿主权限与沙箱；本插件只保证“事后能发现并在结果里判失败”。
- 只覆盖**本 Git 仓库内可见的净变化**：被跟踪/未跟踪且未忽略的路径内容、HEAD、index、本地 `main` / `master` tip。不覆盖仓外文件、网络、`git push` 或远端、包管理器全局安装、派生后台进程/守护进程、其它分支引用的单独变化、子模块内部改动、`.git` 内部秘密/配置，以及调用返回后才落的异步副作用。四个受管子代理关闭了 Shell 后台与 `tool-jobs`，但 `node -e` 等脚本自行派生的进程仍可能在调用返回后改仓库，后检只看到调用当时的快照。
- **`.gitignore` 忽略的文件一律豁免**（对 status 条目 `check-ignore --no-index`）：这包括已跟踪但匹配 ignore 规则的文件——按用户口径，只要匹配 ignore 就不计受管写入，即使它曾被 force-add 或属于源码/测试。不要用 ignore 规则来“保护”必须受管的文件。
- 路径段含 `.dsh-orch` 的文件**永远豁免**（不论仓库是否忽略该目录）：插件状态、证据、违规日志与子代理报告都不进写域、不使证据失效，也不会因协调者/别的工作树更新共享 `state.json` 而误伤只读调用。
- **worktree 池约定**：`.dsh-orch/` 与 `.agents/worktrees/` 必须写进仓库 `.gitignore`（插件不自动改仓库文件）。池目录未 ignore 时，受管执行者在 `main` 上调官方 worktree 工具创建池文件会被后检看成净变化，判 `protected-branch`（可能同时 `outside-scope`）且**不自动回滚**，需自行清理并补 ignore。
- 写域比较按字面路径，不解析符号链接、bind mount、Windows junction；指向同一实体的两个路径会被当成不同目标。
- 只在根调用结束后比较：一次调用期间的中间状态不回放，看不到的副作用（见上）不抓；快照指纹只覆盖 `git status` 列出的路径与内容。
- `preset-tools` 的 deny 是**预设层名称过滤**，不是权限锁。四个受管角色与协调者只遮住已知根作用域外部工具；第三方插件注册名单外的新工具名或用户改 profile 时仍可能出现，此时受管角色的写边界仍只有执行后 Git 后检。助理与协调者的原 deny 名单未改。
- `block` 会用 `ORCH_WRITE_VIOLATION` / `ORCH_POSTCHECK_UNAVAILABLE` 覆盖原工具错误的结构化 `info`（反馈正文仍保留原结果状态与输出）；依赖原错误码的分支拿不到原码。
- 有效写域沿用旧并集语义：命中预设的默认 `agentPreset` 条目与精确 `agentId` 条目同时生效，任一条授权即可；不会因更精确的条目收窄。`paths: []` 是只读。没有按任务或单次调用隔离写域。
- 角色判定（`src/guards.ts` 的 `presetOf`、看门狗）读 `session.header.agentPreset` 这一创建时值；若空白会话被复用并切换了 preset（写 `agent-preset/selected` 事件），后检与看门狗可能仍按旧 preset 判定。当前助理新建会话后立即投递，不触发空白切换路径；改用 `agentPreset` 投影 / `presetForSession` 前需补行为测试。

## 证据门禁

- 只认可白名单里的验证命令（`pnpm test|typecheck|build|lint`、`pnpm check:*`、`npm/yarn test`、`node --test`、`tsc`、`vitest`、`jest`、`pytest`、`cargo test`、`go test`）。自定义脚本名不在名单里，即使它跑了完整测试也不会产生证据。
- 证据依据工具名与命令文本判定，不解析输出；前台、未超时、未中止且 `exitCode === 0` 即记录。命令内部吞掉失败（`|| true`）仍会被当成通过。
- 只有 `orch-executor` / `orch-verifier` 调用 `bash` / `pwsh` 才记证据；协调者或其他预设跑同样的命令不记。`run_in_background: true`、超时、中止或工具自身失败都不记证据。
- 任何非豁免的真实净变化都会让旧证据失效，包括删除、提交、越界改动或无意义写入（改注释、格式化）；同内容重写与 `.dsh-orch/`、ignore 文件不算。门禁只保证“写入或违规之后重新验证过”，不保证验证覆盖了改动。
- 证据最多保留 50 条；`lastWriteAt` 之后的证据才算新鲜。`subagent/end` 只用于看门狗销档，不更新状态（`lastSubagentEndAt` 仅为旧文件兼容保留）。

## 编排边界

- 状态只有 `active`、`phase`、写域、证据与违规记录，没有任务队列、自动派发、重试、通知或看板。任务图归官方 Team 板，进度靠协调者自己读板与子代理结果。
- `phase` 是提示与状态卡字段，不产生额外拦截；忘记切换阶段不会阻止工具调用。
- `start` 会清空旧证据、`lastWriteAt` 与写域；`complete` 置 `active=false`、`phase=deliver` 并清空写域；`cancel` 重置其余状态；三者都保留 `violations` 历史（`state.violations` 与 `.dsh-orch/violations.jsonl` 追加，上限 50，超过丢最旧）。没有历史状态回放或自动清理审计。
- 同时只有一个编排状态，没有按任务隔离；两支执行者并行时共享写域与证据。
- 没有自动合并：worktree 里的改动不在用户工作树，是否合并、何时合并由人和协调者决定。官方 worktree 插件不提供合并工具。

## 官方插件依赖

- 子代理、任务板、worktree、技能、文件与 Shell 工具全部来自官方插件。某个官方插件被裁掉或版本不兼容时，对应能力直接消失；本插件没有替代实现。
- `team_task_*` 需要官方 `dsh-agent-team`。Team 未启用时协调者没有任务板，只能靠 `subagent` 直接派活。
- worktree 工具只在执行者预设挂载（0.3.0+ 为 `enter_worktree` / `exit_worktree`，0.2.x 为 `create_worktree`），协调者与只读角色不挂（D5）；本包配置的目录为 `<repo>/.agents/worktrees`（宿主可改 worktree 行的 `directory`）。该池目录必须被仓库 `.gitignore` 忽略，否则受管执行者在主分支上调 worktree 工具会被后检判 `protected-branch` 且不回滚（见上文）。Git 缺失、权限不足或路径冲突时由官方插件报错，本插件不降级。
- 技能目录指向 npm 包内 `skills/`。插件被 `link:` 安装、包被移动或文件缺失时技能目录为空，编排仍可用。

## 助理与会话入口

- 完成回报完全依赖模型遵守首条任务里的固定要求：协调者必须调用 `session_send_message`。漏调时助理会话不会自动收到结论；服务端没有完成监听、看门狗或重试桥。助理会话已归档时宿主直接拒收。
- 完整权限只在**新建**协调者会话时设置，复用已有会话沿用其当前权限；手动新建的协调者会话也是默认权限，需要在会话权限里自行切到 `danger-full-access`。
- 完整权限对协调者自身没有直接作用（它没有 Shell 与写工具），实际影响的是它派出的子代理：子代理拿到 `danger-full-access` 沙箱与 `approval: never`，不再弹审批。四个受管子代理默认只读，主分支保护始终生效（仅 `protectDefaultBranch: false` 关闭），写域按 `orch_mode scope` 授权；这些约束都是执行后判定，不是权限隔离。
- 助理只判断「哪个工作区、复用还是新建、要不要问用户」，不做任务拆解；任务图仍归协调者与官方 Team 板。
- 同工作区写冲突不在服务端检测、排队或加锁：并发写任务由协调者通过任务消息约定（`name` 唯一、同一 worktree 不并发、复用先等前一任务结束）。`isolation?: { name, from? }` 是 transport-only 入参，服务端只把它写进任务消息，不查 git、不校验分支存在性、不预建 worktree；执行者按任务消息调用官方 `enter_worktree({ name, from })`（0.2.x `create_worktree`）隔离，官方工具失败由模型处理，失败可能留下半成品 worktree 或分支，不自动清理。目标形态与验收见[开发标准 §2.3](DEVELOPMENT-STANDARDS.md#23-判例worktree-隔离下沉回官方工具v181-过重)。
- 左栏「主会话」只在浏览器 `localStorage` 记一个会话 id。换浏览器、清缓存或另一端打开时，会查找「指挥舱」工作区并重建助理会话；记录失效但对应会话仍在时，旧会话不会被识别。
- 「指挥舱」是全局固定目录（`~/.dsh/state/orchestrator/workspace`），所有主会话共用；服务端启动时登记，登记失败只 `warn`，此时左栏显示重试提示，不会回落到当前会话 cwd。
- 投递走宿主远程门面 `prompt(request, AbortSignal)`，来源显示为 `user`，不是 agent relay；候选更重的 `resolveAgent` + `agent.steer` 需要自行构造消息，本版不采用。
- 客户端产物 `dist/client.js` 依赖宿主的 `window.__ModuleLoader__` 与 `react` / `react/jsx-runtime` 平台模块表；宿主不提供这些入口时侧栏入口不会渲染。

## 协调者能力面

- 协调者没有 `read` / `glob` / `grep`，也没有写工具、Shell 与终端类工具。要看代码必须派 `orch-explorer`；要独立复核才派 `orch-verifier`，执行者自证充分的验证证据可直接采信。
- `working_directory` 被 `preset-tools` 遮掉（协调者与四个受管子代理），避免会话 cwd 漂移。
- 助理、探索者、计划者、执行者、验收者的工具面由静态预设决定；`preset-tools` 挂在全部六个静态预设上：助理与协调者保留原完整遮罩，四个受管子代理共用窄名单（只挡根作用域外部工具）。受管子代理的工具表里能看到读写与 Shell，但默认只读，写权限由 `orch_mode scope` 授权并在执行后判定。改预设需要改 `cordis.patch.yml` 并重启。

## 平台与 Windows

- 本包配置的 worktree 路径是 `<repo>/.agents/worktrees/<name>`（`directory` 可被宿主配置）。Windows 长路径、杀毒软件句柄与文件锁可能导致建树或清理失败；失败由官方 worktree 插件报错。并发 `git` 写操作会争 `.git` 锁；多个 worktree 各自提交时可能偶发锁冲突，需要重试或串行。
- `bash` 与 `pwsh` 按平台二选一挂载（Windows 只有 `pwsh`）；四个受管子代理都能跑 Shell，后端没有按命令内容的前置拦截，写边界只靠执行后 Git 后检（覆盖不到的副作用见上）。
- `workspace-write` 的 Windows ACL 受限令牌会拒绝命名管道和管道 stdio：tsgo 的 `\\.\pipe\tsgo-sync-*` 报 `Access is denied`，`child_process.spawn(..., { stdio: 'pipe' })` 报 `EPERM`。这类失败是环境限制，不是代码回归；切到 `danger-full-access`（启动前设置 `DSH_PERMISSION_MODE=danger-full-access`）或在本地终端重跑，再复验。
- 状态、证据、违规日志与报告写在仓库内，会被某些工具链的 watcher 观察到；`.dsh-orch/` 与 `.agents/worktrees/` 必须加入仓库 `.gitignore`（后检对 `.dsh-orch` 另有无条件豁免，但忽略它才能避免污染 Git 状态与提交）。

## 数据与迁移

- 旧 `$DSH_HOME/state/orchestrator`（SQLite、日志、交接 JSONL、能力包）不读取、不迁移、不删除。继续用 `0.55.x` 才能访问旧数据。
- 旧工具名（`task_create`、`task_query`、`task_message`、`task_report`、`plan_save`、`artifact_save` 等）不存在，调用会得到未知工具错误。
- `.dsh-orch/` 没有备份与快照；损坏文件会被改名为 `.corrupt-<ts>` 后回落默认值，原内容可人工查看但不会自动恢复。
- 状态文件里可能含写域路径与验证命令；不要在里面写凭据或敏感数据。
