---
name: principle-laziness-protocol
description: poteto Laziness Protocol：重构、看 diff 体量或想加抽象层时应用
license: MIT
---

# Laziness Protocol

- **Consolidate decisions.** Do not repeat the same choice in several places. Put it behind one source of truth and pass the result as a simple flag.
- **Minimize the diff.** Make the smallest change that solves the problem. Fewer lines beat "elegant" boilerplate.
