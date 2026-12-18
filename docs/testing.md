# 测试、门禁与真机探针

维护者入口。用户文档看 [README](../README.md)，架构看 [ARCHITECTURE](ARCHITECTURE.md)。

## 1. 怎么跑

| 命令 | 作用 | 判据 |
|---|---|---|
| `pnpm test` | `pretest`：typecheck → build:client → check:client → build:server → check:metrics → check:boundaries → check:contracts → check:docs → check:docrefs，然后 `node --test "test/**/*.test.ts"` | 0 fail，无挂起 |
| `pnpm run typecheck` | `tsconfig.json` / `tsconfig.client.json` / `tsconfig.test.json` / `tsconfig.scripts.json` | exit 0 |
| `pnpm run check:metrics` | 死导出、`JSON.parse` 分类、代码/类型棘轮；断言数只统计报告，不设下限（文档行数只统计不设限） | 与 `test/architecture/metrics-baseline.json` 一致 |
| `pnpm run check:boundaries` | `src` / 根 / 脚本 / 测试的 import 边界 | exit 0 |
| `pnpm run check:contracts` | 包导出、`files`、插件入口、cordis 挂载、随包技能 | 与 `contract-baseline.json` 一致 |
| `pnpm run check:docs` | 文档总行数 ≤ 1,250、README 首屏四要素、内链可达 | exit 0 |
| `pnpm run check:docrefs` | 文档中反引号/链接里的 `.js` / `.mjs` 文件路径仍存在（不检查 `.ts` 与符号，跳过 `docs/superpowers/**`） | exit 0 |
| `pnpm run check:version` | `package.json` / README 版本点位 / CHANGELOG 首条 | exit 0 |
| `pnpm run probe` | 真机加载桌面包，跑完整 E2E | 自报 PASS |
| `pnpm run prepublishOnly` | typecheck + test + version + docs | exit 0 |

文档预算增长规则：1,250 是硬上限，只在发布评审时显式上调，每个 minor 至多 +25 行（major 同按一档，patch 不提）；提额须写明新增了什么、为何不能删并或下沉到 `docs/superpowers/`，经评审后改 `scripts/check-docs.ts` 的 `DOC_LINE_BUDGET` 并记入该版本 CHANGELOG。未用额度不结转、不累积；不随提交次数、tag、日期或环境变量自动上涨，也不为过门禁临时提额。

`pnpm install` 必须先跑；`node_modules/` 不入库。Windows 上 `workspace-write` 会拒绝 tsgo 命名管道与管道 stdio；`pnpm test` 需在 `danger-full-access` 或本地终端运行，`Access is denied` / `EPERM` 是环境阻塞，不是测试失败。

## 2. 测试布局

```text
test/kernel/        state / write-guard / program-tool-guard / gitignore / worktree-navigation / prompt / index / workspace-active-branches / ask-user-forward（提问转发）
test/assistant/     assistant 工具、派发并发上限、cabin
test/client/        状态 chip 与设置页
test/sentinel/      哨兵协议/策略/状态/运行时、心跳纯逻辑与空工具面；独立入口/热更新/旧配置兼容迁移见 test/kernel/sentinel-plugin.test.ts
test/architecture/  contracts / package-graph / package-map / 基线 JSON
test/platform/      cordis 补丁、preset-tools、版本口径、探针短语、镜像
test/release/       tarball 冒烟（打包后加载入口）
```

约定：

- `node:test` + `assert/strict`，一条用例一个场景；行为断言优先，不锁源码文本、内部实现或提示词措辞；新增测试先确认现有 owner 漏掉的真实失败，优先扩已有用例，只补这一条（新增函数/纯重构不新增测试）；重复证明、自证 mock、test-only seam 不收。
- 不写内容断言去锁 SKILL.md / persona / 系统提示词；注册与目录存在用结构断言。
- 修复 bug 或改变可观察行为且现有覆盖确有缺口时，先扩已有 owner 用例或写一条会红的用例；若因耦合难测、需要大量 fixture/mock，先造真实生产接缝（优先复用真实宿主服务；采用真实调用方使用的清晰接口/注入点或纯函数边界），再继续实现与修复；不新增 test-only 导出/开关，不在测试里重实现平台语义。
- 用例不读写真实 `~`；状态类用 `tempDir`，全局 ignore/进入 worktree 用例用 `withIsolatedGitEnv`（临时 HOME/GIT_CONFIG_GLOBAL/XDG）。
- 不加 `test.skip` / `test.only` / TODO 占位；无法验证的路径要么实现，要么在报告里标为未验证。

## 3. 门禁语义

| 门禁 | 防的是什么 |
|---|---|
| `check:boundaries` | 内核反向依赖脚本/测试、根模块 import `src` 之外的东西 |
| `check:metrics` | 死导出回流（含新增死导出）、绕过 zod 的裸 `JSON.parse`、代码/类型棘轮；断言数只报告，不作下限 |
| `check:contracts` | 导出键、`files` 必备资产、插件入口形状、cordis 挂载与技能目录漂移 |
| `check:docs` | 文档重新膨胀、README 首屏丢失「装什么/怎么跑」、相对链接 404 |
| `check:docrefs` | 文档引用了已删除的 `.js` / `.mjs` 文件（符号与 `.ts` 不在自动检查范围，靠人工/类型检查） |
| `check:version` | README 与 CHANGELOG 落后于 `package.json` |

基线更新必须显式执行：`node scripts/check-contracts.ts --update`、`node scripts/check-metrics.ts --update`。更新前先确认变化是设计变更而不是回归。`test/assertion-ledger.json` 为历史审计档案，不再被脚本读取或作为 CI 下限；清理测试只需保留等价行为/契约证据。

## 4. 真机 E2E（`pnpm run probe`）

`scripts/probe-dsh-bundle.mjs` 在本机 DSH Desktop 上执行：打包当前工作树，在隔离的临时 `DSH_HOME` 安装并拉起真实 `dsh web`，运行期再隔离临时 HOME/GIT_CONFIG_GLOBAL/XDG（不碰真实 `~` 或 gomoku-ai）；目标仓本地 `.gitignore` 故意不含状态/worktree 池规则，验证：

- 七个静态预设加载：第七个 `orch-sentinel` 工具表为空且无 `run_code`、无自有工具、不在协调者/助理白名单；除哨兵外六个预设工具表都含根工具 `workspace_active_branches`；协调者真机调用（`workspace_path=targetRepo, days=7`）返回可解析 JSON、`branches` 含 `main`、`workspace` 匹配目标仓库；助理原工具面新增 `assistant_answer_question` 与 `skill`（仍无任意文件 `read`/写或 Shell 工具），按完整允许清单断言实际工具面并如实记录既有根继承 `memory_*` 与探针根夹具 `plugin_manager`（非本次新增），四个受管角色各新增 `ask_user_question` 且仍无新增写/Shell，协调者与助理其余原工具面与 deny 基本不变，worktree 导航工具挂在协调者与执行者（explorer/planner/verifier 与助理不挂）；只读三角色（explorer/planner/verifier）工具表只有 `read`（无 `write`/`edit`/`apply_patch`）+ `glob`/`grep` + 平台 Shell，executor 四者与 worktree 工具齐全；verifier 另有只读 `skill`，probe 实调 `skill({name:'karpathy-guidelines'})` 断言返回非空正文并记入 `checks.verifier.karpathySkill`（native 根与 PTC overlay 两处必需工具表都含 `skill`）；四者都无 `job_*`；根作用域夹具工具对 `standard` 可见，对受管角色与协调者不可见。`--ptc-root --skip-build` overlay 同样验证六受限预设（含零工具哨兵）无原生 `run_code`、executor 原生 `run_code` 读写绑定调用成功、内置 `ptc` 正控制可见；隔离 probe 中 executor 的 `cua_run_code` 正控制实际返回 `UNKNOWN_TOOL`（环境无桌面 CUA runtime，environmentBlocked），不能据此声称 overlay 验证了该工具的执行能力。程序工具守卫的行为证据在 `test/kernel/program-tool-guard.test.ts`（六个受限预设直接调用 `run_code` 或 `cua_run_code` 返回 `ORCH_PROGRAM_TOOL_DENIED`、不执行 `next()`、无副作用；executor 的 `run_code` 与 `cua_run_code` 不被拒绝仅由该单测证明；非编排预设放行），probe overlay 另验证六受限预设的拒绝路径，不证明 executor `cua_run_code` 可执行。注意 dsh-cua 私有的 `cua_run_code` 经 agent-own scope include 注册，模型仍可见其 schema（真实桌面 request/header 五受限预设均含），预设 deny/restrict 遮不住；不能用工具表探测缺席推定它不可见，执行边界由该执行层守卫保证。
- 主仓里协调者 `orch_mode start` 被拒且无 `.dsh-orch/state.json`/全局 ignore 副作用，`status` 只读可读；受管子代理调 `orch_mode` 写动作被拒；协调者首次 `enter_worktree({ name, from: 'main' })` 前幂等 ensure 临时全局 ignore 含 `.agents/`、`.dsh-orch/`，`git check-ignore` 在目标仓生效而本地 `.gitignore` 未变；二次 enter 被导航守卫拒绝且工作目录不变。
- A/B 各自进入唯一 worktree 并 `orch_mode start`（不再有 scope；W 内无遗留 in_progress 才允许开启，主仓与无 Team 的路径 fail-closed）。用确定性 fixture 在两个 W 内创建 executor/verifier 会话并走宿主 `tools.execute`（不宣称完整多会话模型调度已实跑）：执行者作为自己 root 的 Team Lead 用真实官方 `team_task_create(write_scopes)`→`reassign` 给具名 `lead` 获得 in_progress 任务，验证本人写域并集、B 写/验只改 W B、A 写/验只改 W A、A 越界写 → `ORCH_WRITE_VIOLATION` 不回滚且证据 stale/complete 拒绝、B 状态逐字节不变；A 复验后由官方 `release`/再次 `reassign`/`complete` 驱动撤权与恢复并验证状态 `writablePaths`，最后 `orch_mode complete` 通过、保留违规历史、`exit_worktree` 退回主仓；B 仍保留自己的官方任务/证据/零违规，随后以新鲜证据 `complete` 通过；另以直派 executor 真机调用 `enter_worktree`/`exit_worktree`（含 `directExecutorWorktree` 报告项）。

探针用隔离的临时 `DSH_HOME` 与临时 HOME/GIT_CONFIG_GLOBAL/XDG，不要与 `pnpm test` 或共用 `DSH_HOME` 的其它宿主并行；长输出可重定向到 ignored 的 `.dsh-orch/reports/`。派发并发（可选真机，尚未纳入自动 probe）：行为用例在 `test/assistant/assistant.test.ts` 覆盖默认 4 满额拒第 5 个新建、空闲/冷复用满额拒绝、running 续派放行、排除 caller/idle/subagent 而 `side`/`rewind` 计入、并发新建与唤醒不超卖、create/prompt 失败释放、成功不双占、`agents` 不可用 fail-closed、绑定 getter 热更新（降低不取消已有任务、恢复默认即时放行）；`test/client/watchdog-settings.test.ts` 与 `test/kernel/index.test.ts` 覆盖 17 项设置/18 键 Config、正整数校验、draft/dirty/unset 与非法配置回落。真机可在隔离 profile 临时设 `maxActiveTaskSessions: 2`，由主会话并发发起 3 个新派发，应仅 2 个 running 顶层会话、第 3 个返回满额普通文本且零新建/投递；向其中一个 running 续派应成功且不新建，等其真正 idle 后新建恢复；设置页热改上限后下一次派发按新值，降低不取消已有任务，「恢复默认」保存发 `unset`。

输出 `checks.activeBranches` / `checks.sentinel` / `checks.sentinelRuntime` / `checks.settingsForms` / `checks.kernel` / `checks.mainStart` / `checks.navigation` / `checks.worktreeA` / `checks.teamTasks` / `checks.stateFiles` / `checks.verificationA|B` / `checks.staleA` / `checks.taskRevocation` / `checks.aLifecycle` / `checks.bLifecycle` / `checks.directExecutorWorktree` / `checks.isolation` 等，任一失败退出码非 0。探针依赖桌面安装包与当前宿主版本；升级 DSH 后先跑它，再动单元测试。真实非 Lead 子代理需要模型驱动，probe 不自动创建；该路径由 `test/kernel/team-authorization-source.test.ts` 的真实 Cordis ToolsService + stub 服务覆盖，真机子代理自授权拒绝仍属手工/未自动覆盖项；提问转发的归属/拦截/投递/回传/超时取消/助理技能挂载由 `test/kernel/ask-user-forward.test.ts` 与 `test/platform/cordis-patch-yaml.test.ts` 覆盖（真实 Cordis `ToolsService` + 假宿主/主会话通道），真实模型“先问用户再回传”仍属桌面手工验收。一个契约只有一个 owner：策略/状态机由纯函数或复用真实宿主服务的集成测试证明，probe 只验证真实安装/加载/调用链与最小冒烟；已由自动测试覆盖的步骤不要求人工重跑。

## 5. web-test profile 验证哨兵与心跳
- 本机 `~/.dsh/profiles/web-test` 与 desktop 共用 `DSH_HOME`，`package.json` 的 `link:` 指向待验工作树（验收前确认并改为当前 worktree，结束恢复原 link 与配置）。先 `pnpm run build:server` 与 `pnpm run build:client`，更新 profile 依赖后启动 `DeepSeek Harness.exe --expose-internals <app.asar>/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js --profile web-test --no-open --port 4320`（用桌面安装目录内的实际路径），验证完彻底停掉该进程再用 `~/.dsh/profiles/web-test/cordis.patch.yml` 做下列临时覆盖并恢复：哨兵 9 键与心跳 4 键写在新行 `orch-sentinel-runtime.config`（独立插件自有表单），旧 `orchestrator.config` 里的同名字段只用于升级兼容/迁移回归（确认启动后新行收到旧值、旧行同名键被清理、设置页两表各自显示 4/13 项且能各自保存/恢复默认）。
- 哨兵（默认关闭）：临时在新行 `orch-sentinel-runtime.config` 设 `sentinel: true`，调小 `sentinelIntervalMinutes` / `sentinelMinAgeMinutes` / `sentinelStallMinutes`（心跳共享 tick），通过助理派发一个明确可挑错的协调者任务并保持编排 active；观察未被协调者调用的 `orch-sentinel` 子代理出现、不发起任何工具调用且正常完成，输出通过严格 JSON 与引用编号校验；达标 finding 只提醒协调者一次（正文含建议、无详情路径、不生成报告文件），重复 tick 不重复；关闭 `sentinel` 后不再新增模型调用。真实模型判断属概率结果，验收重点为运行、隔离、格式、限频与恢复。
- 心跳（默认开启）：在新行保留 `progressHeartbeat: true`，调小 `progressHeartbeatMinutes` / `progressStallMinutes` / `progressCooldownMinutes` 与共享 `sentinelIntervalMinutes`；确认无新增模型调用、协调者收到 `source.kind='orchestrator-progress'` 的四字段只读短提醒（无详情或报告路径、≤200 字符）、不再新增 `.dsh-orch/reports/heartbeat-*.md`、源主会话不再收到只读知情提示，成功 `session_send_message` 后计数清零，关闭后不再新增；不得把提醒当成卡死或任务失败。旧报告文件仍可打开。

## 6. 发布包冒烟

`pnpm pack` 后用 `test/release/tarball-smoke.test.ts` 的同一口径检查：

- `files` 含 `lib/`、`skills/`、`cordis.patch.yml`、locale、icon、README、CHANGELOG 与 `docs/` 下的随包文档（清单见 `package.json.files`，含开发标准与 DSH 内置机制）；
- `main` 指向 `lib/src/index.js`，全部 `exports` 目标都存在；
- 包内没有 `packages/`、`client/`、`dist/`、`packs/`；
- 技能按 `group/skill` 出现在包内。

`prepublishOnly` 全绿后再打 tag。
