import test from 'node:test'
import assert from 'node:assert/strict'
import {
  EDITABLE_PRESET_IDS,
  PRESET_MODELS,
  PRESET_MODEL_IDS,
  UNSUPPORTED_PRESET_TEXT,
  catalogEfforts,
  catalogNotice,
  catalogNoticeFailed,
  catalogSuggestions,
  effortLabel,
  loadModelCatalog,
  modelLabel,
  parsePresetDraft,
  presetFieldError,
  providerLabel,
  readPresetModels,
  savePresetOps,
  selectPresetValue,
} from '../../client/src/settings-panel/preset-models.ts'
import type { CatalogState, PresetModelDraft, PresetModelId } from '../../client/src/settings-panel/preset-models.ts'

// 键名必须与运行端 src/prompt/preset-models.ts 的 PRESET_MODEL_IDS / 宿主 agentPreset 全名一致，否则 UI 保存的配置不会生效。
const ASSISTANT = 'orch-assistant'
const COORDINATOR = 'orch-coordinator'
const EXPLORER = 'orch-explorer'
const PLANNER = 'orch-planner'
const EXECUTOR = 'orch-executor'
const VERIFIER = 'orch-verifier'
const SENTINEL = 'orch-sentinel'
const ALL_IDS = [ASSISTANT, COORDINATOR, EXPLORER, PLANNER, EXECUTOR, VERIFIER, SENTINEL] as const
const EDITABLE_IDS = [EXPLORER, PLANNER, EXECUTOR, VERIFIER, SENTINEL] as const

const EMPTY = { provider: '', model: '', reasoningEffort: '' }

const emptyDraft = (): PresetModelDraft => {
  const draft = {} as Record<PresetModelId, { provider: string; model: string; reasoningEffort: string }>
  for (const id of ALL_IDS) draft[id] = { ...EMPTY }
  return draft
}

const withPreset = (
  id: PresetModelId,
  patch: Partial<{ provider: string; model: string; reasoningEffort: string }>,
): PresetModelDraft => {
  const draft = emptyDraft()
  draft[id] = { ...EMPTY, ...patch }
  return draft
}

test('预设清单：七预设键名与运行端一致并使用清晰中文名；仅五预设可配置，assistant/coordinator 如实锁定为宿主暂不支持', () => {
  assert.deepEqual([...PRESET_MODEL_IDS], [...ALL_IDS])
  assert.deepEqual([...EDITABLE_PRESET_IDS], [...EDITABLE_IDS])
  assert.deepEqual(PRESET_MODELS.map(preset => preset.id), [...ALL_IDS])
  assert.deepEqual(PRESET_MODELS.map(preset => preset.label), ['主会话助手', '协调者', '探索者', '规划者', '执行者', '验收者', '哨兵'])
  assert.deepEqual(PRESET_MODELS.filter(preset => preset.supported).map(preset => preset.id), [...EDITABLE_IDS])
  assert.deepEqual(PRESET_MODELS.filter(preset => !preset.supported).map(preset => preset.id), [ASSISTANT, COORDINATOR])
  assert.equal(UNSUPPORTED_PRESET_TEXT, '跟随默认（宿主暂不支持按预设指定）')
  for (const preset of PRESET_MODELS) {
    assert.equal(typeof preset.hint, 'string')
    assert.notEqual(preset.hint.trim(), '', `${preset.id} 需要说明生效路径或限制`)
  }
})

test('readPresetModels：只回显五预设的完整路由并 trim；不完整/无效/未知/不支持预设一律按跟随默认处理', () => {
  assert.deepEqual(readPresetModels(undefined), emptyDraft())
  for (const bad of [null, [], 'x', 5, true]) assert.deepEqual(readPresetModels(bad), emptyDraft())
  assert.deepEqual(readPresetModels({ presetModels: [] }), emptyDraft())
  assert.deepEqual(readPresetModels({ presetModels: 'junk' }), emptyDraft())

  const read = readPresetModels({
    presetModels: {
      [EXPLORER]: { provider: ' acme ', model: ' fast ', reasoningEffort: ' high ' },
      [PLANNER]: { provider: 'acme' },
      [EXECUTOR]: { model: 'fast' },
      [VERIFIER]: { reasoningEffort: 'high' },
      [SENTINEL]: { provider: 'acme', model: 'safe', reasoningEffort: '   ' },
      [ASSISTANT]: { provider: 'acme', model: 'x' },
      [COORDINATOR]: { provider: 'acme', model: 'y' },
      unknown: { provider: 'a', model: 'b' },
      explorer: { provider: 'legacy-short-key', model: 'ignored' },
    },
  })
  assert.deepEqual(read[EXPLORER], { provider: 'acme', model: 'fast', reasoningEffort: 'high' })
  assert.deepEqual(read[SENTINEL], { provider: 'acme', model: 'safe', reasoningEffort: '' })
  for (const id of [PLANNER, EXECUTOR, VERIFIER, ASSISTANT, COORDINATOR] as const) {
    assert.deepEqual(read[id], EMPTY, `${id} 应按继承处理`)
  }
  assert.deepEqual(Object.keys(read).sort(), [...ALL_IDS].sort(), '只返回七个已知预设，短名旧键不读取')

  assert.deepEqual(readPresetModels({ presetModels: { [EXPLORER]: { provider: 1, model: 'fast' } } })[EXPLORER], EMPTY)
  assert.deepEqual(readPresetModels({ presetModels: { [EXPLORER]: { provider: 'acme', model: '  ' } } })[EXPLORER], EMPTY)
  assert.deepEqual(readPresetModels({ presetModels: { [EXPLORER]: null } })[EXPLORER], EMPTY)
})

test('parsePresetDraft：完整路由 trim 后可保存；全空=跟随默认；effort 可空=模型默认', () => {
  const full = withPreset(EXPLORER, { provider: ' acme ', model: ' fast ', reasoningEffort: ' high ' })
  const parsed = parsePresetDraft(full)
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.deepEqual(parsed.fields[EXPLORER], { provider: 'acme', model: 'fast', reasoningEffort: 'high' })
    assert.deepEqual(parsed.fields[PLANNER], EMPTY)
  }
  const blankEffort = parsePresetDraft(withPreset(SENTINEL, { provider: 'acme', model: 'safe', reasoningEffort: '   ' }))
  assert.equal(blankEffort.ok, true)
  if (blankEffort.ok) assert.deepEqual(blankEffort.fields[SENTINEL], { provider: 'acme', model: 'safe', reasoningEffort: '' })
  const inherited = parsePresetDraft(emptyDraft())
  assert.equal(inherited.ok, true)
  if (inherited.ok) assert.deepEqual(inherited.fields, emptyDraft())
})

test('parsePresetDraft：provider/model 只填一个或只剩 effort 时字段级报错并阻止保存', () => {
  const providerOnly = parsePresetDraft(withPreset(EXPLORER, { provider: 'acme' }))
  assert.equal(providerOnly.ok, false)
  if (!providerOnly.ok) {
    assert.deepEqual(Object.keys(providerOnly.errors), [`${EXPLORER}:model`])
    assert.equal(presetFieldError(providerOnly.errors, EXPLORER, 'provider'), undefined)
    assert.match(presetFieldError(providerOnly.errors, EXPLORER, 'model') ?? '', /模型/)
    assert.equal(presetFieldError(providerOnly.errors, PLANNER, 'model'), undefined)
  }
  const modelOnly = parsePresetDraft(withPreset(PLANNER, { model: 'fast' }))
  assert.equal(modelOnly.ok, false)
  if (!modelOnly.ok) {
    assert.deepEqual(Object.keys(modelOnly.errors), [`${PLANNER}:provider`])
    assert.match(presetFieldError(modelOnly.errors, PLANNER, 'provider') ?? '', /提供商/)
  }
  const effortOnly = parsePresetDraft(withPreset(VERIFIER, { reasoningEffort: 'high' }))
  assert.equal(effortOnly.ok, false)
  if (!effortOnly.ok) {
    assert.deepEqual(Object.keys(effortOnly.errors), [`${VERIFIER}:reasoningEffort`])
    assert.match(presetFieldError(effortOnly.errors, VERIFIER, 'reasoningEffort') ?? '', /提供商/)
  }
  const both = emptyDraft()
  both[EXPLORER] = { provider: 'acme', model: '', reasoningEffort: '' }
  both[SENTINEL] = { provider: '', model: 'safe', reasoningEffort: '' }
  const multiple = parsePresetDraft(both)
  assert.equal(multiple.ok, false)
  if (!multiple.ok) assert.deepEqual(Object.keys(multiple.errors).sort(), [`${EXPLORER}:model`, `${SENTINEL}:provider`].sort())

  const unsupported = emptyDraft()
  unsupported[ASSISTANT] = { provider: 'acme', model: 'x', reasoningEffort: 'high' }
  unsupported[COORDINATOR] = { provider: 'acme', model: '', reasoningEffort: '' }
  const parsed = parsePresetDraft(unsupported)
  assert.equal(parsed.ok, true, '不支持预设不接受编辑，也不产生错误或非空输出')
  if (parsed.ok) {
    assert.deepEqual(parsed.fields[ASSISTANT], EMPTY)
    assert.deepEqual(parsed.fields[COORDINATOR], EMPTY)
  }
})

test('savePresetOps：新路由按 presetModels.<预设>.字段 成对 set，effort 可选；trim 后等值不算脏', () => {
  assert.deepEqual(savePresetOps(emptyDraft(), emptyDraft()), [])
  assert.deepEqual(savePresetOps(emptyDraft(), withPreset(EXPLORER, { provider: ' acme ', model: ' fast ' })), [
    { op: 'set', path: ['presetModels', EXPLORER, 'provider'], value: 'acme' },
    { op: 'set', path: ['presetModels', EXPLORER, 'model'], value: 'fast' },
  ])
  assert.deepEqual(savePresetOps(emptyDraft(), withPreset(SENTINEL, { provider: 'acme', model: 'safe', reasoningEffort: ' high ' })), [
    { op: 'set', path: ['presetModels', SENTINEL, 'provider'], value: 'acme' },
    { op: 'set', path: ['presetModels', SENTINEL, 'model'], value: 'safe' },
    { op: 'set', path: ['presetModels', SENTINEL, 'reasoningEffort'], value: 'high' },
  ])

  const base = emptyDraft()
  base[EXPLORER] = { provider: 'acme', model: 'fast', reasoningEffort: 'high' }
  assert.deepEqual(savePresetOps(base, base), [])
  assert.deepEqual(savePresetOps(base, withPreset(EXPLORER, { provider: ' acme ', model: ' fast ', reasoningEffort: ' high ' })), [])
  // 只改单个预设时以 base 为底稿，保证其它预设不产生变更。
  const changedModel = { ...base, [EXPLORER]: { provider: 'acme', model: 'smart', reasoningEffort: 'high' } }
  assert.deepEqual(savePresetOps(base, changedModel), [
    { op: 'set', path: ['presetModels', EXPLORER, 'model'], value: 'smart' },
  ])
  const changedProvider = { ...base, [EXPLORER]: { provider: 'other', model: 'fast', reasoningEffort: 'high' } }
  assert.deepEqual(savePresetOps(base, changedProvider), [
    { op: 'set', path: ['presetModels', EXPLORER, 'provider'], value: 'other' },
  ])
  const changedEffort = { ...base, [EXPLORER]: { provider: 'acme', model: 'fast', reasoningEffort: 'low' } }
  assert.deepEqual(savePresetOps(base, changedEffort), [
    { op: 'set', path: ['presetModels', EXPLORER, 'reasoningEffort'], value: 'low' },
  ])
  const clearedEffort = { ...base, [EXPLORER]: { provider: 'acme', model: 'fast', reasoningEffort: '' } }
  assert.deepEqual(savePresetOps(base, clearedEffort), [
    { op: 'unset', path: ['presetModels', EXPLORER, 'reasoningEffort'] },
  ])
  const withoutEffort = emptyDraft()
  withoutEffort[EXPLORER] = { provider: 'acme', model: 'fast', reasoningEffort: '' }
  const addedEffort = { ...withoutEffort, [EXPLORER]: { provider: 'acme', model: 'fast', reasoningEffort: 'high' } }
  assert.deepEqual(savePresetOps(withoutEffort, addedEffort), [
    { op: 'set', path: ['presetModels', EXPLORER, 'reasoningEffort'], value: 'high' },
  ])
})

test('savePresetOps：清空/跟随默认删除整个预设路由；本就继承则不产生 op', () => {
  const base = emptyDraft()
  base[EXPLORER] = { provider: 'acme', model: 'fast', reasoningEffort: 'high' }
  base[PLANNER] = { provider: 'acme', model: 'plan', reasoningEffort: '' }
  assert.deepEqual(savePresetOps(base, { ...base, [EXPLORER]: { ...EMPTY } }), [
    { op: 'unset', path: ['presetModels', EXPLORER] },
  ])
  const cleared = savePresetOps(base, emptyDraft())
  assert.deepEqual(cleared, [
    { op: 'unset', path: ['presetModels', EXPLORER] },
    { op: 'unset', path: ['presetModels', PLANNER] },
  ])
  assert.equal(cleared.some(op => [SENTINEL, EXECUTOR, VERIFIER].some(id => op.path.includes(id))), false)
  assert.deepEqual(savePresetOps(base, base), [])
  assert.deepEqual(savePresetOps(emptyDraft(), emptyDraft()), [])
})

test('savePresetOps：任一孤立路由/孤立 effort 使整份草稿不产生写入；assistant/coordinator 永不写入', () => {
  const valid = withPreset(EXPLORER, { provider: 'acme', model: 'fast' })
  const providerOnly = emptyDraft()
  providerOnly[EXPLORER] = { provider: 'acme', model: '', reasoningEffort: '' }
  providerOnly[SENTINEL] = { provider: 'acme', model: 'safe', reasoningEffort: '' }
  assert.deepEqual(savePresetOps(emptyDraft(), providerOnly), [])
  const modelOnly = emptyDraft()
  modelOnly[PLANNER] = { provider: '', model: 'plan', reasoningEffort: '' }
  assert.deepEqual(savePresetOps(emptyDraft(), modelOnly), [])
  const effortOnly = emptyDraft()
  effortOnly[VERIFIER] = { provider: '', model: '', reasoningEffort: 'high' }
  assert.deepEqual(savePresetOps(emptyDraft(), effortOnly), [])
  const mixed = emptyDraft()
  mixed[EXPLORER] = { provider: 'acme', model: 'fast', reasoningEffort: '' }
  mixed[EXECUTOR] = { provider: 'acme', model: '', reasoningEffort: '' }
  assert.deepEqual(savePresetOps(emptyDraft(), mixed), [], '有错误字段时整份表单不得保存')

  const unsupported = emptyDraft()
  unsupported[EXPLORER] = { provider: 'acme', model: 'fast', reasoningEffort: '' }
  unsupported[ASSISTANT] = { provider: 'acme', model: 'x', reasoningEffort: 'high' }
  unsupported[COORDINATOR] = { provider: 'acme', model: 'y', reasoningEffort: '' }
  const ops = savePresetOps(emptyDraft(), unsupported)
  assert.deepEqual(ops, [
    { op: 'set', path: ['presetModels', EXPLORER, 'provider'], value: 'acme' },
    { op: 'set', path: ['presetModels', EXPLORER, 'model'], value: 'fast' },
  ])
  assert.equal(ops.some(op => op.path[1] === ASSISTANT || op.path[1] === COORDINATOR), false)
  assert.deepEqual(savePresetOps(emptyDraft(), valid), savePresetOps(emptyDraft(), valid))
})

test('模型目录：groups/failures 归一化为可选建议，支持提供商→模型→思考强度联动与手填保留', async () => {
  const remote = {
    models: {
      async catalog() {
        return {
          ok: true,
          value: {
            groups: [
              {
                id: 'deepseek', name: 'DeepSeek',
                models: [
                  { id: 'deepseek-chat', name: 'DeepSeek Chat' },
                  {
                    id: 'deepseek-reasoner', name: 'DeepSeek Reasoner',
                    reasoning: { defaultEffort: 'high', efforts: [{ id: 'low', name: '低' }, { id: 'high', name: '高' }, { id: 'high', name: '重复' }] },
                  },
                  { id: 'deepseek-chat', name: '重复条目' },
                ],
              },
              { id: 'acme', models: [{ id: 'fast' }] },
            ],
            failures: [{ id: 'broken', name: 'Broken Provider', message: '401' }],
          },
        }
      },
    },
  }
  const state = await loadModelCatalog(remote)
  assert.equal(state.status, 'ready')
  assert.deepEqual(state.groups.map(group => group.id), ['deepseek', 'acme'])
  assert.deepEqual(
    state.groups[0]?.models[1]?.reasoning?.efforts.map(effort => [effort.id, effort.name]),
    [['low', '低'], ['high', '高'], ['high', '重复']],
    '思考强度显示名在归一化时保留',
  )
  assert.deepEqual(state.failures.map(failure => failure.id), ['broken'])
  assert.equal(catalogNoticeFailed(state), false)
  assert.match(catalogNotice(state) ?? '', /Broken Provider/)
  assert.match(catalogNotice(state) ?? '', /手动填写/)

  assert.deepEqual(catalogSuggestions(state, 'provider', {}), ['deepseek', 'acme'])
  assert.deepEqual(catalogSuggestions(state, 'model', { provider: 'deepseek' }), ['deepseek-chat', 'deepseek-reasoner'], '模型建议去重')
  assert.deepEqual(catalogSuggestions(state, 'reasoningEffort', { provider: 'deepseek', model: 'deepseek-reasoner' }), ['low', 'high'], '思考强度建议去重')
  assert.deepEqual(catalogSuggestions(state, 'model', { provider: ' acme ' }), ['fast'])
  assert.deepEqual(catalogSuggestions(state, 'reasoningEffort', { provider: 'acme', model: 'fast' }), [])
  assert.deepEqual(catalogSuggestions(state, 'model', { provider: 'manual-provider' }), [])
  assert.deepEqual(catalogSuggestions(state, 'model', {}), [])
  assert.deepEqual(catalogSuggestions(state, 'reasoningEffort', { provider: 'deepseek', model: 'deepseek-chat' }), [])

  const clean = await loadModelCatalog({ models: { catalog: async () => ({ ok: true, value: { groups: [], failures: [] } }) } })
  assert.equal(clean.status, 'ready')
  assert.equal(catalogNotice(clean), undefined)
  assert.equal(catalogNoticeFailed(clean), false)

  const emptyShape = await loadModelCatalog({ models: { catalog: async () => ({ ok: true, value: {} }) } })
  assert.equal(emptyShape.status, 'ready')
  assert.deepEqual(emptyShape.groups, [])
  assert.deepEqual(emptyShape.failures, [])

  const malformedEntries = await loadModelCatalog({
    models: {
      catalog: async () => ({
        ok: true,
        value: {
          groups: [null, 'x', { id: 7 }, { id: 'ok', models: [null, { id: '' }, { id: 'm', reasoning: 'bad' }] }],
          failures: [null, { id: '' }, { id: 'f', message: 5 }],
        },
      }),
    },
  })
  assert.equal(malformedEntries.status, 'ready')
  assert.deepEqual(malformedEntries.groups, [{ id: 'ok', models: [{ id: 'm' }] }])
  assert.deepEqual(malformedEntries.failures, [{ id: 'f' }])

  let receiver: unknown
  const namespace = {
    async catalog(this: unknown) {
      receiver = this
      return { ok: true, value: { groups: [], failures: [] } }
    },
  }
  await loadModelCatalog({ models: namespace })
  assert.equal(receiver, namespace, 'catalog 必须以命名空间服务为 this 调用')
})

test('模型目录降级：未注入/不可用/调用抛错/失败响应/畸形响应都给出可手填提示且不崩溃', async () => {
  for (const remote of [undefined, null, {}, { models: {} }, { models: { catalog: 'nope' } }, 42]) {
    const state = await loadModelCatalog(remote)
    assert.equal(state.status, 'unavailable')
    assert.deepEqual(state.groups, [])
    assert.deepEqual(state.failures, [])
    assert.equal(catalogNoticeFailed(state), false)
    assert.match(catalogNotice(state) ?? '', /手动填写/)
    assert.match(catalogNotice(state) ?? '', /模型目录/)
  }

  const thrown = await loadModelCatalog({ models: { catalog: async () => { throw new Error('socket closed') } } })
  assert.equal(thrown.status, 'error')
  assert.equal(catalogNoticeFailed(thrown), true)
  assert.match(catalogNotice(thrown) ?? '', /socket closed/)
  assert.match(catalogNotice(thrown) ?? '', /手动填写/)
  assert.deepEqual(catalogSuggestions(thrown, 'provider', {}), [])

  const refused = await loadModelCatalog({ models: { catalog: async () => ({ ok: false, error: { code: 'FORBIDDEN', message: 'reader denied' } }) } })
  assert.equal(refused.status, 'error')
  assert.equal(catalogNoticeFailed(refused), true)
  assert.match(catalogNotice(refused) ?? '', /reader denied/)
  assert.match(catalogNotice(refused) ?? '', /手动填写/)

  const codeOnly = await loadModelCatalog({ models: { catalog: async () => ({ ok: false, error: { code: 'FORBIDDEN' } }) } })
  assert.equal(codeOnly.status, 'error')
  assert.match(catalogNotice(codeOnly) ?? '', /FORBIDDEN/)

  for (const response of [null, 'text', { ok: true, value: null }, { ok: 'yes' }, {}]) {
    const state = await loadModelCatalog({ models: { catalog: async () => response } })
    assert.equal(state.status, 'error', `${JSON.stringify(response)} 应视为畸形响应`)
    assert.match(catalogNotice(state) ?? '', /手动填写/)
    assert.equal(catalogNoticeFailed(state), true)
  }

  const loading = { status: 'loading' as const, groups: [], failures: [] }
  assert.match(catalogNotice(loading) ?? '', /正在读取/)
  assert.equal(catalogNoticeFailed(loading), false)
})

test('显示名：使用目录 group/model/effort name，deepseek-account 本地化，缺名回退 raw id', () => {
  assert.equal(providerLabel({ id: 'deepseek-account', name: 'DeepSeek', models: [] }), 'DeepSeek 账号')
  assert.equal(providerLabel({ id: 'acme', name: 'Acme', models: [] }), 'Acme')
  assert.equal(providerLabel({ id: 'acme', models: [] }), 'acme')
  assert.equal(modelLabel({ id: 'fast', name: 'Fast Model' }), 'Fast Model')
  assert.equal(modelLabel({ id: 'fast' }), 'fast')
  assert.equal(effortLabel({ id: 'high', name: ' High ' }), 'High')
  assert.equal(effortLabel({ id: 'high' }), 'high')

  const state: CatalogState = {
    status: 'ready', failures: [],
    groups: [{
      id: 'acme', name: 'Acme',
      models: [{ id: 'fast', reasoning: { efforts: [{ id: 'low', name: '低' }, { id: 'plain' }, { id: 'low', name: '重复' }] } }],
    }],
  }
  assert.deepEqual(catalogEfforts(state, ' acme ', ' fast ').map(effort => [effort.id, effortLabel(effort)]), [
    ['low', '低'], ['plain', 'plain'],
  ])
})

test('select 写回 raw id：provider/model 成对、改 provider/model 清理不兼容值，保存不含显示名', () => {
  const state: CatalogState = {
    status: 'ready', failures: [],
    groups: [
      {
        id: 'deepseek-account', name: 'DeepSeek',
        models: [
          { id: 'fast', name: 'Fast Model', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
          { id: 'plain', name: 'Plain Model' },
          { id: 'keep', name: 'Keep Model', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
        ],
      },
      {
        id: 'other', name: 'Other',
        models: [
          { id: 'fast', name: 'Fast Model' },
          { id: 'keep', name: 'Keep Model', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
        ],
      },
    ],
  }
  const route = { provider: 'deepseek-account', model: 'fast', reasoningEffort: 'high' }
  assert.deepEqual(selectPresetValue(state, route, 'model', 'plain'), {
    provider: 'deepseek-account', model: 'plain', reasoningEffort: '',
  }, '换到不支持 effort 的模型时清空思考强度')
  assert.deepEqual(selectPresetValue(state, { ...route, model: 'plain', reasoningEffort: '' }, 'model', 'fast'), {
    provider: 'deepseek-account', model: 'fast', reasoningEffort: '',
  })
  assert.deepEqual(selectPresetValue(state, { provider: 'deepseek-account', model: 'plain', reasoningEffort: '' }, 'provider', 'other'), {
    provider: 'other', model: '', reasoningEffort: '',
  }, '新 provider 没有原模型时清空 model，不保存孤立路由')
  assert.deepEqual(selectPresetValue(state, route, 'provider', 'other'), {
    provider: 'other', model: 'fast', reasoningEffort: '',
  }, '新 provider 有同 id 模型时保留 model，清理不兼容 effort')
  assert.deepEqual(selectPresetValue(state, { ...route, model: 'keep' }, 'provider', 'other'), {
    provider: 'other', model: 'keep', reasoningEffort: 'high',
  }, 'model 与 effort 在新 provider 下均可用时保留 raw id')
  assert.deepEqual(selectPresetValue(state, route, 'provider', ''), EMPTY, 'provider 跟随默认时整条路由清空')
  assert.deepEqual(selectPresetValue(state, route, 'reasoningEffort', ''), { ...route, reasoningEffort: '' })
  assert.deepEqual(selectPresetValue(state, route, 'reasoningEffort', 'high'), route)

  const custom = { provider: 'custom-provider', model: 'legacy-model', reasoningEffort: 'legacy-effort' }
  assert.deepEqual(selectPresetValue(state, custom, 'provider', 'custom-provider'), custom)
  assert.deepEqual(selectPresetValue(state, custom, 'model', 'legacy-model'), custom)

  const providerOnly = selectPresetValue(state, EMPTY, 'provider', 'deepseek-account')
  assert.deepEqual(providerOnly, { provider: 'deepseek-account', model: '', reasoningEffort: '' })
  const paired = selectPresetValue(state, providerOnly, 'model', 'fast')
  const base = emptyDraft()
  const draft = emptyDraft()
  draft[EXPLORER] = paired
  assert.deepEqual(savePresetOps(base, draft), [
    { op: 'set', path: ['presetModels', EXPLORER, 'provider'], value: 'deepseek-account' },
    { op: 'set', path: ['presetModels', EXPLORER, 'model'], value: 'fast' },
  ])
  assert.equal(JSON.stringify(savePresetOps(base, draft)).includes('Fast Model'), false)
})
