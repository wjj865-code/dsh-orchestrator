---
name: throughput-checkpoint
description: poteto 吞吐检查点：Blocking first steps、Independent workstreams、Shared mutable state、Smallest safe decomposition 四项检查；Fresh subagents by default。
whenToUse: 协调者拆分任务 DAG、准备并行派发或进入下一波次前加载；单任务或串行派发时也可用于确认无需并行。
license: MIT
---

# throughput-checkpoint：poteto 派发前四项检查

> 来源：poteto `feature` playbook 的 throughput checkpoint 与 code-coupled 段落，以及 `poteto-mode` Subagents 的 Fresh subagents 规则（pstack / Lauren Tan，MIT License），逐条对应翻译，随包自包含。

派发前把四项检查写成四项 todo 项并逐项回答（真正不适用的项如单文件、无扇出也保留该项并写 `n/a: <原因>`，不要删掉该项），阶段边界重写检查：

- **Blocking first steps（阻塞前置）**：门禁必须在扇出之前先跑过——列出哪些前置与门禁必须先通过，过了才扇出。
- **Independent workstreams（独立工作流）**：不相交的文件、服务或层可以并行；共享写入的必须串行。
- **Shared mutable state（共享可变状态）**：默认把目标拆开（`principle-separate-before-serializing-shared-state` 原则）；只有真正的不变量才串行化。
- **Smallest safe decomposition（最小安全拆分）**：如果单个 worker 最好，就明确说出为什么。

**Code-coupled work / Parent fan-out / Fresh owner（poteto feature 原版约束）：** 代码强耦合的工作（同一个功能、一次迁移）交给单个 owner 并把 checkpoint 内联给它，由它在阻塞阶段之后内部扇出。父级层面的扇出只给产出独立工件的分片（审计、跨子系统调查、相互竞争的实验）。阶段边界重写 checkpoint。开一个新的 owner，而不是靠打断串起一串指令。

**Fresh subagents by default（poteto Subagents 原版规则）：** 修复轮、追问、重试或下一个队列项默认交给新子代理，附原 brief、后续全部指令以及上一代理的报告与分支；只有当工作依赖存在该代理里且搬运代价高的状态（它的 checkout、未提交改动或它仍在运行的进程）时才恢复（resume/`send_message`）已有子代理。
