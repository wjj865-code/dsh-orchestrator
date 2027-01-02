# 测试、门禁与真机探针

维护者入口。用户文档看 [README](../README.md)，架构看 [ARCHITECTURE](ARCHITECTURE.md)。

## 1. 怎么跑

| 命令 | 作用 | 判据 |
|---|---|---|
| `pnpm test` | `pretest`：typecheck → build:client → check:client → build:server → check:metrics → check:boundaries → check:contracts → check:tests → check:docs → check:docrefs，然后 `node --test --experimental-test-isolation=none --disable-warning=ExperimentalWarning "test/**/*.test.ts"` | 0 fail，无挂起 |
| `pnpm run test:tool-failure-advice` | `packages/tool-failure-advice` 的独立测试，不在 `pnpm test` 里，CI 单独一步 | 0 fail |
| `pnpm run typecheck` | `tsconfig.json` / `tsconfig.client.json` / `tsconfig.test.json` / `tsconfig.scripts.json` | exit 0 |
| `pnpm run check:metrics` | 死导出、`JSON.parse` 分类与类型/错误处理硬棘轮（`as`、`any`、`@ts-ignore`、`catch`）；代码行、AST 语句、`?:` token 与断言数只报告不设限（文档行数只统计不设限） | 与 `test/architecture/metrics-baseline.json` 一致 |
| `pnpm run check:boundaries` | `src` / 根 / 脚本 / 测试的 import 边界 | exit 0 |
| `pnpm run check:contracts` | 包导出、`files`、插件入口、cordis 挂载、随包技能 | 与 `contract-baseline.json` 一致 |
| `pnpm run check:tests` | 测试卫生：`test.skip`/`test.only`/TODO 占位、白名单外读取 `src/`/`skills/`/`cordis.patch.yml` 源码文本（词法门禁：路径放在常量里、`t.skip`、行尾内联 TODO 不在检测范围） | exit 0 |
| `pnpm run check:docs` | 文档总行数 ≤ 1,250、README 首屏四要素、内链可达、无被跟踪的阶段产物目录 | exit 0 |
| `pnpm run check:docrefs` | 文档中反引号/链接里的 `.js` / `.mjs` 文件路径与仓库根目录开头的 `.ts` 路径仍存在（支持行号后缀；上游包路径、裸文件名与符号不检查） | exit 0 |
| `pnpm run check:version` | `package.json` / README 版本点位 / CHANGELOG 首条 | exit 0 |
| `pnpm run probe` | 真机加载桌面包，跑完整 E2E | 自报 PASS |
| `pnpm run probe:layout` | 手动渲染真实设置组件，在无头 Chrome/Edge 量测预设模型表单在桌面实测内容宽 559/487/455/387px 下的布局几何、44px 点按高度、焦点环与对比度（需本机浏览器，不纳入 `pnpm test`） | exit 0 且自报 PASS；无浏览器时提示 skipped 并退出 2 |
| `pnpm run prepublishOnly` | typecheck + test + version + docs | exit 0 |

文档预算增长规则：1,250 是硬上限。超预算先删/并重复段，当前细节留在归属文档。新增只在发布评审时显式提额，每个 minor 至多 +25 行（major 同按一档，patch 不提）；提额须写明新增了什么、为何不能删并，经评审后改 `scripts/check-docs.ts` 的 `DOC_LINE_BUDGET` 并记入该版本 CHANGELOG。未用额度不结转、不累积；不随提交次数、tag、日期或环境变量自动上涨，也不为过门禁临时提额。

`pnpm install` 必须先跑；`node_modules/` 不入库。Windows 上 `workspace-write` 会拒绝 tsgo 命名管道与管道 stdio；`pnpm test` 需在 `danger-full-access` 或本地终端运行，`Access is denied` / `EPERM` 是环境阻塞，不是测试失败。

## 2. 测试布局

```text
test/kernel/        state / write-guard / program-tool-guard / gitignore / worktree-navigation / prompt / index / workspace-active-branches / ask-user-forward（提问转发）
test/assistant/     assistant 工具、派发并发上限、cabin
test/client/        状态 chip 与设置页
test/sentinel/      哨兵协议/策略/状态/运行时、心跳纯逻辑与空工具面；独立入口/热更新/旧配置兼容迁移见 test/kernel/sentinel-plugin.test.ts
test/architecture/  contracts / package-graph / package-map / 基线 JSON
test/platform/      cordis 补丁、preset-tools、版本口径、文档门禁、测试卫生、镜像
test/release/       tarball 冒烟（打包后加载入口）
```

约定：

- `node:test` + `assert/strict`，一条用例一个场景；行为断言优先，不锁源码文本、内部实现或提示词措辞；新增测试先确认现有 owner 漏掉的真实失败，优先扩已有用例，只补这一条（新增函数/纯重构不新增测试）；重复证明、自证 mock、test-only seam 不收。
- 不写内容断言去锁 SKILL.md / persona / 系统提示词；注册与目录存在用结构断言。
- 修复 bug 或改变可观察行为且现有覆盖确有缺口时，先扩已有 owner 用例或写一条会红的用例；若因耦合难测、需要大量 fixture/mock，先造真实生产接缝（优先复用真实宿主服务；采用真实调用方使用的清晰接口/注入点或纯函数边界），再继续实现与修复；不新增 test-only 导出/开关，不在测试里重实现平台语义。
- 用例不读写真实 `~`；状态类用 `tempDir`，全局 ignore/进入 worktree 用例用 `withIsolatedGitEnv`（临时 HOME/GIT_CONFIG_GLOBAL/XDG）。
- 不加 `test.skip` / `test.only` / TODO 占位；无法验证的路径要么实现，要么在报告里标为未验证。
- 精简测试按 owner 与证据，不按配额：重复证明、自证 mock、读源码文本的实现锁、提示词逐字与字符数锁、test-only 导出按审计证据清理；合并重叠场景为表驱动或单次宿主生命周期时，每个独立断言必须保留，删用例要写明留下的等价证明；用 `node scripts/check-metrics.ts` 报告的断言数核对可靠性没有回退。

## 3. 门禁语义

| 门禁 | 防的是什么 |
|---|---|
| `check:boundaries` | 内核反向依赖脚本/测试、根模块 import `src` 之外的东西 |
| `check:metrics` | 死导出回流（含新增死导出）、绕过 zod 的裸 `JSON.parse`、类型与错误处理质量棘轮及超长函数；代码行/语句/`?:` token/断言数只报告 |
| `check:contracts` | 导出键、`files` 必备资产、插件入口形状、cordis 挂载与技能目录漂移 |
| `check:tests` | 测试被跳过或占位、白名单外读源码文本做实现锁 |
| `check:docs` | 文档重新膨胀、README 首屏丢失「装什么/怎么跑」、相对链接 404、阶段产物目录（`docs/superpowers`、`docs/probes`、`reports`）回流 |
| `check:docrefs` | 文档引用了已删除的 `.js` / `.mjs` 文件或仓库根目录开头的 `.ts` 路径（上游包路径与裸文件名除外；符号不在自动检查范围，靠人工/类型检查） |
| `check:version` | README 与 CHANGELOG 落后于 `package.json` |

基线更新必须显式执行：`node scripts/check-contracts.ts --update`、`node scripts/check-metrics.ts --update`。更新前先确认变化是设计变更而不是回归。`check:metrics` 的 `JSON.parse` 分类按 `(file, snippet)`（所在语句去多余空白后的文本）一对一继承：上方增删行只改 `line` 不影响继承；新增或改写 `JSON.parse` 所在语句会判为 `unclassified` 并同时拦住门禁与 `--update`（`--update` 拒绝写盘），须先人工审核并在 `test/architecture/metrics-baseline.json` 对应 `snippet` 条目填写 `classification`（`validated` / `checked-cast` / `best-effort` / `unvalidated`）与 `reason`（标 `unvalidated` 须经评审并随 `--update` 更新 `unvalidatedCount`），再重跑 `--update`。清理测试只需保留等价行为/契约证据。

## 4. 真机 E2E（`pnpm run probe`）

`scripts/probe-dsh-bundle.mjs` 打包当前工作树，在临时 `DSH_HOME` 安装并启动本机 Desktop 的 `dsh web`，隔离 HOME/GIT_CONFIG_GLOBAL/XDG，不改真实 profile。目标仓不预置 worktree 池或状态目录的 ignore 规则。检查项：

- **工作区**：宿主登记指挥舱与目标仓；助理工具列出两者的 ID 和目录，分别按 ID 向指挥舱派协调者、向目标仓直派探索者，核对新会话的工作区归属与有效 cwd。指挥舱的协调者再按目标 `workspace_id` 调用 `workspace_active_branches`，必须返回目标仓目录和 `main`，不能误用自身 cwd（`checks.assistant`、`checks.activeBranches`）。
- **预设和工具**：七个预设加载，哨兵工具表空且不在派发白名单；其他六个能查活跃分支。根夹具工具对 `standard` 可见，窄 deny 对协调者与四个受管角色生效；助理按完整允许清单检查，隔离环境不加载自动记忆。协调者与执行者有 worktree 导航，协调者另带只读 read/glob/grep 且无写与 Shell，三只读子角色无写文件工具但保留只读检索和 Shell，四受管角色均有 `ask_user_question`、无 `job_*`；验收者实调 `skill` 读取 `principle-laziness-protocol`。
- **原生 PTC 与 Desktop CUA**：`--ptc-root --skip-build` 核对受限预设无原生 `run_code`，执行者继承 PTC 根并实调读写绑定，内置 `ptc` 作正控制。`checks.cuaProbe` 单列 `cua_run_code` 的 agent-own 注册、可见性、拒绝码和副作用：五个受限预设仍能看到宿主注册的 schema，但调用应被守卫拒绝；哨兵空 native 根可先返回 `UNKNOWN_TOOL`。执行者在 overlay 的 CUA 正控制按实际 `ran`、`environmentBlocked` 和错误详情记录；环境阻塞不证明可执行。守卫本身的角色分支见 `test/kernel/program-tool-guard.test.ts`。
- 主仓里协调者 `orch_mode start` 被拒且无 `.dsh-orch/state.json`/全局 ignore 副作用，`status` 只读可读；受管子代理调 `orch_mode` 写动作被拒；协调者首次 `enter_worktree({ name, from: 'main' })` 前幂等 ensure 临时全局 ignore 含 `.agents/`、`.dsh-orch/`，`git check-ignore` 在目标仓生效而本地 `.gitignore` 未变；二次 enter 被导航守卫拒绝且工作目录不变。
- A/B 各自进入唯一 worktree 并 `orch_mode start`（公开 `agentTeam` 投影需可用、enabled 且无遗留 in_progress；主仓与无 Team 的路径 fail-closed）。用确定性 fixture 在两个 W 内创建 executor/verifier 会话并走宿主 `tools.execute`（不宣称完整多会话模型调度已实跑）：executor fixture 的任务边界由测试在其 W state 写入与自身 Team 根匹配的种子（watermark 0），不声称 probe 创建了真实非 Lead 子代理或端到端验证了旧任务水位拒绝（由 kernel 行为测试覆盖）；真实公开面 `subagents.rootOf → root.session → sessionProjections.getProjections(root.session,['agentTeam'])` 预检记录视图/`enabled`/tasks/无 failure，再由 executor 自建并 claim/reassign 官方任务获得本人 `in_progress`；无任务写被 pre-execute 拒绝为 `ORCH_TASK_REQUIRED` 且不落盘；B 写/验只改 W B、A 写/验只改 W A；A 持任务写 `write_scopes` 之外路径成功（advisory 不按路径拦截），无写域违规但证据 stale、`orch_mode complete` 被拒、B 状态逐字节不变；A 复验后官方 `release` 立即拒写为 `ORCH_TASK_REQUIRED`，自 `claim` 恢复，官方 `complete` 再拒写且文件内容不变，受管 status 只含阶段/身份/违规摘要；最终复验通过 `orch_mode complete`、`exit_worktree` 退回主仓；B 保留自己的任务/证据/零违规并以新鲜证据 `complete`；另以直派 executor 真机调用 `enter_worktree`/`exit_worktree`（含 `directExecutorWorktree` 报告项）。

探针用隔离的临时 `DSH_HOME` 与临时 HOME/GIT_CONFIG_GLOBAL/XDG，不要与 `pnpm test` 或共用 `DSH_HOME` 的其它宿主并行；长输出可重定向到 ignored 的 `.dsh-orch/reports/`。派发并发（可选真机，尚未纳入自动 probe）：行为用例在 `test/assistant/assistant.test.ts` 覆盖默认 4 满额拒第 5 个新建、空闲/冷复用满额拒绝、running 续派放行、排除 caller/idle/subagent 而 `side`/`rewind` 计入、并发新建与唤醒不超卖、create/prompt 失败释放、成功不双占、`agents` 不可用 fail-closed、绑定 getter 热更新（降低不取消已有任务、恢复默认即时放行）；`test/client/watchdog-settings.test.ts` 与 `test/kernel/index.test.ts` 与 `test/client/preset-models-settings.test.ts` 覆盖 17 项设置/19 键 Config（根 6 + 哨兵 13）、正整数与成对校验、draft/dirty/unset 与非法配置回落。真机可在隔离 profile 临时设 `maxActiveTaskSessions: 2`，由主会话并发发起 3 个新派发，应仅 2 个 running 顶层会话，第 3 个返回满额普通文本且零新建/投递；向其中一个 running 续派应成功且不新建，等其真正 idle 后新建恢复；设置页热改上限后下一次派发按新值，降低不取消已有任务，「恢复默认」保存发 `unset`。

输出 `hostVersion` / `checks.teamProjectionPreflight` / `checks.taskGateDenied` / `checks.activeBranches` / `checks.sentinel` / `checks.sentinelRuntime` / `checks.settingsForms` / `checks.kernel` / `checks.mainStart` / `checks.navigation` / `checks.worktreeA` / `checks.teamTasks` / `checks.stateFiles` / `checks.verificationA|B` / `checks.advisoryWriteA` / `checks.taskRevocation` / `checks.aLifecycle` / `checks.bLifecycle` / `checks.directExecutorWorktree` / `checks.isolation` 等，任一失败退出码非 0。探针依赖桌面安装包与当前宿主版本（本次报告记录 `hostVersion` 与 Electron/Node）；升级 DSH 后先跑它，再动单元测试。真实非 Lead 子代理需要模型驱动，probe 不自动创建，也不宣称验证了非 Lead 运行时；公开投影读取路径在真机由真实 root 会话与具名 executor fixture 证明，rootOf/投影契约由 `test/kernel/write-guard.test.ts`、`test/kernel/index.test.ts` 的投影替身覆盖，非 Lead 子代理运行时仍属残余未覆盖项；提问转发的归属/拦截/投递/回传/超时取消/助理技能挂载由 `test/kernel/ask-user-forward.test.ts` 与 `test/platform/cordis-patch-yaml.test.ts` 覆盖（真实 Cordis `ToolsService` + 假宿主/主会话通道），真实模型“先问用户再回传”仍属桌面手工验收。一个契约只有一个 owner：策略/状态机由纯函数或复用真实宿主服务的集成测试证明，probe 只验证真实安装/加载/调用链与最小冒烟；已由自动测试覆盖的步骤不要求人工重跑。

## 5. web-test profile 验证哨兵与心跳
- 本机 `~/.dsh/profiles/web-test` 与 desktop 共用 `DSH_HOME`，`package.json` 的 `link:` 指向待验工作树（验收前确认并改为当前 worktree，结束恢复原 link 与配置）。先 `pnpm run build:server` 与 `pnpm run build:client`，更新 profile 依赖后启动 `DeepSeek Harness.exe --expose-internals <app.asar>/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js --profile web-test --no-open --port 4320`（用桌面安装目录内的实际路径），验证完彻底停掉该进程再用 `~/.dsh/profiles/web-test/cordis.patch.yml` 做下列临时覆盖并恢复：哨兵 9 键与心跳 4 键写在新行 `orch-sentinel-runtime.config`（独立插件自有表单），旧 `orchestrator.config` 里的同名字段只用于升级兼容/迁移回归（确认启动后新行收到旧值、旧行同名键被清理、设置页两表各自显示 4/13 项且能各自保存/恢复默认）。
- 哨兵（默认关闭）：临时在新行 `orch-sentinel-runtime.config` 设 `sentinel: true`，调小 `sentinelIntervalMinutes` / `sentinelMinAgeMinutes` / `sentinelStallMinutes`（心跳共享 tick），通过助理派发一个明确可挑错的协调者任务并保持编排 active；观察未被协调者调用的 `orch-sentinel` 子代理出现、不发起任何工具调用且正常完成，输出通过严格 JSON 与引用编号校验；达标 finding 只提醒协调者一次（正文含建议、无详情路径、不生成报告文件），重复 tick 不重复；关闭 `sentinel` 后不再新增模型调用。真实模型判断属概率结果，验收重点为运行、隔离、格式、限频与恢复。
- 心跳（默认开启）：在新行保留 `progressHeartbeat: true`，调小 `progressHeartbeatMinutes` / `progressStallMinutes` / `progressCooldownMinutes` 与共享 `sentinelIntervalMinutes`；确认无新增模型调用、协调者收到 `source.kind='orchestrator-progress'` 的四字段只读短提醒（无详情或报告路径、≤200 字符）、不再新增 `.dsh-orch/reports/heartbeat-*.md`、源主会话不再收到只读知情提示，成功 `session_send_message` 后计数清零，关闭后不再新增；不得把提醒当成卡死或任务失败。旧报告文件仍可打开。

## 6. 发布包冒烟

`pnpm pack` 后用 `test/release/tarball-smoke.test.ts` 的同一口径检查：

- `files` 含服务端 `lib/`、客户端 `dist/client.js`、`skills/`、`cordis.patch.yml`、locale、icon、README、CHANGELOG 与 `docs/` 下的随包文档（清单见 `package.json.files`）；
- `main` 指向 `lib/src/index.js`，全部 `exports` 目标都存在；
- 包内没有旧 `packages/`、`packs/` 目录；
- 技能按 `group/skill` 出现在包内。

`prepublishOnly` 全绿后再打 tag。
