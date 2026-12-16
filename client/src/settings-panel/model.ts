// 设置页纯逻辑：快照取值、草稿校验、重置意图与 path ops；不依赖 React 或宿主运行时。
import type { SettingsPathOp } from '../types.ts'

export interface SettingsFields {
  readonly idleWatchdog: boolean
  readonly idleWatchdogMinutes: number
  readonly idleWatchdogIntervalMinutes: number
  readonly sentinel: boolean
  readonly sentinelIntervalMinutes: number
  readonly sentinelMinAgeMinutes: number
  readonly sentinelRecheckMinutes: number
  readonly sentinelStallMinutes: number
  readonly sentinelDuplicateMinutes: number
  readonly sentinelMaxAuditsPerHour: number
  readonly sentinelMaxNoticesPerHour: number
  readonly sentinelContextChars: number
  readonly progressHeartbeat: boolean
  readonly progressHeartbeatMinutes: number
  readonly progressStallMinutes: number
  readonly progressCooldownMinutes: number
  readonly progressSourceNotice: boolean
  readonly maxActiveTaskSessions: number
}

export type SettingsKey = keyof SettingsFields
export type SettingsDraft = { readonly [K in SettingsKey]: SettingsFields[K] extends boolean ? boolean : string }
export type DraftErrors = Partial<Record<SettingsKey, string>>

export type DraftParse =
  | { readonly ok: true; readonly fields: SettingsFields }
  | { readonly ok: false; readonly errors: DraftErrors }

export const EDITABLE_KEYS = [
  'idleWatchdog', 'idleWatchdogMinutes', 'idleWatchdogIntervalMinutes',
  'sentinel', 'sentinelIntervalMinutes', 'sentinelMinAgeMinutes', 'sentinelRecheckMinutes',
  'sentinelStallMinutes', 'sentinelDuplicateMinutes', 'sentinelMaxAuditsPerHour',
  'sentinelMaxNoticesPerHour', 'sentinelContextChars',
  'progressHeartbeat', 'progressHeartbeatMinutes', 'progressStallMinutes',
  'progressCooldownMinutes', 'progressSourceNotice', 'maxActiveTaskSessions',
] as const satisfies readonly SettingsKey[]

export const BOOLEAN_KEYS = [
  'idleWatchdog', 'sentinel', 'progressHeartbeat', 'progressSourceNotice',
] as const satisfies readonly SettingsKey[]

export const DECIMAL_KEYS = [
  'idleWatchdogMinutes', 'idleWatchdogIntervalMinutes',
  'sentinelIntervalMinutes', 'sentinelMinAgeMinutes', 'sentinelRecheckMinutes',
  'sentinelStallMinutes', 'sentinelDuplicateMinutes',
  'progressHeartbeatMinutes', 'progressStallMinutes', 'progressCooldownMinutes',
] as const satisfies readonly SettingsKey[]

export const INTEGER_KEYS = [
  'sentinelMaxAuditsPerHour', 'sentinelMaxNoticesPerHour', 'sentinelContextChars',
  'maxActiveTaskSessions',
] as const satisfies readonly SettingsKey[]

export type BooleanKey = (typeof BOOLEAN_KEYS)[number]
export type DecimalKey = (typeof DECIMAL_KEYS)[number]
export type IntegerKey = (typeof INTEGER_KEYS)[number]

const DECIMAL_LABELS: Readonly<Record<DecimalKey, string>> = {
  idleWatchdogMinutes: '空闲阈值',
  idleWatchdogIntervalMinutes: '巡检间隔',
  sentinelIntervalMinutes: '共享巡检间隔',
  sentinelMinAgeMinutes: '首次审阅等待',
  sentinelRecheckMinutes: '有新进展后的再审间隔',
  sentinelStallMinutes: '停滞审视阈值',
  sentinelDuplicateMinutes: '同类提醒冷却',
  progressHeartbeatMinutes: '阶段汇报阈值',
  progressStallMinutes: '停滞催办阈值',
  progressCooldownMinutes: '催办冷却基数',
}

const INTEGER_LABELS: Readonly<Record<IntegerKey, string>> = {
  sentinelMaxAuditsPerHour: '每小时审视上限',
  sentinelMaxNoticesPerHour: '每小时提醒上限',
  sentinelContextChars: '上下文预算',
  maxActiveTaskSessions: '并行任务会话上限',
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const positiveNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

const positiveInteger = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined

/** 只接受 18 个可编辑键；任一缺失或不符合运行端口径都按空态处理，其它键留给 YAML。 */
export const readFields = (value: unknown): SettingsFields | undefined => {
  if (!isRecord(value)) return undefined
  const fields: Record<string, unknown> = {}
  for (const key of BOOLEAN_KEYS) {
    if (typeof value[key] !== 'boolean') return undefined
    fields[key] = value[key]
  }
  for (const key of DECIMAL_KEYS) {
    const number = positiveNumber(value[key])
    if (number === undefined) return undefined
    fields[key] = number
  }
  for (const key of INTEGER_KEYS) {
    const number = positiveInteger(value[key])
    if (number === undefined) return undefined
    fields[key] = number
  }
  return fields as unknown as SettingsFields
}

/** 数字转输入框文本，保留用户可见的小数（0.25 不会变成 0.3）。 */
export const draftOf = (fields: SettingsFields): SettingsDraft => ({
  idleWatchdog: fields.idleWatchdog,
  idleWatchdogMinutes: String(fields.idleWatchdogMinutes),
  idleWatchdogIntervalMinutes: String(fields.idleWatchdogIntervalMinutes),
  sentinel: fields.sentinel,
  sentinelIntervalMinutes: String(fields.sentinelIntervalMinutes),
  sentinelMinAgeMinutes: String(fields.sentinelMinAgeMinutes),
  sentinelRecheckMinutes: String(fields.sentinelRecheckMinutes),
  sentinelStallMinutes: String(fields.sentinelStallMinutes),
  sentinelDuplicateMinutes: String(fields.sentinelDuplicateMinutes),
  sentinelMaxAuditsPerHour: String(fields.sentinelMaxAuditsPerHour),
  sentinelMaxNoticesPerHour: String(fields.sentinelMaxNoticesPerHour),
  sentinelContextChars: String(fields.sentinelContextChars),
  progressHeartbeat: fields.progressHeartbeat,
  progressHeartbeatMinutes: String(fields.progressHeartbeatMinutes),
  progressStallMinutes: String(fields.progressStallMinutes),
  progressCooldownMinutes: String(fields.progressCooldownMinutes),
  progressSourceNotice: fields.progressSourceNotice,
  maxActiveTaskSessions: String(fields.maxActiveTaskSessions),
})

const textNumber = (text: string): number | undefined => {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  const number = Number(trimmed)
  return Number.isFinite(number) && number > 0 ? number : undefined
}

/** 收集全部字段错误而非遇错即停，界面逐项标注且非法草稿不产生写入。 */
export const parseDraft = (draft: SettingsDraft): DraftParse => {
  const errors: DraftErrors = {}
  const fields: Record<string, unknown> = {}
  for (const key of BOOLEAN_KEYS) fields[key] = draft[key]
  for (const key of DECIMAL_KEYS) {
    const number = textNumber(draft[key])
    if (number === undefined) errors[key] = `${DECIMAL_LABELS[key]}需为大于 0 的有限数字（分钟）。`
    else fields[key] = number
  }
  for (const key of INTEGER_KEYS) {
    const number = textNumber(draft[key])
    if (number === undefined || !Number.isSafeInteger(number)) errors[key] = `${INTEGER_LABELS[key]}需为正整数。`
    else fields[key] = number
  }
  return Object.keys(errors).length > 0
    ? { ok: false, errors }
    : { ok: true, fields: fields as unknown as SettingsFields }
}

/** resetKeys 仍保留重置意图的键发 unset；用户重新改过的键只在与快照不同时发 set。 */
export const saveOps = (
  base: SettingsFields,
  draft: SettingsDraft,
  resetKeys: readonly SettingsKey[] = [],
): SettingsPathOp[] => {
  const parsed = parseDraft(draft)
  if (!parsed.ok) return []
  const reset = new Set(resetKeys)
  const ops: SettingsPathOp[] = []
  for (const key of EDITABLE_KEYS) {
    if (reset.has(key)) {
      ops.push({ op: 'unset', path: [key] })
      continue
    }
    const current = parsed.fields[key]
    if (current !== base[key]) ops.push({ op: 'set', path: [key], value: current })
  }
  return ops
}

/** 无重置意图时仅提交变化字段；非法草稿不产生 ops。 */
export const dirtyOps = (base: SettingsFields, draft: SettingsDraft): SettingsPathOp[] => saveOps(base, draft)

/** 宿主冲突：SettingsConflictError 带 SETTINGS_CONFLICT；Remote 层可能改写成 settings/conflict。 */
export const isConflict = (error: unknown): boolean => {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  if (code === 'SETTINGS_CONFLICT' || code === 'settings/conflict') return true
  return /SETTINGS_CONFLICT|settings\/conflict/.test(String((error as { message?: unknown }).message ?? ''))
}

export const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
