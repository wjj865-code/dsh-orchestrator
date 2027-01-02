---
name: create-verification-skill
description: "Generate a project-local verification skill that drives your app the way a user does — any language, framework, or platform. Use for /create-verification-skill, \"make a control skill for this repo\", or when a project has no scripted way to prove UI/CLI/service behavior."
license: MIT
---

> DSH 自包含使用说明（代替外部 adapter 文档，插件运行时不需要安装 pstack）：
> - 本包 `skills/` 内的所有技能都已去掉 `disable-model-invocation`，直接用原生 `skill` 工具按 `name` 加载即可；不要按外部文件路径寻找它们。
> - 文中 Cursor 名称按 DSH 对应关系执行：`Task` → 宿主 `subagent`（本插件按角色传 `agent_preset`）；`AskQuestion` → `ask_user_question`；`Grep`/`Glob` → `grep`/`glob`；`/loop` → `create_goal` 自动续跑（或后台脚本/结束回合接力）；`/deslop` → 环境内的 `deslop` 技能（无则手工清理 diff 中的冗余/样板代码）；`create-skill` → 直接编写并校验 `SKILL.md`。模型 slug 忽略，按本插件模型路由（`presetModels` / `orch-model-routing`）选择模型与 `reasoning_effort`。
> - 控制面（control skill）：用目标表面上的可编程驱动手段（优先项目自带驱动脚本/CLI/HTTP/测试驱动；若当前环境确有 `control-ui`/`control-cli` 技能也可用）。`.cursor/skills/` 路径一律对应 `.dsh/skills/`。
> - 若原文点名未随包的技能或 playbook（如 `arena`、`interrogate`、`figure-it-out`、`Hillclimb`、`poteto-agent`）：环境里有就加载；没有则按 poteto DSH 规则写明 `Skipped in DeepSeek Harness: <step>. <reason>.` 并继续；`arena` 缺位时可改用 `principle-exhaust-the-design-space` + `prototype` 工作流并行产出对比变体替代），跳过不算通过。

# Create a verification skill

Every serious project needs a scripted way to drive the real app and prove behavior: launch it, exercise a feature the way a user would, and capture evidence. This skill generates that as a project-local skill (`.dsh/skills/verify-<app>/`) tailored to the repo. You write the generator's output for the next agent, not for a human: it will be read cold, mid-task, by an agent that has never seen the app.

## 1. Interview the repo, not the user

Answer these from the codebase and only ask the user what you cannot observe:

- **Surface:** what does a user actually touch? A web UI, a CLI/TUI, a desktop app, an API, a mobile app, a library? A repo can have several; pick the primary one and note the rest.
- **Run:** how does the app start locally? Prefer the repo's own documented dev command (package scripts, Makefile, README quickstart). Note ports, env vars, seed data, auth.
- **Drive:** how can an agent interact with it programmatically? Existing harnesses first — Playwright/Cypress specs, expect scripts, PTY helpers, curl-able endpoints, a debug port. Only then pick a generic recipe: browser/CDP for web and Electron, a tmux/PTY harness for CLI/TUI, plain HTTP for services.
- **Observe:** what evidence can be captured? Screenshots, terminal transcripts, response bodies, logs, exit codes, DB state.
- **Isolate:** can two instances run side by side (ports, data dirs, profiles)? If not, say so in the generated skill: refusing to double-drive a shared instance beats corrupting the user's session.

If the checkout doesn't build or start as-is, fix that first (or report it precisely) before generating; a skill written against a broken base teaches wrong steps. When an irrelevant missing asset blocks startup (a static dir the API never serves, a sample config), the generated skill may create it, clearly marked as verification scaffolding, and remove it in cleanup.

## 2. Generate the skill

Write `.dsh/skills/verify-<app>/SKILL.md` with YAML frontmatter (`name: verify-<app>` and a `description` that names the app, the surface, and when to reach for it — without frontmatter the skill never registers) and these sections, each grounded in what the interview actually found (no placeholders left):

- **Launch:** the exact command that starts the app for verification, and how to tell it's ready (a log line, a prompt). Launch must reach a usable state from an empty data dir, including any migrations and seed data. Ready means usable, not just that a process answers. A database health check can pass while its init scripts are still running. Include teardown. For a short-lived CLI or TUI there is no server to keep alive: launch means build the binary (or install deps) once, then start each drive in its own isolated PTY or tmux session.
- **Doctor:** one read-only check that answers "is this instance worth driving?" — process up, right version/build, port owned by us, auth valid. An agent runs this first whenever anything looks off.
- **Drive:** the harness recipe with real selectors/commands from this repo, not examples. Prefer stable handles (ARIA labels, data attributes, prompt strings, route paths) over coordinates and tab order.
- **Evidence:** what to capture for a proof and where it goes. State the proof standards: exercise the real user path, not internal setters or test-only endpoints; capture the action and the resulting state, not just the final screen; verify side effects (files written, rows inserted, messages sent) alongside what's visible; mocks only where a production boundary already isolates the external system. When the safe path is a dry-run or test mode, verify what it actually skips by observing (files, network, git refs) rather than trusting its name: some dry-runs still touch the network or open a browser.
- **Cleanup:** how to tear down instances the run created. Never kill by process name; kill what you started. Cleanup removes instances and scratch state, never the evidence: proof artifacts survive the teardown, in a location the skill names.
- **Helpers:** any script the skill ships is executable and its invocation is shown in the skill body. A helper the reader has to reverse-engineer is not a helper.

## 3. Seed the feature map

Create `.dsh/skills/verify-<app>/features/README.md` plus one file per user-facing feature you can identify (aim for the top 3-5 to start, from routes, commands, menus, or docs). Follow the shape in [`references/feature-map-example/`](references/feature-map-example/), with a README index and one file per feature. Each file answers, from the user's point of view: what the feature is, how to reach it, how to drive it with the harness, and what observable end state proves it works. The four H2s are `Sub-features`, `How to get to it (user POV)`, `Driving it with <harness>`, and `Gotchas`. If the seed data lacks a precondition that a journey needs, the journey reports a failure and the reason goes in that feature's `Gotchas`. Never weaken the journey to make it pass. The map is the repo's maintained verification source; a proof that drives one convenient entry point is incomplete when the map lists others.

## 4. Prove the generated skill before handing it over

Run its own instructions end to end once: launch, doctor, drive ONE mapped feature (one is enough; the map exists so later runs can cover the rest), capture evidence, clean up. After cleanup, confirm the evidence still exists at the named location — a cleanup that eats the proof fails this step. Fix what fails, and run the generated cleanup after every failed iteration too, so broken attempts don't strand processes and ports. A generated skill that was never executed is a draft, not a deliverable. If you proved it in a stand-in for the real target (a container in place of a fresh VM, a local stack in place of a remote one), list every setup step the stand-in did that the target will not. Those steps stay unverified until a run on the real target covers them.

## 5. Offer the maintenance loop

Point the user at `/maintain-verification-skill` for keeping the map honest as the app changes. Suggest a cadence only if they ask.


## 本插件证据门禁与产物集成补充（dsh-orchestrator 特有）

- **计入状态证据的命令**：插件证据门禁只认前台 Shell 成功执行（退出码 0、未超时/未中止）且命中既有识别入口的命令：`pnpm (run|-r run) test|typecheck|build|lint`、`pnpm check:*`、`npm|yarn (run) test|typecheck|build|lint`、`bun test`、`node --test`、`tsc`、`vitest`、`jest`、`pytest`、`cargo test`、`go test`。生成的技能照常驱动用户旅程取证；若需要同时计入插件的写后证据门禁，在生成技能的 `SKILL.md` 中另写明上述入口里的项目门禁主命令，协调者把它写进 execute 卡 `验收` / verify 卡 `通过标准`（不新增任务卡字段）。
- **产物不自我作废**：证据截图/日志/临时输出放到已被 gitignore 的 `.dsh-orch/reports/verify-<app>/`（或项目已忽略的目录）。验证过程中写出未被忽略的源码外产物会使本次验证不计证据并作废旧证据。验收者加载 `.dsh/skills/verify-<app>` 时只复跑不自行重新生成；生成新技能由执行者承担。
