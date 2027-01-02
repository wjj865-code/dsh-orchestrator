---
name: plan-protocol
description: 计划前的机制分析协议：基线契约、不变量与唯一写者、入口矩阵、接缝与统一方案、分级证据，以及计划草稿与〈计划摘要〉写法。
whenToUse: 被派为 orch-planner 做计划探索时；协调者自查计划是否漏入口/不变量或复核计划质量时。
---

# plan-protocol：先定不变量，再写计划

目标：把「改哪些文件」升级为「哪里是唯一写者、还有哪些入口没走它、哪条证据真成立」。任务工作流加载 `bug-fix` / `perf-issue` / `refactor` / `prototype`（协调者派发前另按 `throughput-checkpoint` 检查），本技能只写规划协议。

## 机制分析五步

1. **基线与契约**：列出不能变的外部行为（工具返回、错误码/文案、状态字段、事件名、测试断言）与当前基线（全量测试、构建/文档门禁）。先 glob/grep 定位，按 file:line 只读必要片段，不整读大文件、长日志或历史台账（`principle-guard-the-context-window`）。
2. **不变量表**：每行一条事实（状态、文件、连接、缓存、任务等），写唯一写者（`file:函数`，不接受「大概在某处」）、合法转移/释放与已知绕过点。
3. **入口矩阵**：列出所有能改这条事实的入口——函数/API、事件与消息回调、定时器/巡检、启动恢复/对账、界面或外部动作、重试/重派。事件、定时器、启动恢复三类最常漏。
4. **接缝与统一方案**：接缝＝入口没走唯一写者或同一判据有两份实现。优先删/合并第二份判据而不是再叠 guard；至少写一条「排除项＋理由」，先处理与当前改动直接相关的死代码、重复判据和多余包装再写新结构（`principle-subtract-before-you-add`、`principle-laziness-protocol`）；能用类型、结构、检查或测试消除的重复问题不写进提示或 guard（`principle-encode-lessons-in-structure`）。
5. **证据分级**：每条发现标 `verified`（复现命令、期望、实际）/ `mechanism`（调用链能证、环境未复现）/ `static`（只读推理，不得写成已确认 bug）/ `ruled out`（排除＋理由）。只读没跑命令时不得把 `static` 写成 `verified`。

## 设计形态（按场景加载对应原则叶子，不背定义）

- 数据形状与状态归属先写清：`principle-foundational-thinking`、`principle-model-the-domain`（非平凡设计给两种候选形态再选一并写取舍，简单局部改动给一种）。
- 无先例且需真实比较才能定的设计：`principle-exhaust-the-design-space` 配 `prototype` 工作流做 2–3 个竞争原型；接入新需求或迁移重写：`principle-redesign-from-first-principles`、`principle-outcome-oriented-execution`（列受影响引用、目标形态、需同步的类型/文档与阶段收敛边界）。
- 修 bug / 反复失败：`principle-fix-root-causes`、`principle-attack-the-premise`（写根因位置、共享前提与直接验证方式，说明 guard 处理的状态是否合法）。
- 类型/边界/可读性：`principle-type-system-discipline`、`principle-boundary-discipline`、`principle-minimize-reader-load`（不变量由哪个类型承载、输入在哪条边界校验、哪些透传层可合并、可变状态作用域能否缩小）。
- 重试/并发/幂等/共享写：`principle-make-operations-idempotent`、`principle-separate-before-serializing-shared-state`（残留处理、共享写所有权拆分或单写者）。以上定义均以加载的 `principle-*` 叶子为准。

## 计划草稿写法

决策完备、形式紧凑：实现者拿到不用再做决定，审阅者只读高信号信息。

- 一句话标题 + 3–5 个短小节：`概要 / 关键改动 / 验证 / 假设与默认值`（范围边界影响决策才单列）。
- 关键改动按子系统或行为归并，写清接口、数据、默认值与迁移决策；路径最多点 3 个且只在能避免误改时点，不逐文件罗列；不贴代码、不留 TBD。
- 完整证据、不变量表、入口矩阵、逐分支逻辑与不受影响清单留在 planner 回报/报告正文（或任务 `description`），不进给用户看的短计划（`principle-guard-the-context-window`）。
- 假设与默认值单列：没被问到的取舍直接给默认值并写明。
- 验证写场景级检查（行为/场景），不写「跑测试」这类空话；既有 owner 用例、复用真实宿主服务的集成测试可作证据，清理重复测试须给出保留的等价契约证据。

## 回报格式

先给〈计划摘要〉短摘要再附完整草稿（字段与可省项以〈计划摘要〉模板为准；任务卡首行声明默认回报，任务显式其他模板优先）：

- **判断**：一句话结论 + 证据分级（阻塞写卡点与所需决定）；**依据**：关键依据带分级与 `file:line`（跑过的命令/退出码原样保留，纯只读不写改动栏）；**方案**：推荐要点与不变量/接缝摘要（完整矩阵留正文）；**待定**：分叉、未覆盖与排除项单列并给默认建议，不替用户拍板（没有可省）。
- 短摘要≤200字软约束（证据可略超、不为字数删证据）；完整草稿（交付物例外）按 `分级证据（带 file:line）→ 不变量与入口矩阵摘要 → 接缝与排除项 → 计划草稿 → 待确认分叉 → 未覆盖风险` 顺序。任务填实际 task id（无任务板省）。
- 超长草稿/回报用 `orch_write_report({slug,content})` 写当前 W 的 `.dsh-orch/reports/planner-<slug>.md`（slug 不含 `planner-` 前缀，约束见工具 description）并在短消息引相对路径；planner 源码/配置/状态只读，仅可用该工具写报告。不复述整文件、不贴长日志，没查到写「没查到＋已排除的路径」；协调者只转改变决策的部分。原则影响判断时按 `engineering-principles` 署名约定在末尾加“依据的原则”行（只列已加载且用到的，无则省）。
