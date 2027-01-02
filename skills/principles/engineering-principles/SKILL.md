---
name: engineering-principles
description: 共享工程原则索引与署名约定：条目直接采用 poteto 原版 principle-* 叶子的定义与 description，按触发场景加载叶子并署名。
whenToUse: 协调者、计划者、执行者或验收者在计划、实现、重构、验收或交付中需要按名字引用工程原则，或准备写「依据的原则」回报行时按需加载。
license: MIT
---

# engineering-principles：poteto 原则索引与署名约定

来源：下列 `principle-*` 叶子正文逐字来自 poteto（pstack / Lauren Tan，MIT License），仅去掉 `disable-model-invocation` 以便本插件通过 `skill` 工具直接加载；中文触发摘要不在此另写，避免与原版定义漂移。

## 使用约定

- 原则名、触发摘要与完整定义一律以加载到的 `principle-<slug>` 叶子为准；应用前先加载对应叶子技能。索引条目只是原版 `description` 的搬运。
- 在最终答复或任务回报末尾，若原则影响了决定，另起一行写“依据的原则：<Principle Name>（它改变了哪个决定）；...”（只列本会话实际加载并用到的原则，没有则省略）。
- 回报格式仍以当前角色模板与任务要求为准；原则行是软约定，不新增字段、不解析、不校验。与当前会话的门禁或审批冲突时，安全/权限/发布门禁不放宽。

## Core
- **Laziness Protocol**（`principle-laziness-protocol`）：Apply when refactoring, evaluating diff size, or tempted to add abstractions, layers, or signal threading. Bias toward deletion and the smallest change that solves the problem.
- **Foundational Thinking**（`principle-foundational-thinking`）：Apply before writing logic: choosing core types and data structures, sequencing scaffold-vs-feature work, asking what concurrent actors share. Get the data structures right so downstream code becomes obvious.
- **Redesign From First Principles**（`principle-redesign-from-first-principles`）：Apply when integrating a new requirement into an existing design.
- **Attack the Premise**（`principle-attack-the-premise`）：Apply when two or more fixes that share one premise have failed the same gate. Write the premise down and test it directly before you write another fix that assumes it.
- **Subtract Before You Add**（`principle-subtract-before-you-add`）：Apply when sequencing an addition, refactor, or rewrite. Remove dead code, redundant validators, and stub references first, then build on the simpler base.
- **Minimize Reader Load**（`principle-minimize-reader-load`）：Apply when reviewing or shaping code that's hard to trace. Count layers between question and answer, and hidden state in the reader's head; collapse one-caller wrappers and shrink mutable scope.
- **Outcome-Oriented Execution**（`principle-outcome-oriented-execution`）：Apply during planned rewrites and migrations with explicit phase boundaries. Converge on the target architecture; don't preserve smooth intermediate states with throwaway compatibility code.
- **Experience First**（`principle-experience-first`）：Apply when product, UX, or feature-scope tradeoffs come up. Choose user delight over implementation convenience; ship fewer polished features over more rough ones.
- **Exhaust the Design Space**（`principle-exhaust-the-design-space`）：Apply when facing a novel UI interaction or architectural decision with no precedent in the codebase. Build 2-3 competing prototypes and compare side by side before committing.
- **Build the Lever**（`principle-build-the-lever`）：Apply to any non-trivial work, not just bulk work: edits, migrations, analyses, checks. Build the tool that does it or proves it (codemod, script, generator, or a skill your subagents follow) instead of working by hand. The tool is the artifact a reviewer can rerun.

## Architecture
- **Model the Domain**（`principle-model-the-domain`）：Apply when writing stateful logic, or when code branches a lot or repeats a shape assumption across files.
- **Boundary Discipline**（`principle-boundary-discipline`）：Apply when wiring validation, error handling, or framework adapters. Concentrate guards at system boundaries (CLI, config, network, external APIs); trust internal types and keep business logic in pure functions.
- **Type System Discipline**（`principle-type-system-discipline`）：Apply when designing types, reviewing a function signature, or writing code in any statically-typed language. Make illegal states unrepresentable, brand semantic primitives, parse external data at boundaries, exhaust variants, derive from authoritative schemas.
- **Make Operations Idempotent**（`principle-make-operations-idempotent`）：Apply when designing commands, lifecycle steps, or processing loops that run amid crashes, restarts, and retries. Converge to the same end state regardless of partial prior runs.
- **Migrate Callers Then Delete Legacy APIs**（`principle-migrate-callers-then-delete-legacy-apis`）：Apply when introducing a new internal API while old callers still exist. Migrate callers and delete the old API in the same wave instead of preserving compatibility layers.
- **Separate Before Serializing Shared State**（`principle-separate-before-serializing-shared-state`）：Apply when concurrent actors might write to the same file, branch, key, or state object. Eliminate the sharing first; serialize structurally only when one shared writer is a real invariant.

## Verification
- **Prove It Works**（`principle-prove-it-works`）：Apply after completing a task, before declaring done. Verify against the real artifact (run the feature, read the actual value, inspect the diff), not a proxy, self-report, or 'it compiles.'
- **Fix Root Causes**（`principle-fix-root-causes`）：Apply when debugging. Trace each symptom back to the first place the system went wrong and fix it there. A guard is a fix only when the state it handles is legitimate.
- **Sequence work into verifiable units**（`principle-sequence-verifiable-units`）：Apply to multi-step work (sweeps, migrations, runs of similar edits) and to how you stack commits and PRs. Break work into small units that each end in a verifiable state, check each before the next, and order delivery so the sequence proves itself to a reviewer.
- **Test Behavior, Not Implementation**（`principle-test-behavior-not-implementation`）：Apply when you write, change, or keep a test. Assert what the code's users can observe, so that the test fails when that behavior breaks and keeps passing when only the internals change.
- **Explain the Number**（`principle-explain-the-number`）：Apply before you measure, and before you trust, report, or act on a number you measured: a speedup, a regression, a throughput, a latency, or an eval result. Find what limits it, and rule out that it measured something other than the work you think.

## Delegation
- **Guard the Context Window**（`principle-guard-the-context-window`）：Apply when context is filling up: large outputs, long files, repeated reads, fan-out planning. Route bulk to subagents; keep summaries in the main thread, not raw payloads.
- **Never Block on the Human**（`principle-never-block-on-the-human`）：Apply when tempted to ask 'should I do X?' on reversible work.

## Meta
- **Encode Lessons in Structure**（`principle-encode-lessons-in-structure`）：Apply when you catch yourself writing the same instruction a second time, or notice a recurring correction. Encode the rule as a lint, metadata flag, runtime check, or script instead of more text.
