---
name: bug-fix
description: poteto bug 修复工作流：在匹配表面亲自复现、二分假设定位根因机制、architect 定形状后委派修复、同表面复验并让失败复现先于修复入库。
whenToUse: 处理缺陷、报错、行为异常或回归问题，或规划、执行、验收 bug 修复任务时加载。
license: MIT
---

# Bug fix（poteto 原版流程）

> 来源：逐条对应 poteto 原版 playbook 翻译（pstack / Lauren Tan，MIT License），随包自包含、不依赖 pstack 路径；下列 DSH 映射按 poteto 官方 DSH adapter 执行。

**你拥有这项任务：规划、审阅、验证。** 把调查与修复委派给子代理（本插件中由协调者派 `orch-executor` 等角色执行），自己留在主导位置；按 Subagents 规则为每个子代理选择思考强度（本插件映射见上）。

> DSH 映射：所有点名「技能」的 `name` 已随包打包（可用原生 `skill` 加载）；`Task` → `subagent`（本插件按角色传 `agent_preset`），`AskQuestion` → `ask_user_question`，`Grep`/`Glob` → `grep`/`glob`，`/loop` → `create_goal` 自动续跑（或后台脚本/结束回合接力），`/deslop` → 环境内 `deslop` 技能（无则手工去 diff 冗余），`Opening a PR` → 见文末 PR 收尾块。模型 slug 映射为本插件路由（静态 `presetModels` 优先，未配置时按 `orch-model-routing` 或继承父级路由）。`control skill` / 控制技能 = 在目标表面驱动真实程序的可编程手段（优先项目自带驱动脚本/CLI/HTTP/测试驱动，环境确有 `control-ui`/`control-cli` 时也可用）。未随包的技能或 playbook 若在环境可用则用，不可用则写明 `Skipped in DeepSeek Harness: <step>. <reason>.` 并继续（跳过不算通过）。

讲科学：**每一行要交付的代码都必须追溯到运行时证据。**「加一层防御也许有用」只是假设，不是修复——它不能交付。当证据否定了某个假设时，把它引起的改动撤回。只交付证据所能支持的最小改动，多一行都不交。

## 流程

1. **在匹配表面上亲自复现**：用控制技能（DSH 映射见上）在匹配表面亲自复现——即使某个调试或插桩协议说「让用户去复现」也要先自己驱动。只有当你已经驱动到该控制面的能力边界、且有明确具体理由说明控制面确实到不了目标时，才去问用户，并在提问里写明这个具体理由。如果它不能直接复现，就合成触发条件、收紧条件或加插桩，直到它触发为止。
2. **二分定位原因**：列出候选假设并逐一排除，直到只剩一个站得住。用受影响子系统的调用链 trace 和 `why` 技能（随包 `skill` 加载 `why`）查找回归历史来给出候选。每一轮都选那个能砍掉最多剩余问题空间的切分，拿运行时证据排除一个。程序状态不清楚时，加插桩或日志并直接读程序运行时的输出——不要猜。漫长或顽固的排查用 `/loop`（DSH 映射为 `create_goal` 自动续跑）持续推进。在第 3 步动 `architect` 或 `interrogate` 扇出之前，先用运行时证据确认存活下来的**机制**。
3. **定修复方案**：如果修复跨函数边界，先用 `architect` 技能定形状（随包 `skill` 加载 `architect`）。把实现委派给子代理，限定具体范围（文件路径、数据形状、成功标准）；模型与思考强度按本插件 bug-fix 角色路由选择。
4. **在同一表面验证**：在原先出问题的同一个表面上验证原复现已通过。「不确定（Inconclusive）」或跑错表面都不算通过，要明确指出。**单元测试只证明分支行为，不证明 bug 已消失。** 若该修复有匹配的真实用户界面/界面旅程要求，单元测试不能替代真实入口证据。
5. **失败复现先于修复进入 git 历史**：安排提交顺序，让失败的复现提交先于修复落进 git 历史（在任务允许本地提交且非受保护分支时执行）。当 bug 有便宜的本地测试路径时，参考 `tdd` 技能（随包 `skill` 加载 `tdd`）的「先写失败测试」节奏；当测试成本高、依赖重型集成或复现路径不清时跳过新增测试，改用最近的可用验证。这是 `principle-sequence-verifiable-units`（Sequence Work into Verifiable Units）原则的标准用法：先有失败测试，再叠修复。
6. **收尾**：按下面「收尾 PR」执行（本插件中由协调者按授权统一推送/开 PR，执行者不擅自合并默认分支）。

**回复：** 坏了什么、根因、修复方式、怎么验证的，并逐字粘贴修复前失败与修复后通过的复现输出。

## 收尾 PR（对应 poteto Opening a PR）

从基于主干（trunk）的 git worktree 工作，不带入无关改动；整理成小而可合入的提交（rebase 成小提交序列），提交前对 diff 跑 `deslop`（环境无该技能时手工检查并去掉样板/冗余代码）。
- 标题：`type(scope): subject`，有承载改动的真实符号名时写进标题。
- 正文：一分钟读完、少于 40 行，按顺序用 `## Why`、`## What changed`、`## Scope`、`## Tradeoffs`（只写评审者会问的已否决替代方案）、`## Blast Radius`、`## Verification` 这些 `##` 标题，空的标题省略。
- 后续叠层提交按 base 分支叠放。PR 直接开 ready（非 draft）：用当前运行提供的 PR 工具 `draft: false`，或 `gh pr create`（不带 `--draft`）；若仓库要求走 Origin CLI 且其可用则用 `origin pr create --status open`。开启 PR 本身不自动开始 babysit（不擅自合入默认分支）。
