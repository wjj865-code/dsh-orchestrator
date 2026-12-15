# 工具与能力面

本插件服务端注册 `orch_mode`、`workspace_active_branches` 与两个助理工具；其余工具全部来自 DSH 官方插件或预设自带。日常使用看 [README](../README.md)，机制看 [ARCHITECTURE](ARCHITECTURE.md)，官方机制与 Hook 契约看 [DSH-BUILTINS](DSH-BUILTINS.md)。

## `orch_mode`

查询、开启、切换与结束编排，登记写域，并在结单前校验新鲜证据。

| `action` | 参数 | 行为 |
|---|---|---|
| `status` | — | 返回 `active` / `phase` / 写域 / 证据（含 `stale`）/ `lastWriteAt` 的 JSON |
| `start` | — | `active=true`、`phase=plan`、清空证据、`lastWriteAt` 与旧写域 |
| `phase` | `phase`: `plan` / `execute` / `verify` / `deliver` | 编排开启时切换阶段；未开启时返回提示 |
| `scope` | `writeScopes[]` | 仅编排开启时可用；整表覆盖登记写域。每项 `{ agentPreset?, agentId?, paths[] }`，至少一个匹配键，`paths` 相对仓库根 |
| `complete` | — | 要求最后一次源码写入后有新鲜验证证据；通过后 `active=false`、`phase=deliver` |
| `cancel` | — | 重置为默认状态（关闭编排、清空写域与证据） |

`complete` 的拒绝文案区分两种情况：从未有任何验证证据；最后一次文件写入之后没有新的验证证据。只写 `.dsh-orch/` 下的报告、状态或证据不算源码写入，不会让验证证据失效。`status` 不再返回 `requireWorktreeOnParallel`（旧状态里的该字段仅为废弃持久化兼容位，不再更新或驱动保护）。任务板任务里的 `writeScopes` 只是规划声明，运行期硬拦只读这里登记的 `writeScopes`；建图后要把全部任务写域一次传给 `scope`。

## `workspace_active_branches`

根作用域只读工具：回答「这个工作区近 N 日哪些本地分支活跃」。六个预设（助理 / 协调者 / 探索者 / 计划者 / 执行者 / 验收者）都可见，不在任何 `preset-tools` deny 名单；不写任何状态，不依赖当前编排或助理会话。

- **入参**（strict object，无必填）：`workspace_id?` 为宿主 `workspaceRegistry` 的 id；`workspace_path?` 为绝对路径，或相对当前会话有效 cwd（`workingDirectory` 投影优先于 `header.cwd`）；两者都不传用当前会话有效 cwd；两者都传时必须指向同一规范化绝对路径，否则报错。`days?` 为整数 1–365，默认 7；窗口为 `lastCommit >= now - days*86400000`（含边界）。
- **输出**（成功为 JSON 字符串）：`{ workspace: 规范化绝对路径, branches: [{ name, lastCommitAt, worktreePath? }], truncated?: true }`。只列本地 `refs/heads`；`lastCommitAt` 为 ISO8601 UTC（提交者时间）；按 `lastCommitAt` 降序，并列按 `name` 升序；`git worktree list --porcelain` 第一块为主检出，主检出上的分支不带 `worktreePath`，被 linked worktree 检出的分支带该路径且**不排除**；最多 50 条，超过时取最新 50 并带 `truncated: true`，≤50 不出现该字段；0 分支 / 空仓库 / 窗口内无匹配返回 `branches: []`。
- **错误**：非 git、路径不存在 / 不是目录、未知 `workspace_id`、registry 缺失或不支持查询、`workspace_id` 与 `workspace_path` 不一致、git 可执行文件缺失 / 超时 / 非零退出等全部返回可读中文错误文本，不抛堆栈。git 调用沿用 `execFile('git', ['-C', repo, ...])`，timeout 5000ms、`windowsHide`、`maxBuffer` 1MB。
- **实现与依据**：`src/worktree.ts` 的 `createActiveBranchesTool`（`now` / `runGit` 可注入供测试）；分支取自 `for-each-ref --sort=-committerdate --format=%(refname:lstrip=2)%09%(committerdate:unix) refs/heads`。助理/协调者用它选 worktree 的 base 并写进任务消息；只读任务也可用它确认要读的分支。`workspaceRegistry` 不加入 `inject`，经 `ctx.get` 可选读取。

## 助理工具（`orch-assistant`）

| 工具 | 参数 | 行为 |
|---|---|---|
| `assistant_list_workspaces` | — | 返回已登记工作区的 `{ id, title, path }`，最多 100 条 |
| `assistant_create_coordinator` | `task`；`workspace_id`（新建必填）；`title?`；`reuse_session_id?`；`agent_preset?`（默认 `orch-coordinator`，可选 `orch-explorer` / `orch-executor`）；`isolation?`（仅新建 `orch-executor`：`{ name, from? }`） | 新建指定 preset 的会话、切到完整权限并投递任务，或向已有会话投递；任务正文后追加确定性的隔离要求（视角色/`isolation`），最后固定附向助理会话汇报的要求 |

新建成功时返回 `{ sessionId, cwd, permission: 'danger-full-access', title?, reused: false }`，不再有 `worktree` 字段。宿主缺 `permissionPresets` 或切换失败时 `permission` 为 `default` 并带 `permissionWarning`，任务照常投递。`reuse_session_id` 路径不改权限，返回 `{ sessionId, reused: true }`。入参用 zod 可辨识联合校验：复用、新建写会话、新建只读会话三种形态互斥，`agent_preset` 只能是白名单值，互斥参数、未知字段（含旧 `worktree_branch` / `base_branch`）直接由 zod 报错并列出允许值。

`isolation` 是 transport-only 入参，仅新建 `orch-executor` 可用：服务端不查 git、不预建 worktree、不挑 base、不校验分支存在性，只把模型选定的 `name` / `from` 写进任务消息的隔离指令。有 `from` 时要求执行者在自己的会话调用官方 `enter_worktree({ name, from })` 新建独立 worktree；省略 `from` 时只传 `name`，表示复用已有同名 worktree。未传 `isolation` 的 `orch-executor` 仍收到兜底隔离要求（先查 `workspace_active_branches`，base 以任务正文或用户确认为准，不猜）；新建 `orch-coordinator` 追加协调者隔离要求（协调者自己不进入 worktree，每个写子任务写清 `enter_worktree` 的 name/from 与复用规则）；`orch-explorer` 不追加；`reuse_session_id`、coordinator、explorer 传 `isolation` 均报参数错误。任务正文保持原样开头，隔离块居中，汇报要求在最后。并行写任务 name 唯一、同一 worktree 不得并发写、复用先等前一任务结束再续派、失败由模型换唯一 name 或处理且不自动清理，全靠任务消息、persona 与 `orch-execute` 技能约定；插件不加锁。

`workspace_id` 必须是 `assistant_list_workspaces` 返回的列表里的原样 id；非法时返回可选路径，不创建会话；`workspace_active_branches` 不在任何 deny 名单，六个预设都可见。工作区选择、复用/新建、preset 分级与是否追问都由模型决定，工具不做启发式匹配。助理预设用 `preset-tools` 遮掉写工具、Shell、终端类工具（`terminal_*` / `user_terminal_*` / `exec_command` / `write_stdin` / `cua_run_code`）、`orch_mode` 与 `team_task_*`；助理实际可见的是本插件注册的两个助理工具、预设挂载的 `ask_user_question` 等工具，以及未被 deny 的根全局工具（如 `memory_*`）。协调者、探索者、计划者、验收者共用一份 deny 名单（协调者行定义 YAML 锚点，探索者/计划者引用，验收者去掉自己挂载的 `bash` / `pwsh`），遮掉写与 Shell、终端类、`wait_agent`、`working_directory`、`plugin_manager`；`run_code` 是平台保留传输，不能 deny。

协调者、探索者与执行者因此都挂载官方 `dsh-tool-session-control`，用 `session_send_message` 向发起任务的助理会话回报结论、改动、验证结果与风险；先结论后证据，不复述过程。

## 各角色工具面

| 工具 | 协调者 | 探索者 | 计划者 | 执行者 | 验收者 | 来源 |
|---|:-:|:-:|:-:|:-:|:-:|---|
| `orch_mode` | ✓ | ✓ | ✓ | ✓ | ✓ | 本插件（五个编排角色都能看到全局工具；助理不用它） |
| `workspace_active_branches` | ✓ | ✓ | ✓ | ✓ | ✓ | 本插件（根作用域只读工具；六个预设含助理都可见，不在任何 deny 名单） |
| `subagent` / 子代理控制 | ✓ | — | — | — | — | `dsh-tool-subagent` / `dsh-tool-subagent-control`（协调者遮掉 `wait_agent`，派发后结束回合） |
| `team_task_*` | ✓ | ✓ | ✓ | ✓ | ✓ | `dsh-agent-team` + `dsh-tool-agent-team`：Team 模式开启时按 Agent 下发，根与全部后代子代理可见（`defaultEnabled`）；助理行单独 deny |
| `session_send_message` | ✓ | ✓ | — | ✓ | — | `dsh-tool-session-control`（向助理会话回报） |
| `ask_user_question` | ✓ | — | — | — | — | `dsh-tool-ask-user` |
| `schedule_*` | ✓ | — | — | — | — | `dsh-tool-schedule` |
| `present` | ✓ | — | — | ✓ | — | `dsh-tool-present` |
| `read` | — | ✓ | ✓ | ✓ | ✓ | `dsh-tool-fs` |
| `write` / `edit` / `apply_patch` | — | — | — | ✓ | — | `dsh-tool-fs` |
| `glob` / `grep` | — | ✓ | ✓ | ✓ | ✓ | `dsh-tool-fs-search` |
| `bash` / `pwsh` | — | — | — | ✓ | ✓ | `dsh-tool-bash` / `dsh-tool-pwsh` |
| 终端类、`plugin_manager` | — | — | — | — | — | 是否注册由宿主版本与组合决定：当前 Desktop DSH 0.3.0-rc.2 的 Web 组合在根禁用 `tool-plugin-manager`，终端工具只由默认未加载的可选 bundle `dsh-experimental-terminal-bundle` 声明，五个编排角色均不可见；四个只读角色另用 `preset-tools` deny 遮掉这些名字，执行者不挂 `preset-tools`，仅在宿主根作用域实际注册这些工具时才继承 |
| `enter_worktree` / `exit_worktree`（0.2.x：`create_worktree`） | — | — | — | ✓ | — | `dsh-experimental-tool-worktree` |
| `web_fetch` / `web_search` | — | ✓ | ✓ | ✓ | — | `dsh-tool-web` |
| `skill` | ✓ | — | ✓ | ✓ | — | `dsh-tool-skill` |
| `todo` / `jobs` | — | — | — | ✓ / ✓ | — / ✓ | `dsh-tool-todo` / `dsh-tool-jobs` |

协调者没有 `read` / `glob` / `grep`：要读代码就派 `orch-explorer`，追问优先用 `send_message` 续派同一探索者；需要先计划时派 `orch-planner`，它同样是零写零 Shell。验收者只读文件并跑验证命令，不写源码。`working_directory` 被 `preset-tools` 遮掉，避免协调者会话 cwd 漂移。名称级边界只声明在预设的 deny 名单里，运行期 `tools.guard` 只做执行者的分支/写域与验收者的命令内容检查；执行者主分支保护始终生效（仅 `protectDefaultBranch: false` 关闭），写域只在编排开启时校验。

## 官方 Team 板工具

协调者用官方 Team 工具维护任务图，插件不包装、不存储：

| 工具 | 用途 |
|---|---|
| `team_task_create` | 建任务：`subject` / `description` / `blockedBy` / `writeScopes` 等 |
| `team_task_update` | 改状态、认领、完成；带 `expectedRevision` 时做 CAS |
| `team_task_list` / `team_task_get` | 读任务板与单任务 |

任务板是任务图的唯一真源；插件只从 `.dsh-orch/state.json` 读阶段、写域与证据。

## 技能

| 预设 | 技能目录 | 技能 |
|---|---|---|
| 协调者 | `skills/coordinator`、`skills/planner` | `grill-me`、`orch-plan`（按需计划与计划预算）、`orch-execute`（回报格式）、`orch-verify`（按需复核）、`plan-protocol` |
| 计划者 | `skills/planner` | `plan-protocol`（机制分析、不变量、计划草稿） |
| 执行者 | `skills/worker` | `karpathy-guidelines`、`refactor` |

技能由官方 `skill-filesystem` 发现、`skill` 工具按需加载；正文不进系统提示，只有名称与描述出现在技能目录。用户本地技能（`~/.agents/skills`、项目 `.agents/skills` 等）仍按宿主规则合并。

## 旧工具

`task_create` / `task_query` / `task_message` / `task_report` / `plan_save` / `artifact_save` / `memory_note` / `read_workspace` / `capability_pack` 等旧工具**已删除**。任务图改用 `team_task_*`，派发改用 `subagent`，执行者回报用子代理自身结果；迁移说明见 [README「从 0.55.x 升级」](../README.md#从-055x-升级)。
