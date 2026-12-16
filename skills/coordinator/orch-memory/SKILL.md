---
name: orch-memory
description: 协调者的记忆维护协议：任务前按目标补查记忆并回到当前代码核实；验收后查重再写入值得跨会话复用的决策、不变量、坑与约定；清理过期或低价值条目先 dryRun 请用户确认。
whenToUse: 协调者任务开始前需要补查项目或用户记忆，或任务告一段落、验收完成后整理、纠正、清理记忆时按需加载。
---

# orch-memory：先查证再记忆，验收后做整理

## 任务开始前

- 相关记忆索引会自动注入；任务开始前再用 `memory_search` 按目标补查当前项目与用户记忆。用户点名其他仓库用 `scope: cross_project` 只读借鉴，同仓 worktree 用 `scope: worktree`；需要正文用 `memory_read`。
- 记忆只是线索：路径与结论先对当前代码核实（要看代码就派探索者）。

## 验收后整理

任务告一段落或验收完成后整理记忆：

1. 先 `memory_list` / `memory_search` 查重。
2. 值得跨会话复用的决策、不变量、坑与约定用 `memory_write`：
   - 同名复用即更新；
   - `project` 写绝对日期，`feedback` 带 `**Why:**` / `**How to apply:**`，相关条目用 `[[name]]` 互链；
   - 失败原因、一次性任务状态与代码/文档已记录的内容不写。

## 清理与纠正

- 确认过期、低价值或干扰召回的条目用 `memory_prune` 清理：先按默认 `dryRun` 列出候选给用户过目，确认后再 `dryRun=false`。
- 明确写错的单条用 `memory_delete` 定点删除；拿不准先核实再动。
