# 贡献与发布

面向改这个仓库的人。用户文档看 [README](../README.md)，开发取舍看 [DEVELOPMENT-STANDARDS](DEVELOPMENT-STANDARDS.md)，设计看 [ARCHITECTURE](ARCHITECTURE.md)，官方机制与 Hook 看 [DSH-BUILTINS](DSH-BUILTINS.md)，排期看 [ROADMAP](ROADMAP.md)，边界看 [LIMITATIONS](LIMITATIONS.md)。

## 环境

- Node `>= 22.18`（原生 type stripping 直接跑 `.ts`），pnpm 版本由 `packageManager` 固定。
- 运行时依赖：`zod`（输入校验）、`@deepseek-ai/schemastery`（宿主设置页 Config）、`dsh-auto-memory`（跨会话记忆，随包安装，由默认补位行直接加载，模块缺失时降级）；客户端构建用 `vite` + React 类型，React 本体由宿主平台模块表提供（列为 optional peer）。
- 类型检查用官方 `@deepseek-ai/dsh-*` 插件包的类型声明（devDependencies，钉 `0.3.0-rc.1`）；源码只 `import type`，构建产物不含这些包。
- 全部 TypeScript 使用 LF；`lib/` 与 `dist/` 是构建产物，`lib/` 不入库，`dist/client.js` 随包发布。

## 仓库结构

```text
src/index.ts      插件入口：配置、写任务门禁与受保护分支/证据后检接线、状态卡、orch_mode、workspace_active_branches、看门狗
src/context.ts    宿主 ctx 类型面：官方包声明合并 + 0.2.x 兼容补丁
src/state.ts      状态 schema 与原子读写
src/guards.ts     写任务门禁（tools/pre-execute）与受保护分支/证据后检：快照、导航守卫/ensure、程序工具守卫、只读白名单、违规/证据提交
src/gitignore.ts  全局 git ignore 幂等 ensure（内部 helper，无公开包导出）
src/prompt.ts     状态卡 provider（宿主在首次非空或整份 runtime context 快照变化时追加）
src/assistant.ts  助理工具：列工作区、创建/复用协调者会话
src/worktree.ts   根作用域只读工具 workspace_active_branches：近 N 日本地分支发现与 linked worktree 标记
src/watchdog.ts   汇报超时提醒（subagent/start|end + 定时巡检）
src/agents.ts     宿主 agents 服务与 subagent 载荷的反查
src/auto-memory.ts / src/auto-memory-plugin.ts  记忆加载探测与显式备用薄包装（仅显式引用 ./auto-memory 时同名工具冲突整插件跳过；默认行直接加载上游整包）
src/cabin.ts      指挥舱工作区：启动时建目录并登记
preset-tools.ts   预设层工具遮挡（独立导出）
client/src/       左栏「主会话」入口（vite + React TS）
cordis.patch.yml  bundle、官方依赖插件、七个静态预设（含零工具哨兵）
skills/           coordinator / planner / worker 三组随包技能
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
dsh plugin --profile desktop add "link:C:/Users/72489/Documents/dsh-orchestrator"
```

`link:` 安装后，改服务端代码需要 `pnpm run build:server`，改客户端需要 `pnpm run build:client`，然后**彻底退出 DSH 再启动**（刷新页面不会换服务端代码）。

## TypeScript 约定

- 严格模式 + `noUncheckedIndexedAccess`；`erasableSyntaxOnly` 与 `verbatimModuleSyntax` 开启，import 写 `.ts` 后缀。
- 对外输入一律过 zod；不要用 `as` 把未知值硬转成内部类型。
- 纯函数优先：判定、折叠、渲染与 IO 分开，测试直接断言纯函数。
- 失败路径返回可读中文，不把底层堆栈或内部列名抛给用户。
- 注释只解释「为什么」，不重复代码已表达的内容。

## 门禁

每个提交都要过：

| 门禁 | 命令 |
|---|---|
| 类型 | `pnpm run typecheck` |
| 测试 | `pnpm test`（含全部静态门禁） |
| 文档 | `pnpm run check:docs` / `check:docrefs` |
| 版本 | `pnpm run check:version` |
| 真机 | `pnpm run probe`（改写任务门禁 / 后检 / 状态 / 预设后必跑） |

契约或度量基线只在确认是设计变更时更新：

```bash
node scripts/check-contracts.ts --update
node scripts/check-metrics.ts --update
```

## 改动边界

- `cordis.patch.yml` 的 group 只增不减地复用官方插件；新增共享服务时不要加 `isolate`。
- 新增预设行要同步 `preset-tools` 的 `deny` 与 `scripts/check-contracts.ts` 的工具提及清单。
- 状态 schema 变更必须兼容旧文件：新字段给默认值，不能直接让旧 `state.json` 解析失败。
- 守卫分三条 Hook：`tools/pre-execute` 的写任务门禁只对 `WRITABLE_PRESETS`（当前仅 `orch-executor`，集中常量由测试对照 `cordis.patch.yml`）且非放行工具求值，经 `subagents.rootOf` + `sessionProjections.getProjections(root.session, ['agentTeam'])` 即时读官方投影，无本人 `in_progress` 且 `write_scopes` 非空任务时返回 `deny`（`ORCH_TASK_REQUIRED`），不要直调 `agentTeams` 内部 API、不缓存、不做路径校验；`tools/execute` 里依次是程序工具守卫 → worktree 导航策略/ensure → 现有 parent/preset 直通 → `read`/`glob`/`grep` 只读白名单直接 `next()` → 其余受管工具 `handleRoot` 取前后快照，按检出根串行，只判受保护分支与证据失效，并通过 `tools/post-execute` 的 `block` 把受保护分支违规/后检不可用改成失败；`.dsh-orch` 与忽略文件豁免，状态/证据按当前检出根隔离，不折回主仓。除现有 `workingDirectory` 投影读取、官方投影读取、按检出根串行锁、导航状态读取与 `receipts` 回执外，不要新增网络或额外宿主服务调用。
- 改了文档里的 `.js` / `.mjs` 路径后跑 `check:docrefs`（不校验 `.ts` 路径与符号；源码符号引用靠人工与类型检查同步）。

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
