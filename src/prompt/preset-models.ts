// 预设模型路由：按预设解析显式 provider/model/reasoningEffort；不完整或继承一律返回 undefined。
// assistant/coordinator 在宿主 0.4.0-rc.2 不能按会话指定模型，永不产生路由；协调者对其余受管预设只做动态提示，哨兵由本插件直启透传 agentOptions。
import { COORDINATOR_PRESET, EXECUTOR_PRESET, MANAGED_PRESETS, SENTINEL_PRESET, VERIFIER_PRESET } from '../guard/guards.ts'
import { unwrapVolatileConfig } from '../host/volatile-config.ts'

const PRESET_MODEL_IDS = [
  'orch-assistant', COORDINATOR_PRESET, 'orch-explorer', 'orch-planner', EXECUTOR_PRESET, VERIFIER_PRESET, SENTINEL_PRESET,
] as const
export type PresetModelId = typeof PRESET_MODEL_IDS[number]
export interface PresetModelConfig { provider?: string; model?: string; reasoningEffort?: string }
export type PresetModelsConfig = Partial<Record<PresetModelId, PresetModelConfig>> & Record<string, PresetModelConfig | undefined>
/** 与宿主 `agentOptions` 同形（camelCase），哨兵直启时原样透传。 */
export interface PresetModelRoute { provider: string; model: string; reasoningEffort?: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const trimmed = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

const FIELDS = ['provider', 'model', 'reasoningEffort'] as const

const normalizeEntry = (entry: Record<string, unknown>): PresetModelConfig | undefined => {
  // 任一字段给了非字符串（非空值）视为坏条目，整体按继承忽略。
  if (FIELDS.some(field => entry[field] !== undefined && entry[field] !== null && typeof entry[field] !== 'string')) return undefined
  const provider = trimmed(entry.provider), model = trimmed(entry.model), reasoningEffort = trimmed(entry.reasoningEffort)
  if (provider === undefined && model === undefined && reasoningEffort === undefined) return undefined
  return {
    ...provider === undefined ? {} : { provider },
    ...model === undefined ? {} : { model },
    ...reasoningEffort === undefined ? {} : { reasoningEffort },
  }
}

/** 宽松归一化：只接受七个已知预设的字符串字段并 trim；坏条目按继承丢弃，绝不抛错拖累其它根配置。 */
export const normalizePresetModels = (raw: unknown): PresetModelsConfig => {
  if (!isRecord(raw)) return {}
  const models: PresetModelsConfig = {}
  for (const id of PRESET_MODEL_IDS) {
    const entry = raw[id]
    if (!isRecord(entry)) continue
    const normalized = normalizeEntry(entry)
    if (normalized !== undefined) models[id] = normalized
  }
  return models
}

/** 从根入口原始配置或运行时快照读取 presetModels（两者都可能带 volatile 引用）。 */
export const presetModelsFromRawConfig = (rawConfig: unknown): PresetModelsConfig => {
  const config = unwrapVolatileConfig(rawConfig)
  return normalizePresetModels(isRecord(config) ? config.presetModels : undefined)
}

const ROUTABLE_PRESETS: ReadonlySet<string> = new Set([...MANAGED_PRESETS, SENTINEL_PRESET])

/** 仅受管子代理预设与哨兵可解析出显式路由；assistant/coordinator 永远继承默认。 */
export const resolvePresetRoute = (models: PresetModelsConfig | undefined, preset: string): PresetModelRoute | undefined => {
  if (models === undefined || !ROUTABLE_PRESETS.has(preset)) return undefined
  const entry = models[preset]
  const provider = trimmed(entry?.provider), model = trimmed(entry?.model)
  if (provider === undefined || model === undefined) return undefined
  const reasoningEffort = trimmed(entry?.reasoningEffort)
  return reasoningEffort === undefined ? { provider, model } : { provider, model, reasoningEffort }
}

const quote = (value: string): string => JSON.stringify(value)

/** 协调者每步重算的简短路由指引：仅列已配置且 provider/model 成对的 explorer/planner/executor/verifier；无配置返回空串。 */
export const renderPresetModelGuide = (models: PresetModelsConfig | undefined): string => {
  const lines: string[] = []
  for (const preset of MANAGED_PRESETS) {
    const route = resolvePresetRoute(models, preset)
    if (route === undefined) continue
    const effort = route.reasoningEffort === undefined ? '' : `, reasoning_effort=${quote(route.reasoningEffort)}`
    lines.push(`- ${preset}: provider=${quote(route.provider)}, model=${quote(route.model)}${effort}`)
  }
  if (lines.length === 0) return ''
  return [
    '## 预设模型路由',
    '调用 subagent 派发下列预设时，必须按对应值传 provider、model；该行列出了 reasoning_effort 的同时传该参数（工具参数为 snake_case，未列出的省略 reasoning_effort）：',
    ...lines,
    '- 未列出的预设没有静态路由：调用 subagent 时省略 provider、model、reasoning_effort 继承默认，或按需加载 orch-model-routing 自评难度，经 list_subagent_models 自选可用路由（provider 与 model 成对，reasoning_effort 可选）；查不到、没有合适候选或不确定时就继承默认。',
    '- 宿主可能因授权或模型可用性拒绝所选路由；若 subagent 报错或未按指定模型启动，必须如实报告，不得声称成功。',
  ].join('\n')
}
