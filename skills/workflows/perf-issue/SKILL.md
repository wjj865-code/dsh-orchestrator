---
name: perf-issue
description: 基线优先的性能优化工作流：先采基线与限制因素，按便宜到贵顺序提假设，只改有证据的热点并同基准复测。
whenToUse: 处理性能退化、延迟/吞吐不达标或 profiling 分析任务时加载；规划、执行或验收性能优化时参考。
license: MIT
---

# perf-issue：先采基线，再按证据优化

> 来源：改编自 pstack perf-issue playbook（poteto / Lauren Tan，MIT License），按 dsh-orchestrator 编排角色分工重写。

## 流程

1. **基线**：先用目标项目现有工具采基线或 trace，记录负载、限制因素、错误数、重复次数与端到端指标；没有可用 profiler/trace 时如实说明，不编造测量。
2. **定位**：从 trace/剖析结果提出假设，按从便宜到贵的顺序尝试：不做、不重复做、做更少、晚点做、并发、更便宜；前一条满足目标就停。
3. **方案**：跨函数/模块边界的改动先写清设计形状与边界；未定设计交回协调者派 `orch-planner` 按 `plan-protocol` 规划，不在执行中自行猜；只改有证据支持的热点。
4. **复测**：用同一基准重测，附修复前后数字、运行次数与限制因素；结果不确定、测量错误或表面不符不算通过。

## 分工

- **协调者/计划者**：写清基线、场景与验收基准。
- **执行者**：采测、修复并回报验证数字。
- **验收者**：核对同一基准的前后测量与证据。

涉及原则：Explain the Number、Prove It Works、Build the Lever（定义见对应 `principle-*` 技能）。
