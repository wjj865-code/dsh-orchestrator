# 工具与能力面

本插件服务端注册 `orch_mode` 与两个助理工具；其余工具全部来自 DSH 官方插件或预设自带。日常使用看 [README](../README.md)，机制看 [ARCHITECTURE](ARCHITECTURE.md)，官方机制与 Hook 契约看 [DSH-BUILTINS](DSH-BUILTINS.md)。

## `orch_mode`

查询、开启、切换与结束编排，登记写域，并在结单前校验新鲜证据。**写动作（`start` / `phase` / `scope` / `complete` / `cancel`）仅 `orch-coordinator` 可执行**；四个受管子代理只能 `status`，返回自己的有效写域、`writablePaths`、`readOnly` 与近期违规摘要；其它预设调用的写动作与 `status` 都返回拒绝提示且不改状态。

| `action` | 参数 | 行为 |
|---|---|---|
| `status` | — | 协调者返回 `active` / `phase` / 写域 / 证据（含 `stale`）/ `violations` 数量与 `lastWriteAt`；受管子代理返回自己的 `writeScopes` / `writablePaths` / `readOnly` / 最近 5 条违规 |
| `start` | — | `active=true`、`phase=plan`、清空证据、`lastWriteAt` 与旧写域；保留历史违规 |
| `phase` | `phase`: `plan` / `execute` / `verify` / `deliver` | 编排开启时切换阶段；未开启时返回提示 |
| `scope` | `writeScopes[]` | 仅编排开启时可用；整表覆盖登记写域。每项 `{ agentPreset?, agentId?, paths[] }`，至少一个匹配键；`paths` 为空数组表示只读，非空项相对目标检出根或为绝对路径 |
| `complete` | — | 要求最后一次写入或违规后有新鲜验证证据；通过后 `active=false`、`phase=deliver`，历史违规保留并提示条数 |
| `cancel` | — | 重置为默认状态（关闭编排、清空写域与证据）；历史违规保留 |

`complete` 的拒绝文案区分两种情况：从未有任何验证证据；最后一次改动或违规之后没有新的验证证据。只写 `.dsh-orch/` 下的报告、状态或证据永远不算受管写入，不会让验证证据失效；其它被 `.gitignore` 忽略的文件同样豁免，见 [LIMITATIONS](LIMITATIONS.md)。任务板任务里的 `writeScopes` 只是规划声明，运行期后检只读这里登记的 `writeScopes`；建图后要把全部任务写域一次传给 `scope`。有效写域是 `active` 时命中预设的默认条目与精确 `agentId` 条目的并集（旧语义）。越界或只读时的改动在工具执行后才判失败，不会回滚。

## 助理工具（`orch-assistant`）

| 工具 | 参数 | 行为 |
|---|---|---|
| `assistant_list_workspaces` | — | 返回已登记工作区的 `{ id, title, path }`，最多 100 条 |
| `assistant_create_coordinator` | `task`；`workspace_id`（新建必填）；`title?`；`reuse_session_id?`；`agent_preset?`（默认 `orch-coordinator`；白名单仍含 `orch-explorer` / `orch-executor`，引导只在纯只读任务传 `orch-explorer`，写任务交协调者授权）；`worktree_branch?`；`base_branch?` | 新建指定 preset 的会话、切到完整权限并投递任务，或向已有会话投递；首条任务尾部追加向助理会话汇报的要求 |

新建成功时返回 `{ sessionId, cwd, permission: 'danger-full-access', title?, worktree?, reused: false }`；发生同工作区写冲突时 `worktree` 为 `{ path, branch, baseBranch?, reused }`（新建时带所选基准分支名，无候选从 HEAD 建时为 `HEAD`；复用进入已有 worktree 时省略 `baseBranch`）。宿主缺 `permissionPresets` 或切换失败时 `permission` 为 `default` 并带 `permissionWarning`，任务照常投递。`reuse_session_id` 路径不改权限，返回 `{ sessionId, reused: true }`。入参用 zod 可辨识联合校验：复用、新建写会话、新建只读会话三种形态互斥，`agent_preset` 只能是白名单值，互斥参数或未知字段直接由 zod 报错并列出允许值。

派发写会话前会检查同工作区活跃写会话（顶层会话自身或任一后代子代理在跑；`orch-explorer` / `orch-planner` / `orch-verifier` / `orch-assistant` 视为只读）。有冲突时：非 git 工作区直接拒绝并提示等活跃会话结束或改派探索者；git 工作区取近 7 日有提交且未检出到 linked worktree 的本地分支作为 worktree 基准——唯一候选自动采用，多个则返回按最新提交排序的候选并要求先用 `ask_user_question` 问用户，再用 `base_branch` 重试（此时不创建会话），显式 `base_branch` 不在候选内同样拒绝；无候选分支时从当前 HEAD 建。冲突时服务端在新建会话后调用宿主官方 `worktrees.create(agent, { name: worktree_branch, from: base_branch })` 创建 worktree 并切换该会话工作目录；若 `worktree_branch` 同名的 worktree 已存在则直接 `enter` 复用（`reused: true`）。`worktree_branch` 由模型按任务语义提供，格式 `<type>/<slug>`（type 白名单 feat/fix/docs/refactor/chore/test/perf/build/ci/style/revert，slug 小写 ASCII 连字符，如 `fix/login-retry`；同时是分支名与目录名）；省略时由宿主 worktree 服务生成。服务端不向任务插入隔离提示。

`workspace_id` 必须是 `assistant_list_workspaces` 返回的列表里的原样 id；非法时返回可选路径，不创建会话。工作区选择、复用/新建、preset 分级与是否追问都由模型决定，工具不做启发式匹配。助理预设的 `preset-tools` deny 名单原样保留：写工具、Shell、终端类（`terminal_*` / `user_terminal_*` / `exec_command` / `write_stdin` / `cua_run_code`）、`wait_agent`、`orch_mode` 与 `team_task_*`；只保留会话入口与 `ask_user_question`。协调者的 `&readOnlyDeny` 名单也原样保留（写与 Shell、终端类、`wait_agent`、`working_directory`、`plugin_manager`）。四个受管子代理共用窄名单 `&managedRootDeny`，只遮根作用域里的 `exec_command` / `write_stdin` / `terminal_*` / `user_terminal_*` / `cua_run_code` / `wait_agent` / `working_directory` / `plugin_manager`，不遮 `read` / `write` / `edit` / `apply_patch` / `bash` / `pwsh`；`run_code` 是平台保留传输，不能 deny。工具数量与名单由 `test/platform/cordis-patch-yaml.test.ts` 锁定，真机由 `pnpm run probe` 复核。

协调者、探索者与执行者因此都挂载官方 `dsh-tool-session-control`，用 `session_send_message` 向发起任务的助理会话回报结论、改动、验证结果与风险；先结论后证据，不复述过程。

## 各角色工具面

| 工具 | 协调者 | 探索者 | 计划者 | 执行者 | 验收者 | 来源 |
|---|:-:|:-:|:-:|:-:|:-:|---|
| `orch_mode` | ✓ | ✓ | ✓ | ✓ | ✓ | 本插件（五个编排角色都能看到；仅协调者可写，四个受管子代理仅 `status`） |
| `subagent` / 子代理控制 | ✓ | — | — | — | — | `dsh-tool-subagent` / `dsh-tool-subagent-control`（协调者遮掉 `wait_agent`，派发后结束回合） |
| `team_task_*` | ✓ | — | — | — | — | `dsh-agent-team`（`defaultEnabled`） |
| `session_send_message` | ✓ | ✓ | — | ✓ | — | `dsh-tool-session-control`（向助理会话回报） |
| `ask_user_question` | ✓ | — | — | — | — | `dsh-tool-ask-user` |
| `schedule_*` | ✓ | — | — | — | — | `dsh-tool-schedule` |
| `present` | ✓ | — | — | ✓ | — | `dsh-tool-present` |
| `read` / `write` / `edit` / `apply_patch` | — | ✓ | ✓ | ✓ | ✓ | `dsh-tool-fs`（四个受管子代理工具面齐全，写边界靠执行后后检） |
| `glob` / `grep` | — | ✓ | ✓ | ✓ | ✓ | `dsh-tool-fs-search` |
| `bash` / `pwsh` | — | ✓ | ✓ | ✓ | ✓ | `dsh-tool-bash` / `dsh-tool-pwsh`（按平台二选一；后台与超时转后台关闭） |
| 终端类、`cua_run_code`、`exec_command`、`write_stdin`、`wait_agent`、`working_directory`、`plugin_manager` | — | — | — | — | — | 根作用域外部工具；协调者与四个受管子代理用 `preset-tools` deny 遮掉 |
| `enter_worktree` / `exit_worktree`（0.2.x：`create_worktree`） | — | — | — | ✓ | — | `dsh-experimental-tool-worktree` |
| `web_fetch` / `web_search` | — | ✓ | ✓ | ✓ | — | `dsh-tool-web` |
| `skill` | ✓ | — | ✓ | ✓ | — | `dsh-tool-skill` |
| `todo` | — | — | — | ✓ | — | `dsh-tool-todo`（四个受管子代理都不挂 `tool-jobs`，无 `job_*` 与后台 Shell） |

协调者没有 `read` / `glob` / `grep`：要读代码就派 `orch-explorer`，追问优先用 `send_message` 续派同一探索者；需要先计划时派 `orch-planner`。探索者、计划者、验收者与执行者看到同一套文件/Shell 工具，但默认只读（无有效写域），只有 `orch_mode scope` 授权后才可写；越界调用已执行但会被后检判失败且不回滚，所以不要用“工具里有 write”理解成已授权。验收者默认只读，只做被授权的写入与只读验证命令，不主动修改源码；执行者独挂 worktree 工具。`working_directory` 对协调者与四个受管子代理都遮掉，避免会话 cwd 漂移。名称级边界只声明在预设的 deny 名单里，写域、主分支保护与证据在 `tools/execute` 后检（`src/guards.ts`），不前置拦截命令内容。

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
