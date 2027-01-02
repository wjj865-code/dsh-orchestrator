---
name: perf-issue
description: poteto 性能工作流：先抓基线并用 benchmark-checklist 审查、按 7 条性能口诀从便宜到贵实验、同基准解析对比产物。
whenToUse: 性能退化、延迟/吞吐不达标或测量优化任务；规划、执行或验收性能改动时。
license: MIT
---

# Perf issue（poteto 原版流程）

> 来源：逐条对应 poteto 原版 playbook 翻译（pstack / Lauren Tan，MIT License），随包自包含、不依赖 pstack 路径；下列 DSH 映射按 poteto 官方 DSH adapter 执行。

**你拥有测量故事：规划、审阅、验证数字。** 把每个修复都绑在一次测量上——不要靠读源码代替测量。

> DSH 映射：所有点名「技能」的 `name` 已随包打包（可用原生 `skill` 加载）；`Task` → `subagent`（本插件按角色传 `agent_preset`），`AskQuestion` → `ask_user_question`，`Grep`/`Glob` → `grep`/`glob`，`/loop` → `create_goal` 自动续跑（或后台脚本/结束回合接力），`/deslop` → 环境内 `deslop` 技能（无则手工去 diff 冗余），`Opening a PR` → 见文末 PR 收尾块。模型 slug 映射为本插件路由（静态 `presetModels` 优先，未配置时按 `orch-model-routing` 或继承父级路由）。`control skill` / 控制技能 = 在目标表面驱动真实程序的可编程手段（优先项目自带驱动脚本/CLI/HTTP/测试驱动，环境确有 `control-ui`/`control-cli` 时也可用）。未随包的技能或 playbook 若在环境可用则用，不可用则写明 `Skipped in DeepSeek Harness: <step>. <reason>.` 并继续（跳过不算通过）。

## 流程

1. **抓基线 trace 并审查基线**：通过匹配的控制技能（DSH 映射见上）抓一条基线 trace，并用 `benchmark-checklist` 技能（随包 `skill` 加载 `benchmark-checklist`）审查这条基线以及之后每一个测量数字。
2. **用 trace 把假设落到代码依据上**：没实跑之前不要声称性能上限。按顺序尝试性能口诀（mantras），最便宜的在最前，前一条满足目标就停：
   1. 不做（Don't do it）。停止做那些结果根本没人使用的工作，而不是把它做便宜。
   2. 做，但不要重复做（Do it, but don't do it again）。
   3. 少做（Do it less）。
   4. 晚点做（Do it later）。
   5. 在别人不注意时做（Do it when they're not looking）。
   6. 并发做（Do it concurrently）。
   7. 用更便宜的方式做（Do it cheaper）。
3. **根据 trace 定修复方案**：若跨函数边界，先用 `architect` 技能定形状（随包 `skill` 加载 `architect`）。把实现委派给子代理，使用本插件 perf-issue 角色配置的模型路由与具体范围（子代理思考强度选择见映射）。审阅 diff，再抓一条改后 trace。按 `principle-sequence-verifiable-units`（Sequence Work into Verifiable Units）原则：每尝试一次先验证再试下一个。
4. **解析并对比测量产物**（例如把 JSON 导入 sqlite 做查询，或 diff 两份报告）。「不确定」或测量表面不对都不算通过，明确标出来。
5. **在 PR 中引用测量数据**（基线数、改后数、delta、产物路径）。
6. **收尾**：按下面的「收尾 PR」执行。

针对指标做持续改进（而非一次性修退化）时使用 poteto Hillclimb playbook 的循环方式（未随包时：固定同一测量 harness，每轮只改一个假设，过 benchmark-checklist 后保留或回滚并记录结果）。

**回复：** 基线数字、修复后数字、delta、测量产物路径。

## 收尾 PR（对应 poteto Opening a PR）

从基于主干（trunk）的 git worktree 工作，不带入无关改动；整理成小而可合入的提交（rebase 成小提交序列），提交前对 diff 跑 `deslop`（环境无该技能时手工检查并去掉样板/冗余代码）。
- 标题：`type(scope): subject`，有承载改动的真实符号名时写进标题。
- 正文：一分钟读完、少于 40 行，按顺序用 `## Why`、`## What changed`、`## Scope`、`## Tradeoffs`（只写评审者会问的已否决替代方案）、`## Blast Radius`、`## Verification` 这些 `##` 标题，空的标题省略。
- 后续叠层提交按 base 分支叠放。PR 直接开 ready（非 draft）：用当前运行提供的 PR 工具 `draft: false`，或 `gh pr create`（不带 `--draft`）；若仓库要求走 Origin CLI 且其可用则用 `origin pr create --status open`。开启 PR 本身不自动开始 babysit（不擅自合入默认分支）。
