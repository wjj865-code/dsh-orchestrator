// 预设模型设置纯逻辑：七预设清单、配置回显/校验/保存路径操作，以及宿主模型目录的容错读取与建议。
// 不依赖 React 或宿主运行时；持久化仍交给 ConfigForm.mutate 以 path set/unset 完成。
import type { SettingsPathOp } from '../types.ts'
import { messageOf } from './model.ts'

// 键名与运行端 src/prompt/preset-models.ts 的 PRESET_MODEL_IDS 一致（即宿主 agentPreset 全名），否则保存的配置不会生效。
export const PRESET_MODEL_IDS = ['orch-assistant', 'orch-coordinator', 'orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier', 'orch-sentinel'] as const
export type PresetModelId = (typeof PRESET_MODEL_IDS)[number]
export type EditablePresetId = 'orch-explorer' | 'orch-planner' | 'orch-executor' | 'orch-verifier' | 'orch-sentinel'
export const EDITABLE_PRESET_IDS: readonly EditablePresetId[] = ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier', 'orch-sentinel']
export const UNSUPPORTED_PRESET_TEXT = '跟随默认（宿主暂不支持按预设指定）'

export interface PresetModelMeta {
  readonly id: PresetModelId
  readonly label: string
  readonly hint: string
  readonly supported: boolean
}

export const PRESET_MODELS: readonly PresetModelMeta[] = [
  {
    id: 'orch-assistant', label: '主会话助手', supported: false,
    hint: '顶层主会话由宿主创建；当前宿主不支持在创建会话时按预设指定模型，始终跟随部署默认模型。',
  },
  {
    id: 'orch-coordinator', label: '协调者', supported: false,
    hint: '顶层协调者会话由宿主创建；当前宿主不支持在创建会话时按预设指定模型，始终跟随部署默认模型。',
  },
  {
    id: 'orch-explorer', label: '探索者', supported: true,
    hint: '由协调者通过 subagent 派发：插件只在协调者提示中给出此路由偏好。宿主可能拒绝未授权或不支持的模型，被拒绝时不会自动改选。',
  },
  {
    id: 'orch-planner', label: '规划者', supported: true,
    hint: '由协调者通过 subagent 派发：插件只在协调者提示中给出此路由偏好。宿主可能拒绝未授权或不支持的模型，被拒绝时不会自动改选。',
  },
  {
    id: 'orch-executor', label: '执行者', supported: true,
    hint: '由协调者通过 subagent 派发：插件只在协调者提示中给出此路由偏好。宿主可能拒绝未授权或不支持的模型，被拒绝时不会自动改选。',
  },
  {
    id: 'orch-verifier', label: '验收者', supported: true,
    hint: '由协调者通过 subagent 派发：插件只在协调者提示中给出此路由偏好。宿主可能拒绝未授权或不支持的模型，被拒绝时不会自动改选。',
  },
  {
    id: 'orch-sentinel', label: '哨兵', supported: true,
    hint: '由插件直接启动哨兵时传给宿主。未授权或不支持的模型/思考强度会使本次哨兵启动失败并按哨兵失败策略退避。',
  },
]

export interface PresetModelFields {
  readonly provider: string
  readonly model: string
  readonly reasoningEffort: string
}
export type PresetModelDraft = Record<PresetModelId, PresetModelFields>
export type PresetField = 'provider' | 'model' | 'reasoningEffort'
export type PresetFieldErrors = Readonly<Record<string, string>>
export type PresetParse =
  | { readonly ok: true; readonly fields: PresetModelDraft }
  | { readonly ok: false; readonly errors: PresetFieldErrors }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const trimmed = (value: unknown): string => typeof value === 'string' ? value.trim() : ''

const emptyFields = (): PresetModelFields => ({ provider: '', model: '', reasoningEffort: '' })

const emptyDraft = (): PresetModelDraft => {
  const draft = {} as Record<PresetModelId, PresetModelFields>
  for (const id of PRESET_MODEL_IDS) draft[id] = emptyFields()
  return draft
}

/**
 * 从宿主配置节读取 presetModels：只对五预设回显「provider 与 model 同时非空」的完整路由并 trim；
 * 不完整路由、只有 effort、非字符串与 assistant/coordinator 一律按跟随默认处理，未知预设忽略。
 */
export const readPresetModels = (value: unknown): PresetModelDraft => {
  const draft = emptyDraft()
  const raw = isRecord(value) && isRecord(value.presetModels) ? value.presetModels : undefined
  if (raw === undefined) return draft
  for (const id of EDITABLE_PRESET_IDS) {
    const entry = isRecord(raw[id]) ? raw[id] : undefined
    if (entry === undefined) continue
    const provider = trimmed(entry.provider)
    const model = trimmed(entry.model)
    if (provider === '' || model === '') continue
    draft[id] = { provider, model, reasoningEffort: trimmed(entry.reasoningEffort) }
  }
  return draft
}

/** 校验五预设草稿：provider/model 必须成对；单独 effort 无意义；不支持预设完全忽略，永不产生写入。 */
export const parsePresetDraft = (draft: PresetModelDraft): PresetParse => {
  const errors: Record<string, string> = {}
  const fields = emptyDraft()
  for (const id of EDITABLE_PRESET_IDS) {
    const provider = trimmed(draft[id].provider)
    const model = trimmed(draft[id].model)
    const reasoningEffort = trimmed(draft[id].reasoningEffort)
    if (provider !== '' && model === '') {
      errors[`${id}:model`] = '已填写提供商，还需填写模型；或清空提供商以跟随默认。'
    } else if (provider === '' && model !== '') {
      errors[`${id}:provider`] = '已填写模型，还需填写提供商；或清空模型以跟随默认。'
    } else if (provider === '' && reasoningEffort !== '') {
      errors[`${id}:reasoningEffort`] = '思考强度需配合提供商与模型使用；清空后跟随模型默认。'
    }
    fields[id] = { provider, model, reasoningEffort: provider === '' || model === '' ? '' : reasoningEffort }
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, fields }
}

/** 字段级错误查询：key 为 `${presetId}:${field}`。 */
export const presetFieldError = (errors: PresetFieldErrors, id: EditablePresetId, field: PresetField): string | undefined =>
  errors[`${id}:${field}`]

/**
 * 计算保存操作：新路由/改动字段发 set（trim 后），清空预设发整条 unset；
 * 任一字段孤立则整份草稿不产生写入；assistant/coordinator 永不写入。
 */
export const savePresetOps = (base: PresetModelDraft, draft: PresetModelDraft): SettingsPathOp[] => {
  const parsed = parsePresetDraft(draft)
  if (!parsed.ok) return []
  const ops: SettingsPathOp[] = []
  for (const id of EDITABLE_PRESET_IDS) {
    const current = base[id]
    const next = parsed.fields[id]
    const presetPath = ['presetModels', id] as const
    if (next.provider === '') {
      if (current.provider !== '' || current.model !== '' || current.reasoningEffort !== '') {
        ops.push({ op: 'unset', path: presetPath })
      }
      continue
    }
    if (next.provider !== current.provider) {
      ops.push({ op: 'set', path: [...presetPath, 'provider'], value: next.provider })
    }
    if (next.model !== current.model) {
      ops.push({ op: 'set', path: [...presetPath, 'model'], value: next.model })
    }
    if (next.reasoningEffort === '') {
      if (current.reasoningEffort !== '') ops.push({ op: 'unset', path: [...presetPath, 'reasoningEffort'] })
    } else if (next.reasoningEffort !== current.reasoningEffort) {
      ops.push({ op: 'set', path: [...presetPath, 'reasoningEffort'], value: next.reasoningEffort })
    }
  }
  return ops
}

interface ModelReasoningEffort { readonly id: string; readonly name?: string }
interface ModelReasoning { readonly efforts: readonly ModelReasoningEffort[]; readonly defaultEffort?: string }
export interface ModelCatalogModel { readonly id: string; readonly name?: string; readonly reasoning?: ModelReasoning }
export interface ModelProviderGroup { readonly id: string; readonly name?: string; readonly models: readonly ModelCatalogModel[] }
export interface ModelCatalogFailure { readonly id: string; readonly name?: string; readonly message?: string }
export type CatalogStatus = 'loading' | 'ready' | 'unavailable' | 'error'
export interface CatalogState {
  readonly status: CatalogStatus
  readonly groups: readonly ModelProviderGroup[]
  readonly failures: readonly ModelCatalogFailure[]
  readonly message?: string
}
export type CatalogField = 'provider' | 'model' | 'reasoningEffort'

const catalogError = (message: string): CatalogState => ({ status: 'error', groups: [], failures: [], message })

const normalizeModel = (value: unknown): ModelCatalogModel | undefined => {
  if (!isRecord(value)) return undefined
  const id = trimmed(value.id)
  if (id === '') return undefined
  const name = trimmed(value.name)
  const reasoningRaw = isRecord(value.reasoning) ? value.reasoning : undefined
  const efforts: ModelReasoningEffort[] = []
  if (reasoningRaw !== undefined && Array.isArray(reasoningRaw.efforts)) {
    for (const raw of reasoningRaw.efforts) {
      if (!isRecord(raw)) continue
      const effortId = trimmed(raw.id)
      const effortName = trimmed(raw.name)
      if (effortId !== '') efforts.push({ id: effortId, ...(effortName === '' ? {} : { name: effortName }) })
    }
  }
  const defaultEffort = reasoningRaw === undefined ? '' : trimmed(reasoningRaw.defaultEffort)
  return {
    id,
    ...(name === '' ? {} : { name }),
    ...(efforts.length === 0
      ? {}
      : { reasoning: { efforts, ...(defaultEffort === '' ? {} : { defaultEffort }) } }),
  }
}

/** 兼容缺字段/畸形条目的目录归一化：只保留带字符串 id 的提供商、模型与失败项。 */
const normalizeCatalog = (value: Record<string, unknown>): Pick<CatalogState, 'groups' | 'failures'> => {
  const groups: ModelProviderGroup[] = []
  if (Array.isArray(value.groups)) {
    for (const raw of value.groups) {
      if (!isRecord(raw)) continue
      const id = trimmed(raw.id)
      if (id === '') continue
      const name = trimmed(raw.name)
      const models: ModelCatalogModel[] = []
      if (Array.isArray(raw.models)) {
        for (const rawModel of raw.models) {
          const model = normalizeModel(rawModel)
          if (model !== undefined) models.push(model)
        }
      }
      groups.push({ id, ...(name === '' ? {} : { name }), models })
    }
  }
  const failures: ModelCatalogFailure[] = []
  if (Array.isArray(value.failures)) {
    for (const raw of value.failures) {
      if (!isRecord(raw)) continue
      const id = trimmed(raw.id)
      if (id === '') continue
      const name = trimmed(raw.name)
      const message = trimmed(raw.message)
      failures.push({ id, ...(name === '' ? {} : { name }), ...(message === '' ? {} : { message }) })
    }
  }
  return { groups, failures }
}

const parseCatalogResponse = (response: unknown): CatalogState => {
  if (!isRecord(response)) return catalogError('宿主返回了无法识别的模型目录。')
  if (response.ok === true) {
    if (!isRecord(response.value)) return catalogError('宿主返回了无法识别的模型目录。')
    return { status: 'ready', ...normalizeCatalog(response.value) }
  }
  if (response.ok === false) {
    const error = isRecord(response.error) ? response.error : undefined
    const message = error === undefined ? '' : trimmed(error.message) || trimmed(error.code)
    return catalogError(message === '' ? '宿主拒绝了模型目录请求。' : message)
  }
  return catalogError('宿主返回了无法识别的模型目录。')
}

/** 经可选 remote.models.catalog() 读取宿主目录；未注入、拒绝、抛错或畸形响应都降级为可手填状态。 */
export const loadModelCatalog = async (remote: unknown): Promise<CatalogState> => {
  let models: Record<string, unknown> | undefined
  let catalog: ((...args: unknown[]) => unknown) | undefined
  try {
    models = isRecord(remote) && isRecord(remote.models) ? remote.models : undefined
    if (models !== undefined && typeof models.catalog === 'function') {
      catalog = models.catalog as (...args: unknown[]) => unknown
    }
  } catch (cause) {
    return catalogError(messageOf(cause))
  }
  if (models === undefined || catalog === undefined) {
    return { status: 'unavailable', groups: [], failures: [], message: '宿主未提供模型目录接口。' }
  }
  try {
    return parseCatalogResponse(await catalog.call(models))
  } catch (cause) {
    return catalogError(messageOf(cause))
  }
}

/** 目录状态提示：可用且无失败项时无提示；部分失败/不可用/失败都说明仍可手动填写。 */
export const catalogNotice = (state: CatalogState): string | undefined => {
  switch (state.status) {
    case 'loading':
      return '正在读取宿主模型目录…'
    case 'unavailable':
      return '未读取到宿主模型目录；仍可手动填写提供商、模型与思考强度。'
    case 'error':
      return `模型目录读取失败${state.message === undefined || state.message === '' ? '' : `（${state.message}）`}；仍可手动填写提供商、模型与思考强度。`
    case 'ready': {
      if (state.failures.length === 0) return undefined
      const names = state.failures.map(failure => failure.name ?? failure.id).join('、')
      return `部分提供商模型目录不可用：${names}；其余目录可选用，也可手动填写提供商、模型与思考强度。`
    }
  }
}

export const catalogNoticeFailed = (state: CatalogState): boolean => state.status === 'error'

const unique = (items: readonly string[]): string[] => [...new Set(items)]

/** 目录显示名：只改展示，不改变原始 id；缺名/旧值/自定义值由调用方回退 raw id。 */
export const providerLabel = (group: ModelProviderGroup): string =>
  group.id === 'deepseek-account' ? 'DeepSeek 账号' : trimmed(group.name) || group.id
export const modelLabel = (model: ModelCatalogModel): string => trimmed(model.name) || model.id
export const effortLabel = (effort: { readonly id: string; readonly name?: string }): string => trimmed(effort.name) || effort.id

/** 当前 provider + model 在目录中的思考强度（按 id 去重，保留宿主顺序）。 */
export const catalogEfforts = (state: CatalogState, provider: string, model: string): readonly ModelReasoningEffort[] => {
  const target = state.groups.find(group => group.id === trimmed(provider))?.models.find(item => item.id === trimmed(model))
  const seen = new Set<string>()
  const efforts: ModelReasoningEffort[] = []
  for (const effort of target?.reasoning?.efforts ?? []) {
    if (seen.has(effort.id)) continue
    seen.add(effort.id)
    efforts.push(effort)
  }
  return efforts
}

/** 原生 select 写回原始 id：换 provider 清掉不兼容 model/effort，换 model 清掉不兼容 effort。 */
export const selectPresetValue = (
  state: CatalogState,
  fields: PresetModelFields,
  field: CatalogField,
  value: string,
): PresetModelFields => {
  const next = trimmed(value)
  const provider = trimmed(fields.provider)
  const model = trimmed(fields.model)
  const effort = trimmed(fields.reasoningEffort)
  if (field === 'provider') {
    if (next === provider) return fields
    if (next === '') return { provider: '', model: '', reasoningEffort: '' }
    const target = state.groups.find(group => group.id === next)?.models.find(item => item.id === model)
    if (target === undefined) return { provider: next, model: '', reasoningEffort: '' }
    const keepEffort = effort === '' || target.reasoning?.efforts.some(item => item.id === effort) === true
    return { provider: next, model, reasoningEffort: keepEffort ? effort : '' }
  }
  if (field === 'model') {
    if (next === model) return fields
    if (next === '') return { ...fields, model: '', reasoningEffort: '' }
    const target = state.groups.find(group => group.id === provider)?.models.find(item => item.id === next)
    const keepEffort = effort === '' || target?.reasoning?.efforts.some(item => item.id === effort) === true
    return { ...fields, model: next, reasoningEffort: keepEffort ? effort : '' }
  }
  if (next === effort) return fields
  return { ...fields, reasoningEffort: next }
}

/** 手动输入框的建议值（去重）：提供商列全部目录；模型按已填提供商联动；思考强度按已填提供商+模型联动。 */
export const catalogSuggestions = (
  state: CatalogState,
  field: CatalogField,
  selection: { readonly provider?: string; readonly model?: string },
): string[] => {
  if (field === 'provider') return unique(state.groups.map(group => group.id))
  const provider = trimmed(selection.provider)
  const group = state.groups.find(item => item.id === provider)
  if (group === undefined) return []
  if (field === 'model') return unique(group.models.map(item => item.id))
  const model = trimmed(selection.model)
  const target = group.models.find(item => item.id === model)
  return unique(target?.reasoning?.efforts.map(effort => effort.id) ?? [])
}
