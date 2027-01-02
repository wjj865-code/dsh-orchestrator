import test from 'node:test'
import assert from 'node:assert/strict'
import { kernelConfigSchema } from '../../src/index.ts'
import { resolvePresetRoute } from '../../src/prompt/preset-models.ts'
import {
  EDITABLE_PRESET_IDS, PRESET_MODELS, PRESET_MODEL_IDS, catalogEfforts, catalogNotice, catalogNoticeFailed, catalogSuggestions, effortLabel, loadModelCatalog, modelLabel, parsePresetDraft, presetFieldError, providerLabel, readPresetModels, savePresetOps, selectPresetValue,
} from '../../client/src/settings-panel/preset-models.ts'
import type {
  CatalogField, CatalogState, PresetModelDraft, PresetModelFields, PresetModelId,
} from '../../client/src/settings-panel/preset-models.ts'
import type { SettingsPathOp } from '../../client/src/types.ts'

const ASSISTANT = 'orch-assistant'; const COORDINATOR = 'orch-coordinator'; const EXPLORER = 'orch-explorer'; const PLANNER = 'orch-planner'; const EXECUTOR = 'orch-executor'; const VERIFIER = 'orch-verifier'; const SENTINEL = 'orch-sentinel'
const EMPTY = { provider: '', model: '', reasoningEffort: '' }

const emptyDraft = (): PresetModelDraft => {
  const draft = {} as Record<PresetModelId, PresetModelFields>
  for (const id of PRESET_MODEL_IDS) draft[id] = { ...EMPTY }
  return draft
}
const withPreset = (id: PresetModelId, patch: Partial<PresetModelFields>): PresetModelDraft => {
  const draft = emptyDraft()
  draft[id] = { ...EMPTY, ...patch }
  return draft
}

test('预设清单：七个 UI 键经根 kernel schema 归一化后全部保留，仅五预设可配置并可解析出路由，assistant/coordinator 锁定为不支持', () => {
  const raw = Object.fromEntries(PRESET_MODEL_IDS.map(id => [id, { provider: 'acme', model: 'model' }]))
  const parsed = kernelConfigSchema.parse({ presetModels: raw }).presetModels
  assert.deepEqual(parsed, raw); const editable = PRESET_MODEL_IDS.filter(id => resolvePresetRoute(parsed, id) !== undefined); assert.deepEqual([...EDITABLE_PRESET_IDS], editable)
  assert.deepEqual(PRESET_MODELS.map(preset => preset.id), [...PRESET_MODEL_IDS]); assert.deepEqual(PRESET_MODELS.filter(preset => preset.supported).map(preset => preset.id), editable)
  assert.deepEqual(PRESET_MODELS.filter(preset => !preset.supported).map(preset => preset.id), [ASSISTANT, COORDINATOR])
})

test('readPresetModels：只回显五预设的完整路由并 trim；不完整/无效/未知/不支持预设一律按跟随默认处理', () => {
  for (const bad of [undefined, null, [], 'x', 5, true, { presetModels: [] }, { presetModels: 'junk' }]) {
    assert.deepEqual(readPresetModels(bad), emptyDraft())
  }
  const expected = emptyDraft()
  expected[EXPLORER] = { provider: 'acme', model: 'fast', reasoningEffort: 'high' }
  expected[SENTINEL] = { provider: 'acme', model: 'safe', reasoningEffort: '' }
assert.deepEqual(readPresetModels({ presetModels: { [EXPLORER]: { provider: ' acme ', model: ' fast ', reasoningEffort: ' high ' }, [PLANNER]: { provider: 'acme' }, [EXECUTOR]: { model: 'fast' }, [VERIFIER]: { reasoningEffort: 'high' }, [SENTINEL]: { provider: 'acme', model: 'safe', reasoningEffort: '   ' }, [ASSISTANT]: { provider: 'acme', model: 'x' }, [COORDINATOR]: { provider: 'acme', model: 'y' }, unknown: { provider: 'a', model: 'b' }, explorer: { provider: 'legacy-short-key', model: 'ignored' }, }, }), expected)
  for (const entry of [{ provider: 1, model: 'fast' }, { provider: 'acme', model: '  ' }, null]) {
    assert.deepEqual(readPresetModels({ presetModels: { [EXPLORER]: entry } })[EXPLORER], EMPTY)
  }
})

test('parsePresetDraft：完整路由 trim 后可保存；全空=跟随默认；effort 可空=模型默认；不支持预设忽略', () => {
  const fieldsOf = (draft: PresetModelDraft): PresetModelDraft => {
    const parsed = parsePresetDraft(draft); assert.equal(parsed.ok, true)
    return parsed.ok ? parsed.fields : draft
  }
assert.deepEqual(fieldsOf(withPreset(EXPLORER, { provider: ' acme ', model: ' fast ', reasoningEffort: ' high ' })), withPreset(EXPLORER, { provider: 'acme', model: 'fast', reasoningEffort: 'high' }))
assert.deepEqual(fieldsOf(withPreset(SENTINEL, { provider: 'acme', model: 'safe', reasoningEffort: '   ' })), withPreset(SENTINEL, { provider: 'acme', model: 'safe', reasoningEffort: '' }))
  assert.deepEqual(fieldsOf(emptyDraft()), emptyDraft()); const unsupported = emptyDraft()
  unsupported[ASSISTANT] = { provider: 'acme', model: 'x', reasoningEffort: 'high' }
  unsupported[COORDINATOR] = { provider: 'acme', model: '', reasoningEffort: '' }
  assert.deepEqual(fieldsOf(unsupported), emptyDraft())
})

test('parsePresetDraft：provider/model 只填一个或只剩 effort 时字段级报错并阻止保存', () => {
  const errorsOf = (draft: PresetModelDraft): Readonly<Record<string, string>> => {
    const parsed = parsePresetDraft(draft); assert.equal(parsed.ok, false)
    return parsed.ok ? {} : parsed.errors
  }
  const providerOnly = errorsOf(withPreset(EXPLORER, { provider: 'acme' })); assert.deepEqual(Object.keys(providerOnly), [`${EXPLORER}:model`]); assert.equal(presetFieldError(providerOnly, EXPLORER, 'provider'), undefined)
  assert.match(presetFieldError(providerOnly, EXPLORER, 'model') ?? '', /模型/); assert.equal(presetFieldError(providerOnly, PLANNER, 'model'), undefined); const modelOnly = errorsOf(withPreset(PLANNER, { model: 'fast' }))
  assert.deepEqual(Object.keys(modelOnly), [`${PLANNER}:provider`]); assert.match(presetFieldError(modelOnly, PLANNER, 'provider') ?? '', /提供商/); const effortOnly = errorsOf(withPreset(VERIFIER, { reasoningEffort: 'high' }))
  assert.deepEqual(Object.keys(effortOnly), [`${VERIFIER}:reasoningEffort`]); assert.match(presetFieldError(effortOnly, VERIFIER, 'reasoningEffort') ?? '', /提供商/); const both = emptyDraft()
  both[EXPLORER] = { provider: 'acme', model: '', reasoningEffort: '' }
  both[SENTINEL] = { provider: '', model: 'safe', reasoningEffort: '' }
  assert.deepEqual(Object.keys(errorsOf(both)).sort(), [`${EXPLORER}:model`, `${SENTINEL}:provider`].sort())
})

test('savePresetOps：成对 set/trim 等值/清空整条 unset/非法整份不写/不支持预设永不写入', () => {
  const base = withPreset(EXPLORER, { provider: 'acme', model: 'fast', reasoningEffort: 'high' })
  const withPlanner = { ...base, [PLANNER]: { provider: 'acme', model: 'plan', reasoningEffort: '' } }
  const withoutEffort = withPreset(EXPLORER, { provider: 'acme', model: 'fast', reasoningEffort: '' })
  const cases: Array<{ label: string; base: PresetModelDraft; draft: PresetModelDraft; ops: SettingsPathOp[] }> = [
    { label: '新路由', base: emptyDraft(), draft: withPreset(EXPLORER, { provider: ' acme ', model: ' fast ' }), ops: [
      { op: 'set', path: ['presetModels', EXPLORER, 'provider'], value: 'acme' }, { op: 'set', path: ['presetModels', EXPLORER, 'model'], value: 'fast' },
    ] },
    { label: '带 effort 的新路由', base: emptyDraft(), draft: withPreset(SENTINEL, { provider: 'acme', model: 'safe', reasoningEffort: ' high ' }), ops: [
      { op: 'set', path: ['presetModels', SENTINEL, 'provider'], value: 'acme' }, { op: 'set', path: ['presetModels', SENTINEL, 'model'], value: 'safe' }, { op: 'set', path: ['presetModels', SENTINEL, 'reasoningEffort'], value: 'high' },
    ] },
    { label: '相同', base, draft: base, ops: [] }, { label: 'trim 后等值', base, draft: withPreset(EXPLORER, { provider: ' acme ', model: ' fast ', reasoningEffort: ' high ' }), ops: [] },
    { label: '只改 model', base, draft: { ...base, [EXPLORER]: { provider: 'acme', model: 'smart', reasoningEffort: 'high' } }, ops: [
      { op: 'set', path: ['presetModels', EXPLORER, 'model'], value: 'smart' },
    ] },
    { label: '只改 provider', base, draft: { ...base, [EXPLORER]: { provider: 'other', model: 'fast', reasoningEffort: 'high' } }, ops: [
      { op: 'set', path: ['presetModels', EXPLORER, 'provider'], value: 'other' },
    ] },
    { label: '只改 effort', base, draft: { ...base, [EXPLORER]: { provider: 'acme', model: 'fast', reasoningEffort: 'low' } }, ops: [
      { op: 'set', path: ['presetModels', EXPLORER, 'reasoningEffort'], value: 'low' },
    ] },
    { label: '清空 effort', base, draft: { ...base, [EXPLORER]: { provider: 'acme', model: 'fast', reasoningEffort: '' } }, ops: [
      { op: 'unset', path: ['presetModels', EXPLORER, 'reasoningEffort'] },
    ] },
    { label: '新增 effort', base: withoutEffort, draft: { ...withoutEffort, [EXPLORER]: { provider: 'acme', model: 'fast', reasoningEffort: 'high' } }, ops: [
      { op: 'set', path: ['presetModels', EXPLORER, 'reasoningEffort'], value: 'high' },
    ] },
    { label: '清空单个预设', base: withPlanner, draft: { ...withPlanner, [EXPLORER]: { ...EMPTY } }, ops: [
      { op: 'unset', path: ['presetModels', EXPLORER] },
    ] },
    { label: '清空全部预设', base: withPlanner, draft: emptyDraft(), ops: [
      { op: 'unset', path: ['presetModels', EXPLORER] }, { op: 'unset', path: ['presetModels', PLANNER] },
    ] },
    { label: '孤立 provider 使整份不写', base: emptyDraft(), draft: { ...emptyDraft(), [EXPLORER]: { provider: 'acme', model: '', reasoningEffort: '' }, [SENTINEL]: { provider: 'acme', model: 'safe', reasoningEffort: '' } }, ops: [] }, { label: '孤立 model', base: emptyDraft(), draft: { ...emptyDraft(), [PLANNER]: { provider: '', model: 'plan', reasoningEffort: '' } }, ops: [] },
    { label: '孤立 effort', base: emptyDraft(), draft: { ...emptyDraft(), [VERIFIER]: { provider: '', model: '', reasoningEffort: 'high' } }, ops: [] }, { label: '混合合法与非法也不写', base: emptyDraft(), draft: { ...withPreset(EXPLORER, { provider: 'acme', model: 'fast' }), [EXECUTOR]: { provider: 'acme', model: '', reasoningEffort: '' } }, ops: [] },
  ]
  for (const { label, base: from, draft, ops } of cases) assert.deepEqual(savePresetOps(from, draft), ops, label); const cleared = savePresetOps(withPlanner, emptyDraft())
  assert.equal(cleared.some(op => [SENTINEL, EXECUTOR, VERIFIER].some(id => op.path.includes(id))), false); assert.deepEqual(savePresetOps(emptyDraft(), emptyDraft()), [])

  const unsupported = emptyDraft()
  unsupported[EXPLORER] = { provider: 'acme', model: 'fast', reasoningEffort: '' }
  unsupported[ASSISTANT] = { provider: 'acme', model: 'x', reasoningEffort: 'high' }
  unsupported[COORDINATOR] = { provider: 'acme', model: 'y', reasoningEffort: '' }
  const ops = savePresetOps(emptyDraft(), unsupported)
assert.deepEqual(ops, [ { op: 'set', path: ['presetModels', EXPLORER, 'provider'], value: 'acme' }, { op: 'set', path: ['presetModels', EXPLORER, 'model'], value: 'fast' }, ])
  assert.equal(ops.some(op => op.path[1] === ASSISTANT || op.path[1] === COORDINATOR), false)
})

test('模型目录：groups/failures 归一化为可选建议，支持提供商→模型→思考强度联动与手填保留', async () => {
  const remote = {
    models: {
      async catalog() {
        return {
          ok: true,
          value: {
            groups: [
              { id: 'deepseek', name: 'DeepSeek', models: [
                { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                { id: 'deepseek-reasoner', name: 'DeepSeek Reasoner',
                  reasoning: { defaultEffort: 'high', efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }, { id: 'high', name: '重复' }] } },
                { id: 'deepseek-chat', name: '重复条目' },
              ] },
              { id: 'acme', models: [{ id: 'fast' }] },
            ],
            failures: [{ id: 'broken', name: 'Broken Provider', message: '401' }],
          },
        }
      },
    },
  }
  const state = await loadModelCatalog(remote); assert.equal(state.status, 'ready'); assert.deepEqual(state.groups.map(group => group.id), ['deepseek', 'acme'])
assert.deepEqual(state.groups[0]?.models[1]?.reasoning?.efforts.map(effort => [effort.id, effort.name]), [['low', '低'], ['high', '高'], ['high', '重复']], '思考强度显示名在归一化时保留')
  assert.deepEqual(state.failures.map(failure => failure.id), ['broken']); assert.equal(catalogNoticeFailed(state), false); assert.match(catalogNotice(state) ?? '', /Broken Provider/); assert.match(catalogNotice(state) ?? '', /手动填写/)
  const suggestions: Array<[CatalogField, { provider?: string; model?: string }, string[]]> = [
    ['provider', {}, ['deepseek', 'acme']], ['model', { provider: 'deepseek' }, ['deepseek-chat', 'deepseek-reasoner']], ['reasoningEffort', { provider: 'deepseek', model: 'deepseek-reasoner' }, ['low', 'high']], ['model', { provider: ' acme ' }, ['fast']], ['reasoningEffort', { provider: 'acme', model: 'fast' }, []], ['model', { provider: 'manual-provider' }, []], ['model', {}, []],
    ['reasoningEffort', { provider: 'deepseek', model: 'deepseek-chat' }, []],
  ]
  for (const [field, selection, expected] of suggestions) assert.deepEqual(catalogSuggestions(state, field, selection), expected)

  const clean = await loadModelCatalog({ models: { catalog: async () => ({ ok: true, value: { groups: [], failures: [] } }) } })
  assert.equal(clean.status, 'ready'); assert.equal(catalogNotice(clean), undefined); assert.equal(catalogNoticeFailed(clean), false); const emptyShape = await loadModelCatalog({ models: { catalog: async () => ({ ok: true, value: {} }) } })
  assert.equal(emptyShape.status, 'ready'); assert.deepEqual([emptyShape.groups, emptyShape.failures], [[], []])
  const malformed = await loadModelCatalog({ models: { catalog: async () => ({ ok: true, value: {
    groups: [null, 'x', { id: 7 }, { id: 'ok', models: [null, { id: '' }, { id: 'm', reasoning: 'bad' }] }], failures: [null, { id: '' }, { id: 'f', message: 5 }],
  } }) } })
  assert.equal(malformed.status, 'ready'); assert.deepEqual(malformed.groups, [{ id: 'ok', models: [{ id: 'm' }] }]); assert.deepEqual(malformed.failures, [{ id: 'f' }])
  let receiver: unknown
  const namespace = { async catalog(this: unknown) { receiver = this; return { ok: true, value: { groups: [], failures: [] } } } }
  await loadModelCatalog({ models: namespace }); assert.equal(receiver, namespace, 'catalog 必须以命名空间服务为 this 调用')
})

test('模型目录降级：未注入/不可用/调用抛错/失败响应/畸形响应都给出可手填提示且不崩溃', async () => {
  for (const remote of [undefined, null, {}, { models: {} }, { models: { catalog: 'nope' } }, 42]) {
    const state = await loadModelCatalog(remote); assert.equal(state.status, 'unavailable'); assert.deepEqual([state.groups, state.failures], [[], []]); assert.equal(catalogNoticeFailed(state), false)
    assert.match(catalogNotice(state) ?? '', /手动填写/); assert.match(catalogNotice(state) ?? '', /模型目录/)
  }
  const thrown = await loadModelCatalog({ models: { catalog: async () => { throw new Error('socket closed') } } }); assert.equal(thrown.status, 'error'); assert.equal(catalogNoticeFailed(thrown), true)
  assert.match(catalogNotice(thrown) ?? '', /socket closed/); assert.match(catalogNotice(thrown) ?? '', /手动填写/); assert.deepEqual(catalogSuggestions(thrown, 'provider', {}), [])
  const refused = await loadModelCatalog({ models: { catalog: async () => ({ ok: false, error: { code: 'FORBIDDEN', message: 'reader denied' } }) } }); assert.equal(refused.status, 'error'); assert.equal(catalogNoticeFailed(refused), true)
  assert.match(catalogNotice(refused) ?? '', /reader denied/); assert.match(catalogNotice(refused) ?? '', /手动填写/); const codeOnly = await loadModelCatalog({ models: { catalog: async () => ({ ok: false, error: { code: 'FORBIDDEN' } }) } })
  assert.equal(codeOnly.status, 'error'); assert.match(catalogNotice(codeOnly) ?? '', /FORBIDDEN/)
  for (const response of [null, 'text', { ok: true, value: null }, { ok: 'yes' }, {}]) {
    const state = await loadModelCatalog({ models: { catalog: async () => response } }); assert.equal(state.status, 'error', `${JSON.stringify(response)} 应视为畸形响应`)
    assert.match(catalogNotice(state) ?? '', /手动填写/); assert.equal(catalogNoticeFailed(state), true)
  }
  const loading = { status: 'loading' as const, groups: [], failures: [] }
  assert.match(catalogNotice(loading) ?? '', /正在读取/); assert.equal(catalogNoticeFailed(loading), false)
})

test('显示名：使用目录 group/model/effort name，deepseek-account 本地化，缺名回退 raw id', () => {
assert.deepEqual([ providerLabel({ id: 'deepseek-account', name: 'DeepSeek', models: [] }), providerLabel({ id: 'acme', name: 'Acme', models: [] }), providerLabel({ id: 'acme', models: [] }), modelLabel({ id: 'fast', name: 'Fast Model' }), modelLabel({ id: 'fast' }), effortLabel({ id: 'high', name: ' High ' }), effortLabel({ id: 'high' }), ], ['DeepSeek 账号', 'Acme', 'acme', 'Fast Model', 'fast', 'High', 'high'])
  const state: CatalogState = {
    status: 'ready', failures: [],
    groups: [{ id: 'acme', name: 'Acme', models: [{ id: 'fast', reasoning: { efforts: [
      { id: 'low', name: '低' }, { id: 'plain' }, { id: 'low', name: '重复' },
    ] } }] }],
  }
  assert.deepEqual(catalogEfforts(state, ' acme ', ' fast ').map(effort => [effort.id, effortLabel(effort)]), [['low', '低'], ['plain', 'plain']])
})

test('select 写回 raw id：provider/model 成对、改 provider/model 清理不兼容值，保存不含显示名', () => {
  const state: CatalogState = {
    status: 'ready', failures: [],
    groups: [
      { id: 'deepseek-account', models: [
        { id: 'fast', name: 'Fast Model', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }, { id: 'plain', name: 'Plain Model' }, { id: 'keep', name: 'Keep Model', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
      ] },
      { id: 'other', models: [
        { id: 'fast', name: 'Fast Model' }, { id: 'keep', name: 'Keep Model', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
      ] },
    ],
  }
  const route = { provider: 'deepseek-account', model: 'fast', reasoningEffort: 'high' }
  const cases: Array<[string, PresetModelFields, CatalogField, string, PresetModelFields]> = [
    ['换到不支持 effort 的模型时清空思考强度', route, 'model', 'plain', { provider: 'deepseek-account', model: 'plain', reasoningEffort: '' }], ['换回带 effort 的模型也不自动恢复', { provider: 'deepseek-account', model: 'plain', reasoningEffort: '' }, 'model', 'fast', { provider: 'deepseek-account', model: 'fast', reasoningEffort: '' }],
    ['新 provider 没有原模型时清空 model', { provider: 'deepseek-account', model: 'plain', reasoningEffort: '' }, 'provider', 'other', { provider: 'other', model: '', reasoningEffort: '' }], ['新 provider 有同 id 模型时保留 model，清理不兼容 effort', route, 'provider', 'other', { provider: 'other', model: 'fast', reasoningEffort: '' }],
    ['model 与 effort 在新 provider 下均可用时保留 raw id', { ...route, model: 'keep' }, 'provider', 'other', { provider: 'other', model: 'keep', reasoningEffort: 'high' }], ['provider 跟随默认时整条路由清空', route, 'provider', '', EMPTY], ['清空 effort', route, 'reasoningEffort', '', { ...route, reasoningEffort: '' }], ['effort 同值不变', route, 'reasoningEffort', 'high', route],
    ['自定义 provider 同值不变', { provider: 'custom-provider', model: 'legacy-model', reasoningEffort: 'legacy-effort' }, 'provider', 'custom-provider', { provider: 'custom-provider', model: 'legacy-model', reasoningEffort: 'legacy-effort' }],
    ['自定义 model 同值不变', { provider: 'custom-provider', model: 'legacy-model', reasoningEffort: 'legacy-effort' }, 'model', 'legacy-model', { provider: 'custom-provider', model: 'legacy-model', reasoningEffort: 'legacy-effort' }], ['从空状态选 provider', EMPTY, 'provider', 'deepseek-account', { provider: 'deepseek-account', model: '', reasoningEffort: '' }],
  ]
  for (const [label, fields, field, value, expected] of cases) assert.deepEqual(selectPresetValue(state, fields, field, value), expected, label); const providerOnly = selectPresetValue(state, EMPTY, 'provider', 'deepseek-account')
  const paired = selectPresetValue(state, providerOnly, 'model', 'fast')
  const draft = emptyDraft(); draft[EXPLORER] = paired
  const ops = savePresetOps(emptyDraft(), draft)
assert.deepEqual(ops, [ { op: 'set', path: ['presetModels', EXPLORER, 'provider'], value: 'deepseek-account' }, { op: 'set', path: ['presetModels', EXPLORER, 'model'], value: 'fast' }, ])
  assert.equal(JSON.stringify(ops).includes('Fast Model'), false)
})
