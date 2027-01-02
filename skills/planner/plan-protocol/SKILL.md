---
name: plan-protocol
description: 计划前的机制分析协议：基线契约、不变量与唯一写者、入口矩阵、接缝与统一方案、分级证据，决策完备、形式紧凑的计划草稿写法，以及给协调者的〈计划摘要〉短回报。
whenToUse: 被派为 orch-planner 做计划探索时；协调者要自查计划是否漏掉入口/不变量，或复核计划质量时。
---

# plan-protocol：先定不变量，再写计划

目标：把「哪些文件要改」升级为「哪里是唯一写者、还有哪些入口没走它、哪条证据真的成立」。机制清楚了，计划才不会退化成局部补丁清单。

任务工作流与原则直接读取 poteto：playbook 用 read 打开 pstack 包内 `poteto-mode/playbooks/<name>.md`（`bug-fix`、`perf-issue`、`refactoring`、`prototype`）；`principle-*` 叶子带 disable-model-invocation，用 read 打开 `skills/<name>/SKILL.md`（勿用 `skill`）；`create-verification-skill` 等普通技能可 `skill` 加载（协调者派发前按 poteto `feature` playbook 的 throughput checkpoint 做四项检查）；插件不再随包复制这些副本，本技能只写规划协议，不重复流程步骤。

## 机制分析五步

1. **基线与契约**：列出不能变的外部行为（工具返回、错误码/文案、状态字段、事件名、测试断言）与当前基线（全量测试、构建/文档门禁）。先知道什么算「没坏」。读取证据先 glob/grep 定位，按 file:line 只读必要片段，不整读大文件、长日志或历史台账（poteto `principle-guard-the-context-window`）。
2. **不变量表**：每行一条事实（状态、文件、连接、缓存、任务等），写唯一写者（`file:函数`，不接受「大概在某处」）、合法转移/释放、已知绕过点。
3. **入口矩阵**：列出所有能改这条事实的入口——函数/API 调用、事件与消息回调、定时器/巡检、启动恢复/对账、界面或外部动作、重试/重派等。事件、定时器、启动恢复三类最常漏，小概率 bug 多半在这里。
4. **接缝与统一方案**：接缝 = 入口没走唯一写者，或同一判据有两份实现。优先删/合并第二份判据，而不是再叠一层 guard；至少写一条「排除项＋理由」，避免计划只剩加护栏。计划先做减法，先处理与当前改动直接相关的死代码、重复判据和多余包装再写新结构；能用类型、结构、检查或测试消除的重复问题，不写进提示或 guard（**Subtract Before You Add / Encode Lessons in Structure**，定义见 engineering-principles）。
5. **证据分级**：每条发现标 `verified`（复现命令、期望、实际）/ `mechanism`（调用链能证、环境未复现）/ `static`（只读推理，不得写成已确认 bug）/ `ruled out`（排除＋理由）。只读角色没跑命令时，不得把 `static` 写成 `verified`。

## 设计形态

- **Foundational Thinking / Model the Domain**：计划先写清核心数据形状、每个状态/事实的唯一 owner，以及每种任务唯一受支持的做法。
- **Model the Domain**：非平凡设计给两种候选形态再选一，简单局部改动直接给一种；每种候选写清数据形状、状态归属、边界与取舍（定义见 engineering-principles）。
- **Exhaust the Design Space**：没有先例且需要真实比较才能定的设计，按 poteto `prototype` playbook 做 2–3 个可竞争原型后再选（定义见 `principle-exhaust-the-design-space`）。
- **Attack the Premise / Fix Root Causes**：修复计划写清根因位置、前提与直接验证方式，并说明 guard 处理的状态是否合法。
- **Type System Discipline / Boundary Discipline / Minimize Reader Load**：计划逐项写明不变量由哪个类型或结构承载、输入在哪条边界解析校验、哪些透传层可合并、哪个可变状态作用域可缩小（定义见 engineering-principles）。
- **Make Operations Idempotent / Separate Before Serializing Shared State**：涉及状态变更、重试或并发写入的计划，写明幂等与残留处理方案、共享写目标的所有权拆分或单写者方案（定义见 engineering-principles）。
- **Redesign from First Principles / Outcome-Oriented Execution**：重写、迁移或需求变更的计划，列出受影响文件与引用、目标形态、需同步的类型/文档/示例，以及分阶段收敛与验收边界（定义见 engineering-principles）。

## 计划草稿写法

目标不是「写短」，而是**决策完备、形式紧凑**：实现者拿到不用再做决定，审阅者只读高信号信息。

- 一句话标题 + 3–5 个短小节：`概要 / 关键改动 / 验证 / 假设与默认值`；范围边界确实影响决策才单列。
- 关键改动按子系统或行为归并，写清接口、数据、默认值与迁移决策；路径最多点 3 个且只在能避免误改时点，不逐文件罗列。
- **移除不改变决策的内容**：完整证据、不变量表、入口矩阵、逐分支逻辑、不受影响清单、发布细节都不进正文；不贴代码、不留 TBD（**Guard the Context Window**）。
- 假设与默认值单列：没被问到的取舍直接给默认值并写明。
- 验证写场景级检查（行为/场景），不写「跑测试」这类空话；既有 owner 用例、复用真实宿主服务的集成测试可作验证证据，清理重复测试须给出保留的等价契约证据。

## 回报格式

先给〈计划摘要〉短摘要（任务（任务板任务填实际 task id，无关联则省略）/ 判断 / 依据 / 方案 / 待定），再附完整计划草稿（交付物例外，不受 200 字软约束；任务卡首行声明默认回报，任务显式其他模板以显式优先）：

- **任务**：任务板关联任务填实际 task id（如 `task-17`；多个可写 `task-3`、`task-5`），无任务板关联整项省略。
- **判断**：一句话结论与证据分级；阻塞写卡点与所需决定。
- **依据**：关键依据与证据分级（`verified` / `mechanism` / `static` / `ruled out`，带 `file:line`）；实际跑过的命令与退出码按原样保留。纯只读规划没有实际改动，不写改动栏；planner 对源码/配置/状态只读、不新增普通写权限，仅可用 `orch_write_report` 写报告。
- **方案**：推荐方案要点、不变量/入口矩阵与接缝/排除项摘要；完整矩阵与复现细节留在正文。
- **待定**：待确认分叉、未覆盖与排除项，必须单列并给建议默认值，不替用户拍板；没有待定项时可省略整项。
- **依据的原则**：若原则影响了判断或方案，按 `engineering-principles` 的署名约定在〈计划摘要〉末尾另起一行；只列实际用到的，没有则省略。
- 计划摘要正文尽量≤200字，证据需要可略超，不为字数删证据；长细节留在回报正文；超长计划草稿/回报用 `orch_write_report({slug,content})` 写当前 W 的 `.dsh-orch/reports/planner-<slug>.md`（slug 不含 planner- 前缀，content 完整 Markdown、非空≤256KiB），成功后在短消息引用相对路径；仍不写源码/配置/状态。

〈计划摘要〉之后的完整计划草稿保留原协议顺序：`分级证据（带 file:line）→ 不变量与入口矩阵摘要 → 接缝与排除项 → 计划草稿 → 待确认分叉 → 未覆盖风险`。

- 完整矩阵与复现细节留在正文；协调者只把改变决策的部分转给用户。
- 不复述整文件、不贴长日志；没查到就写「没查到＋已排除的路径」。
