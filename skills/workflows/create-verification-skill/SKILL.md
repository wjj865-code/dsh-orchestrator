---
name: create-verification-skill
description: 从目标仓库代码生成项目级 .dsh/skills/verify-<app> 验收技能，驱动真实应用证明用户可观察行为，并用端到端实跑与证据门禁打通交付。
whenToUse: 目标项目缺少脚本化方式驱动真实 UI/CLI/服务证明行为、用户要求「为这个仓库做验收/控制技能」，或高风险改动需要可重复的真实界面验收时；执行者写盘生成，协调者写入验收字段，验收者复跑。
license: MIT
---

# create-verification-skill：生成并实证项目级验收技能

> 来源：改编自 pstack `create-verification-skill`（Lauren Tan / poteto，MIT License），按 DeepSeek Harness 与 dsh-orchestrator 的技能目录、证据门禁和角色边界重写。生成物的读者是冷启动、第一次接触该仓库的下一个 agent。

## 1. 何时使用与分工边界

- **何时用**：仓库没有一条命令就能启动真实应用、驱动核心旅程并留下可复跑证据的技能；或改动需要用户路径证明而非单测代理。
- **角色边界**：只有 `orch-executor` 写目标仓库文件与脚本；协调者只读规划，把复跑命令与证据要求写进 execute 卡**既有 `验收` 字段**与 verify 卡**既有 `通过标准` 字段**（不增改字段）；`orch-verifier` 只读加载目标仓库生成的 `verify-<app>` 技能并重跑，不改目标文件。

## 2. 从代码访谈仓库，不问能查到的事

从代码、package scripts、README、现有测试与配置回答五个问题，只问观察不到的：

- **Surface（界面）**：用户真正触碰什么——Web UI、CLI/TUI、桌面应用、HTTP API 还是库？多个界面选主界面并列出其余。
- **Run（启动）**：本地怎么起？优先仓库自带 dev 命令；记端口、环境变量、种子数据、鉴权与从空数据目录到可用状态的初始化/迁移。
- **Drive（驱动）**：agent 怎么以编程方式操作？先找现成 harness（Playwright/Cypress、PTY/tmux 脚本、curl 接口、调试端口），再选通用方案（浏览器/CDP、PTY、HTTP）。
- **Observe（观测）**：能抓什么证据——截图、终端 transcript、响应体、日志、退出码、数据库行或落盘文件。
- **Isolate（隔离）**：能否用独立端口、数据目录、profile 并排跑？不能就在技能里写明禁止同时驱动共享实例，绝不操作用户正在用的实例。

基线本身不能构建或启动时，先如实报告确切命令、退出码、报错与卡点（或在任务范围内修复后再继续）；不要对着坏基线编一份写着错误步骤的技能。

## 3. 生成项目技能与功能地图

写到目标仓库根的 `.dsh/skills/verify-<app>/SKILL.md`（优先且应使用该路径，**绝不写 `.cursor/skills`**；本插件全局忽略规则包含 `.agents/`，写到 `.agents/skills` 下的技能不会进入 git）。frontmatter 含 `name: verify-<app>` 与点明应用、界面和触发场景的 `description`。`<app>` 必须是宿主接受的小写 kebab-case（仅小写字母、数字与连字符，如 `order-api`），目录名与 frontmatter `name` 都必须是 `verify-<app>`（如 `verify-order-api`）；不能用大写、下划线、空格或中文，否则生成的技能会被静默忽略。正文包含六节，全部填实测值不留占位符：

- **Launch**：精确启动命令与就绪判据（日志行/提示符/可服务状态），从空数据目录可达可用态（含迁移与种子数据），短命令 CLI 说明每次驱动如何在隔离 PTY 中起；附停止方法。
- **Doctor**：一条只读检查，确认进程存活、版本/构建正确、端口归本次运行、鉴权有效；异常时先跑它。
- **Drive**：带本仓库真实选择器/命令的驱动配方，优先 ARIA 角色、data 属性、提示符、路由路径等稳定句柄，不用屏幕坐标或 Tab 顺序。
- **Evidence**：抓什么、放哪里。走真实用户路径而非内部 setter 或 test-only 端点；同时记录动作与结果状态及副作用（文件、行、消息）；mock 仅限生产边界本就隔离的外部系统；dry-run/test 模式要靠文件、网络、git ref 观察它实际跳过了什么。
- **Cleanup**：只按本次记录的 PID/句柄停自己启动的进程，绝不按进程名乱杀；清理实例与临时数据但**绝不删证据**，证据留在技能指定位置。
- **Helpers**：自带辅助脚本必须可执行，且在正文给出原样调用命令与参数说明。

同时生成 `features/README.md` 索引与 **3–5 个**核心用户功能文件（从路由、命令、菜单或文档找出）。README 写基线前置条件、驱动约定与证据标准；每个功能文件一段用户视角说明加四个固定 H2：`Sub-features`、`How to get to it (user POV)`、`Driving it with <harness>`（以 `Preconditions:` 开头，逐条列动作→精确命令→可观察结果）、`Gotchas`。种子数据缺旅程前置条件时旅程报失败并写进 `Gotchas`，**绝不削弱旅程来骗过验收**。

## 4. DSH 与 dsh-orchestrator 集成规则

- **过证据门禁的命令**：复跑主命令必须是当前证据门禁实际识别的既有入口（`pnpm test` / `pnpm check:*`、`npm`/`yarn` 的 test/typecheck/build/lint、`node --test`、`tsc`、`vitest`、`jest`、`pytest`、`cargo test`、`go test` 等，以当前门禁为准），并由目标项目已有工具链执行；非 Node 项目直接用本栈入口，不强制 `package.json` 或 pnpm，也不单靠任意 `node scripts/...` 或辅助脚本。生成的 SKILL.md 写明实际主命令与参数；辅助脚本只做启动/驱动辅助，由 Helpers 调用，不能代替主验收命令。
- **产物不自我作废**：证据与临时输出写到已 gitignore 的 `.dsh-orch/reports/verify-<app>/`（或仓库已忽略的目录）。验证过程中落出未忽略文件会让本次验证不计证据并使旧证据失效。
- **验收写入位置**：协调者在 execute 卡既有 `验收` 字段与 verify 卡既有 `通过标准` 字段写明验证主命令（必须是当前证据门禁识别的既有入口，如 `pnpm check:verify-<app>`、`pytest`、`go test`）、要驱动的功能 ID 与期望证据文件；生成的技能位于 `.dsh/skills/verify-<app>`，验收者加载目标仓库的该技能并按同一验收复跑。

## 5. 交付前自己端到端跑一次

移交前严格按生成技能的指令完整执行一次（**Prove It Works**）：Launch → Doctor → 驱动功能地图中**一个**功能（地图供后续覆盖其余）→ 抓证据到指定目录 → Cleanup → 确认清理后证据文件仍存在且可读。每轮失败迭代后也跑 Cleanup，避免残留进程占端口。没实跑过的生成技能只是草稿不是交付物；若借用了替身环境（如本地栈代替远端），列出替身额外做的准备步骤并标为未在真实目标验证。交付后随仓库演进同步更新 `features/` 地图保持其诚实。
