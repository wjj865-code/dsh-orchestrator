// 设置页纯逻辑：快照取值、草稿校验、脏字段转 path ops；不依赖 React 或宿主运行时。
import type { SettingsPathOp } from '../types.ts'

export interface WatchdogFields {
  readonly idleWatchdog: boolean
  readonly idleWatchdogMinutes: number
  readonly idleWatchdogIntervalMinutes: number
}

export interface WatchdogDraft {
  readonly idleWatchdog: boolean
  readonly idleWatchdogMinutes: string
  readonly idleWatchdogIntervalMinutes: string
}

export type DraftParse =
  | { readonly ok: true; readonly fields: WatchdogFields }
  | { readonly ok: false; readonly error: string }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const positiveNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

/** 只接受三个看门狗键；任一缺失或非法都按空态处理。 */
export const readFields = (value: unknown): WatchdogFields | undefined => {
  if (!isRecord(value)) return undefined
  const idleWatchdog = value.idleWatchdog
  const idleWatchdogMinutes = positiveNumber(value.idleWatchdogMinutes)
  const idleWatchdogIntervalMinutes = positiveNumber(value.idleWatchdogIntervalMinutes)
  if (typeof idleWatchdog !== 'boolean'
    || idleWatchdogMinutes === undefined
    || idleWatchdogIntervalMinutes === undefined) return undefined
  return { idleWatchdog, idleWatchdogMinutes, idleWatchdogIntervalMinutes }
}

/** 数字转输入框文本，保留用户可见的小数（0.25 不会变成 0.3）。 */
export const draftOf = (fields: WatchdogFields): WatchdogDraft => ({
  idleWatchdog: fields.idleWatchdog,
  idleWatchdogMinutes: String(fields.idleWatchdogMinutes),
  idleWatchdogIntervalMinutes: String(fields.idleWatchdogIntervalMinutes),
})

const positiveText = (text: string): number | undefined =>
  text.trim() === '' ? undefined : positiveNumber(Number(text))

export const parseDraft = (draft: WatchdogDraft): DraftParse => {
  const idleWatchdogMinutes = positiveText(draft.idleWatchdogMinutes)
  if (idleWatchdogMinutes === undefined) return { ok: false, error: '空闲阈值需为大于 0 的数字（分钟）。' }
  const idleWatchdogIntervalMinutes = positiveText(draft.idleWatchdogIntervalMinutes)
  if (idleWatchdogIntervalMinutes === undefined) return { ok: false, error: '巡检间隔需为大于 0 的数字（分钟）。' }
  return {
    ok: true,
    fields: { idleWatchdog: draft.idleWatchdog, idleWatchdogMinutes, idleWatchdogIntervalMinutes },
  }
}

/** 仅把与快照不同的字段转成 set ops；非法草稿不产生 ops，交给 parseDraft 报错。 */
export const dirtyOps = (base: WatchdogFields, draft: WatchdogDraft): SettingsPathOp[] => {
  const parsed = parseDraft(draft)
  if (!parsed.ok) return []
  const ops: SettingsPathOp[] = []
  if (draft.idleWatchdog !== base.idleWatchdog) {
    ops.push({ op: 'set', path: ['idleWatchdog'], value: draft.idleWatchdog })
  }
  if (parsed.fields.idleWatchdogMinutes !== base.idleWatchdogMinutes) {
    ops.push({ op: 'set', path: ['idleWatchdogMinutes'], value: parsed.fields.idleWatchdogMinutes })
  }
  if (parsed.fields.idleWatchdogIntervalMinutes !== base.idleWatchdogIntervalMinutes) {
    ops.push({ op: 'set', path: ['idleWatchdogIntervalMinutes'], value: parsed.fields.idleWatchdogIntervalMinutes })
  }
  return ops
}

/** 宿主冲突：SettingsConflictError 带 SETTINGS_CONFLICT；Remote 层可能改写成 settings/conflict。 */
export const isConflict = (error: unknown): boolean => {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  if (code === 'SETTINGS_CONFLICT' || code === 'settings/conflict') return true
  return /SETTINGS_CONFLICT|settings\/conflict/.test(String((error as { message?: unknown }).message ?? ''))
}

export const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)