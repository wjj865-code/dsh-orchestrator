// 设置页「智能编排」：按配置所属插件行渲染两个独立表单——orchestrator 管看门狗与派发并发 4 键，orch-sentinel-runtime 管哨兵 9 键与心跳 5 键。
// 每张表单各自读取快照、校验草稿、保存与恢复默认，全部经宿主 configForms，不跨行合并提交，也不直接碰 profile patch。
import { useCallback, useState, useSyncExternalStore } from 'react'
import type { ConfigForm } from '../types.ts'
import { DEFAULT_SENTINEL_FIELDS, DEFAULT_WATCHDOG_FIELDS } from './defaults.ts'
import { isConflict, messageOf, SENTINEL_MODEL, WATCHDOG_MODEL } from './model.ts'
import type { DraftErrors, DraftOf, FieldValue, FormModel, SentinelFields, WatchdogFields } from './model.ts'
import { PresetModelsForm } from './preset-models-panel.tsx'
import type { CatalogState } from './preset-models.ts'

const CSS = `
.orch-settings{display:flex;flex-direction:column;gap:16px;padding:24px 28px 32px;max-width:720px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family)}
.orch-settings-card{border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);padding:20px 24px 16px}
.orch-settings-head{display:flex;flex-direction:column;gap:4px;margin-bottom:18px}
.orch-settings-title{margin:0;font-size:16px;font-weight:600;line-height:24px}
.orch-settings-description{margin:0;color:var(--dsw-alias-label-secondary,#55585f);font-size:13px;line-height:20px}
.orch-settings-fields{display:flex;flex-direction:column;gap:16px;padding:4px 0 0;margin:0}
.orch-settings-field{display:flex;flex-direction:column;gap:6px}
.orch-settings-row{display:flex;align-items:center;justify-content:space-between;gap:24px;margin:0}
.orch-settings-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.orch-settings-label{font-size:14px;line-height:22px;font-weight:500}
.orch-settings-hint{color:var(--dsw-alias-label-tertiary,#8a8f99);font-size:12px;line-height:18px}
.orch-settings-inputWrap{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto}
.orch-settings-input{width:88px;height:32px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font:inherit;font-size:13px;font-variant-numeric:tabular-nums;transition:border-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}
.orch-settings-input:hover:not(:disabled){border-color:var(--dsw-alias-border-l3,rgba(0,0,0,.18))}
.orch-settings-input:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:1px}
.orch-settings-input[aria-invalid='true']{border-color:var(--dsw-alias-state-error-primary,#ec1313)}
.orch-settings-input:disabled{opacity:.55;cursor:not-allowed}
.orch-settings-unit{color:var(--dsw-alias-label-tertiary,#8a8f99);font-size:12px}
.orch-settings-switch{position:relative;flex:0 0 auto;width:36px;height:20px;padding:0;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:999px;background:var(--dsw-alias-bg-layer-2,#f2f3f5);cursor:pointer;transition:background-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease),border-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}
.orch-settings-switch:disabled{opacity:.5;cursor:not-allowed}
.orch-settings-switch:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:2px}
.orch-settings-switch[data-on='true']{border-color:transparent;background:var(--dsw-alias-state-business-primary,#4d6bfe)}
.orch-settings-knob{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;transition:transform var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}
.orch-settings-switch[data-on='true'] .orch-settings-knob{transform:translateX(16px)}
.orch-settings-state{margin:0;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary,#8a8f99)}
.orch-settings-stateCard{display:flex;flex-direction:column;gap:4px}
.orch-settings-fieldError{margin:0;font-size:12px;line-height:18px;text-align:right;color:var(--dsw-alias-state-error-primary,#ec1313)}
.orch-settings-foot{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 16px 12px 24px}
.orch-settings-notice{color:var(--dsw-alias-label-tertiary,#8a8f99);font-size:12px;line-height:18px}
.orch-settings-notice.is-error{color:var(--dsw-alias-state-error-primary,#ec1313)}
.orch-settings-actions{display:inline-flex;align-items:center;gap:8px;flex:0 0 auto}
.orch-settings-reset,.orch-settings-save{height:32px;padding:0 16px;border-radius:8px;font:inherit;font-size:13px;font-weight:500;cursor:pointer;transition:background-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease),filter var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease),opacity var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}
.orch-settings-reset{border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));background:var(--dsw-alias-bg-layer-1,#fff);color:inherit}
.orch-settings-reset:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2,#f2f3f5)}
.orch-settings-reset:active:not(:disabled){background:var(--dsw-alias-bg-layer-3,#e6e8eb)}
.orch-settings-save{border:0;background:var(--dsw-alias-state-business-primary,#4d6bfe);color:#fff}
.orch-settings-save:hover:not(:disabled){filter:brightness(.95)}
.orch-settings-save:active:not(:disabled){filter:brightness(.9)}
.orch-settings-reset:focus-visible,.orch-settings-save:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:2px}
.orch-settings-reset:disabled,.orch-settings-save:disabled{opacity:.45;cursor:not-allowed}
.orch-settings-catalog{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary,#8a8f99)}
.orch-settings-catalog.is-error{color:var(--dsw-alias-state-error-primary,#ec1313)}
.orch-settings-preset{display:flex;flex-direction:column;gap:10px;padding-top:16px;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1))}
.orch-settings-presetId{margin-left:6px;color:var(--dsw-alias-label-tertiary,#8a8f99);font-size:12px;font-weight:400;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace}
.orch-settings-locked{flex:0 0 auto;max-width:210px;color:var(--dsw-alias-label-tertiary,#8a8f99);font-size:12px;line-height:18px;text-align:right}
.orch-settings-link{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;min-height:44px;min-width:44px;padding:0 8px;border:0;background:none;color:var(--dsw-alias-state-business-primary,#3b55d9);font:inherit;font-size:12px;line-height:18px;cursor:pointer}
.orch-settings-link:hover:not(:disabled){text-decoration:underline}
.orch-settings-link:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:2px;border-radius:4px}
.orch-settings-link:disabled{opacity:.45;cursor:not-allowed}
.orch-settings-presetGrid{display:grid;grid-template-columns:minmax(0,1fr);gap:16px}
.orch-settings-presetField{display:flex;flex-direction:column;gap:6px;min-width:0}
.orch-settings-presetLabel{color:var(--dsw-alias-label-secondary,#55585f);font-size:12px;line-height:18px}
.orch-settings-input.orch-settings-presetInput{box-sizing:border-box;width:100%;max-width:100%;min-width:0;height:44px}
.orch-settings-presetError{text-align:left}
.orch-settings-presetFoot .orch-settings-reset,.orch-settings-presetFoot .orch-settings-save{height:44px}
.orch-settings-presetFoot .orch-settings-save{background:var(--dsw-alias-state-business-primary,#3b55d9)}
@media (max-width:560px){.orch-settings-row{flex-wrap:wrap;gap:8px}.orch-settings-locked{text-align:left;max-width:none}}
@media (prefers-reduced-motion:reduce){.orch-settings *{transition:none}}
`

type FieldMeta<F> =
  | {
    readonly kind: 'switch'
    readonly key: keyof F & string
    readonly label: string
    readonly hint: string
  }
  | {
    readonly kind: 'decimal' | 'integer'
    readonly key: keyof F & string
    readonly label: string
    readonly hint: string
    readonly unit: string
  }

interface GroupMeta<F> {
  readonly id: string
  readonly title: string
  readonly description: string
  readonly fields: readonly FieldMeta<F>[]
}

const WATCHDOG_GROUPS: readonly GroupMeta<WatchdogFields>[] = [
  {
    id: 'watchdog',
    title: '看门狗',
    description: '子代理长时间没有活动时，向协调者发一次提醒。只提醒，不取消任务。',
    fields: [
      {
        kind: 'switch', key: 'idleWatchdog', label: '启用空闲看门狗',
        hint: '关闭后不再发送空闲提醒。',
      },
      {
        kind: 'decimal', key: 'idleWatchdogMinutes', label: '空闲阈值', unit: '分钟',
        hint: '子代理超过该时长仍未汇报时提醒；允许小数，例如 0.25 = 15 秒。',
      },
      {
        kind: 'decimal', key: 'idleWatchdogIntervalMinutes', label: '巡检间隔', unit: '分钟',
        hint: '两次扫描之间的等待时间，允许小数。',
      },
    ],
  },
  {
    id: 'dispatch',
    title: '派发并发',
    description: '限制宿主内同时运行的顶层任务会话数；满额只拒绝新增，不自动排队，也不取消已有任务。',
    fields: [
      {
        kind: 'integer', key: 'maxActiveTaskSessions', label: '并行任务会话上限', unit: '个',
        hint: '宿主内其他正在运行的顶层普通会话（含手动打开的）都计入；不含当前主会话与子代理。新建或唤醒空闲会话占名额，向运行中会话续派不占；满额只拒绝新增。',
      },
    ],
  },
]

const SENTINEL_GROUPS: readonly GroupMeta<SentinelFields>[] = [
  {
    id: 'sentinel',
    title: '独立哨兵',
    description: '独立审阅子代理的任务目标、进展与必要上下文，发现值得关注的问题时提醒协调者。只审阅与提醒，不取消任务。',
    fields: [
      {
        kind: 'switch', key: 'sentinel', label: '启用独立哨兵',
        hint: '默认关闭；开启后才会按下方策略调用独立审阅模型。',
      },
      {
        kind: 'decimal', key: 'sentinelIntervalMinutes', label: '共享巡检间隔', unit: '分钟',
        hint: '进度心跳与哨兵共用的检查周期；即使关闭哨兵，心跳仍按它触发。',
      },
      {
        kind: 'decimal', key: 'sentinelMinAgeMinutes', label: '首次审阅等待', unit: '分钟',
        hint: '新派发的协调者满该时长后才可首次审阅。',
      },
      {
        kind: 'decimal', key: 'sentinelRecheckMinutes', label: '有新进展后的再审间隔', unit: '分钟',
        hint: '上次审视后出现新进展，再次审视的最小间隔。',
      },
      {
        kind: 'decimal', key: 'sentinelStallMinutes', label: '停滞审视阈值', unit: '分钟',
        hint: '无进展静默满该时长后允许一次停滞审视，同一静默周期只一次。',
      },
      {
        kind: 'decimal', key: 'sentinelDuplicateMinutes', label: '同类提醒冷却', unit: '分钟',
        hint: '同一目标版本中，同类发现再次提醒的冷却窗口；类别与证据相同的发现不重复提醒。',
      },
      {
        kind: 'integer', key: 'sentinelMaxAuditsPerHour', label: '每小时审视上限', unit: '次/小时',
        hint: '所有目标共用的滚动一小时真实模型审视次数上限。',
      },
      {
        kind: 'integer', key: 'sentinelMaxNoticesPerHour', label: '每小时提醒上限', unit: '次/小时',
        hint: '每个目标滚动一小时内最多投递的哨兵提醒数。',
      },
      {
        kind: 'integer', key: 'sentinelContextChars', label: '上下文预算', unit: '字符',
        hint: '发给哨兵的原始日志数据包总字符数（含协议头），超出按配额截断。',
      },
    ],
  },
  {
    id: 'heartbeat',
    title: '进度心跳',
    description: '默认开启的纯本地催办：只读原始会话日志，不调用模型，提醒协调者向源主会话阶段汇报或说明卡点。不阻塞、不取消、不改变任务状态。',
    fields: [
      {
        kind: 'switch', key: 'progressHeartbeat', label: '启用进度心跳',
        hint: '默认开启；纯本地读取日志并催办，不调用模型。与独立哨兵任一开启都会运行共享巡检。',
      },
      {
        kind: 'decimal', key: 'progressHeartbeatMinutes', label: '阶段汇报阈值', unit: '分钟',
        hint: '距派发或最近一次成功对外汇报满该时长，且有尚未催过的确认进展时，催协调者阶段汇报。',
      },
      {
        kind: 'decimal', key: 'progressStallMinutes', label: '停滞催办阈值', unit: '分钟',
        hint: '无确认进展满该时长时催一次说明卡点；不判定卡死或死锁。',
      },
      {
        kind: 'decimal', key: 'progressCooldownMinutes', label: '催办冷却基数', unit: '分钟',
        hint: '同一无汇报间隔内的冷却基数，后续等待逐次加倍；成功对外汇报才清零。',
      },
    ],
  },
]

interface SettingsFormProps<F extends Record<string, FieldValue>> {
  readonly form: ConfigForm<unknown>
  readonly model: FormModel<F>
  readonly defaults: F
  readonly groups: readonly GroupMeta<F>[]
  readonly scopeName: string
  readonly unavailableText: string
  readonly emptyText: string
}

interface EditState<F extends Record<string, FieldValue>> {
  readonly revision: number | undefined
  readonly draft: DraftOf<F>
  readonly resetKeys: readonly (keyof F & string)[]
}

const inputId = (key: string): string => `orch-setting-${key}`

function SettingsForm<F extends Record<string, FieldValue>>({
  form, model, defaults, groups, scopeName, unavailableText, emptyText,
}: SettingsFormProps<F>) {
  const subscribe = useCallback((onChange: () => void) => form.subscribe(onChange), [form])
  const snapshot = useSyncExternalStore(subscribe, () => form.getSnapshot())
  const fields = model.readFields(snapshot.value)
  const [edit, setEdit] = useState<EditState<F>>()
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<string>()
  const [noticeFailed, setNoticeFailed] = useState(false)

  const draft = edit?.draft ?? (fields === undefined ? undefined : model.draftOf(fields))
  const values: DraftOf<F> = draft ?? model.draftOf(defaults)
  const resetKeys = edit?.resetKeys ?? []
  const parsed = draft === undefined ? undefined : model.parseDraft(draft)
  const errors: DraftErrors<F> = parsed !== undefined && !parsed.ok ? parsed.errors : {}
  const invalidCount = Object.keys(errors).length
  const ops = fields !== undefined && draft !== undefined && parsed !== undefined && parsed.ok
    ? model.saveOps(fields, draft, resetKeys)
    : []
  const dirty = invalidCount > 0 || ops.length > 0
  const revision = edit?.revision ?? snapshot.revision
  const ready = snapshot.status === 'ready' && fields !== undefined && draft !== undefined
  const editable = ready && snapshot.writable && revision !== undefined && !saving
  const canSave = editable && dirty && invalidCount === 0

  const update = (key: keyof F & string, value: boolean | string): void => {
    if (!editable) return
    setNotice(undefined)
    setEdit((previous) => {
      const current = previous?.draft ?? values
      return {
        revision: previous?.revision ?? snapshot.revision,
        draft: { ...current, [key]: value } as DraftOf<F>,
        resetKeys: (previous?.resetKeys ?? []).filter(item => item !== key),
      }
    })
  }

  const stageDefaults = (): void => {
    if (!editable) return
    setNotice(undefined)
    setEdit(previous => ({
      revision: previous?.revision ?? snapshot.revision,
      draft: model.draftOf(defaults),
      resetKeys: model.editableKeys,
    }))
  }

  const save = async (): Promise<void> => {
    if (!canSave || revision === undefined) return
    setSaving(true)
    setNotice(undefined)
    try {
      const accepted = await form.mutate(ops, revision)
      if (accepted) {
        const restored = ops.filter(op => op.op === 'unset').length
        setEdit(undefined)
        setNotice(restored > 0 ? `已保存，立即生效；${restored} 项已恢复默认。` : '已保存，立即生效。')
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

  const renderField = (field: FieldMeta<F>) => {
    const id = inputId(field.key)
    const raw = values[field.key]
    if (field.kind === 'switch') {
      const labelId = `${id}-label`
      const checked = Boolean(raw)
      return (
        <div className="orch-settings-field" key={field.key}>
          <div className="orch-settings-row">
            <div className="orch-settings-copy">
              <span className="orch-settings-label" id={labelId}>{field.label}</span>
              <span className="orch-settings-hint" id={`${id}-hint`}>{field.hint}</span>
            </div>
            <button
              type="button"
              role="switch"
              className="orch-settings-switch"
              data-on={checked}
              aria-checked={checked}
              aria-labelledby={labelId}
              aria-describedby={`${id}-hint`}
              disabled={!editable}
              onClick={() => { update(field.key, !checked) }}
            >
              <span className="orch-settings-knob" />
            </button>
          </div>
        </div>
      )
    }
    const error = errors[field.key]
    return (
      <div className="orch-settings-field" key={field.key}>
        <label className="orch-settings-row" htmlFor={id}>
          <span className="orch-settings-copy">
            <span className="orch-settings-label">{field.label}</span>
            <span className="orch-settings-hint">{field.hint}</span>
          </span>
          <span className="orch-settings-inputWrap">
            <input
              id={id}
              className="orch-settings-input"
              type="number"
              inputMode={field.kind === 'decimal' ? 'decimal' : 'numeric'}
              step={field.kind === 'decimal' ? 'any' : '1'}
              value={typeof raw === 'string' || typeof raw === 'number' ? raw : ''}
              disabled={!editable}
              aria-invalid={error === undefined ? undefined : true}
              aria-describedby={error === undefined ? undefined : `${id}-error`}
              onChange={(event) => { update(field.key, event.target.value) }}
            />
            <span className="orch-settings-unit" aria-hidden="true">{field.unit}</span>
          </span>
        </label>
        {error === undefined ? null : (
          <p className="orch-settings-fieldError" id={`${id}-error`} role="alert">{error}</p>
        )}
      </div>
    )
  }

  const hint = invalidCount > 0
    ? `有 ${invalidCount} 项输入无效，修正后才能保存。`
    : resetKeys.length > 0
      ? `恢复默认已暂存 ${resetKeys.length} 项，保存后才写入并按宿主默认处理。`
      : dirty ? '有未保存的更改' : ''
  const statusText = notice ?? hint
  const statusFailed = noticeFailed || (notice === undefined && invalidCount > 0)

  return (
    <>
      {!ready ? (
        <section className="orch-settings-card orch-settings-stateCard">
          {snapshot.status === 'loading' ? <p className="orch-settings-state">正在读取宿主配置…</p> : null}
          {snapshot.status === 'unavailable' ? <p className="orch-settings-state">{unavailableText}</p> : null}
          {snapshot.status === 'ready' ? <p className="orch-settings-state">{emptyText}</p> : null}
        </section>
      ) : null}
      {ready ? groups.map(group => {
        const titleId = `orch-settings-${group.id}-title`
        return (
          <section className="orch-settings-card" aria-labelledby={titleId} key={group.id}>
            <header className="orch-settings-head">
              <h2 className="orch-settings-title" id={titleId}>{group.title}</h2>
              <p className="orch-settings-description">{group.description}</p>
            </header>
            <div className="orch-settings-fields">
              {group.fields.map(renderField)}
            </div>
          </section>
        )
      }) : null}
      {snapshot.status === 'ready' && !snapshot.writable
        ? <p className="orch-settings-state">宿主当前为只读模式，设置不可修改。</p>
        : null}
      <footer className="orch-settings-card orch-settings-foot" aria-label={`${scopeName}设置操作`}>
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
            disabled={!editable}
            title="把本组字段暂存为默认值；保存时才用 unset 恢复宿主默认。"
            aria-label={`恢复默认${scopeName}设置`}
            onClick={stageDefaults}
          >
            恢复默认
          </button>
          <button
            type="button"
            className="orch-settings-save"
            disabled={!canSave}
            aria-label={`保存${scopeName}设置`}
            onClick={() => { void save() }}
          >
            {saving ? '保存中…' : '保存'}
          </button>
        </span>
      </footer>
    </>
  )
}

export function OrchestratorSettings({ watchdogForm, sentinelForm, presetForm, loadCatalog }: {
  readonly watchdogForm: ConfigForm<unknown>
  readonly sentinelForm: ConfigForm<unknown>
  readonly presetForm?: ConfigForm<unknown>
  readonly loadCatalog?: () => Promise<CatalogState>
}) {
  return (
    <div className="orch-settings">
      <style>{CSS}</style>
      <SettingsForm
        form={watchdogForm}
        model={WATCHDOG_MODEL}
        defaults={DEFAULT_WATCHDOG_FIELDS}
        groups={WATCHDOG_GROUPS}
        scopeName="看门狗与派发并发"
        unavailableText="当前宿主没有暴露编排设置。启用插件并重载后再试。"
        emptyText="暂无可编辑的编排配置。"
      />
      <SettingsForm
        form={sentinelForm}
        model={SENTINEL_MODEL}
        defaults={DEFAULT_SENTINEL_FIELDS}
        groups={SENTINEL_GROUPS}
        scopeName="哨兵与心跳"
        unavailableText="当前宿主没有暴露哨兵与心跳设置。启用或更新插件并重载后再试。"
        emptyText="暂无可编辑的哨兵与心跳配置。"
      />
      <PresetModelsForm form={presetForm ?? watchdogForm} loadCatalog={loadCatalog} />
    </div>
  )
}
