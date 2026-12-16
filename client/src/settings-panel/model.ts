// 设置页纯逻辑：按配置所属插件行（orchestrator / orch-sentinel-runtime）各自建模型；不依赖 React 或宿主运行时。
import type { SettingsPathOp } from '../types.ts'

export type WatchdogFields = {
  readonly idleWatchdog: boolean
  readonly idleWatchdogMinutes: number
  readonly idleWatchdogIntervalMinutes: number
}

export type SentinelFields = {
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
}

export type FieldValue = boolean | number
export type DraftOf<F> = { readonly [K in keyof F]: F[K] extends boolean ? boolean : string }
export type DraftErrors<F> = Partial<Record<keyof F & string, string>>
export type DraftParse<F> =
  | { readonly ok: true; readonly fields: F }
  | { readonly ok: false; readonly errors: DraftErrors<F> }

interface FormSpec<F extends Record<string, FieldValue>> {
  readonly keys: readonly (keyof F & string)[]
  readonly booleanKeys: readonly (keyof F & string)[]
  readonly decimalKeys: readonly (keyof F & string)[]
  readonly integerKeys: readonly (keyof F & string)[]
  readonly decimalLabels: Readonly<Record<string, string>>
  readonly integerLabels: Readonly<Record<string, string>>
}

export interface FormModel<F extends Record<string, FieldValue>> {
  readonly editableKeys: readonly (keyof F & string)[]
  /** 只接受该 owner 的全部键；任一缺失或不符合运行端口径都按空态处理，其它键留给另一张表单或 YAML。 */
  readonly readFields: (value: unknown) => F | undefined
  /** 数字转输入框文本，保留用户可见的小数（0.25 不会变成 0.3）。 */
  readonly draftOf: (fields: F) => DraftOf<F>
  /** 收集全部字段错误而非遇错即停，界面逐项标注且非法草稿不产生写入。 */
  readonly parseDraft: (draft: DraftOf<F>) => DraftParse<F>
  /** resetKeys 仍保留重置意图的键发 unset；用户重新改过的键只在与快照不同时发 set。 */
  readonly saveOps: (base: F, draft: DraftOf<F>, resetKeys?: readonly (keyof F & string)[]) => SettingsPathOp[]
  /** 无重置意图时仅提交变化字段；非法草稿不产生 ops。 */
  readonly dirtyOps: (base: F, draft: DraftOf<F>) => SettingsPathOp[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const positiveNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined

const positiveInteger = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined

const textNumber = (text: string): number | undefined => {
  const trimmed = text.trim()
  if (trimmed === '') return undefined
  const number = Number(trimmed)
  return Number.isFinite(number) && number > 0 ? number : undefined
}

const defineForm = <F extends Record<string, FieldValue>>(spec: FormSpec<F>): FormModel<F> => {
  const readFields = (value: unknown): F | undefined => {
    if (!isRecord(value)) return undefined
    const fields: Record<string, unknown> = {}
    for (const key of spec.booleanKeys) {
      if (typeof value[key] !== 'boolean') return undefined
      fields[key] = value[key]
    }
    for (const key of spec.decimalKeys) {
      const number = positiveNumber(value[key])
      if (number === undefined) return undefined
      fields[key] = number
    }
    for (const key of spec.integerKeys) {
      const number = positiveInteger(value[key])
      if (number === undefined) return undefined
      fields[key] = number
    }
    return fields as unknown as F
  }

  const draftOf = (fields: F): DraftOf<F> => {
    const draft: Record<string, boolean | string> = {}
    for (const key of spec.keys) {
      const value = fields[key]
      draft[key] = typeof value === 'boolean' ? value : String(value)
    }
    return draft as unknown as DraftOf<F>
  }

  const parseDraft = (draft: DraftOf<F>): DraftParse<F> => {
    const errors: Record<string, string> = {}
    const fields: Record<string, unknown> = {}
    for (const key of spec.booleanKeys) fields[key] = draft[key]
    for (const key of spec.decimalKeys) {
      const number = textNumber(String(draft[key]))
      if (number === undefined) errors[key] = `${spec.decimalLabels[key] ?? key}需为大于 0 的有限数字（分钟）。`
      else fields[key] = number
    }
    for (const key of spec.integerKeys) {
      const number = textNumber(String(draft[key]))
      if (number === undefined || !Number.isSafeInteger(number)) errors[key] = `${spec.integerLabels[key] ?? key}需为正整数。`
      else fields[key] = number
    }
    return Object.keys(errors).length > 0
      ? { ok: false, errors: errors as DraftErrors<F> }
      : { ok: true, fields: fields as unknown as F }
  }

  const saveOps = (
    base: F,
    draft: DraftOf<F>,
    resetKeys: readonly (keyof F & string)[] = [],
  ): SettingsPathOp[] => {
    const parsed = parseDraft(draft)
    if (!parsed.ok) return []
    const reset = new Set<string>(resetKeys)
    const ops: SettingsPathOp[] = []
    for (const key of spec.keys) {
      if (reset.has(key)) {
        ops.push({ op: 'unset', path: [key] })
        continue
      }
      const current = parsed.fields[key]
      if (current !== base[key]) ops.push({ op: 'set', path: [key], value: current })
    }
    return ops
  }

  return {
    editableKeys: spec.keys,
    readFields,
    draftOf,
    parseDraft,
    saveOps,
    dirtyOps: (base, draft) => saveOps(base, draft),
  }
}

export const WATCHDOG_MODEL = defineForm<WatchdogFields>({
  keys: ['idleWatchdog', 'idleWatchdogMinutes', 'idleWatchdogIntervalMinutes'],
  booleanKeys: ['idleWatchdog'],
  decimalKeys: ['idleWatchdogMinutes', 'idleWatchdogIntervalMinutes'],
  integerKeys: [],
  decimalLabels: {
    idleWatchdogMinutes: '空闲阈值',
    idleWatchdogIntervalMinutes: '巡检间隔',
  },
  integerLabels: {},
})

export const SENTINEL_MODEL = defineForm<SentinelFields>({
  keys: [
    'sentinel', 'sentinelIntervalMinutes', 'sentinelMinAgeMinutes', 'sentinelRecheckMinutes',
    'sentinelStallMinutes', 'sentinelDuplicateMinutes', 'sentinelMaxAuditsPerHour',
    'sentinelMaxNoticesPerHour', 'sentinelContextChars',
    'progressHeartbeat', 'progressHeartbeatMinutes', 'progressStallMinutes',
    'progressCooldownMinutes', 'progressSourceNotice',
  ],
  booleanKeys: ['sentinel', 'progressHeartbeat', 'progressSourceNotice'],
  decimalKeys: [
    'sentinelIntervalMinutes', 'sentinelMinAgeMinutes', 'sentinelRecheckMinutes',
    'sentinelStallMinutes', 'sentinelDuplicateMinutes',
    'progressHeartbeatMinutes', 'progressStallMinutes', 'progressCooldownMinutes',
  ],
  integerKeys: ['sentinelMaxAuditsPerHour', 'sentinelMaxNoticesPerHour', 'sentinelContextChars'],
  decimalLabels: {
    sentinelIntervalMinutes: '共享巡检间隔',
    sentinelMinAgeMinutes: '首次审阅等待',
    sentinelRecheckMinutes: '有新进展后的再审间隔',
    sentinelStallMinutes: '停滞审视阈值',
    sentinelDuplicateMinutes: '同类提醒冷却',
    progressHeartbeatMinutes: '阶段汇报阈值',
    progressStallMinutes: '停滞催办阈值',
    progressCooldownMinutes: '催办冷却基数',
  },
  integerLabels: {
    sentinelMaxAuditsPerHour: '每小时审视上限',
    sentinelMaxNoticesPerHour: '每小时提醒上限',
    sentinelContextChars: '上下文预算',
  },
})

/** 宿主冲突：SettingsConflictError 带 SETTINGS_CONFLICT；Remote 层可能改写成 settings/conflict。 */
export const isConflict = (error: unknown): boolean => {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  if (code === 'SETTINGS_CONFLICT' || code === 'settings/conflict') return true
  return /SETTINGS_CONFLICT|settings\/conflict/.test(String((error as { message?: unknown }).message ?? ''))
}

export const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)
