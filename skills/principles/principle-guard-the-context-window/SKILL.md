---
name: principle-guard-the-context-window
description: poteto Guard the Context Window：大输出、长文件、重复读或扇出时守上下文
license: MIT
---

# Guard the Context Window

**Why:** Context overflow degrades reasoning quality, creates compression artifacts, and halts progress.

**Pattern:**
- **Size phases and cap scope.** Limit files per phase, set turn budgets, account for mechanism costs.
