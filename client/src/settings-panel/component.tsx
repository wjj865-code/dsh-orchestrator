// 设置页「智能编排」：只编辑看门狗三项；读写全部走宿主 configForms，不直接碰 profile patch。
import { useCallback, useState, useSyncExternalStore } from 'react'
import type { ConfigForm } from '../types.ts'
import { dirtyOps, draftOf, isConflict, messageOf, parseDraft, readFields } from './model.ts'
import type { WatchdogDraft } from './model.ts'

const EMPTY_DRAFT: WatchdogDraft = {
  idleWatchdog: false,
  idleWatchdogMinutes: '',
  idleWatchdogIntervalMinutes: '',
}

const CSS = `
.orch-settings{padding:24px 28px 32px;max-width:720px;color:var(--dsw-alias-label-primary);font-family:var(--dsw-font-family)}
.orch-settings-card{border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);padding:20px 24px 16px}
.orch-settings-head{display:flex;flex-direction:column;gap:4px;margin-bottom:18px}
.orch-settings-title{margin:0;font-size:16px;font-weight:600;line-height:24px}
.orch-settings-description{margin:0;color:var(--dsw-alias-label-secondary,#55585f);font-size:13px;line-height:20px}
.orch-settings-fields{display:flex;flex-direction:column;gap:16px;padding:4px 0 18px}
.orch-settings-row{display:flex;align-items:center;justify-content:space-between;gap:24px;margin:0}
.orch-settings-copy{display:flex;flex-direction:column;gap:2px;min-width:0}
.orch-settings-label{font-size:14px;line-height:22px;font-weight:500}
.orch-settings-hint{color:var(--dsw-alias-label-tertiary,#8a8f99);font-size:12px;line-height:18px}
.orch-settings-inputWrap{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto}
.orch-settings-input{width:88px;height:32px;padding:0 8px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;font:inherit;font-size:13px;font-variant-numeric:tabular-nums;transition:border-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}
.orch-settings-input:hover:not(:disabled){border-color:var(--dsw-alias-border-l3,rgba(0,0,0,.18))}
.orch-settings-input:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:1px}
.orch-settings-input:disabled{opacity:.55;cursor:not-allowed}
.orch-settings-unit{color:var(--dsw-alias-label-tertiary,#8a8f99);font-size:12px}
.orch-settings-switch{position:relative;flex:0 0 auto;width:36px;height:20px;padding:0;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:999px;background:var(--dsw-alias-bg-layer-2,#f2f3f5);cursor:pointer;transition:background-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease),border-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}
.orch-settings-switch:disabled{opacity:.5;cursor:not-allowed}
.orch-settings-switch:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:2px}
.orch-settings-switch[data-on='true']{border-color:transparent;background:var(--dsw-alias-state-business-primary,#4d6bfe)}
.orch-settings-knob{position:absolute;top:2px;left:2px;width:14px;height:14px;border-radius:50%;background:#fff;transition:transform var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}
.orch-settings-switch[data-on='true'] .orch-settings-knob{transform:translateX(16px)}
.orch-settings-state,.orch-settings-error{margin:0 0 12px;font-size:13px;line-height:20px;color:var(--dsw-alias-label-tertiary,#8a8f99)}
.orch-settings-error{color:var(--dsw-alias-state-error-primary,#ec1313)}
.orch-settings-foot{display:flex;align-items:center;justify-content:space-between;gap:16px;padding-top:16px;border-top:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1))}
.orch-settings-notice{color:var(--dsw-alias-label-tertiary,#8a8f99);font-size:12px;line-height:18px}
.orch-settings-notice.is-error{color:var(--dsw-alias-state-error-primary,#ec1313)}
.orch-settings-save{height:32px;padding:0 16px;border:0;border-radius:8px;background:var(--dsw-alias-state-business-primary,#4d6bfe);color:#fff;font:inherit;font-size:13px;font-weight:500;cursor:pointer;transition:filter var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease),opacity var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}
.orch-settings-save:hover:not(:disabled){filter:brightness(.95)}
.orch-settings-save:active:not(:disabled){filter:brightness(.9)}
.orch-settings-save:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:2px}
.orch-settings-save:disabled{opacity:.45;cursor:not-allowed}
@media (prefers-reduced-motion:reduce){.orch-settings *{transition:none}}
`

const SWITCH_LABEL_ID = 'orch-watchdog-enabled'
const IDLE_INPUT_ID = 'orch-watchdog-idle'
const INTERVAL_INPUT_ID = 'orch-watchdog-interval'

export interface WatchdogSettingsProps {
  readonly form: ConfigForm<unknown>
}

interface EditState {
  readonly revision: number | undefined
  readonly draft: WatchdogDraft
}

export function WatchdogSettings({ form }: WatchdogSettingsProps) {
  const subscribe = useCallback((onChange: () => void) => form.subscribe(onChange), [form])
  const snapshot = useSyncExternalStore(subscribe, () => form.getSnapshot())
  const fields = readFields(snapshot.value)
  const [edit, setEdit] = useState<EditState>()
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<string>()
  const [noticeFailed, setNoticeFailed] = useState(false)

  const draft = edit?.draft ?? (fields === undefined ? undefined : draftOf(fields))
  const values = draft ?? EMPTY_DRAFT
  const parsed = draft === undefined ? undefined : parseDraft(draft)
  const error = parsed !== undefined && !parsed.ok ? parsed.error : undefined
  const ops = fields !== undefined && draft !== undefined && parsed !== undefined && parsed.ok
    ? dirtyOps(fields, draft)
    : []
  const dirty = error !== undefined || ops.length > 0
  const revision = edit?.revision ?? snapshot.revision
  const ready = snapshot.status === 'ready' && fields !== undefined && draft !== undefined
  const editable = ready && snapshot.writable && revision !== undefined && !saving
  const canSave = editable && dirty && error === undefined

  const update = (patch: Partial<WatchdogDraft>): void => {
    if (!editable) return
    setNotice(undefined)
    setEdit(previous => ({
      revision: previous?.revision ?? snapshot.revision,
      draft: { ...values, ...patch },
    }))
  }

  const save = async (): Promise<void> => {
    if (!canSave || parsed === undefined || !parsed.ok || revision === undefined) return
    setSaving(true)
    setNotice(undefined)
    try {
      const accepted = await form.mutate(ops, revision)
      if (accepted) {
        setEdit(undefined)
        setNotice('已保存，立即生效。')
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

  return (
    <div className="orch-settings">
      <style>{CSS}</style>
      <section className="orch-settings-card" aria-labelledby="orch-settings-title">
        <header className="orch-settings-head">
          <h2 className="orch-settings-title" id="orch-settings-title">看门狗</h2>
          <p className="orch-settings-description">子代理长时间没有活动时，向协调者发一次提醒。只提醒，不取消任务。</p>
        </header>
        {snapshot.status === 'loading' ? <p className="orch-settings-state">正在读取宿主配置…</p> : null}
        {snapshot.status === 'unavailable'
          ? <p className="orch-settings-state">当前宿主没有暴露编排设置。启用插件并重载后再试。</p>
          : null}
        {snapshot.status === 'ready' && !ready ? <p className="orch-settings-state">暂无可编辑的看门狗配置。</p> : null}
        {ready ? (
          <div className="orch-settings-fields">
            <div className="orch-settings-row">
              <div className="orch-settings-copy">
                <span className="orch-settings-label" id={SWITCH_LABEL_ID}>启用空闲看门狗</span>
                <span className="orch-settings-hint">关闭后不再发送空闲提醒。</span>
              </div>
              <button
                type="button"
                role="switch"
                className="orch-settings-switch"
                data-on={values.idleWatchdog}
                aria-checked={values.idleWatchdog}
                aria-labelledby={SWITCH_LABEL_ID}
                disabled={!editable}
                onClick={() => { update({ idleWatchdog: !values.idleWatchdog }) }}
              >
                <span className="orch-settings-knob" />
              </button>
            </div>
            <label className="orch-settings-row" htmlFor={IDLE_INPUT_ID}>
              <span className="orch-settings-copy">
                <span className="orch-settings-label">空闲阈值</span>
                <span className="orch-settings-hint">分钟；允许小数，例如 0.25 = 15 秒。</span>
              </span>
              <span className="orch-settings-inputWrap">
                <input
                  id={IDLE_INPUT_ID}
                  className="orch-settings-input"
                  type="number"
                  inputMode="decimal"
                  step="any"
                  value={values.idleWatchdogMinutes}
                  disabled={!editable}
                  aria-invalid={error === undefined ? undefined : true}
                  onChange={event => { update({ idleWatchdogMinutes: event.target.value }) }}
                />
                <span className="orch-settings-unit" aria-hidden="true">分钟</span>
              </span>
            </label>
            <label className="orch-settings-row" htmlFor={INTERVAL_INPUT_ID}>
              <span className="orch-settings-copy">
                <span className="orch-settings-label">巡检间隔</span>
                <span className="orch-settings-hint">两次扫描之间的等待时间，允许小数。</span>
              </span>
              <span className="orch-settings-inputWrap">
                <input
                  id={INTERVAL_INPUT_ID}
                  className="orch-settings-input"
                  type="number"
                  inputMode="decimal"
                  step="any"
                  value={values.idleWatchdogIntervalMinutes}
                  disabled={!editable}
                  aria-invalid={error === undefined ? undefined : true}
                  onChange={event => { update({ idleWatchdogIntervalMinutes: event.target.value }) }}
                />
                <span className="orch-settings-unit" aria-hidden="true">分钟</span>
              </span>
            </label>
          </div>
        ) : null}
        {error !== undefined ? <p className="orch-settings-error" role="alert">{error}</p> : null}
        {snapshot.status === 'ready' && !snapshot.writable
          ? <p className="orch-settings-state">宿主当前为只读模式，设置不可修改。</p>
          : null}
        <footer className="orch-settings-foot">
          <span
            className={noticeFailed ? 'orch-settings-notice is-error' : 'orch-settings-notice'}
            role="status"
          >
            {notice ?? (dirty ? '有未保存的更改' : '')}
          </span>
          <button
            type="button"
            className="orch-settings-save"
            disabled={!canSave}
            onClick={() => { void save() }}
          >
            {saving ? '保存中…' : '保存'}
          </button>
        </footer>
      </section>
    </div>
  )
}