---
name: orch-verify
description: 交付前的证据验收协议：默认采信执行者自证充分的回报（真实命令、退出码、关键输出），必要时才派独立 orch-verifier 复查 diff 与运行验证；没有最后一次改动之后的新鲜证据不得宣称完成。
whenToUse: 实现子代理汇报完成、准备收尾合并、或准备向用户宣布任务完成之前。报告自证不足、改动高风险（安全/权限/迁移/发布）、跨模块大改，或同处上轮复核发现过真问题时才派独立验收；否则按证据结单。
---

# orch-verify：证据先行，独立复核按需

核心红线：**没有在最后一次代码写入之后新鲜执行通过的验证证据，一律不得宣称完成。** 独立复核是降低风险的手段，不是每次都必须的仪式。

## 复核预算：要不要、谁来、核什么

1. **要不要**：报告自证充分且改动低风险 → 不派，直接用现有证据结单。不要把「再确认一次」当成复核理由。
2. **谁来**：每次独立复核默认新派 fresh `orch-verifier`（与执行者隔离，支持 `name` 时按 `orch-execute` 取唯一名，如 `verifier-auth`）；FAIL 修复后同样新派 fresh 验收者，prompt 附原任务单、上轮〈验收回报〉、修复 diff 与复跑命令（Fresh subagents，见 `throughput-checkpoint`）；只有验收会话仍在运行、持有未提交改动或未交付产物等难迁移状态时才 `send_message` 续派。执行者永远不能验收自己的改动。
3. **核什么（最小充分集）**：
   - diff 只核改动面与直接依赖面，不重读整个仓库；
   - 命令只跑覆盖改动行为的项目门禁，不跑无关套件；高风险改动才追加构建/回归；
   - 结论落到 `file:line` 或命令输出；说不清的才升级为全量复查。

## 验收决策：先看报告自证，再决定是否派 verifier

1. **报告自证充分 → 直接采信并结单**
   - 执行回报里有：改动列出实际改动文件清单与分支/worktree 路径（无改动或阻塞写明）；验证给出实际命令、退出码 0、关键输出摘要（如 `pass N / fail 0`）；风险（无则省略）无遗漏阻塞。若收到验收回报：结论以 VERDICT 开头给一句判断/阻塞，证据列出 diff 范围、阻塞 `file:line` 与未覆盖项，复现给出实际命令、退出码与关键输出。同时没有任务范围外的无关改动、遗留 `TODO`/占位实现/`test.skip`/`.only`。
   - 计划态（已 `orch_mode start`）由协调者在自己的 linked worktree W 内用 `orch_mode({action:"status"})` 确认最后一次写入之后有新鲜证据（状态与证据按当前检出根隔离，不同 W 互不影响），更新 `team_task_update` 为 `completed`。`orch_mode({action:"complete"})` 是**整体交付**门禁，只能在 W 内调用；只有计划态全部任务完成、准备向用户交付时才调用，单个任务结单不要关掉编排。直接做档不调用 `orch_mode status` 或 `complete`，按执行者回报中的实际验收命令、退出码和关键输出核对；写后证据门禁被跳过，需独立机器证明时升级。
   - 计划态执行者跑过的验证命令已由写后守卫记成证据；直接做档以回报中的实际命令与输出为准，不依赖状态卡证据记录；不要为了“再确认一次”重复派子代理。

2. **命中以下任一情况 → 派独立 `orch-verifier`**
   - 报告自证不足：缺命令、退出码或输出，改动范围说不清，或声称完成但没有新鲜证据；
   - 高风险：安全、权限、审批、迁移、发布或破坏性变更；
   - 跨模块/大范围改动，用户明确要求，或同处上轮复核发现过真问题。
    - 派发验收任务用原生 `team_task_create` + `verify`〈验收任务〉卡：`subject` 动作开头短标题，`description` 按 `verify`〈验收任务〉卡约定书写（复核对象/通过标准/复现要求/边界，边界可省；首行声明默认验收回报），`write_scopes` 建议 `[]`（仅 advisory），`blocked_by` 只放原生前置 task id；派发消息说明实际分支/worktree 路径与预期改动面（验收者继承协调者 W、不得自行 enter/exit）及只读/不写盘边界。验收任务同样只给 diff 范围与 file:line 指针，不内联大段文件或日志（Guard the Context Window 原则）；要求验收者按需切片读取、回报给 VERDICT、证据摘要与关键输出。可指定回报模板；任务卡默认验收回报，任务显式其他模板以显式优先。派发验收时在 verify 卡 `通过标准`/`复现要求`（或〈任务单〉`验收`）显式点名需 `skill` 加载的匹配工作流与真正相关的 `principle-*` 叶子（如 bug 修复→`bug-fix`、`principle-fix-root-causes`、`principle-prove-it-works`；不硬塞无关原则）及证据纪律要求；项目已有 `verify-<app>` 时写明技能准确名称、要求先 `skill` 加载复跑并给出入口，无 `verify-<app>` 时记为缺口（确需项目级端到端验收的，协调者可先安排 executor 加载 `create-verification-skill` 生成并实跑；verifier 只加载复跑、不自行生成）。**回报**用〈验收回报〉任务（任务板任务填实际 task id，无则省）/结论/证据/复现：结论以 `VERDICT: PASS`、`VERDICT: FAIL` 或 `VERDICT: ENV-BLOCKED` 开头并给一句话判断/阻塞；证据写核查的 diff 范围、阻塞 `file:line` 与未覆盖项；复现写命令、退出码与关键输出。正文尽量≤200字；完整独立验收报告是交付物例外，不受 200 字软约束但仍先给验收回报短摘要，不为字数删证据；超长验收报告用专用 `orch_write_report({slug,content})` 写当前 W 的 `.dsh-orch/reports/verifier-<slug>.md` 并引相对路径（slug 不含 verifier- 前缀；仅写入报告，源码/配置/状态仍只读）。不转述执行过程。
   - `orch-verifier` 挂载层默认只读：无 `write`/`edit`/`apply_patch`，仅可用 `orch_write_report` 写 verifier-*.md；保留平台 Shell，写任务门禁只检查 `orch-executor`，不检查验收者，因此 Shell 写入不会被写任务门禁或路径拦截（明确残余面），但真实净变化使证据失效、受保护分支改动仍判 `ORCH_WRITE_VIOLATION` 且不回滚。`write_scopes`/overlap warning 仅 advisory；验收任务建议 `[]`，范围由验收者自律。

## 证明纪律（Prove It Works）

核验前按触发场景 `skill` 加载 `engineering-principles` 与对应 `principle-*` 叶子（证明纪律见 `principle-prove-it-works`，断言可观察行为见 `principle-test-behavior-not-implementation`）及匹配工作流；下列是插件补充的判定口径：

- **可重跑才算发现**：每条阻塞发现必须能靠重跑复现，附精确命令、退出码与关键输出；风格、代码结构偏好或未来风险猜测一律丢弃。
- **无已证实发现可 PASS**：没有已证实的阻塞问题时 `VERDICT: PASS` 是合法结论，不为凑问题硬报。
- **验证入口与缺口**：在匹配的真实用户入口或界面上验证；单元测试只证明分支行为，不证明 bug 不存在。证据不确定或验证入口不符不算通过；任务卡验收项缺失记为缺口（未覆盖），同样不得判 PASS。
- **高风险安全事实**：安全、权限、迁移、发布类改动，先点名它依赖的一条核心安全事实，再用真实运行证明；证明不了就明确标为未证明，不得判 PASS。
- **基线问题不连坐**：基线既有问题只写一行备注；除非本次改动复制了它或新触达了它，否则不作为本次阻塞。原有 `VERDICT` 取值与〈验收回报〉规则不变。
- **原则署名**：若原则影响了验收判断或交付决策，按 `engineering-principles` 的署名约定在〈验收回报〉或〈交付汇报〉末尾另起一行；只列实际用到的，没有则省略。
- **工作流与项目验收技能对应**：核验前先按 brief 点名或触发场景 `skill` 加载匹配工作流（bug 修复→`bug-fix`、重构→`refactor`、性能→`perf-issue`，不匹配不硬套）与真正相关的 `principle-*` 叶子（如 bug 修复→`principle-fix-root-causes`、`principle-prove-it-works`；不硬塞无关原则），按其原入口复现与修复前后输出/行为锚点或等价证明/同基准重测要求核验；目标项目存在 `.dsh/skills/verify-<app>` 时先 `skill` 加载该技能并按其 Drive/Evidence 配方与门禁主命令复跑（验收者只加载复跑、不自行生成；项目无 `verify-<app>` 时记为缺口，确需项目级端到端验收的由协调者先安排 executor 加载 `create-verification-skill` 生成并实跑；按上方「验证入口与缺口」如实记未覆盖/缺口，不用单测替代真实入口证明）。

## 独立验收报告

- **真实 Diff 审查**：确认改动未超出任务范围、无遗留 `TODO`/占位实现/`test.skip`/`.only`、无硬编码临时路径或调试垃圾。
- **环境阻塞单独归类**：命令因 `EPERM`、`Access is denied`、`\\.\pipe\tsgo-` 等沙箱拒绝失败时，不要判成代码回归；结论写 `VERDICT: ENV-BLOCKED`，附原始报错与受影响命令，并建议用户切到 `danger-full-access` 或本地终端重跑后复验。
- **新鲜命令输出**：每项验收命令必须给出实际命令、退出码（0）及关键摘要输出（例如 `pass N / fail 0`），不能用“应该通过”“之前跑过”敷衍。
- **验收回报组织报告**：首字段任务（任务板任务填实际 task id，可省）；先给结论 `VERDICT: PASS`、`VERDICT: FAIL` 或 `VERDICT: ENV-BLOCKED` 与一句话判断（阻塞项带精确 `file:line`）；证据列 diff 范围、未覆盖/阻塞项与关键 `file:line`；复现列复跑命令、退出码与关键输出，必填，确实没有可复跑命令时写明原因与已尝试项；完整独立报告是交付物例外可超出上述短摘要，不为字数删证据。短摘要尽量≤200字；过程叙事不写进报告。

## 闭环处理与交付

- 若 `VERDICT: ENV-BLOCKED`：不要重试或改代码绕过；协调者用 `ask_user_question` 请用户把权限切到 `danger-full-access`（启动前设置 `DSH_PERMISSION_MODE=danger-full-access` 可覆盖新建子代理）或在本地终端重跑，然后重新派 `orch-verifier` 复验。
- 若 `VERDICT: FAIL`：不要强行结单；新派 fresh `orch-executor`（或依赖未提交状态时 `send_message` 给原执行者）只按阻塞项定点修复，不顺手重构；修复后**必须复验**（旧的验证证据在写文件后自动失效），复验只重跑失败项与项目门禁：默认新派 fresh `orch-verifier`，附上轮〈验收回报〉与修复 diff/复跑命令；只有原验收者仍在运行或持有不可迁移状态时才 `send_message` 续派；复验者不能是写代码的执行者。
- 若 `VERDICT: PASS`：用 `team_task_update` 的原生状态动作（如 `complete`，带 `expected_revision` CAS）把对应任务置 `completed`，不把状态写进 subject/description；任务完成/释放/改派后下一次非豁免写调用被 `ORCH_TASK_REQUIRED` 拒绝且不执行，不能再用已结束任务继续写，需新波次重新 create/claim/reassign。计划态全部任务完成、准备整体交付时，由仍在自己 linked worktree W 内的协调者调用 `orch_mode({action:"complete"})` 过证据门禁（被拒绝就补验证，不得宣称完成；`cancel` 可在任意目录清理旧状态）；直接做档不调用 `complete`，按上节直接核对执行者回报并交付。确有需交付的长报告或产物时，explorer/planner/verifier 用 `orch_write_report`、executor 用常规写文件工具写到当前 W 根下的 `.dsh-orch/reports/<role>-<slug>.md`（协调者只读不写盘；verifier 无普通写文件工具，仅可用 `orch_write_report` 写 verifier-*.md；executor 用常规写文件工具写 executor-*.md），协调者在消息里只引用该相对路径并按需用 `present` 声明给用户，不写进源码树。
- 给用户的最终总结用〈交付汇报〉任务（关联任务填实际 task id，可省）/交付/验证/风险/后续：交付写结果与关键改动、各 worktree 分支/路径及 PR/tag 等；验证写验收命令、退出码与关键输出摘要；风险写残余/未决/未覆盖（无则省略）；后续只写需要用户行动或后续项（无则省略）。关联会话给助理的回报也可用交付汇报交付/验证/风险/后续。正文尽量≤200字，只留改变决策的信息，不复述过程（**Guard the Context Window**），长细节引用执行者已落盘的 `.dsh-orch/reports/<slug>.md` 相对路径；完整 diff 与过程留在验收者回报里。任何尚未合并或需要用户确认的后续动作放进后续（绝不擅自 push 或合入默认分支）。
