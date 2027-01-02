---
name: engineering-principles
description: 共享工程原则索引与原则署名约定：按触发场景查找并加载对应 principle-<slug> 叶子技能，按触发场景用名字引用工程原则并在回报末尾注明原则改变了哪个决定。
whenToUse: 协调者、计划者、执行者或验收者在计划、实现、重构、验收或交付中需要用名字引用工程原则，或准备写「依据的原则」回报行时按需加载。
license: MIT
---

# engineering-principles：用名字使用原则

来源：原则名、分组与规则骨架取自 pstack/poteto（MIT）；插件只保留本索引与署名约定，叶子定义直接加载 poteto 的同名 `principle-<slug>` 技能，不再随包复制。原则是决策工具，不是必选清单；只引用真正影响决定的原则。

## 使用约定

- 在最终答复或任务回报末尾，若原则影响了决定，另起一行写：`依据的原则：<Principle Name>（它改变了哪个决定）；...`。只列实际用到的，没有就省略。
- 回报格式仍以当前角色模板与任务要求为准；原则行是提示层软约定，不新增字段、不解析、不校验。与当前会话的门禁或审批冲突时以门禁为准。
- 子代理回报含原则行时，协调者汇总进最终回报；助理向用户总结时保留该行。
- 本技能是原则索引与署名约定；每条原则的完整定义在 poteto 的 `principle-<slug>` 技能，但它们带 `disable-model-invocation: true`，`skill` 工具会拒绝；按 poteto DSH adapter 用 `read` 打开 pstack 包内 `skills/principle-<slug>/SKILL.md` 阅读。角色技能只写本角色的落地动作并引用原则名，不复制定义；定义变更只改对应 poteto 叶子。
- 下方索引条目只是触发摘要；摘要与叶子技能不一致时，一律以对应 `principle-<slug>` 叶子技能为准。

## Core
- **Laziness Protocol**（`principle-laziness-protocol`）：重构、评估 diff 或想加抽象/层/信号时，偏向删除与最小改动，只解决当前问题。
- **Foundational Thinking**（`principle-foundational-thinking`）：先定核心数据形状、访问方式与并发共享；先删死代码，再搭脚手架与功能。
- **Redesign from First Principles**（`principle-redesign-from-first-principles`）：接入新需求先读全受影响文件，按「一开始就这样设计」推演，并把变更传播到类型、文档、示例与理由，再分步交付。
- **Attack the Premise**（`principle-attack-the-premise`）：两个以上共享同一前提的修复栽在同一门禁时，先写下前提并直接测试它，再写下一个修复。
- **Subtract Before You Add**（`principle-subtract-before-you-add`）：先删死代码、重复校验与多余引用，再在更简单的基础上构建。
- **Minimize Reader Load**（`principle-minimize-reader-load`）：减少从问题到答案的层数与隐含状态；合并单一调用方的透传层，缩小可变状态作用域。
- **Outcome-Oriented Execution**（`principle-outcome-oriented-execution`）：有明确阶段边界的重写或迁移以目标架构和可验证终点为准，不保留临时兼容层。
- **Experience First**（`principle-experience-first`）：产品、界面与范围取舍优先用户可感知体验，少而精，每个功能或选项都要值得。
- **Exhaust the Design Space**（`principle-exhaust-the-design-space`）：没有先例的交互或架构决策先做 2–3 个并列原型比较，再承诺方案。
- **Build the Lever**（`principle-build-the-lever`）：同类改动重复多处、容易漏改或需要可重跑证明时，造最小可复用工具；两三处显而易见的小改直接手改，不为小任务新建脚本。

## Architecture
- **Model the Domain**（`principle-model-the-domain`）：用状态机、类型模型、表或注册表、判别联合或归一化集合表达领域；形态清楚且本地时保留直白代码，不硬套抽象。
- **Boundary Discipline**（`principle-boundary-discipline`）：在系统边界解析与校验输入，内部信任类型，业务逻辑保持纯函数。
- **Type System Discipline**（`principle-type-system-discipline`）：让类型系统拒绝非法状态；区分语义不同的原始类型，外部数据解析为领域类型，从权威 schema 派生类型并穷举分支。
- **Make Operations Idempotent**（`principle-make-operations-idempotent`）：状态变更从当前状态推导目标、只补差异，崩溃或重试后收敛到同一结果；临时写后原子替换，残留可识别。
- **Migrate Callers Then Delete Legacy APIs**（`principle-migrate-callers-then-delete-legacy-apis`）：引入新内部 API 时同一波迁移调用方、更新测试并删除旧 API，不留兼容层。
- **Separate Before Serializing Shared State**（`principle-separate-before-serializing-shared-state`）：并发会写同一文件、分支、键或对象时先拆开各自写入目标；只有单一共享写者是真实不变量时才加锁或串行。

## Verification
- **Prove It Works**（`principle-prove-it-works`）：完成后直接验证真实产物，运行功能、读取实际值、检查 diff；不用代理指标、自报或「能编译」。证据要发生在最后一次改动之后。
- **Fix Root Causes**（`principle-fix-root-causes`）：把症状追到第一处做错或未处理合法状态的地方并修在那里；合法状态才需要 guard，不在症状处加重试或吞错。
- **Sequence Work into Verifiable Units**（`principle-sequence-verifiable-units`）：多步工作拆成可独立验证的小单元，每单元检查通过再进入下一个；提交按可证明顺序组织。
- **Test Behavior, Not Implementation**（`principle-test-behavior-not-implementation`）：断言调用方可观察的返回值、错误、状态与外部效果；行为破坏时测试要失败，内部改动时保持通过。
- **Explain the Number**（`principle-explain-the-number`）：报告或据以决策任何测量数字前先找出限制因素，排除错误、缓存、未做的工作与噪声；带上运行次数、波动范围与限制因素。

## Delegation
- **Guard the Context Window**（`principle-guard-the-context-window`）：大输出、长文件、重复读取与扇出规划交给子代理或文件，主线程只保留摘要与证据指针。
- **Never Block on the Human**（`principle-never-block-on-the-human`）：可逆工作直接推进再呈现；不可逆动作才停下确认。

## Meta
- **Encode Lessons in Structure**（`principle-encode-lessons-in-structure`）：同一规则或纠正写到第二次时，优先用 lint、类型、运行时检查、测试或脚本固定；只有需要判断、无法结构化的，才把说明写得更醒目并给出失败例子。

## 门禁优先

原则不替代当前会话的权限、审批与门禁约束；冲突时以当前门禁为准。
