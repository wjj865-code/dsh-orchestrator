---
name: why
description: "Use for 'why does X work this way', 'why we picked Y', design rationale, regressions, postmortems, or data-backed thresholds. Returns a cited read on decisions and tradeoffs. Use how for runtime behavior."
license: MIT
---

> DSH 自包含使用说明（代替外部 adapter 文档，插件运行时不需要安装 pstack）：
> - 本包 `skills/` 内的所有技能都已去掉 `disable-model-invocation`，直接用原生 `skill` 工具按 `name` 加载即可；不要按外部文件路径寻找它们。
> - 文中 Cursor 名称按 DSH 对应关系执行：`Task` → 宿主 `subagent`（本插件按角色传 `agent_preset`）；`AskQuestion` → `ask_user_question`；`Grep`/`Glob` → `grep`/`glob`；`/loop` → `create_goal` 自动续跑（或后台脚本/结束回合接力）；`/deslop` → 环境内的 `deslop` 技能（无则手工清理 diff 中的冗余/样板代码）；`create-skill` → 直接编写并校验 `SKILL.md`。模型 slug 忽略，按本插件模型路由（`presetModels` / `orch-model-routing`）选择模型与 `reasoning_effort`。
> - 控制面（control skill）：用目标表面上的可编程驱动手段（优先项目自带驱动脚本/CLI/HTTP/测试驱动；若当前环境确有 `control-ui`/`control-cli` 技能也可用）。`.cursor/skills/` 路径一律对应 `.dsh/skills/`。
> - 若原文点名未随包的技能或 playbook（如 `arena`、`interrogate`、`figure-it-out`、`Hillclimb`、`poteto-agent`）：环境里有就加载；没有则按 poteto DSH 规则写明 `Skipped in DeepSeek Harness: <step>. <reason>.` 并继续；`arena` 缺位时可改用 `principle-exhaust-the-design-space` + `prototype` 工作流并行产出对比变体替代），跳过不算通过。

# Why

Answer from the record, not the code: read the commits and PR discussions that introduced the target and each later change, and other sources if the trail is thin. Cite what the authors wrote, mark your own inferences as inferences, and say what the record does not answer.
