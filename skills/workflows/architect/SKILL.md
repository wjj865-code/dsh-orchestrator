---
name: architect
description: "Sketch types, signatures, and module structure before code, then stay in the loop while implementation fills in. Use for /architect, 'architect this', 'design this', or non-trivial work where jumping to code would lock in the wrong shape."
license: MIT
---

> DSH 自包含使用说明（代替外部 adapter 文档，插件运行时不需要安装 pstack）：
> - 本包 `skills/` 内的所有技能都已去掉 `disable-model-invocation`，直接用原生 `skill` 工具按 `name` 加载即可；不要按外部文件路径寻找它们。
> - 文中 Cursor 名称按 DSH 对应关系执行：`Task` → 宿主 `subagent`（本插件按角色传 `agent_preset`）；`AskQuestion` → `ask_user_question`；`Grep`/`Glob` → `grep`/`glob`；`/loop` → `create_goal` 自动续跑（或后台脚本/结束回合接力）；`/deslop` → 环境内的 `deslop` 技能（无则手工清理 diff 中的冗余/样板代码）；`create-skill` → 直接编写并校验 `SKILL.md`。模型 slug 忽略，按本插件模型路由（`presetModels` / `orch-model-routing`）选择模型与 `reasoning_effort`。
> - 控制面（control skill）：用目标表面上的可编程驱动手段（优先项目自带驱动脚本/CLI/HTTP/测试驱动；若当前环境确有 `control-ui`/`control-cli` 技能也可用）。`.cursor/skills/` 路径一律对应 `.dsh/skills/`。
> - 若原文点名未随包的技能或 playbook（如 `arena`、`interrogate`、`figure-it-out`、`Hillclimb`、`poteto-agent`）：环境里有就加载；没有则按 poteto DSH 规则写明 `Skipped in DeepSeek Harness: <step>. <reason>.` 并继续；`arena` 缺位时可改用 `principle-exhaust-the-design-space` + `prototype` 工作流并行产出对比变体替代），跳过不算通过。

# Architect

Before writing code, trace every system the change touches, then sketch two different shapes for it (types, signatures, module boundaries) and pick the one where each piece of state has one owner, each task has one way to do it, and callers need to know least. Redesign instead of patching if workarounds repeat.

For a large or contested design, run the **arena** skill instead of sketching alone.
