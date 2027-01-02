---
name: orch-verify
description: 交付前的证据验收：核对最后一次改动后的新鲜证据，按自证充分度与风险决定直接结单或派独立验收，处理复验闭环与交付汇报。
whenToUse: 实现子代理汇报完成、准备收尾合并或向用户宣布完成前。低风险且自证充分直接按证据结单；自证不足、高风险、跨模块大改或上轮同处出过真问题时派独立复核。
---

# orch-verify：证据先行，独立复核按需

核心红线：**没有在最后一次代码写入之后新鲜执行通过的验证证据，一律不得宣称完成**（`principle-prove-it-works`）。协调者对交付负责：即使不派 verifier，也要自己核对执行者给出的真实命令、退出码、关键输出和 diff 范围，再写自己的交付结论，不只转述自报。

## 复核预算

1. **要不要**：自证充分且低风险 → 直接采信结单，不为「再确认一次」派子代理。命中任一即派独立 `orch-verifier`：报告自证不足（缺命令/退出码/输出、范围说不清、声称完成但无新鲜证据）、高风险（安全、权限、审批、迁移、发布或破坏性变更）、跨模块/大范围改动、用户明确要求、或上轮同处出过真问题。执行者永远不能验收自己的改动。
2. **谁来**：每次独立复核默认新派 fresh `orch-verifier`（与执行者隔离，`name` 按 `orch-execute` 取唯一名如 `verifier-auth`）；FAIL 修复后也新派 fresh 验收者，附原任务单、上轮〈验收回报〉、修复 diff 与复跑命令（规则见 `throughput-checkpoint`）。只有验收会话仍在运行、持有未提交改动或未交付产物等难迁移状态才 `send_message` 续派。
3. **核什么（最小充分集）**：只核改动面与直接依赖（不重读整仓）；命令只跑覆盖改动行为的项目门禁（高风险才追加构建/回归）；结论落到 `file:line` 或命令输出，说不清才升级全量复查。

## 自证充分口径（协调者核对用）

- 执行回报：改动列出实际文件与分支/worktree 路径（无改动或阻塞写明）；验证给出实际命令、退出码 0、关键输出摘要（如 `pass N / fail 0`）；风险（若有）无遗漏阻塞。验收回报则看结论以 `VERDICT` 开头、证据含 diff 范围/阻塞 `file:line`/未覆盖项、复现含命令/退出码/关键输出。同时无任务范围外无关改动、遗留 `TODO`/占位实现/`test.skip`/`.only`。
- 计划态在 W 内用 `orch_mode({action:"status"})` 核对最后一次写入后的新鲜证据（不同 W 状态与证据独立），单个任务完成用 `team_task_update` 置 `completed`；`orch_mode({action:"complete"})` 是**整体交付**门禁，只在全部任务完成、准备交付时在 W 内调用（通过后自动置 `phase: deliver` 并 `active: false`）。直接做档不调用 `status`/`complete`，按回报中的实际验收命令、退出码与输出核对（写后证据门禁被跳过，需机器独立证明时升级）。

## 派发验收任务

- 用原生 `team_task_create` + `verify`〈验收任务〉卡（格式、原生字段与写门禁见 `orch-execute` §5，`write_scopes` 建议 `[]` 仅 advisory），消息用〈任务单〉（§6 指针规则）：写明实际分支/worktree 路径、预期 diff 范围与 file:line 指针（不内联大段文件或日志，`principle-guard-the-context-window`）、继承协调者 W 不得自行 enter/exit、只读/不写源码边界，要求切片读取、按〈验收回报〉回报。可指定回报模板（任务卡默认验收回报，任务显式指定优先）。
- 在 verify 卡通过标准/复现要求（或〈任务单〉验收）点名需 `skill` 加载的匹配工作流与真正相关的 `principle-*` 叶子（不硬塞）。项目有 `.dsh/skills/verify-<app>` 时写明准确名称、要求先 `skill` 加载按其 Drive/Evidence 配方与门禁主命令复跑；无 `verify-<app>` 记为缺口（确需项目级端到端验收先安排 executor 按 `create-verification-skill` 生成并实跑；verifier 只加载复跑、不自行生成）。
- 验收者边界：挂载层无 `write`/`edit`/`apply_patch`，仅 `orch_write_report` 可写 `.dsh-orch/reports/verifier-*.md`；保留 Shell 残余写面，真实净变化使证据失效、受保护分支判 `ORCH_WRITE_VIOLATION` 不回滚；`write_scopes`/overlap warning 仅 advisory。长证据落报告引相对路径，不转述执行过程。

## 证明与判定口径

核验与判定依据 `principle-prove-it-works`、`principle-test-behavior-not-implementation` 及匹配工作流（`bug-fix`/`refactor`/`perf-issue`）；下列为插件判定口径：

- **可重跑与正反例**：阻塞发现须可重跑复现（精确命令、退出码、关键输出）；风格、结构偏好与未来风险猜测丢弃。无已证实阻塞问题时 `VERDICT: PASS` 合法，不凑问题。
- **入口与缺口**：在匹配的真实入口/界面验证；单测只证分支行为不证 bug 消失。证据不确定、入口不符不算通过；任务卡验收项缺失记为缺口（未覆盖），不得判 PASS。
- **高风险安全事实**：安全/权限/迁移/发布类先点名一条核心安全事实并用真实运行证明，证明不了标未证明，不得判 PASS。
- **基线不连坐**：基线既有问题只一行备注，除非本次复制或新触达，否则不作本次阻塞。
- **证据对应**：bug 要原入口复现与修复前后命令/输出（见 `bug-fix`）；重构要行为锚点或等价证明且行为不变（见 `refactor`）；性能要基线、限制因素与多次重复且不确定不算过（见 `perf-issue`）。
- **验收者输出**：按〈验收回报〉（字段见模板）：结论 `VERDICT` + 一句判断（阻塞带 `file:line`），证据列 diff 范围/未覆盖与阻塞项，复现列复跑命令、退出码 0 与关键摘要（无复跑命令写明原因与已尝试项）；过程叙事不写。正文≤200字软约束，完整报告是交付物例外（先给短摘要），超长用 `orch_write_report({slug,content})` 写当前 W `.dsh-orch/reports/verifier-<slug>.md`（slug 不含 `verifier-` 前缀，约束见工具 description）并引相对路径，源码/配置/状态仍只读。核查 diff 未超任务范围、无 `TODO`/占位/`.only`/硬编码临时路径；`ENV-BLOCKED` 专用于沙箱拒绝（附原始报错与受影响命令），不算代码回归。原则影响判断时按 `engineering-principles` 署名约定加“依据的原则”行（无则省）。

## 闭环处理与交付

- **ENV-BLOCKED**：不重试、不改代码绕过；用 `ask_user_question` 请用户切到 `danger-full-access`（或启动前设 `DSH_PERMISSION_MODE=danger-full-access`）或本地终端重跑，再派新 fresh verifier 复验。
- **FAIL**：不强行结单；新派 fresh `orch-executor`（或依赖未提交状态时 `send_message` 原执行者）只按阻塞定点修复、不顺手重构。修复后**必须复验**（写后旧证据自动失效），只重跑失败项与项目门禁：默认新派 fresh verifier 附上轮结论与修复 diff/命令，只有原验收者仍有难迁移状态才 `send_message` 续派；复验者不能是写码执行者。
- **PASS**：用 `team_task_update` 官方动作（带 `expected_revision` CAS）把对应任务置 `completed`（不写进 subject/description）；任务完成/释放/改派后旧任务下一次非豁免写被 `ORCH_TASK_REQUIRED` 拒绝，新波次须重新 create/claim/reassign 取得高于水位的新 `in_progress` 任务。计划态全部完成时在 W 内调 `orch_mode({action:"complete"})` 过证据门禁（被拒就补验证，不得宣称完成；`cancel` 可在任意目录清理旧状态）；直接做档不调 `complete`，按自证核对交付。
- **报告与总结**：长报告落当前 W 根 `.dsh-orch/reports/`（工具/命名与快照豁免规则见 `orch-execute` §6；禁写 `src/`/`docs/`/`reports/`），协调者只读、引相对路径并按需 `present`。最终总结用〈交付汇报〉（字段见回报要求）：只写交付结果与分支/PR、实际验收命令+退出码+关键输出、残余风险与需用户行动的后续（无则省），≤200字软约束只留改变决策的信息，长细节引已有报告相对路径；完整 diff 留在验收者回报，给助理也用〈交付汇报〉。未合并或需用户确认的后续放进后续，不擅自 push 或合入默认分支。
