---
name: orch-model-routing
description: 未配置静态预设路由时的按需自适应选型：协调者按任务难度用 list_subagent_models 为新建的受管子代理选择 provider/model/reasoning_effort；静态路由优先、续派沿用既有会话模型、查不到或不确定就继承默认。
whenToUse: 运行时「预设模型路由」里某受管角色未配置完整静态路由，且需要在新建 subagent 前按任务难度自评选型时加载；角色已配置静态路由、或只是续派/继承默认时不需要。
---

# orch-model-routing：静态路由优先，仅在缺省时按难度自选

- **静态路由优先**：`presetModels` 已为某角色配置完整静态路由时该角色优先，必须按运行时「预设模型路由」给出的 `provider`/`model`（该行列出了 `reasoning_effort` 的同时传）派发，不参与自动选型；`orch-assistant` 与 `orch-coordinator` 始终跟随部署默认。
- **适用对象**：仅为未配置静态路由的受管角色/子任务，在每次新建 `subagent` 前由协调者（自身保持默认模型）自评难度并选型；`send_message` 续派沿用既有会话模型，不重新选型。
- **三档映射与缺档**：简单任务→便宜模型 + 低思考强度；中等任务→均衡模型 + 中思考强度；复杂任务→强模型 + 高思考强度。只用 `list_subagent_models` 实时返回的 provider、model 与 effort 标识，不硬编码模型名或思考强度值，不臆造价格、能力或额度；目录信息不足以判断成本/能力或档位时按不确定处理，继承默认。目标思考强度不在该模型的返回枚举中时，选其最接近的相邻档（可参考返回的 `default` 标注）；无合适档或不确定时省略 `reasoning_effort`，仅传已选定的 `provider`/`model` 继承该模型默认思考强度；连整条路由也不确定时省略三个参数继承默认。
- **候选范围**：候选集是 `list_subagent_models` 实时返回的所有已授权 provider，不限定某一家（当前实机示例含 `deepseek-account` 与 `magpie`，以实时返回为准，不要预设只选 `deepseek-account`）；`magpie` 的 routing group（如 `magpie/auto/...`）同样可选。
- **发现顺序与传参格式**：先 `list_subagent_models` 不带参数查看已授权 provider；再仅传 `provider` 查询该提供商的模型列表；最后传 `provider` + 实际 `model` 查询该模型的可用思考强度。模型列表用 `<provider>/<modelId>` 展示，如当前实机示例 `magpie` 返回 `magpie/auto/minimax-m4`、`magpie/auto/deepseek-v4.1-flash`、`magpie/auto/gemini-4-neon`，`deepseek-account` 返回 `deepseek-account/deepseek-flash`（仅为当前实时示例，不硬编码，以实时返回为准）。展示串不是 `subagent.model` 入参：传给 `subagent` 时 `provider` 填裸 provider 名（如 `magpie`），`model` 只填去掉 `<provider>/` 前缀后的 `modelId`（如 `magpie/auto/minimax-m4` → `provider: "magpie"`、`model: "auto/minimax-m4"`；`deepseek-account/deepseek-flash` → `provider: "deepseek-account"`、`model: "deepseek-flash"`）；若把展示串整段塞进 `model`，宿主会拼成 `magpie/magpie/auto/minimax-m4` 这类双前缀并被 `MODEL_ROUTE_NOT_ALLOWED` 拒绝。查询 effort 时同样用 `provider` + 裸 `modelId`；`reasoning_effort` 只取该次查询实际返回的枚举（当前实机示例：`auto/minimax-m4` 为 `low/medium/high/xhigh/max`，`auto/deepseek-v4.1-flash` 为 `low/high/max`，`auto/gemini-4-neon` 为 `low/medium/high/xhigh`，`deepseek-flash` 为 `off/low/high(default)/max`；仅为当前示例，不硬编码）。只从当前返回且适合该档位的候选中选；`provider` 与 `model` 必须成对，`reasoning_effort` 可选且依赖前两者。查不到、没有合适候选或不确定时，省略 `provider`、`model`、`reasoning_effort`，继承默认。
- **拒绝与回退**：动态自选路由被宿主拒绝（如 `MODEL_ROUTE_NOT_ALLOWED`、未授权或不可用）时，按错误信息从 `list_subagent_models` 当前允许的候选里改选可用路由，或省略三个参数回退继承默认后再试，不卡死、不反复盲试同一被拒路由。若仍失败或子代理未按所选模型启动，必须如实报告限制与实际选择，不得谎称已按指定模型成功。静态已配置角色仍须使用给定值；其被拒时如实报告，不擅自改选。
- **高风险独立验收异源（仅提示层，无运行时强制）**：高风险改动的独立验收且验收者未配置静态路由时，若 `list_subagent_models` 提供候选路由，优先选与执行者不同的 provider/model；无可用候选、候选被宿主拒绝或只有单一 provider/model 可选时，省略三个参数继承默认，并一句话说明实际继承原因。
- **理由记录**：每次难度选型用一句话简短记录档位、选择与原因（如「中等任务：均衡模型，列表直选」或「列表无合适候选，继承默认」），可写在任务单、回报或交付汇报；不另建配置文件，也不记录或学习模型速度、质量、稳定性、成本表现。
