---
name: throughput-checkpoint
description: 派发前吞吐检查点：阻塞前置、独立工作流、共享可变状态、最小安全拆分四项检查；默认 fresh worker，仅独有状态才续派。
whenToUse: 协调者拆分任务 DAG、准备并行派发或进入下一波次前加载；单任务或串行派发时也可用于确认无需并行。
license: MIT
---

# throughput-checkpoint：派发前四项检查

> 来源：改编自 pstack feature playbook 的 throughput checkpoint（poteto / Lauren Tan，MIT License），按 dsh-orchestrator 编排术语重写。

派发前逐项回答并写进计划/任务卡（不适用写 `n/a` 原因），阶段边界重估：

- **Blocking first steps**：哪些前置与门禁必须先过，过了再扇出。
- **Independent workstreams**：哪些分片能独立验收、写域不重叠，可并行；有依赖或写域重叠的串行。
- **Shared mutable state**：并发写同一文件/状态/key 先拆所有权（`principle-separate-before-serializing-shared-state`），拆不了再串行；同一 worktree 内写任务串行。
- **Smallest safe decomposition**：强耦合改动（同一功能、一次迁移）归一个 owner，把四项检查内联给它；父级并行只给独立产物（审计、跨子系统调查、独立实验）。**Fresh subagents by default**：修复、追问、重试、下一队列项默认新派 worker（`subagent`），附原任务单、后续指令与上一代理报告/分支；只有依赖该代理独有且难迁移的状态（未提交改动、checkout、仍在运行进程）才 `send_message` 续派；不靠打断在跑代理，也不为省重读而续派。
