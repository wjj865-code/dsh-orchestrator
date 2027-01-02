---
name: tdd
description: "Use only when the user explicitly asks for TDD, a failing test, or a regression test, OR when the bug has an obvious cheap local test target. Skip when the test path is unclear, expensive, integration-heavy, or not requested."
license: MIT
---

> DSH 自包含使用说明（代替外部 adapter 文档，插件运行时不需要安装 pstack）：
> - 本包 `skills/` 内的所有技能都已去掉 `disable-model-invocation`，直接用原生 `skill` 工具按 `name` 加载即可；不要按外部文件路径寻找它们。
> - 文中 Cursor 名称按 DSH 对应关系执行：`Task` → 宿主 `subagent`（本插件按角色传 `agent_preset`）；`AskQuestion` → `ask_user_question`；`Grep`/`Glob` → `grep`/`glob`；`/loop` → `create_goal` 自动续跑（或后台脚本/结束回合接力）；`/deslop` → 环境内的 `deslop` 技能（无则手工清理 diff 中的冗余/样板代码）；`create-skill` → 直接编写并校验 `SKILL.md`。模型 slug 忽略，按本插件模型路由（`presetModels` / `orch-model-routing`）选择模型与 `reasoning_effort`。
> - 控制面（control skill）：用目标表面上的可编程驱动手段（优先项目自带驱动脚本/CLI/HTTP/测试驱动；若当前环境确有 `control-ui`/`control-cli` 技能也可用）。`.cursor/skills/` 路径一律对应 `.dsh/skills/`。
> - 若原文点名未随包的技能或 playbook（如 `arena`、`interrogate`、`figure-it-out`、`Hillclimb`、`poteto-agent`）：环境里有就加载；没有则按 poteto DSH 规则写明 `Skipped in DeepSeek Harness: <step>. <reason>.` 并继续；`arena` 缺位时可改用 `principle-exhaust-the-design-space` + `prototype` 工作流并行产出对比变体替代），跳过不算通过。

# TDD Bug Fix

When fixing a bug with a clear, cheap test path, make the broken behavior executable before changing production code. The goal is a focused regression test that fails before the fix and passes after it.

Do not force a test when it would be impractical. If the available test would require broad harness setup, brittle mocks, slow end-to-end infrastructure, production-only state, vague reproduction steps, or large unrelated fixture churn, skip adding a new test and use the closest useful verification instead.

## Workflow

1. **Understand the bug.** Identify the intended behavior, current behavior, affected path, and smallest observable reproduction.
2. **Choose the narrowest executable check.** Prefer the closest unit, component, integration, or regression test already used for that codepath. If no practical test path is obvious, do not create one from scratch just to satisfy the workflow.
3. **Write the failing test first.** Add the smallest focused test that would have caught the bug. The test should encode intended behavior, not mirror the current implementation.
4. **Run the new test before fixing.** Confirm it fails for the intended reason. If it passes or fails for an unrelated reason, correct the test or reproduction before editing the implementation.
5. **Fix the bug.** Make the smallest production change that satisfies the intended behavior while preserving nearby contracts.
6. **Rerun the regression test.** Confirm the test now passes.

## If a Failing Test Is Impractical

Use the closest executable regression check instead: a targeted script, manual reproduction command, browser automation, snapshot comparison, log assertion, or focused integration check.

Prefer no new test over a bad test. A bad test is one that mostly tests mocks, encodes current implementation details, depends on timing or unrelated global state, needs expensive infrastructure for a small fix, or would be deleted immediately after proving the fix.

## Guardrails

- Do not change tests merely to match a wrong implementation.
- Do not weaken existing assertions unless the expected behavior has genuinely changed and the reason is clear.
- Keep the regression test focused on the bug. Avoid broad fixture churn or unrelated coverage expansion.
- If the bug is flaky, make the test deterministic where possible and document the signal being locked down.
- If the bug exposes a broader class of failures, first land the focused regression path, then consider additional sibling coverage.

## Final Response

Report the evidence, not just the outcome:

- Name the failing-before test or executable check and the failure it produced.
- Name the passing-after test run and any nearby validation performed.
- If failing-before evidence could not be demonstrated, state why and describe the closest regression check used instead.
