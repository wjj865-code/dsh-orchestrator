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
- 在 verify 卡通过标准/复现要求（或〈任务单〉验收）点名需 `skill` 加载的匹配工作流与真正相关的 `principle-*` 叶子（不硬塞）。`verify-<app>` 的加载复跑、缺失记缺口与 `create-verification-skill` 生成职责分工以随包 `create-verification-skill` 工作流「本插件证据门禁与产物集成补充」及 `executor-protocol` 为准（verifier 只加载复跑，不自行生成）。
- 验收者边界与回报口径见 `verifier-protocol`（只读源码/配置/状态，仅 `orch_write_report` 写报告；Shell 残余写面使证据失效）。

## 验收口径引用

独立验收者的只读边界、必审维度（change-size / project-standards）、证明判定口径、〈验收回报〉字段、完整报告与沙箱 `ENV-BLOCKED` 细则，唯一真源为 `verifier-protocol`（`skills/worker`，协调者与验收者均已挂载；验收者 persona 要求开工先加载）。协调者派发验收时在任务单写明「开工先 `skill` 加载 `verifier-protocol`」，核回报时按同一技能判定，本技能不维护第二份口径。

## 闭环处理与交付

- **ENV-BLOCKED**：不重试、不改代码绕过；用 `ask_user_question` 请用户切到 `danger-full-access`（或启动前设 `DSH_PERMISSION_MODE=danger-full-access`）或本地终端重跑，再派新 fresh verifier 复验。
- **FAIL**：不强行结单；新派 fresh `orch-executor`（或依赖未提交状态时 `send_message` 原执行者）只按阻塞定点修复、不顺手重构。修复后**必须复验**（写后旧证据自动失效），只重跑失败项与项目门禁：默认新派 fresh verifier 附上轮结论与修复 diff/命令，只有原验收者仍有难迁移状态才 `send_message` 续派；复验者不能是写码执行者。
- **PASS**：用 `team_task_update` 官方动作（带 `expected_revision` CAS）把对应任务置 `completed`（不写进 subject/description）；任务完成/释放/改派后旧任务下一次非豁免写被 `ORCH_TASK_REQUIRED` 拒绝，新波次须重新 create/claim/reassign 取得高于水位的新 `in_progress` 任务。计划态全部完成时在 W 内调 `orch_mode({action:"complete"})` 过证据门禁（被拒就补验证，不得宣称完成；`cancel` 可在任意目录清理旧状态）；直接做档不调 `complete`，按自证核对交付。
- **报告与总结**：长报告落当前 W 根 `.dsh-orch/reports/`（工具/命名与快照豁免规则见 `orch-execute` §6；禁写 `src/`/`docs/`/`reports/`），协调者只读、引相对路径并按需 `present`。最终总结用〈交付汇报〉（字段见回报要求）：只写交付结果与分支/PR、实际验收命令+退出码+关键输出、残余风险与需用户行动的后续（无则省），≤200字软约束只留改变决策的信息，长细节引已有报告相对路径；完整 diff 留在验收者回报，给助理也用〈交付汇报〉。未合并或需用户确认的后续放进后续，不擅自 push 或合入默认分支。
