# 后续跟进整理计划

基准是 `main` 的 `837c7e4`，2027-01-02。来源是上一轮计划 [2027-01-02-docs-drift-cleanup-plan.md](2027-01-02-docs-drift-cleanup-plan.md) 的「后续跟进」一节与跨模型复核。本文件把每项拆成决策点与可逐项执行的清单。行号以基准提交为准，执行时以内容为准。事实已在基准提交上核对。

## 变更总览

| 顺序 | PR | 分支 | 依赖 | 触及范围 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | 本计划 | `docs/followups-plan` | 无 | 本文件 |
| 2 | 共享 worktree 写策略与 phase 指引 | `docs/policy-record` | 无 | `docs/ARCHITECTURE.md`、`docs/LIMITATIONS.md`、`skills/coordinator/orch-execute/SKILL.md` |
| 3 | 包描述与 CI 注释 | `chore/pkg-ci-notes` | 无 | `package.json`、`.github/workflows/ci.yml` |
| 4 | assistant 复用回报契约 | `fix/reuse-report-contract` | 无 | `src/communication.ts`、测试、`docs/ARCHITECTURE.md`、`docs/TOOLS.md` |
| 5 | 提示词去重与失效警告 | `fix/prompt-dedupe-stale` | 无 | `src/prompt.ts`、`test/kernel/prompt.test.ts`、`docs/ARCHITECTURE.md` 状态卡段 |
| 6 | probes 活跃代码与超预算提示 | `chore/probes-helper-move` | 无 | `docs/probes/lib/**` 移到 `scripts/lib/`、`test/platform/probe-phrase.test.ts`、`docs/probes/main-session-probe.mjs`、`docs/probes/main-session-probe.md`、`scripts/check-docs.ts`、`docs/testing.md` |
| 7 | docrefs 覆盖 `.ts` 路径 | `feat/docrefs-ts` | PR 6 合并 | `scripts/check-docrefs.ts`、测试、`docs/testing.md`、`docs/CONTRIBUTING.md`、`docs/DSH-BUILTINS.md`、`docs/ROADMAP.md`、`docs/probes/*.md` |

PR 2 至 PR 6 互不依赖，可并行开始。PR 2、PR 4、PR 5 都改 `docs/ARCHITECTURE.md`，但分处不同段落，合并顺序按上表。GitHub 编号以实际创建为准。

## 硬约束

1. 不碰 `skills/principles/**`、`skills/workflows/**`；`CHANGELOG.md` 只追加，不改历史。
2. 改行为先红后绿：先在已有 owner 测试或新增用例里让目标行为失败，再实现，把红与绿两次输出贴进 PR 评论。纯文案与纯重命名不加测试。
3. 不新增 test-only 导出、开关或反向依赖；不写提示词/文案的逐字断言。
4. 16 个跨文档锚点保持可达，尤其 `#写任务门禁与写后守卫`、`#后检不是沙箱`、`#消息模板与团队任务卡`。
5. 合并前每个 PR 要 CI 双平台绿、`pnpm test` 绿，并由未参与写作的只读验收者给出 PASS 或 PASS+NOTES。操作者已授权本轮按依赖顺序自行合并。
6. `docs/testing.md` 是命令与门禁说明的唯一归属；本计划不抬 1250 行预算，当前 1222 / 1250。

## 决策点

批准本计划即视为确认下表的默认值。

| 编号 | 决策 | 默认 | 备选 | 理由 |
| :--- | :--- | :--- | :--- | :--- |
| D1 | assistant 复用要求调用 `session_send_message`，但 planner、verifier、assistant 没挂该工具 | 只在目标预设挂载工具时附加「必须调用」要求（`orch-coordinator`、`orch-explorer`、`orch-executor`）；其它预设只给模板字段 | 给 planner、verifier、assistant 挂 `tool-session-control` | 最小改动，保留「planner/verifier 不直接发消息」的既有设计；挂工具会扩大工具面并改 probe 白名单 |
| D2 | `src/prompt.ts` 的重复门禁规则与失效警告 | 删 executor `ROLE_HINT` 里与「写入门禁」重复的规则句，保留它的独有事实；「需重新验证」只在没有新鲜证据时显示 | 保留重复 | 同一张卡重复同一规则；计数格式不变，修复后误报消失 |
| D3 | `ROLE_HINT` 注入时机 | 保持只在 active 阶段注入；direct-do 不注入状态卡 | 为非 active 的编排预设注入最小护栏卡 | persona 与 executor-protocol 已承载 direct-do 约束；注入会改每步提示与 probe 预期 |
| D4 | persona 超长行 | 不改。`cordis.patch.yml:113` 是唯一超 2000 字符行（解析后 3052 字符）；`>-` 折行只在原有空格处切才不改字符串，且自定义 YAML 解析测试不接受 `prefix: >-` 子行 | 拆行并改测试解析器 | 改动面大于收益 |
| D5 | `phase` 从不推进 | 在 `orch-execute` 加指引：派发执行波次时 `orch_mode({action:"phase",phase:"execute"})`，派发验收前切 `verify`；`docs/ARCHITECTURE.md` 补 `action:"phase"` 说明 | 删掉状态卡阶段行 | 运行时已有动作却没人调用；只改技能文案与文档，零测试破坏 |
| D6 | 共享 worktree 的并行写 | 定为约定不是门禁：同一 worktree 内写任务串行，只读子代理可并行，确需并行写用不同 worktree；插件不加锁、不按路径拦截；写决策记录并清掉文档里「写域不重叠即可并行」的矛盾表述 | 加运行时串行门禁 | 证据门禁已让并发写互相作废；硬门禁要新增状态与拒绝码 |
| D7 | probes 活跃代码与超预算提示 | 把 `docs/probes/lib/phrase-match.mjs` 与 `.d.mts` 移到 `scripts/lib/`（若 `check:boundaries` 拒绝 test→scripts，则放 `test/helpers/`）；`check-docs.ts:138` 与 `docs/testing.md:22` 的措辞改为历史计划与规格才放 `docs/superpowers/`（不做引用检查），不再把当前细节引向盲区 | 让 docrefs 扫描 superpowers | 历史档案带大量失效引用，扫描要为每篇加豁免 |
| D8 | `check:docrefs` 扩展 | 覆盖仓库根开头的 `.ts` 路径引用（`src/`、`test/`、`scripts/`、`client/`、`docs/`、`skills/`、`packages/`、`locale/`），支持行号后缀与行列表；上游包路径（包名开头）与裸文件名不检查；符号引用不扩展 | 不动，或连符号一起查 | 路径能挡住失效 `.ts` 引用；符号绑定要编译信息，脆弱且 `check:contracts` 已覆盖导出与挂载 |
| D9 | npm 包文档边界 | 保持 `package.json.files` 的 10 篇文档不变 | 只发用户文档并把仓库内链改成 GitHub 绝对链接 | `testing.md`、`CONTRIBUTING.md` 在 `REQUIRED_ASSETS`，`compat.md` 链接 `testing.md`；移出会让随包内链失效并改契约基线 |
| D10 | 门禁替代 | 保持 1250 总预算，不新增按文档上限 | 引入单篇上限 | 余量 28 行；单篇上限要改 `docs-budget` 测试与多处规则文案，收益未证 |
| D11 | 包描述与 CI 注释 | 改：`package.json:4` 的「写域护栏」改为「写任务门禁」；`ci.yml:55` 改四份 tsconfig，`:61-62` 改当前 pretest 链条 | 不改 | 两处已核实残留 |
| D12 | 旧措辞与历史锚点 | 改 `docs/ARCHITECTURE.md:131` 的「属于设计失误」为中性当前行为；`CHANGELOG.md` 4 个历史锚点不改 | 回写 CHANGELOG | 只追加是既定口径 |

## PR 2：docs: settle shared-worktree writes and phase guidance

- [ ] 依赖：无。
- [ ] 文件：`docs/ARCHITECTURE.md`、`docs/LIMITATIONS.md`、`skills/coordinator/orch-execute/SKILL.md`。
- [ ] 这一步建的东西：写并发与 `phase` 从没人定的规矩变成有归属的决策与指引。
- [ ] 清单：
  - [ ] A1 `docs/ARCHITECTURE.md:127` 补 `action:"phase"` 的语义：只有 `orch-coordinator`、只在 linked worktree 根、要求编排 active；不改 `active`，不产生额外拦截。事实来源：`src/index.ts:117-122,140-142,170-175`、`docs/TOOLS.md:7,13`、`docs/LIMITATIONS.md:37`。
  - [ ] A2 `docs/ARCHITECTURE.md` 的状态段写决策记录：同一 worktree 内写任务串行、只读子代理可并行、确需并行写用不同 worktree；插件不加锁、不按路径拦截；证据门禁让同一 worktree 的并发写互相作废。事实来源：`CHANGELOG.md` 4.0.0、`skills/coordinator/orch-execute/SKILL.md:31,48`。
  - [ ] A3 改 `docs/LIMITATIONS.md:56` 的「互不依赖且写域不重叠可并行，重叠或依赖串行（advisory 不强制）」，改为与 A2 一致（写任务同 worktree 串行、只读可并行、并行写用不同 worktree）。`docs/ARCHITECTURE.md` 里只有 `:137` 的「按检出根串行（不同根并行）」讲并发，与 A2 一致，不改。
  - [ ] A4 `docs/ARCHITECTURE.md:131` 删掉「实现复杂、ROI 低，属于设计失误」的自我批评，改为中性当前行为：不按 `write_scopes` 路径拦截，只用官方任务投影与写后守卫。
  - [ ] A5 `skills/coordinator/orch-execute/SKILL.md` 的执行期管理加一条：派发执行波次时 `orch_mode({action:"phase",phase:"execute"})`，派发验收前切 `verify`，`complete` 自己会置 `deliver`。事实来源：`src/index.ts:170-175,184-186`。
  - [ ] A6 锚点 `#写任务门禁与写后守卫`、`#状态与状态根` 保留。
- [ ] 结果：写并发与 `phase` 有唯一归属，文档不再自相矛盾。
- [ ] 验证：
  - [ ] unit：`node scripts/check-docs.ts`、`check:docrefs`、`check:version`、`pnpm test`、`git diff --check` exit 0。
  - [ ] live：`git grep -n "可并行\|互不依赖" -- docs/ARCHITECTURE.md docs/LIMITATIONS.md` 只剩与 A2 一致或表的表述；`git grep -n "属于设计失误" -- README.md docs ':!docs/superpowers'` 无输出；`git grep -n "phase" -- skills/coordinator/orch-execute/SKILL.md` 命中 A5。
  - [ ] perf：不适用。

## PR 3：chore: fix package description and CI comments

- [ ] 依赖：无。
- [ ] 文件：`package.json`、`.github/workflows/ci.yml`。
- [ ] 这一步建的东西：包描述与 CI 注释说当前事实。
- [ ] 清单：
  - [ ] B1 `package.json:4` 的「写域护栏」改为「写任务门禁」。事实来源：`docs/ARCHITECTURE.md#写任务门禁与写后守卫`、`src/guards.ts`。
  - [ ] B2 `.github/workflows/ci.yml:55` 的「三份 tsconfig」改为四份：root / client / test / scripts。事实来源：`package.json:63`。
  - [ ] B3 `.github/workflows/ci.yml:61-62` 的 pretest 链条改为 `typecheck → build:client → check:client → build:server → check:metrics → check:boundaries → check:contracts → check:docs → check:docrefs → node --test`。事实来源：`package.json:64-65`。
- [ ] 结果：两处残留消失，门禁不变。
- [ ] 验证：
  - [ ] unit：`pnpm test` exit 0；`git diff --check` exit 0。
  - [ ] live：`git grep -n "写域护栏" -- package.json` 无输出；`git grep -n "三份 tsconfig\|metrics → boundaries → build:server" -- .github/workflows/ci.yml` 无输出。
  - [ ] perf：不适用。

## PR 4：fix(assistant): require session_send_message only where it is mounted

- [ ] 依赖：无。
- [ ] 文件：`src/communication.ts`、`test/kernel/communication.test.ts`、`test/assistant/assistant.test.ts`、`docs/ARCHITECTURE.md`、`docs/TOOLS.md`。
- [ ] 这一步建的东西：回报要求只在目标预设挂载 `session_send_message` 时出现。
- [ ] 清单：
  - [ ] C1 `src/communication.ts` 增加单一谓词或集合作为「该预设经 `session_send_message` 回报」的唯一来源：`orch-coordinator`、`orch-explorer`、`orch-executor` 为真，其它预设与 `undefined` 为假。`renderReportInstruction`（`:83-92`）为真时保持现有 `【回报要求】完成后必须调用 session_send_message(...)`；为假时只输出模板字段说明，不含必须调用句。`selectMessageTemplate` 不变。`src/assistant.ts:66-70` 只传 `{ preset }`，不需改。事实来源：`cordis.patch.yml:142,274,468` 是唯一挂载点。
  - [ ] C2 先改测试再改实现：`test/kernel/communication.test.ts` 的 `REPORT` 正则（`:29`）、`parseReport` 调用点（`:124-127`）与渲染用例（`:226-280`），以及 `test/assistant/assistant.test.ts` 的 `assertReport`（`:183-188`）与相关复用用例（`:321-339`、`:455-475`、`:958-1044`）按新契约分支：挂载三预设保留必须调用句；planner、verifier、assistant、未知预设断言模板字段且不含必须调用句。新建与显式补投用例保持原断言。`test/platform/cordis-patch-yaml.test.ts:236-257`（planner/verifier 不挂工具）不动。先让新断言失败，再实现 C1 让它通过。
  - [ ] C3 改 `docs/ARCHITECTURE.md:28,36`（核对 `:23,:64`）与 `docs/TOOLS.md:33` 中「每个预设复用都要求调用」的句子，写清新契约：协调者、探索者、执行者用 `session_send_message` 回报；planner 与 verifier 的结果经子代理结算回投；assistant 与 coordinator 不写盘；未挂工具的复用只给模板字段。`docs/TOOLS.md:49`、`docs/LIMITATIONS.md:52,57`、`docs/DSH-BUILTINS.md:124` 只按字面核对，仍然成立就不动，LIMITATIONS 里协调者漏调导致助理收不到结论的事实保留。
- [ ] 结果：`renderReportInstruction` 不再要求调用未挂载的工具，文档与运行时一致。
- [ ] 验证：
  - [ ] unit：`pnpm test`（含 pretest）exit 0；贴红（改测试后实现前）与绿两次输出；`git diff --check` exit 0。
  - [ ] live：`pnpm run probe` exit 0，工具面、白名单与复用检查不变；`git grep -n "必须调用 session_send_message" -- src` 只出现在条件分支内。
  - [ ] perf：不适用，字符数只减不增。

## PR 5：fix(prompt): dedupe executor gate hint and stale revalidate warning

- [ ] 依赖：无。
- [ ] 文件：`src/prompt.ts`、`test/kernel/prompt.test.ts`、`docs/ARCHITECTURE.md`（状态卡段）。
- [ ] 这一步建的东西：执行者状态卡只说一遍写入门禁；「需重新验证」只在确实需要时出现。
- [ ] 清单：
  - [ ] D1 `src/prompt.ts:20` 的 executor `ROLE_HINT` 去掉与 `:38` 写入门禁重复的规则句（本人 `in_progress` 任务、任务 id 高于水位、边界 Team 根一致、`write_scopes` 仅 advisory、写后守卫生效），保留独有事实：可 create/claim、完成/释放/删除后立即拒写、应守任务范围。`:38` 保留，恢复规则在它上面。事实来源：`test/kernel/prompt.test.ts:40-57,68-74` 断言 `写入门禁` 字段。
  - [ ] D2 `src/prompt.ts:32` 的「（最后一次写入后需重新验证）」只在 `fresh.length === 0` 且 `state.lastWriteAt !== undefined` 时显示，文案改为「最后一次改动或违规后需重新验证」；`N 条新鲜 / M 条失效` 计数格式不变。事实来源：`src/guards.ts:277-284,324-326`。
  - [ ] D3 `test/kernel/prompt.test.ts` 先加回归：新鲜证据存在时卡片不含「需重新验证」，没有新鲜证据时含；沿用现有卡片字段断言的方式，断言条件行为不锁整句；再实现 D2 让它通过。现有 `:44` 的计数断言保持。
  - [ ] D4 `docs/ARCHITECTURE.md` 状态卡段（`:174-186`）写完与 D1、D2 一致：重建规则属于写入门禁字段而非 `ROLE_HINT`（纠正 `:186` 的归属），示例行 `:181` 的提示改为「最后一次改动或违规后需重新验证」。
- [ ] 结果：执行者卡片不再重复门禁规则，重新验证的提示不再误报。
- [ ] 验证：
  - [ ] unit：`pnpm test`（含 pretest）exit 0；贴新增回归的红与绿输出；`git diff --check` exit 0。
  - [ ] live：`pnpm run probe` exit 0；手工渲染 executor active 卡片，确认写入门禁出现一次且新鲜证据下无「需重新验证」。
  - [ ] perf：记录执行者卡片修改前后的字符数（人工测量，非门禁），只应减少。

## PR 6：chore(scripts): move active probe helper and fix the sink hint

- [ ] 依赖：无。
- [ ] 文件：`docs/probes/lib/phrase-match.mjs`、`docs/probes/lib/phrase-match.d.mts`（移动）、`test/platform/probe-phrase.test.ts`、`docs/probes/main-session-probe.mjs`、`docs/probes/main-session-probe.md`、`scripts/check-docs.ts`、`docs/testing.md`。
- [ ] 这一步建的东西：`docs/probes/` 只留档案与一次性探针脚本，当前门禁提示不再把细节引向引用检查盲区。
- [ ] 清单：
  - [ ] E1 把 `docs/probes/lib/phrase-match.mjs` 与 `.d.mts` 移到 `scripts/lib/`（test 与 scripts 同属根包，`check:boundaries` 允许这条 import），更新 `test/platform/probe-phrase.test.ts:4` 与 `docs/probes/main-session-probe.mjs:4` 的 import、`docs/probes/main-session-probe.md:10` 的路径。空的 `docs/probes/lib/` 删除。事实来源：仅这两处 import 与一处文档引用。
  - [ ] E2 `scripts/check-docs.ts:138` 与 `docs/testing.md:22` 的超预算措辞改为：先删/并重复段；带日期的历史计划与规格才放 `docs/superpowers/`（该目录不做引用检查，不收当前细节）；当前细节留在归属文档；新增只在发布评审时显式提额。必须保留 `test/platform/docs-budget.test.ts:35-44` 匹配的短语：`先删/并重复段`、`发布评审时显式提额`、`别为过门禁临时抬预算`，且不出现 `别抬预算`；该测试不需要改，若改了这些短语要同步。
  - [ ] E3 跑 `check:docs`、`check:docrefs`、`check:version`、`pnpm test`（含 `check:boundaries`、`check:contracts`、`check:metrics`）；如契约基线或路径映射需要更新，先确认是设计变更再 `--update`，并在 PR 里说明。
- [ ] 结果：活跃辅助代码离开档案目录，超预算提示与 `check-docrefs` 的扫描范围一致。
- [ ] 验证：
  - [ ] unit：上述门禁与 `pnpm test` exit 0；`git diff --check` exit 0。
  - [ ] live：`node --input-type=module -e "import('./scripts/lib/phrase-match.mjs').then(m => console.log(typeof m.matchesPhrase))"` 输出 `function`（放 `test/helpers/` 时用对应路径）；`git grep -n "phrase-match" -- docs README.md` 只命中新路径与历史计划里的旧记录；`git grep -n "下沉到 docs/superpowers" -- scripts docs/testing.md` 不再出现引导当前细节的措辞。
  - [ ] perf：不适用。

## PR 7：feat(scripts): check .ts path references in current docs

- [ ] 依赖：PR 6 合并。
- [ ] 文件：`scripts/check-docrefs.ts`、新增 `test/platform/docrefs.test.ts`、`docs/testing.md`、`docs/CONTRIBUTING.md`、`docs/DSH-BUILTINS.md`、`docs/ROADMAP.md`、`docs/probes/*.md`。
- [ ] 这一步建的东西：当前态文档里失效的仓库内 `.ts` 路径会被门禁挡住。
- [ ] 清单：
  - [ ] F1 `scripts/check-docrefs.ts` 扩展：除 `.js`/`.mjs` 外，检查反引号与 markdown 链接中以仓库根目录开头（`src/`、`test/`、`scripts/`、`client/`、`docs/`、`skills/`、`packages/`、`locale/`）的 `.ts` 路径，支持 `:line` 与 `:a-b,c` 行列表后缀；包名开头的上游路径与裸文件名不检查；`docs/superpowers/**` 继续跳过；`docrefs:history` 标记继续豁免。头注释、成功文案与 `--comments` 范围说明同步。导出可测试的纯函数（如 `findDeadRefs(root)`，与 `check-docs.ts` 的 `collectProblems` 同形；现在脚本不导出任何东西，测试无法调用）。
  - [ ] F2 处理现有命中：`docs/DSH-BUILTINS.md:116` 的 `src/types.ts:211-282` 改为 `dsh-api-session-controller/src/types.ts:211-282`；`docs/ROADMAP.md:32` 的旧测试路径加同行 `docrefs:history` 标记；`docs/probes/` 里扫描命中的历史报告用 `<!-- docrefs:history:start -->` 与 `end` 包住历史正文，正文不改，至少覆盖 `p0-inventory.md`、`stop-reason-probe.md`、`native-first-matrix.md`、`main-session-probe.md`。事实来源：扩展后在基准提交上跑出的完整命中清单。
  - [ ] F3 更新 `docs/testing.md:16,54` 与 `docs/CONTRIBUTING.md:77` 关于「不检查 `.ts`」的说明；新增 `test/platform/docrefs.test.ts`（现在没有测试引用 `check-docrefs.ts`）补三条：死 `.ts` 引用报错、上游包路径与裸文件名忽略、历史标记豁免。
  - [ ] F4 符号引用不扩展，继续由人工与类型检查覆盖（D8）。
- [ ] 结果：当前态文档的仓库内 `.ts` 路径可被门禁校验，历史档案与上游引用不误报。
- [ ] 验证：
  - [ ] unit：`pnpm test`（含 pretest）exit 0；先写 F3 的新用例并确认在旧脚本上失败，再实现 F1 让它通过；`git diff --check` exit 0。
  - [ ] live：`node scripts/check-docrefs.ts` 在基准文档上 exit 0 并给出新的篇数与覆盖说明；临时副本里加一条失效 `src/dead.ts` 引用确认被报错（不提交）。
  - [ ] perf：不适用。

## 后续跟进（本轮不做）

- 运行时提示词大重构（persona 与角色技能去重、提示预算人工测量）。
- 按文档、字符或结构替代总行数门禁（D10）。
- npm 包只发用户文档的边界方案（D9）。
- `CHANGELOG.md` 4 个历史锚点（只追加）。
- `check:docrefs` 的代码符号覆盖（D8）。

## 未证明事项

- `docs/compat.md:11` 的宿主 semver 比较、`docs/LIMITATIONS.md:19` 的 `scopesOverlap`、`docs/LIMITATIONS.md:87` 的 `DSH_PERMISSION_MODE` 仍是未核实断言，本轮不改。
- `pnpm run probe` 只覆盖既有真机路径；assistant 复用 planner、verifier 会话的真实回报仍没有真机场景，由假宿主测试覆盖。
- `team_task_list` 的视图字段结论只对照了已安装的 0.4.0-rc.2。
