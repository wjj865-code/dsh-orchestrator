// 设置页「预设模型」：七预设展示，五预设可编辑（提供商/模型/思考强度），assistant/coordinator 如实锁定。
// 复用 orchestrator 根行的 ConfigForm：读取快照、草稿校验、经 mutate 以 set/unset 保存；模型目录仅作建议，失败仍可手填。
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { ChangeEvent } from 'react'
import type { ConfigForm } from '../types.ts'
import { isConflict, messageOf } from './model.ts'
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
  modelLabel,
  parsePresetDraft,
  presetFieldError,
  providerLabel,
  readPresetModels,
  savePresetOps,
  selectPresetValue,
} from './preset-models.ts'
import type {
  CatalogState,
  EditablePresetId,
  PresetField,
  PresetFieldErrors,
  PresetModelDraft,
  PresetModelFields,
  PresetModelMeta,
  PresetModelId,
} from './preset-models.ts'

export interface PresetModelsFormProps {
  readonly form: ConfigForm<unknown>
  readonly loadCatalog?: () => Promise<CatalogState>
}

const LOADING_CATALOG: CatalogState = { status: 'loading', groups: [], failures: [] }
const EMPTY_FIELDS: PresetModelFields = { provider: '', model: '', reasoningEffort: '' }
const MANUAL_VALUE = '__manual__'

const blankDraft = (): PresetModelDraft => {
  const draft = {} as Record<PresetModelId, PresetModelFields>
  for (const id of PRESET_MODEL_IDS) draft[id] = { ...EMPTY_FIELDS }
  return draft
}

interface PresetRowProps {
  readonly preset: PresetModelMeta
  readonly fields: PresetModelFields
  readonly catalog: CatalogState
  readonly disabled: boolean
  readonly errors: PresetFieldErrors
  readonly onUpdate: (field: PresetField, value: string) => void
  readonly onSelect: (field: PresetField, value: string) => void
  readonly onInherit: () => void
}

function PresetRow({ preset, fields, catalog, disabled, errors, onUpdate, onSelect, onInherit }: PresetRowProps) {
  const id = `orch-preset-${preset.id}`
  const [manual, setManual] = useState<Partial<Record<PresetField, boolean>>>({})
  const label = (
    <span className="orch-settings-label">
      {preset.label}
      <span className="orch-settings-presetId">{preset.id}</span>
    </span>
  )
  if (!preset.supported) {
    return (
      <div className="orch-settings-preset">
        <div className="orch-settings-row">
          <div className="orch-settings-copy">
            {label}
            <span className="orch-settings-hint">{preset.hint}</span>
          </div>
          <span className="orch-settings-locked">{UNSUPPORTED_PRESET_TEXT}</span>
        </div>
      </div>
    )
  }
  const presetId = preset.id as EditablePresetId
  const providerError = presetFieldError(errors, presetId, 'provider')
  const modelError = presetFieldError(errors, presetId, 'model')
  const effortError = presetFieldError(errors, presetId, 'reasoningEffort')
  const error = providerError ?? modelError ?? effortError
  const errorId = `${id}-error`
  const providerId = `${id}-provider`
  const modelId = `${id}-model`
  const effortId = `${id}-reasoningEffort`
  const modelOptions = catalogSuggestions(catalog, 'model', { provider: fields.provider })
  const effortOptions = catalogSuggestions(catalog, 'reasoningEffort', { provider: fields.provider, model: fields.model })
  const catalogReady = catalog.status === 'ready'
  const providerValue = fields.provider.trim()
  const modelValue = fields.model.trim()
  const effortValue = fields.reasoningEffort.trim()
  const providerGroups = catalog.groups.filter((group, index, list) => list.findIndex(item => item.id === group.id) === index)
  const providerGroup = providerGroups.find(group => group.id === providerValue)
  const modelChoices = (providerGroup?.models ?? []).filter((model, index, list) => list.findIndex(item => item.id === model.id) === index)
  const effortChoices = catalogEfforts(catalog, providerValue, modelValue)
  const providerSelect = catalogReady && manual.provider !== true
  const modelSelect = catalogReady && manual.model !== true
  const effortSelect = catalogReady && manual.reasoningEffort !== true
  const handleSelect = (field: PresetField, event: ChangeEvent<HTMLSelectElement>): void => {
    const value = event.target.value
    if (value === MANUAL_VALUE) setManual(previous => ({ ...previous, [field]: true }))
    else onSelect(field, value)
  }
  const inputControl = (field: PresetField, controlId: string, listId: string | undefined, placeholder: string, fieldError: string | undefined) => (
    <>
      <input
        id={controlId}
        className="orch-settings-input orch-settings-presetInput"
        type="text"
        {...(listId === undefined ? {} : { list: listId })}
        value={fields[field]}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        autoFocus={manual[field] === true && catalogReady}
        disabled={disabled}
        aria-invalid={fieldError === undefined ? undefined : true}
        aria-describedby={fieldError === undefined ? undefined : errorId}
        onChange={(event) => { onUpdate(field, event.target.value) }}
      />
      {manual[field] === true && catalogReady ? (
        <button
          type="button"
          className="orch-settings-link"
          disabled={disabled}
          onClick={() => { setManual(previous => ({ ...previous, [field]: false })) }}
        >
          从目录选择
        </button>
      ) : null}
    </>
  )
  const allEmpty = fields.provider === '' && fields.model === '' && fields.reasoningEffort === ''
  return (
    <div className="orch-settings-preset">
      <div className="orch-settings-row">
        <div className="orch-settings-copy">
          {label}
          <span className="orch-settings-hint">{preset.hint}</span>
        </div>
        <button
          type="button"
          className="orch-settings-link"
          disabled={disabled || allEmpty}
          aria-label={`让${preset.label}（${preset.id}）跟随默认`}
          onClick={onInherit}
        >
          跟随默认
        </button>
      </div>
      <div className="orch-settings-presetGrid">
        <label className="orch-settings-presetField" htmlFor={providerId}>
          <span className="orch-settings-presetLabel">提供商</span>
          {providerSelect ? (
            <select
              id={providerId}
              className="orch-settings-input orch-settings-presetInput"
              value={providerValue}
              disabled={disabled}
              aria-invalid={providerError === undefined ? undefined : true}
              aria-describedby={providerError === undefined ? undefined : errorId}
              onChange={(event) => { handleSelect('provider', event) }}
            >
              <option value="">跟随默认</option>
              {providerGroups.map(group => (
                <option key={group.id} value={group.id}>{providerLabel(group)}</option>
              ))}
              {providerValue !== '' && !providerGroups.some(group => group.id === providerValue) ? (
                <option value={providerValue}>{providerValue}</option>
              ) : null}
              <option value={MANUAL_VALUE}>手动填写…</option>
            </select>
          ) : inputControl('provider', providerId, 'orch-preset-provider-list', '跟随默认', providerError)}
        </label>
        <label className="orch-settings-presetField" htmlFor={modelId}>
          <span className="orch-settings-presetLabel">模型</span>
          {modelSelect ? (
            <select
              id={modelId}
              className="orch-settings-input orch-settings-presetInput"
              value={modelValue}
              disabled={disabled}
              aria-invalid={modelError === undefined ? undefined : true}
              aria-describedby={modelError === undefined ? undefined : errorId}
              onChange={(event) => { handleSelect('model', event) }}
            >
              <option value="">{providerValue === '' ? '跟随默认' : '请选择模型'}</option>
              {providerGroup !== undefined && modelChoices.length > 0 ? (
                <optgroup label={providerLabel(providerGroup)}>
                  {modelChoices.map(model => (
                    <option key={model.id} value={model.id}>{modelLabel(model)}</option>
                  ))}
                </optgroup>
              ) : null}
              {modelValue !== '' && !modelChoices.some(model => model.id === modelValue) ? (
                <option value={modelValue}>{modelValue}</option>
              ) : null}
              <option value={MANUAL_VALUE}>手动填写…</option>
            </select>
          ) : inputControl('model', modelId, `${id}-models`, '跟随默认', modelError)}
        </label>
        <label className="orch-settings-presetField" htmlFor={effortId}>
          <span className="orch-settings-presetLabel">思考强度</span>
          {effortSelect ? (
            <select
              id={effortId}
              className="orch-settings-input orch-settings-presetInput"
              value={effortValue}
              disabled={disabled}
              aria-invalid={effortError === undefined ? undefined : true}
              aria-describedby={effortError === undefined ? undefined : errorId}
              onChange={(event) => { handleSelect('reasoningEffort', event) }}
            >
              <option value="">模型默认</option>
              {effortChoices.map(effort => (
                <option key={effort.id} value={effort.id}>{effortLabel(effort)}</option>
              ))}
              {effortValue !== '' && !effortChoices.some(effort => effort.id === effortValue) ? (
                <option value={effortValue}>{effortValue}</option>
              ) : null}
              <option value={MANUAL_VALUE}>手动填写…</option>
            </select>
          ) : inputControl('reasoningEffort', effortId, `${id}-efforts`, '模型默认', effortError)}
        </label>
      </div>
      <datalist id={`${id}-models`}>
        {modelOptions.map(option => <option key={option} value={option} />)}
      </datalist>
      <datalist id={`${id}-efforts`}>
        {effortOptions.map(option => <option key={option} value={option} />)}
      </datalist>
      {error === undefined ? null : (
        <p className="orch-settings-fieldError orch-settings-presetError" id={errorId} role="alert">{error}</p>
      )}
    </div>
  )
}

export function PresetModelsForm({ form, loadCatalog }: PresetModelsFormProps) {
  const subscribe = useCallback((onChange: () => void) => form.subscribe(onChange), [form])
  const snapshot = useSyncExternalStore(subscribe, () => form.getSnapshot())
  const base = readPresetModels(snapshot.value)
  const [edit, setEdit] = useState<{ readonly revision: number | undefined; readonly draft: PresetModelDraft }>()
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<string>()
  const [noticeFailed, setNoticeFailed] = useState(false)
  const [catalog, setCatalog] = useState<CatalogState>(LOADING_CATALOG)

  useEffect(() => {
    let live = true
    if (loadCatalog === undefined) {
      setCatalog({ status: 'unavailable', groups: [], failures: [], message: '宿主未提供模型目录接口。' })
      return () => { live = false }
    }
    void Promise.resolve()
      .then(loadCatalog)
      .then((state) => { if (live) setCatalog(state) })
      .catch((cause: unknown) => {
        if (live) setCatalog({ status: 'error', groups: [], failures: [], message: messageOf(cause) })
      })
    return () => { live = false }
  }, [loadCatalog])

  const draft = edit?.draft ?? base
  const parsed = parsePresetDraft(draft)
  const errors: PresetFieldErrors = parsed.ok ? {} : parsed.errors
  const invalidCount = Object.keys(errors).length
  const ops = parsed.ok ? savePresetOps(base, draft) : []
  const dirty = invalidCount > 0 || ops.length > 0
  const revision = edit?.revision ?? snapshot.revision
  const ready = snapshot.status === 'ready'
  const editable = ready && snapshot.writable && revision !== undefined && !saving
  const canSave = editable && dirty && invalidCount === 0
  const providerOptions = catalogSuggestions(catalog, 'provider', {})

  const update = (id: EditablePresetId, field: PresetField, value: string): void => {
    if (!editable || !(EDITABLE_PRESET_IDS as readonly string[]).includes(id)) return
    setNotice(undefined)
    setEdit((previous) => {
      const current = previous?.draft ?? draft
      return {
        revision: previous?.revision ?? snapshot.revision,
        draft: { ...current, [id]: { ...current[id], [field]: value } },
      }
    })
  }

  const select = (id: EditablePresetId, field: PresetField, value: string): void => {
    if (!editable || !(EDITABLE_PRESET_IDS as readonly string[]).includes(id)) return
    setNotice(undefined)
    setEdit((previous) => {
      const current = previous?.draft ?? draft
      return {
        revision: previous?.revision ?? snapshot.revision,
        draft: { ...current, [id]: selectPresetValue(catalog, current[id], field, value) },
      }
    })
  }

  const inherit = (id: EditablePresetId): void => {
    if (!editable) return
    setNotice(undefined)
    setEdit((previous) => {
      const current = previous?.draft ?? draft
      return {
        revision: previous?.revision ?? snapshot.revision,
        draft: { ...current, [id]: { ...EMPTY_FIELDS } },
      }
    })
  }

  const inheritAll = (): void => {
    if (!editable) return
    setNotice(undefined)
    setEdit(previous => ({
      revision: previous?.revision ?? snapshot.revision,
      draft: blankDraft(),
    }))
  }

  const save = async (): Promise<void> => {
    if (!canSave || revision === undefined) return
    setSaving(true)
    setNotice(undefined)
    try {
      const accepted = await form.mutate(ops, revision)
      if (accepted) {
        const restored = ops.filter(op => op.op === 'unset' && op.path.length === 2).length
        setEdit(undefined)
        setNotice(restored > 0 ? `已保存，立即生效；${restored} 个预设已恢复为跟随默认。` : '已保存，立即生效。')
        setNoticeFailed(false)
      } else {
        setEdit(undefined)
        setNotice('配置已在别处修改或未被宿主接受，已重新读取；请确认后再次保存。')
        setNoticeFailed(true)
      }
    } catch (cause) {
      setEdit(undefined)
      setNoticeFailed(true)
      setNotice(isConflict(cause)
        ? '配置已在别处修改，已重新读取；请确认后再次保存。'
        : `保存失败：${messageOf(cause)}`)
    } finally {
      setSaving(false)
    }
  }

  const hint = invalidCount > 0
    ? `有 ${invalidCount} 项输入无效，修正后才能保存。`
    : ops.length > 0 ? '有未保存的更改' : ''
  const statusText = notice ?? hint
  const statusFailed = noticeFailed || (notice === undefined && invalidCount > 0)
  const catalogText = catalogNotice(catalog)
  const catalogFailed = catalogNoticeFailed(catalog)

  return (
    <>
      {!ready ? (
        <section className="orch-settings-card orch-settings-stateCard">
          {snapshot.status === 'loading' ? <p className="orch-settings-state">正在读取宿主配置…</p> : null}
          {snapshot.status === 'unavailable' ? <p className="orch-settings-state">当前宿主没有暴露预设模型设置。启用或更新插件并重载后再试。</p> : null}
        </section>
      ) : null}
      {ready ? (
        <section className="orch-settings-card" aria-labelledby="orch-settings-presetModels-title">
          <header className="orch-settings-head">
            <h2 className="orch-settings-title" id="orch-settings-presetModels-title">预设模型</h2>
            <p className="orch-settings-description">按预设指定提供商、模型与思考强度；留空即跟随默认模型。仅对宿主已授权且可用的路由生效，未授权或不支持的路由会被宿主拒绝。</p>
          </header>
          <div className="orch-settings-fields">
            {catalogText === undefined ? null : (
              <p
                className={catalogFailed ? 'orch-settings-catalog is-error' : 'orch-settings-catalog'}
                role={catalogFailed ? 'alert' : 'status'}
              >
                {catalogText}
              </p>
            )}
            <datalist id="orch-preset-provider-list">
              {providerOptions.map(option => <option key={option} value={option} />)}
            </datalist>
            {PRESET_MODELS.map(preset => (
              <PresetRow
                key={preset.id}
                preset={preset}
                fields={draft[preset.id]}
                catalog={catalog}
                disabled={!editable}
                errors={errors}
                onUpdate={(field, value) => { update(preset.id as EditablePresetId, field, value) }}
                onSelect={(field, value) => { select(preset.id as EditablePresetId, field, value) }}
                onInherit={() => { inherit(preset.id as EditablePresetId) }}
              />
            ))}
          </div>
        </section>
      ) : null}
      {snapshot.status === 'ready' && !snapshot.writable
        ? <p className="orch-settings-state">宿主当前为只读模式，预设模型设置不可修改。</p>
        : null}
      <footer className="orch-settings-card orch-settings-foot orch-settings-presetFoot" aria-label="预设模型设置操作">
        <span
          className={statusFailed ? 'orch-settings-notice is-error' : 'orch-settings-notice'}
          role="status"
        >
          {statusText}
        </span>
        <span className="orch-settings-actions">
          <button
            type="button"
            className="orch-settings-reset"
            disabled={!editable || (ops.length === 0 && invalidCount === 0)}
            title="把所有可配置预设暂存为跟随默认；保存时才用 unset 清除已保存的路由。"
            aria-label="全部跟随默认预设模型设置"
            onClick={inheritAll}
          >
            全部跟随默认
          </button>
          <button
            type="button"
            className="orch-settings-save"
            disabled={!canSave}
            aria-label="保存预设模型设置"
            onClick={() => { void save() }}
          >
            {saving ? '保存中…' : '保存'}
          </button>
        </span>
      </footer>
    </>
  )
}
