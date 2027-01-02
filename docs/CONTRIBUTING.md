# 贡献与发布

面向改这个仓库的人。用户文档看 [README](../README.md)，开发取舍看 [DEVELOPMENT-STANDARDS](DEVELOPMENT-STANDARDS.md)，设计看 [ARCHITECTURE](ARCHITECTURE.md)，官方机制与 Hook 看 [DSH-BUILTINS](DSH-BUILTINS.md)，排期看 [ROADMAP](ROADMAP.md)，边界看 [LIMITATIONS](LIMITATIONS.md)。

## 环境

- Node `>= 22.18`（原生 type stripping 直接跑 `.ts`），pnpm 版本由 `packageManager` 固定。
- 运行时依赖：`zod`（输入校验）、`@deepseek-ai/schemastery`（宿主设置页 Config）；客户端构建用 `vite` + React 类型，React 本体由宿主平台模块表提供（列为 optional peer）。
- 类型检查用官方 `@deepseek-ai/dsh-*` 插件包的类型声明（devDependencies，钉 `0.4.0-rc.1`）；源码只 `import type`，构建产物不含这些包。
- 全部 TypeScript 使用 LF；`lib/` 与 `dist/` 是构建产物，`lib/` 不入库，`dist/client.js` 随包发布。

## 仓库结构

```text
src/index.ts      根入口（package main 固定 lib/src/index.js）；模块职责见 docs/ARCHITECTURE.md 的内核模块表
src/host/         宿主适配（context / agents / cabin / volatile-config）
src/roles/        角色交互与报告（assistant / communication / question-forward / dispatch-limit / report-write / report-writer）
src/guard/        守卫、状态与仓储（guards / state / team / gitignore / worktree / dispatch-ledger）
src/prompt/       提示与提醒（prompt / preset-models / watchdog）
src/sentinel/     哨兵与心跳（sentinel* / progress-watch）
preset-tools.ts   预设层工具遮挡（独立导出）
client/src/       左栏「主会话」入口（vite + React TS）
cordis.patch.yml  bundle、官方依赖插件、七个静态预设（含零工具哨兵）
skills/           coordinator / planner / worker 角色技能、principles（索引与叶子原则）与 workflows（任务工作流）随包技能
packages/tool-failure-advice/  独立插件：子会话工具失败提醒（不随根包发布；测试 pnpm run test:tool-failure-advice）
scripts/          门禁、版本口径、发布资产、真机探针
test/             kernel / assistant / client / architecture / platform / release
docs/             用户与维护者文档；内置机制与 Hook 速查看 docs/DSH-BUILTINS.md
```

## 本地开发

```bash
pnpm install
pnpm test                 # 全量门禁 + node --test
pnpm run typecheck        # 服务端 / 客户端 / 测试 / 脚本四份 tsconfig
pnpm run build:server     # src/** → lib/
pnpm run build:client     # client/src/** → dist/client.js
```

只改文档时至少跑 `pnpm run check:docs` 与 `pnpm run check:docrefs`；改 `src/` 时跑 `pnpm test`。

安装到桌面做真机验证：

```powershell
dsh plugin --profile desktop add "link:<本仓库绝对路径>"
```

`link:` 安装后，改服务端代码需要 `pnpm run build:server`，改客户端需要 `pnpm run build:client`，然后**彻底退出 DSH 再启动**（刷新页面不会换服务端代码）。

## TypeScript 约定

- 严格模式 + `noUncheckedIndexedAccess`；`erasableSyntaxOnly` 与 `verbatimModuleSyntax` 开启，import 写 `.ts` 后缀。
- 对外输入一律过 zod；不要用 `as` 把未知值硬转成内部类型。
- 接缝先行：判定、折叠、渲染、消息组装与 IO 分开；需要大量 fixture/mock 才能测时，先设计真实调用方使用的接口、注入点或纯函数边界，再继续实现/修复；不新增 test-only 导出或开关；测试直接断言纯函数或复用真实宿主服务，不锁内部实现与提示词措辞。
- 失败路径返回可读中文，不把底层堆栈或内部列名抛给用户。
- 注释只解释「为什么」，不重复代码已表达的内容。

## 门禁

`pnpm test` 已含 typecheck、`check:docs`、`check:docrefs` 与其余静态门禁，提交前跑它即可。`check:version` 不在 `pretest` 里，由 CI 单独一步与 `prepublishOnly` 覆盖。`probe` 只在改写任务门禁、写后守卫、状态或预设后必跑。

| 门禁 | 命令 | 何时跑 |
|---|---|---|
| 静态门禁与测试 | `pnpm test` | 每次提交 |
| 版本口径 | `pnpm run check:version` | 发版前；CI 每次推送单独跑 |
| 真机 | `pnpm run probe` | 改写任务门禁、写后守卫、状态或预设后 |

契约或度量基线只在确认是设计变更时更新（`check:metrics` 报 `JSON.parse 未分类` 时先在基线人工填写分类与理由，见[测试指南](testing.md#3-门禁语义)）：

```bash
node scripts/check-contracts.ts --update
node scripts/check-metrics.ts --update
```

## 改动边界

- `cordis.patch.yml` 的 group 只增不减地复用官方插件；新增共享服务时不要加 `isolate`。
- 新增预设行要同步 `preset-tools` 的 `deny` 与 `scripts/check-contracts.ts` 的工具提及清单。
- 状态 schema 变更必须兼容旧文件：新字段给默认值，不能直接让旧 `state.json` 解析失败。
- 写任务门禁与写后守卫：`tools/pre-execute` 对当前有效 executor 的非豁免工具通过 `subagents.rootOf` → `root.session` → `sessionProjections.getProjections(root.session, ['agentTeam'])` 读取公开投影，要求本人有 `in_progress` 官方任务且数字 task id 高于当前检出根任务水位、边界 Team 根一致（`write_scopes` 不参与、不查路径、不要求 active/enabled，缺边界/旧任务/Team 根不一致 fail-closed，由当前执行者所属 Team 的协调者用自身当前 Team root 调 orch_mode start/cancel 重建边界（旧边界 Team 重建无效；目标被他 Team active 占用先结束占用 Team），投影异常 fail-closed，`team_task_*`/控制/只读工具豁免）。`tools/execute` 依次为程序工具守卫/worktree 导航策略/ensure → 现有 parent/preset 直通 → `read`/`glob`/`grep` 只读白名单直接 `next()` → 其余受管工具 `handleRoot` 取前后快照，按检出根串行，并通过 `tools/post-execute` 的 `block` 把结果改成失败；违规条目只记录 `protected-branch`。除现有 `workingDirectory` 投影读取、按检出根串行锁、导航状态读取与 `receipts` 回执外，不要新增网络或额外宿主服务调用。`.dsh-orch` 无条件豁免，其它忽略文件按用户 Git ignore 口径豁免；状态/证据按当前检出根隔离，不折回主仓。
- 改了文档里的 `.js` / `.mjs` 路径或仓库根目录开头的 `.ts` 路径后跑 `check:docrefs`（上游包路径与裸文件名不查；源码符号引用仍靠人工与类型检查同步）。

## 发版

版本号唯一真源是 `package.json`，遵循 SemVer；`CHANGELOG.md` 首条必须与版本一致。

1. 更新 `CHANGELOG.md` 与 `package.json.version`；README 的「当前 `x.y.z`」与安装命令同步。
2. `pnpm run prepublishOnly` 全绿，`pnpm run probe` PASS。
3. 提交并打 tag，推送触发 release workflow：

   ```powershell
   git add package.json CHANGELOG.md README.md
   git commit -m "release: vX.Y.Z"
   git tag -a vX.Y.Z -m "vX.Y.Z"
   git push origin main --follow-tags
   ```

4. 发布后核对 `npm view @wjj865-code/dsh-orchestrator dist-tags` 与 provenance，再等镜像同步（`pnpm run mirror:check`）。

不要在本机直接 `npm publish`；发布走 release workflow 的 `NPM_TOKEN` 与 provenance。
