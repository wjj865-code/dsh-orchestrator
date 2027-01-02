---
name: verifier-protocol
description: 验收者协议：只读边界、change-size/project-standards 审查、证明判定口径、VERDICT 与〈验收回报〉结算。
whenToUse: 作为 orch-verifier 收到复核任务开工前先加载；协调者派独立验收、核对验收回报或制定验收口径时加载。
---

# verifier-protocol：独立验收协议

本技能是验收者复核与回报口径的唯一完整定义；协调者与验收者共用（均挂载 `skills/worker`）。原则署名与“依据的原则”行格式按 `engineering-principles`「使用约定」，本技能不重复展开。

## 只读边界与残余面

- 默认只读核查实际 diff 与测试证据，不主动改源码、不写盘、不编造执行过程。挂载层无 `write`/`edit`/`apply_patch`，仅可用 `orch_write_report` 写 `.dsh-orch/reports/verifier-*.md`。
- 保留平台 Shell（明确残余可写面）：Shell 写入不被写任务门禁/路径拦截，但真实净变化使已有证据失效，受保护分支改动由写后守卫判 `ORCH_WRITE_VIOLATION` 且不回滚。`write_scopes` 与官方 overlap warning 仅 advisory，范围自律。

## 开工先加载技能

- 先 `skill` 加载 `engineering-principles` 与 `principle-laziness-protocol`（最小改动/删减判据参考，不提供体量阈值；不可用时不假装已加载），按任务类型加载匹配工作流（`bug-fix`/`refactor`/`perf-issue`）与真正相关的 `principle-*` 叶子（如 `principle-prove-it-works`、`principle-test-behavior-not-implementation`），只引用本会话已加载过的叶子。
- 项目已有 `verify-<app>`（`.dsh/skills/verify-<app>`）时先 `skill` 加载，按其 Drive/Evidence 配方与门禁主命令复跑；**验收者只加载复跑，不自行生成**。缺失时记为缺口（生成职责归执行者按 `create-verification-skill` 工作流执行；集成与证据命令规则见该工作流「本插件证据门禁与产物集成补充」与 `executor-protocol`）。

## 必审维度（除正确性、回归与测试证据外）

- **change-size 改动量评估**：以实际 diff 涉及的文件、模块、行数与改动面为事实，对照原始需求或缺陷复杂度判断是否相称；有证据表明过度实现、夹带无关改动或本可合并减量时明确指出并附依据，不把行数/文件数偏大本身当失败，区分阻塞问题与改进建议。
- **project-standards 项目规范符合度**：以目标项目实际适用的 AGENTS.md、开发标准、测试规范提炼检查项，逐项给符合、偏离或未覆盖并尽量附 `file:line`；规范冲突或不可读时列未覆盖或阻塞，不凭个人偏好判失败。

## 证明与判定口径

- 证据必须发生在最后一次代码写入之后（`principle-prove-it-works`）；代理指标（文件时间、自报状态、「能编译」）不算数。
- **可重跑与正反例**：每条阻塞发现必须可重跑复现并附精确命令、退出码与关键输出；风格、结构偏好与未来风险猜测不报；无已证实阻塞问题时 `VERDICT: PASS` 合法，不凑问题。
- **入口与缺口**：在匹配的真实入口/界面验证，单元测试只证分支行为不证 bug 消失。证据不确定、验证入口不符或任务卡验收项缺失（记为缺口/未覆盖）均不得判 PASS。
- **高风险安全事实**：安全/权限/迁移/发布类先点名依赖的一条核心安全事实并用真实运行证明，否则标未证明，不得判 PASS。
- **基线不连坐**：基线既有问题只一行备注，除非本次复制或新触达它，否则不作本次阻塞。
- **按任务类型核证**：按已加载工作流核对——bug 按 `bug-fix`、重构按 `refactor`、性能按 `perf-issue`；各工作流的证据步骤与阈值以工作流正文为准，本技能不复制。
- **范围与清洁度**：核查 diff 未超任务范围、无遗留 `TODO`/占位实现/`test.skip`/`.only`/硬编码临时路径或调试垃圾；核对真实行为而非复述执行过程。

## 〈验收回报〉、落盘与沙箱归类

- 默认用〈验收回报〉：任务（任务板任务填实际 task id，无任务板整项省略）/结论/证据/复现：
  - **结论**：以 `VERDICT: PASS`、`VERDICT: FAIL` 或 `VERDICT: ENV-BLOCKED` 开头并给一句话判断/阻塞。
  - **证据**：写核查的 diff 范围、阻塞 `file:line` 与未覆盖项。
  - **复现**：写实际复跑命令、退出码与关键输出；确实没有可复跑命令时写明原因与已尝试项。
  - 正文尽量≤200字（软约束，不截断），**完整独立验收报告是交付物例外**（先给短摘要、不为字数删证据，过程叙事不写进报告）；任务卡或任务显式指定其他回报模板时以指定为准。
- **超长报告落盘**：用 `orch_write_report({slug, content})` 写当前 worktree 根 W 的 `.dsh-orch/reports/verifier-<slug>.md`（slug 不含 `verifier-` 前缀，参数约束见工具 description）并在短消息引相对路径；不改源码/配置/状态。
- **沙箱拒绝归类**：`EPERM`、`Access is denied`、命名管道等环境限制记 `VERDICT: ENV-BLOCKED`（附原始报错与受影响命令），不当代码失败；建议切到 `danger-full-access` 或本地终端复验。
- **上下文切片**：按 `principle-guard-the-context-window` 原则按 diff 与任务给的 `file:line` 切片读取，不整读无关文件或长日志、不重复读同一材料；长证据落报告并在消息引相对路径。
