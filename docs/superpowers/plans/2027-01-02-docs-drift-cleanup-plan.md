# 文档漂移整理计划

基准是 `main` 的 `9d50f04`，2027-01-02。来源是只读审计 `.dsh-orch/reports/docs-drift-audit-2027-01-02.md`。该文件被 `.gitignore` 忽略，不在仓库里。本文件把审计结论拆成可逐项执行的清单，每项写明改什么、对照哪里、怎么验证。行号以基准提交为准，执行时以内容为准。

F 与 O 各项的文件、行号与事实来源已在基准提交上核对。PR 2 从 #91 与 PR 1 合并后的 main 切出。#91 只替换 `docs/ARCHITECTURE.md:181` 这一行，其余行号不变。PR 3 与后续跟进的行号来自审计，执行前重新定位。

## 变更总览

| 顺序 | PR | 分支 | 依赖 | 触及范围 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | 本计划 | `docs/drift-cleanup-plan` | 无 | 本文件 |
| 2 | 文档漂移修复与归属收敛，含两个提交 | `docs/drift-cleanup` | 本计划获批准 | `README.md`、`AGENTS.md`、`docs/` 顶层 10 篇、`skills/coordinator/grill-me`、`skills/coordinator/orch-plan`、`docs/superpowers/**`、`docs/probes/*.md` |
| 3 | 角色技能对齐 | `docs/role-skill-alignment` | PR #91 已合并（d5b2a84），PR 2 合并 | `skills/coordinator/orch-execute`、`skills/coordinator/orch-verify`、`skills/worker/executor-protocol`、`docs/TOOLS.md` |

本计划获批准后即可开始 PR 2，不必等本 PR 合并。PR 3 仍是独立 PR，排在 PR 2 之后；它依赖的 #91 已合并（d5b2a84）。PR 3 的三条角色技能 PR 2 不碰，拆开让每个 PR 的 diff 更小；`docs/TOOLS.md` 的读视图字段修正只在 PR 3 做。GitHub 编号以实际创建为准。

PR 2 采用审计建议的一个 PR 两个提交。两个提交改同一批文件，拆成两个 PR 会在修订时互相冲突。预算零余量下，事实修正新增的行由同一 PR 的删减支付。

## PR 1：本计划

- [x] 依赖：无。
- [x] 文件：`docs/superpowers/plans/2027-01-02-docs-drift-cleanup-plan.md`。
- [x] 这一步建的东西：把审计结论变成可逐项执行的清单。
- [x] 结果：执行者不读审计文件也能逐项执行，每项有事实来源与验证方式。
- [x] 验证：`pnpm run check:docs` 与 `pnpm run check:docrefs` exit 0。本文件在 `docs/superpowers/`，不进预算，`check:docrefs` 跳过该目录。

## 硬约束

1. 行数预算 1250/1250，零余量。`pnpm run check:docs` 只统计 `README.md` 与 `docs/` 顶层 `*.md`。每个提交结束时总行数必须不超过 1250，不抬预算。提额规则见 `docs/testing.md`。
2. PR 2 不得触碰：`skills/principles/**`、`skills/workflows/**`、`src/**`、`scripts/**`、`test/**`、`client/**`、`package.json`、`pnpm-lock.yaml`、`cordis.patch.yml`、`CHANGELOG.md`、`.github/**`、`docs/probes/lib/**`、`docs/probes/*.mjs`、`skills/coordinator/orch-execute`、`skills/coordinator/orch-verify`、`skills/worker/executor-protocol`，以及 `docs/ARCHITECTURE.md` 第 181 行的 `ROLE_HINT` 段落。前三个技能文件归 PR 3；第 181 行段落由 #91 改写，PR 2 不动。
3. 被其它文档引用的锚点不能失效，`check:docs` 会校验：
   - `docs/ARCHITECTURE.md#写任务门禁与写后守卫`、`#状态与状态根`、`#消息模板与团队任务卡`
   - `docs/LIMITATIONS.md#后检不是沙箱`、`#提问转发`
   - `docs/TOOLS.md#助理工具orch-assistant`、`#各角色工具面`
   - `docs/CONFIG.md#配置`、`#预设模型`、`#保存与生效`
   - `docs/compat.md#旧配置与宿主回退`
   - `docs/testing.md#4-真机-e2epnpm-run-probe`
   - `docs/DSH-BUILTINS.md#预设agent-preset与工具作用域`、`#依赖与加载`
   - `docs/DEVELOPMENT-STANDARDS.md#23-判例worktree-隔离下沉回官方工具v181-过重`
   - `README.md#从-055x-升级`
4. `CHANGELOG.md` 只追加，不改历史。
5. 门禁通过只证明行数预算与链接可达，不证明文档与源码一致。每条事实项都要对照事实来源读一遍。
6. 协作方式：编排插件已禁用，不用 `orch_mode` 与 `team_task_*`。用 worktree 与 `pstack_subagent`。

## 决策点

批准本计划即视为确认下表的默认值。

| 编号 | 决策 | 默认 | 备选 | 理由 |
| :--- | :--- | :--- | :--- | :--- |
| D1 | `docs/CONFIG.md:46-57` 的手改 YAML 示例 | 保留，标注为 `id: orchestrator` 行的片段，不写宿主 profile 路径 | 删除示例 | `protectDefaultBranch` 与 `presetModels` 需要一个手改示例；profile 路径在仓库内无法核实 |
| D2 | `README.md:70-72` 的 forge bundle 已知现象 | 保留，标注「未在当前宿主版本复验」 | 移到 `docs/LIMITATIONS.md` 或删除 | 审计要求不当作已证实缺陷改写，也不无说明删除 |
| D3 | 宿主契约断言：`docs/compat.md:7` 的 semver 比较、`docs/LIMITATIONS.md:25` 的 `scopesOverlap`、`:94` 的 `DSH_PERMISSION_MODE` | 保留，标注「未核实，仓库内无证据」 | 删除 | 排障需要这些信息；标注避免把未核实当事实 |
| D4 | `docs/compat.md` 的用户与维护者内容混排 | 文件内分「用户升级指引」与「维护者宿主矩阵」两节，冒烟命令标注需仓库检出 | 矩阵移到 `docs/DSH-BUILTINS.md` | 移动会改动随包文档的引用面 |
| D5 | `docs/CONTRIBUTING.md` 的仓库结构 | 写 `src/` 文件数与 `git ls-files src`，保留入口文件，补 `packages/tool-failure-advice` | 列全 27 个文件，多 16 行 | 零余量下多 16 行要靠删别处支付；M4 会重组 `src/` |
| D6 | `docs/ROADMAP.md` 的已完成内容 | M1 与 M2 各压成一行索引；已交付的候选方向移入索引；撤销项删除 | 保留细节 | 路线图只写未完成工作 |
| D7 | `docs/superpowers/**` 与 `docs/probes/*.md` 的历史状态 | 缺横幅的 6 篇 superpowers 旧档与 6 篇 probes 历史报告在顶部加横幅，沿用 `docs/superpowers/specs/2026-12-14-development-standards.md` 的格式，不改正文；该文件已有横幅，保持原样 | 改写正文 | 档案只增不改 |
| D8 | `scripts/check-docs.ts:138` 提示下沉 `docs/superpowers`，而 `check-docrefs` 跳过该目录 | 本轮不改，记为后续跟进 | 顺手改脚本 | 改 `scripts/` 超出纯文档范围 |

## PR 2 提交 1：docs: repair current-state drift

- [ ] 依赖：本计划获批准。
- [ ] 文件：`docs/compat.md`、`docs/testing.md`、`docs/CONTRIBUTING.md`、`docs/CONFIG.md`、`docs/LIMITATIONS.md`、`docs/ARCHITECTURE.md`、`docs/TOOLS.md`、`docs/ROADMAP.md`、`docs/DSH-BUILTINS.md`、`skills/coordinator/orch-plan/SKILL.md`。
- [ ] 这一步建的东西：文档里的事实与源码、脚本、`package.json` 一致。
- [ ] 清单：
  - [ ] F1 `docs/compat.md:3` 的 `3.x` 改为 `4.x`；`:19` 的「不视为 3.0 逐版复验」改为「不视为 4.x 逐版复验」。事实来源：`package.json` 的 `version` 是 4.1.0。`:11` 的 `3.0` 是历史行为，保留。
  - [ ] F2 `docs/testing.md:9` 补真实 node 参数 `--experimental-test-isolation=none --disable-warning=ExperimentalWarning`，并新增一行 `pnpm run test:tool-failure-advice`。事实来源：`package.json` 的 `test` 与 `test:tool-failure-advice`。
  - [ ] F3 `docs/CONTRIBUTING.md:65-73` 的门禁表按实际归属改。`pnpm test` 已含 `typecheck`、`check:docs`、`check:docrefs`。`check:version` 不在 `pretest` 里，由 CI 单独一步与 `prepublishOnly` 覆盖。`probe` 只在改写任务门禁、写后守卫、状态或预设后必跑。事实来源：`package.json` 的 `pretest`、`.github/workflows/ci.yml` 的 `Version consistency` 步骤、`docs/testing.md:16-18`。
  - [ ] F4 `docs/CONTRIBUTING.md:14-33` 的仓库结构按 D5 改，并补 `packages/tool-failure-advice`。11 行文件清单压成计数加入口，净减不少于 6 行，用来支付 F2 与 F9 的新增行。事实来源：`git ls-files src` 为 27 个文件，现有清单只有 11 个；`git ls-files packages` 为 6 个文件。
  - [ ] F5 `docs/CONTRIBUTING.md:50` 的 `link:C:/Users/72489/...` 改为 `link:<本仓库绝对路径>`。
  - [ ] F6 `docs/CONFIG.md:63` 的状态字段补 `version` 与 `taskBoundary`。事实来源：`src/state.ts:33-44`。
  - [ ] F7 `docs/LIMITATIONS.md:43` 的状态字段补 `version` 与 `taskBoundary`。事实来源同 F6。
  - [ ] F8 `docs/ARCHITECTURE.md:111` 与 `:116-120` 的状态结构补 `taskBoundary?: { teamRoot, watermark }`。事实来源：`src/state.ts:27-44`。`start` 写入边界，见 `src/index.ts:166`；`cancel` 见 `:131`，`complete` 见 `:186`；进入 worktree 也推进，见 `src/guards.ts:393`；同一 Team root 的水位单调不减，见 `src/team.ts:69-71`。
  - [ ] F9 `docs/ARCHITECTURE.md:87-104` 的内核模块表补 5 个模块：`src/communication.ts`、`src/dispatch-limit.ts`、`src/report-write.ts`、`src/report-writer.ts`、`src/team.ts`。事实来源：`git ls-files src` 的 27 个文件里表内只有 22 个。
  - [ ] F10 `docs/ARCHITECTURE.md:188` 把 `（含 orch-model-routing）` 从 `skills/planner` 移到 `skills/coordinator`；`:201` 的 `skills/coordinator` 行补 `orch-model-routing`；`:208` 的协调者流程清单补 `orch-model-routing`，并把 `plan-protocol` 写成协调者与计划者共用。事实来源：`skills/coordinator/orch-model-routing/SKILL.md`。
  - [ ] F11 `docs/TOOLS.md:105` 把 `plan-protocol` 只归给计划者的写法改为协调者与计划者都用。事实来源：`docs/TOOLS.md:97` 的表格已把 `plan-protocol` 列给协调者。
  - [ ] F12 `docs/LIMITATIONS.md:45` 的违规上限改为 `state.violations` 保留最近 50 条，`violations.jsonl` 只追加不截断。事实来源：`src/guards.ts:334` 与 `:340`。
  - [ ] F13 `docs/LIMITATIONS.md:30` 的证据白名单补 `pnpm -r|--recursive`、`bun test`，并把 `npm/yarn test` 写成 `npm|yarn run test|typecheck|build|lint`。事实来源：`src/guards.ts:248-261`。`docs/ARCHITECTURE.md:151` 已与源码一致，不改。
  - [ ] F14 `docs/LIMITATIONS.md:9`、`:19` 与 `:80` 删掉「空写域」「写域拦截」旧措辞，改为不按 `write_scopes` 路径拦截的当前口径。事实来源：`src/guards.ts` 的写任务门禁只读官方任务投影。
  - [ ] F15 `docs/CONFIG.md:36` 删掉「本 PR 只可 `Refs #77`」。事实来源：`gh issue view 77` 在 2027-01-02 查询为 OPEN，PR 流程文字不属于用户文档。
  - [ ] F16 `docs/ROADMAP.md:59-60` 的 `src/` 22 个文件改为 27。事实来源：`git ls-files src`。
  - [ ] F17 `docs/ROADMAP.md:15` 的 M3 状态标签 `后续` 改为 `已排期`，与 `:3` 的图例一致。
  - [ ] F18 `docs/DSH-BUILTINS.md:136` 指向 `.dsh-orch/reports/explorer-host-ask-user.md` 的证据链接改为「宿主 0.3.0-rc.2 源码只读解包，未入库」。事实来源：`.gitignore:18`。
  - [ ] F19 `skills/coordinator/orch-plan/SKILL.md:41` 与 `:48` 的 `blockedBy` 改为 `blocked_by`。事实来源：`docs/TOOLS.md:87-89` 的官方字段。
- [ ] 结果：用户与维护者文档里的事实与源码、脚本、`package.json` 一致，总行数不超过 1250。
- [ ] 验证：
  - [ ] 门禁：`pnpm run check:docs`、`pnpm run check:docrefs`、`pnpm run check:version` exit 0。
  - [ ] 实测，输出贴进 PR 评论：
    - [ ] `git ls-files src` 行数为 27，与模块表和 `docs/CONTRIBUTING.md` 的数字一致。
    - [ ] 读 `src/state.ts:33-44`，字段集合与 F6、F7、F8 改后的三处一致。
    - [ ] 读 `src/guards.ts:248-261`、`:334`、`:340`，与 F12、F13 改后的两处一致。
    - [ ] `git grep -n "blockedBy" -- skills/coordinator/orch-plan` 无输出（`orch-execute:30` 读的是 `team_task_list` 返回的任务视图，字段是 `blockedBy`，不改；见 S4）。
    - [ ] `git grep -n "3\.x\|视为 3\.0" -- docs/compat.md` 无输出。
  - [ ] 性能：不适用，无运行时路径改动。

## PR 2 提交 2：docs: clarify ownership and archive status

- [ ] 依赖：提交 1 已提交并通过门禁。
- [ ] 文件：提交 1 的文件，加 `README.md`、`AGENTS.md`、`docs/DEVELOPMENT-STANDARDS.md`、`skills/coordinator/grill-me/SKILL.md`、`docs/superpowers/**`、`docs/probes/*.md`。
- [ ] 这一步建的东西：每条规则只有一个归属文档，历史档案带状态横幅。
- [ ] 清单：
  - [ ] O1 `README.md:13` 删掉「写域后检实现复杂、ROI 低，属设计失误」自我批评，改为一句当前行为，保留 `docs/ARCHITECTURE.md#写任务门禁与写后守卫` 链接。
  - [ ] O2 `README.md:57` 整段压缩为一句，指向 `docs/CONFIG.md#配置` 与 `docs/CONFIG.md#预设模型`。README 不再出现 `orch-sentinel-runtime`、`maxActiveTaskSessions`、`#77`、迁移细节。首屏四要素保留：开头简介、兼容基线、带版本号的安装命令、三分钟入口。
  - [ ] O3 `docs/CONFIG.md:3` 与 README 重复的配置内部细节只留一份，归属 `docs/CONFIG.md`。
  - [ ] O4 `docs/CONFIG.md:46-57` 的 YAML 示例按 D1 标注。
  - [ ] O5 `docs/LIMITATIONS.md:14-26` 的「后检不是沙箱」只留边界：不按路径拦截、不撤改、豁免范围、覆盖不到的副作用。实现机制链接到 `docs/ARCHITECTURE.md#写任务门禁与写后守卫`。标题保留。
  - [ ] O6 `docs/LIMITATIONS.md:25` 与 `:94` 按 D3 标注未核实。
  - [ ] O7 `docs/compat.md` 按 D4 分节；`:36-40` 的冒烟命令标注「需仓库检出，npm 包不含 `scripts/` 与 `test/`」；`:7` 按 D3 标注未核实。
  - [ ] O8 `AGENTS.md:84` 删掉 pretest 链条展开，改为一句链接 `docs/testing.md`。
  - [ ] O9 `docs/DEVELOPMENT-STANDARDS.md:47-59` 的 §2.3 压缩为判例结论加 `docs/ARCHITECTURE.md` 链接，标题保留；`:60-65` 的 §2.4 保留决策规则，机制细节链接 `docs/DSH-BUILTINS.md#依赖与加载`。
  - [ ] O10 `docs/ROADMAP.md:21-47` 的 M1 与 M2 按 D6 各压成一行索引；`:73-76` 已交付的两项移入索引，撤销项删除。事实来源：`src/assistant.ts:243` 的补投信封；`packages/tool-failure-advice` 已在 4.0.0 交付。
  - [ ] O11 `docs/superpowers/` 缺横幅的 6 篇旧档按 D7 加横幅（`specs/2026-12-14-development-standards.md` 已有横幅，不改；本计划文件不加），替代文档指向 `docs/ARCHITECTURE.md` 与 `docs/DEVELOPMENT-STANDARDS.md`。
  - [ ] O12 `docs/probes/` 的 6 篇历史报告按 D7 加横幅，指向 `docs/DSH-BUILTINS.md` 与 `docs/testing.md` §4。不移动 `docs/probes/lib/phrase-match.mjs` 与任何 `.mjs`。
  - [ ] O13 `README.md:70-72` 按 D2 标注未复验。
  - [ ] O14 `skills/coordinator/grill-me/SKILL.md` 的「一次只问一个」与 `:39` 的「一轮最多 4 问」统一为「一次一个，一轮最多 4 个」。`:46` 去掉「把结论写入 `description`」的整表口径与混合字段列举（目标/决策/约束/边界），改为「决策记录作为任务卡字段的依据，不整表写入 `description`」。事实来源：`docs/ARCHITECTURE.md:34`，任务卡渲染忽略未知 key。
  - [ ] O15 `skills/coordinator/orch-plan/SKILL.md:43` 删掉「建任务时由 Lead `reassign` 给具名执行者」，改为派发时再 `reassign` 给已具名的执行者。`:66` 的无 Team 兜底改为「无 Team 时 `orch_mode start` 拒绝、执行者写门禁 fail-closed，先启用 Agent Teams，不能启用时只做只读工作」。事实来源：`docs/LIMITATIONS.md:53`。
- [ ] 结果：每条规则只有一个归属文档；总行数低于基准，预期净减 10 行以上；`skills/principles/**` 与 `skills/workflows/**` 零改动。
- [ ] 验证：
  - [ ] 门禁：`pnpm run check:docs`、`pnpm run check:docrefs`、`pnpm run check:version`、`pnpm test`、`git diff --check main...HEAD` exit 0。
  - [ ] 实测，输出贴进 PR 评论：
    - [ ] `git diff --name-only main...HEAD` 的每一行都在本 PR 的文件清单里，禁用路径零命中。
    - [ ] `git grep -n "orch-sentinel-runtime\|maxActiveTaskSessions\|#77" -- README.md` 无输出。
    - [ ] 只读验收者逐条对照事实来源复核 F1 至 F19 与 O1 至 O15。
  - [ ] 性能：不适用。
  - [ ] 人工复核：PR 2 改用户可见文案，合并前需要独立只读验收者的 PASS 或 PASS+NOTES。

## PR 3：角色技能对齐

- [ ] 依赖：PR #91 已合并（d5b2a84），PR 2 合并。
- [ ] 文件：`skills/coordinator/orch-execute/SKILL.md`、`skills/coordinator/orch-verify/SKILL.md`、`skills/worker/executor-protocol/SKILL.md`、`docs/TOOLS.md`。
- [ ] 这一步建的东西：#91 触及的角色技能文案与运行时契约一致。
- [ ] 清单，行号来自审计；#91 合并后 `orch-execute` 与 `executor-protocol` 的行号后移，执行前按合并后的文件重新定位：
  - [ ] S1 `orch-execute:41` 与 `:48` 的并行指引冲突，统一为「同一 worktree 内写任务串行，确需并行写时用不同 worktree」。事实来源：4.0.0 的 CHANGELOG 已写该口径。
  - [ ] S2 `orch-execute:69-70` 与 `executor-protocol:55-56` 的汇报责任归属不一致，以 `src/communication.ts:90` 的 `renderReportInstruction` 文本为准统一：explorer、planner、verifier 用 `orch_write_report`，executor 用常规写文件工具写同目录 `executor-<slug>.md`，assistant、coordinator 不写盘。
  - [ ] S3 `orch-verify:49` 把必填的「复现」写成可选，改回必填。事实来源：`verification-report` 模板的复现字段。
  - [ ] S4 `skills/coordinator/orch-execute/SKILL.md:30` 的 `blockedBy` 保持不改：`team_task_list` 返回任务视图，阻塞字段是 `blockedBy`，`blocked_by` 只是 `team_task_create` 与 `team_task_update` 的入参。同时修正 `docs/TOOLS.md:89`，它把读工具返回的视图字段写成了入参名。事实来源：已安装宿主 `@deepseek-ai/dsh-tool-agent-team` 的 `TASK_VIEW_SCHEMA` 与工具 `parameters`。
- [ ] 结果：三条角色技能与运行时契约一致，`docs/TOOLS.md:89` 区分读视图字段与写入参，`skills/principles/**` 与 `skills/workflows/**` 零改动。
- [ ] 验证：`pnpm test` exit 0；技能 frontmatter 必填键的结构检查通过；只读验收者复核。

## 对审计的修正

- 审计说 `docs/TOOLS.md:105` 的协调者技能清单漏掉 `plan-protocol`。核对后 `:97` 的表格已列出，问题是 `:105` 的散文把 `plan-protocol` 只归给计划者。按 F11 改散文。
- 审计说 `docs/CONTRIBUTING.md` 列了 27 个 `src` 文件中的 13 个。核对后是 11 个。按 F4 改。
- 审计说 `docs/ARCHITECTURE.md` 的模块表漏掉 `report-write.ts` 与 `report-writer.ts`。核对后还漏掉 `communication.ts`、`dispatch-limit.ts`、`team.ts`。按 F9 一并补。
- 计划原 S4 曾按 `docs/TOOLS.md:89` 把 `orch-execute:30` 的 `blockedBy` 改为 `blocked_by`。核对已安装宿主 `@deepseek-ai/dsh-tool-agent-team` 源码后确认：`team_task_list` 与 `team_task_get` 返回任务视图，字段是 `blockedBy` 与 `writeScopes`；`blocked_by` 与 `write_scopes` 只是写工具入参。S4 改为保持 `blockedBy`，并修 `docs/TOOLS.md:89`。

## 后续跟进

本轮不开 PR。

- 运行时提示词与状态卡重构：`ROLE_HINT` 只在 active 阶段注入、persona 超长行、`phase` 不推进、`src/prompt.ts:20` 与 `:38` 重复门禁规则、`:32` 证据新鲜仍提示重新验证。
- assistant 复用契约：`src/assistant.ts:66-69` 与 `src/communication.ts:84-91` 要求调用 `session_send_message`，而 planner、verifier、assistant 都没挂载该工具。
- 共享 worktree 下的并行写入策略定案。
- `docs/probes` 活跃代码的归属与门禁政策，含 D8。
- `check:docrefs` 覆盖 `.ts` 与代码符号。
- npm 包公开文档与维护者文档的边界。
- `package.json` description 的「写域护栏」残留。
- `.github/workflows/ci.yml` 注释漂移：写的是三份 tsconfig，实际四份；pretest 链条已过时。
- 用按文档、按字符或按结构的检查替代单一总行数。

## 未证明事项

- 宿主 semver 比较器、`scopesOverlap`、`DSH_PERMISSION_MODE`、forge bundle 组合期去重后的运行时表现，仓库内没有证据，本计划未做真机实验。
- issue #77 的后续状态。
- `pnpm run probe` 未跑。PR 2 与 PR 3 不改运行时。
