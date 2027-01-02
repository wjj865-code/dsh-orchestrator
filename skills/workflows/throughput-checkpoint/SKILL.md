---
name: throughput-checkpoint
description: 派发前吞吐检查点：逐项核对阻塞前置、独立工作流、共享可变状态与最小安全拆分，决定是否并行及如何串门禁。
whenToUse: 协调者拆分任务 DAG、准备并行派发子任务前加载；单任务或串行派发时也可用于确认无需并行。
license: MIT
---

# throughput-checkpoint：派发前四项检查

> 来源：改编自 pstack feature playbook 的 throughput checkpoint（poteto / Lauren Tan，MIT License），按 dsh-orchestrator 编排术语重写。

派发前逐项回答并写进计划摘要，不适用项保留并写 `n/a` 原因：

- **Blocking first steps**：哪些前置必须先做，门禁先于扇出。
- **Independent workstreams**：哪些工作流互不依赖且写域不重叠，可以并行。
- **Shared mutable state**：并发会写的同一文件、状态或 key 是否拆分所有权或改为串行（**Separate Before Serializing Shared State**）。
- **Smallest safe decomposition**：任务拆分上，强耦合改动（同一功能、一次迁移）归一个 owner 并把四项检查内联在任务里；父级并行只给能独立验收的分片（审计、调查、独立产物），写域重叠或共享写目标未拆分时先串行；阶段边界重估四项检查。

**Fresh subagents by default**（poteto 派发规则）：修复、追问、重试或下一队列项交给新 worker，附原任务单、后续指令与上一代理的报告/分支；只有工作依赖该代理独有且难迁移的状态（未提交改动、checkout、仍在运行的进程）时才 `send_message` 续派原会话；不靠打断在跑代理，也不为省重读而续派。
