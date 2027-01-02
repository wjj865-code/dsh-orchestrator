---
name: refactor
description: poteto 重构工作流：钉住行为 pin、按 model-the-domain 定缺失结构、减法优先、同波迁移删旧 API、真实产物等价证明并降低读者负担。
whenToUse: 只改结构不改行为的重构任务开工前；用户说重构、清理结构、拆大函数、消除重复时；新增行为或修 bug 不混入重构。
license: MIT
---

# Refactoring（poteto 原版流程）

> 来源：逐条对应 poteto 原版 playbook 翻译（pstack / Lauren Tan，MIT License），随包自包含、不依赖 pstack 路径；下列 DSH 映射按 poteto 官方 DSH adapter 执行。

**你拥有契约。改的是结构，行为不变。** 与 Feature（增加行为）和 Bug fix（修正行为）区分开。若清理过程中暴露了缺失功能或真实 bug，把它拆出去单独交付，结构改动先对着钉住的契约交付。重新设计是允许的，但要明确点名并走 Feature/计划路径。大型或跨切面的结构工作属于整体规划任务（本插件交 `orch-plan`；环境若有 `figure-it-out` 也可用）。本工作流面向聚焦到中等的结构改动。

> DSH 映射：所有点名「技能」的 `name` 已随包打包（可用原生 `skill` 加载）；`Task` → `subagent`（本插件按角色传 `agent_preset`），`AskQuestion` → `ask_user_question`，`Grep`/`Glob` → `grep`/`glob`，`/loop` → `create_goal` 自动续跑（或后台脚本/结束回合接力），`/deslop` → 环境内 `deslop` 技能（无则手工去 diff 冗余），`Opening a PR` → 见文末 PR 收尾块。模型 slug 映射为本插件路由（静态 `presetModels` 优先，未配置时按 `orch-model-routing` 或继承父级路由）。`control skill` / 控制技能 = 在目标表面驱动真实程序的可编程手段（优先项目自带驱动脚本/CLI/HTTP/测试驱动，环境确有 `control-ui`/`control-cli` 时也可用）。未随包的技能或 playbook 若在环境可用则用，不可用则写明 `Skipped in DeepSeek Harness: <step>. <reason>.` 并继续（跳过不算通过）。

## 流程

1. **先钉住行为契约（pin）**：先 trace 受影响子系统以了解契约，再在动任何结构之前写刻画测试、快照或等价 harness 捕捉当前行为。若该区域没有覆盖，先写 pin 再动结构——**类型检查与 lint 不是 pin**。
2. **说清代码缺什么结构**：按 `principle-model-the-domain`（Model the Domain）判断。如果形状已经清晰且局部，保持朴素代码不动；这次 reshape 必须删除分支或非法状态，而不是增加间接层。
3. **给出目标形态**：写明若今天从零构建，模块布局、类型与调用图应是什么样（参考 `principle-foundational-thinking` 与 `principle-redesign-from-first-principles`）。如果目标跨函数边界，在动手前先运行 `architect` 技能定形状（随包 `skill` 加载 `architect`）。
4. **先减法再加法**：先删死代码、折叠只有一个调用方的包装层、删掉冗余校验器、移除孤儿引用，再引入新形状（`principle-subtract-before-you-add`）。交付能到达目标形态的最小改动（`principle-laziness-protocol`）。「也许有用」的猜测性清理不做；证据否定就回滚。
5. **小步做行为保持的移动，每步保持 pin 绿**。对 API reshape：在同一波里迁移所有调用方并删除旧 API（`principle-migrate-callers-then-delete-legacy-apis`），不留兼容 shim、不留新旧并行路径。对每个改名都要对着真实文件抽查——字符串、文档和反向引用里的调用很容易被静默漏掉。把机械编辑委派给子代理，给具体范围（文件路径、要搬的名字、要守住的行为）与配置的 refactoring 模型路由（本插件模型路由映射见上）。
6. **在真实产物上证明行为未变**，而不是「能编译」（`principle-prove-it-works`）。较大的 reshape 跑等价检查：新旧输出做 diff 的脚本、录制基线在新代码上回放，或在匹配表面用控制技能做一次冒烟运行。
7. **确认这个改动值得保留**。衡量标准是读者负担下降（`principle-minimize-reader-load`）：如果 diff 没有在某处降低读者负担，就回滚它。
8. **整理成小而有序的提交（rebase）**：一个减法提交，然后 reshape，然后后续清理；用 `principle-sequence-verifiable-units` 塑形，让每个行为保持切片绿了之后再提交下一片。然后按下面的「收尾 PR」执行。

**回复：** 改了什么结构、拿什么 pin 钉住它、等价证明是什么、读者负担减少了多少、交付了什么与回滚了什么。没有新行为。

## 收尾 PR（对应 poteto Opening a PR）

从基于主干（trunk）的 git worktree 工作，不带入无关改动；整理成小而可合入的提交（rebase 成小提交序列），提交前对 diff 跑 `deslop`（环境无该技能时手工检查并去掉样板/冗余代码）。
- 标题：`type(scope): subject`，有承载改动的真实符号名时写进标题。
- 正文：一分钟读完、少于 40 行，按顺序用 `## Why`、`## What changed`、`## Scope`、`## Tradeoffs`（只写评审者会问的已否决替代方案）、`## Blast Radius`、`## Verification` 这些 `##` 标题，空的标题省略。
- 后续叠层提交按 base 分支叠放。PR 直接开 ready（非 draft）：用当前运行提供的 PR 工具 `draft: false`，或 `gh pr create`（不带 `--draft`）；若仓库要求走 Origin CLI 且其可用则用 `origin pr create --status open`。开启 PR 本身不自动开始 babysit（不擅自合入默认分支）。
