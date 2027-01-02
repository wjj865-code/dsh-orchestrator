---
name: prototype
description: poteto 原型工作流：用一次性可丢弃仪器回答设计/交互/行为/时序决策，切换器对比变体并在匹配表面观察。
whenToUse: 某个设计、交互、布局、行为、时序或路线分叉能用实验快速回答时加载；无待决分叉不加载。
license: MIT
---

# Prototype（poteto 原版流程）

> 来源：逐条对应 poteto 原版 playbook 翻译（pstack / Lauren Tan，MIT License），随包自包含、不依赖 pstack 路径；下列 DSH 映射按 poteto 官方 DSH adapter 执行。

**你拥有的是设计决策，不是这份代码。原型是 throwaway（一次性）的仪器，真正的构建随后按 Feature（常规实现流程）进行。** 这是唯一一个把 Laziness Protocol 的「最小改动」与验证门槛倒置的工作流：速度优先于打磨，代码质量不重要、不需要做计划——严谨体现在用低成本选对设计上。可以提出用户没要求的变体方向，把一个方向扔掉再试另一个。

> DSH 映射：所有点名「技能」的 `name` 已随包打包（可用原生 `skill` 加载）；`Task` → `subagent`（本插件按角色传 `agent_preset`），`AskQuestion` → `ask_user_question`，`Grep`/`Glob` → `grep`/`glob`，`/loop` → `create_goal` 自动续跑（或后台脚本/结束回合接力），`/deslop` → 环境内 `deslop` 技能（无则手工去 diff 冗余）。模型 slug 映射为本插件路由（静态 `presetModels` 优先，未配置时按 `orch-model-routing` 或继承父级路由）。`control skill` / 控制技能 = 在目标表面驱动真实程序的可编程手段（优先项目自带驱动脚本/CLI/HTTP/测试驱动，环境确有 `control-ui`/`control-cli` 时也可用）。未随包的技能或 playbook 若在环境可用则用，不可用则写明 `Skipped in DeepSeek Harness: <step>. <reason>.` 并继续（跳过不算通过）。

## 流程

1. **圈定原型要拍的决策**：决定是哪个布局、哪种交互、哪个密度，或经验分叉里是哪种行为、时序还是做法。没有决策就没有原型——路由去 Feature（常规实现流程）。
2. **设计空间开放时先搜集参考**：搜索 prior art（先例），总结主题、配色与布局的 moodboard，让用户先选方向再动手；方向已定则跳过这一步。
3. **在隔离 scratch 目录里 build throwaway**：与生产源码分开的临时目录（本插件放在工作区已 gitignore 的临时目录，按编排先取得写任务授权）。界面决策用最简 HTML/CSS/JS 或能渲染出想法的最轻栈（可用 CDN 依赖、带热重载的 dev server）；行为或时序决策用能检验该问题的最小脚本。**不要生产框架、不要测试、不要抽象。**
4. **用同一个切换器对比备选**：用按钮或按键等切换器（switcher）切换备选方案，每个变体标上名称。这是 `principle-exhaust-the-design-space` 原则低成本的落地。
5. **在匹配表面验证**：视觉决策用控制技能（DSH 映射见上，环境无 control-ui 时用项目自带截图/驱动脚本）给每个变体截图并驱动交互；行为或时序决策观察你要决定的对象——打计时日志、打印输出或观察渲染过程。**这里的测试是观察本身，不是断言。**
6. **呈现备选、取舍与推荐**：产出是决策加上 throwaway 工件，不是可交付上线的代码。把选中的方向交给 **Feature**（常规实现流程）或 `architect`（定形状，随包 `skill` 加载）去做正式构建。原型代码不进生产源码、不进提交；实验进程及时停掉，scratch 路径留给协调者/用户回看（确认不再需要后再清理临时文件）。

**回复：** 探索过的变体、证据（视觉决策用截图，行为/时序决策用观察到的输出或计时）、取舍、你的推荐，以及 scratch 路径。明说原型是一次性的（throwaway）。
