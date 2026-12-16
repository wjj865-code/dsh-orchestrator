// 独立轻量哨兵插件入口：自有配置与生命周期，只在事件服务可用时创建共享的哨兵/进度心跳运行时。
// 旧版把 14 个键写在 orchestrator 行覆盖里；新行优先读自己的配置，缺失键回落旧行并可经宿主 configEditor 迁移。
import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import type { Context, LoaderEntry } from './context.ts'
import { PROGRESS_HEARTBEAT_DEFAULTS } from './progress-watch.ts'
import { createSentinel } from './sentinel.ts'
import type { SentinelRuntime } from './sentinel.ts'
import { SENTINEL_DEFAULTS } from './sentinel-policy.ts'
import { unwrapVolatileConfig } from './volatile-config.ts'

export const name = 'dsh-orchestrator-sentinel'
export const inject: string[] = []

export const sentinelConfigSchema = z.object({
  sentinel: z.boolean().default(SENTINEL_DEFAULTS.sentinel),
  sentinelIntervalMinutes: z.number().positive().default(SENTINEL_DEFAULTS.sentinelIntervalMinutes),
  sentinelMinAgeMinutes: z.number().positive().default(SENTINEL_DEFAULTS.sentinelMinAgeMinutes),
  sentinelRecheckMinutes: z.number().positive().default(SENTINEL_DEFAULTS.sentinelRecheckMinutes),
  sentinelStallMinutes: z.number().positive().default(SENTINEL_DEFAULTS.sentinelStallMinutes),
  sentinelDuplicateMinutes: z.number().positive().default(SENTINEL_DEFAULTS.sentinelDuplicateMinutes),
  sentinelMaxAuditsPerHour: z.number().int().positive().default(SENTINEL_DEFAULTS.sentinelMaxAuditsPerHour),
  sentinelMaxNoticesPerHour: z.number().int().positive().default(SENTINEL_DEFAULTS.sentinelMaxNoticesPerHour),
  sentinelContextChars: z.number().int().positive().default(SENTINEL_DEFAULTS.sentinelContextChars),
  progressHeartbeat: z.boolean().default(PROGRESS_HEARTBEAT_DEFAULTS.progressHeartbeat),
  progressHeartbeatMinutes: z.number().positive().default(PROGRESS_HEARTBEAT_DEFAULTS.progressHeartbeatMinutes),
  progressStallMinutes: z.number().positive().default(PROGRESS_HEARTBEAT_DEFAULTS.progressStallMinutes),
  progressCooldownMinutes: z.number().positive().default(PROGRESS_HEARTBEAT_DEFAULTS.progressCooldownMinutes),
  progressSourceNotice: z.boolean().default(PROGRESS_HEARTBEAT_DEFAULTS.progressSourceNotice),
})
export type SentinelConfig = z.infer<typeof sentinelConfigSchema>

/** 宿主设置面板的 schema；volatile 字段允许 loader 在不重挂插件的情况下热更新。 */
export const Config = Schema.object({
  sentinel: Schema.boolean().default(SENTINEL_DEFAULTS.sentinel).volatile(),
  sentinelIntervalMinutes: Schema.number().default(SENTINEL_DEFAULTS.sentinelIntervalMinutes).volatile(),
  sentinelMinAgeMinutes: Schema.number().default(SENTINEL_DEFAULTS.sentinelMinAgeMinutes).volatile(),
  sentinelRecheckMinutes: Schema.number().default(SENTINEL_DEFAULTS.sentinelRecheckMinutes).volatile(),
  sentinelStallMinutes: Schema.number().default(SENTINEL_DEFAULTS.sentinelStallMinutes).volatile(),
  sentinelDuplicateMinutes: Schema.number().default(SENTINEL_DEFAULTS.sentinelDuplicateMinutes).volatile(),
  sentinelMaxAuditsPerHour: Schema.number().default(SENTINEL_DEFAULTS.sentinelMaxAuditsPerHour).volatile(),
  sentinelMaxNoticesPerHour: Schema.number().default(SENTINEL_DEFAULTS.sentinelMaxNoticesPerHour).volatile(),
  sentinelContextChars: Schema.number().default(SENTINEL_DEFAULTS.sentinelContextChars).volatile(),
  progressHeartbeat: Schema.boolean().default(PROGRESS_HEARTBEAT_DEFAULTS.progressHeartbeat).volatile(),
  progressHeartbeatMinutes: Schema.number().default(PROGRESS_HEARTBEAT_DEFAULTS.progressHeartbeatMinutes).volatile(),
  progressStallMinutes: Schema.number().default(PROGRESS_HEARTBEAT_DEFAULTS.progressStallMinutes).volatile(),
  progressCooldownMinutes: Schema.number().default(PROGRESS_HEARTBEAT_DEFAULTS.progressCooldownMinutes).volatile(),
  progressSourceNotice: Schema.boolean().default(PROGRESS_HEARTBEAT_DEFAULTS.progressSourceNotice).volatile(),
}).loose()

const CONFIG_KEYS = Object.keys(sentinelConfigSchema.shape) as ReadonlyArray<keyof SentinelConfig>
const ORCHESTRATOR_ID = 'orchestrator'

type RawConfig = Record<string, unknown>

const isRecord = (value: unknown): value is RawConfig =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const pickConfigKeys = (raw: unknown): RawConfig => {
  if (!isRecord(raw)) return {}
  const picked: RawConfig = {}
  for (const key of CONFIG_KEYS) if (raw[key] !== undefined) picked[key] = raw[key]
  return picked
}

const errorMessageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

const loaderEntries = (ctx: Context): LoaderEntry[] => {
  try {
    const loader = (ctx as unknown as { loader?: { entries?: () => Iterable<LoaderEntry> } }).loader
    return loader?.entries === undefined ? [] : [...loader.entries()]
  } catch { return [] }
}

const legacyEntryOf = (ctx: Context): LoaderEntry | undefined =>
  loaderEntries(ctx).find(entry => entry.options.id === ORCHESTRATOR_ID && !entry.options.group)

interface ConfigEditorLike {
  editRow?: (entry: LoaderEntry, change: (current: RawConfig, inherited: RawConfig) => RawConfig) => Promise<void>
}

const configEditorOf = (ctx: Context): ConfigEditorLike | undefined => {
  try {
    const editor = (ctx as unknown as { get?: (key: string) => unknown }).get?.('configEditor')
    return typeof editor === 'object' && editor !== null && typeof Reflect.get(editor, 'editRow') === 'function'
      ? editor as ConfigEditorLike
      : undefined
  } catch { return undefined }
}

export function apply(ctx: Context, rawConfig: unknown = {}): void {
  const warn = (message: string): void => { try { ctx.logger?.warn?.(message) } catch { /* 忽略 */ } }
  const ownEntry = (): LoaderEntry | undefined => {
    try { return ctx.fiber?.entry } catch { return undefined }
  }
  // 经宿主 Loader 挂载时 options.config 才是用户显式写入的原始层；直接调用 apply 时入参即显式配置。
  const ownRaw = (): unknown => {
    const entry = ownEntry()
    return entry === undefined ? unwrapVolatileConfig(rawConfig) : entry.options.config ?? {}
  }
  const legacyRaw = (): RawConfig => {
    const entry = legacyEntryOf(ctx)
    return entry === undefined ? {} : pickConfigKeys(entry.options.config)
  }
  const parseConfig = (): SentinelConfig => {
    const merged = { ...legacyRaw(), ...pickConfigKeys(ownRaw()) }
    const parsed = sentinelConfigSchema.safeParse(merged)
    if (parsed.success) return parsed.data
    warn(`sentinel: 哨兵与心跳配置非法，已回落默认值：${parsed.error.issues.map(issue => issue.message).join('；')}`)
    return sentinelConfigSchema.parse({})
  }
  const getConfig = (): SentinelConfig => parseConfig()

  let runtime: SentinelRuntime | undefined
  const stopRuntime = (): void => {
    if (runtime === undefined) return
    runtime.stop()
    runtime = undefined
  }
  const syncRuntime = (): void => {
    const current = getConfig()
    if (!current.sentinel && !current.progressHeartbeat) {
      stopRuntime()
      return
    }
    if (ctx.on === undefined) {
      warn('sentinel: 事件服务不可用，哨兵与进度心跳未启用（无法热更新关闭与卸载清理）')
      return
    }
    if (runtime !== undefined) return
    try {
      runtime = createSentinel(ctx, {
        enabled: () => getConfig().sentinel,
        heartbeatEnabled: () => getConfig().progressHeartbeat,
        intervalMs: () => getConfig().sentinelIntervalMinutes * 60_000,
        minAgeMs: () => getConfig().sentinelMinAgeMinutes * 60_000,
        recheckMs: () => getConfig().sentinelRecheckMinutes * 60_000,
        stallMs: () => getConfig().sentinelStallMinutes * 60_000,
        duplicateMs: () => getConfig().sentinelDuplicateMinutes * 60_000,
        maxAuditsPerHour: () => getConfig().sentinelMaxAuditsPerHour,
        maxNoticesPerHour: () => getConfig().sentinelMaxNoticesPerHour,
        contextChars: () => getConfig().sentinelContextChars,
        progressHeartbeatMs: () => getConfig().progressHeartbeatMinutes * 60_000,
        progressStallMs: () => getConfig().progressStallMinutes * 60_000,
        progressCooldownMs: () => getConfig().progressCooldownMinutes * 60_000,
        progressSourceNotice: () => getConfig().progressSourceNotice,
      })
    } catch (error) {
      runtime = undefined
      warn(`sentinel: 哨兵运行时初始化失败，已降级关闭：${errorMessageOf(error)}`)
    }
  }
  if (ctx.on !== undefined) {
    ctx.on('loader/volatile-update', () => { getConfig(); syncRuntime() })
  }
  syncRuntime()
  migrateLegacyConfig(ctx, ownEntry(), legacyRaw(), warn)
}

/** 把旧 orchestrator 行里的 14 键迁到新行：先写新行再清旧行，宿主支持 configEditor 时持久化；失败只 warn，运行期回落仍生效。 */
function migrateLegacyConfig(
  ctx: Context,
  ownEntry: LoaderEntry | undefined,
  legacy: RawConfig,
  warn: (message: string) => void,
): void {
  const ownKeys = Object.keys(pickConfigKeys(ownEntry?.options.config))
  const missingLegacy = Object.fromEntries(Object.entries(legacy).filter(([key]) => !ownKeys.includes(key)))
  if (ownEntry === undefined || Object.keys(legacy).length === 0) return
  const editor = configEditorOf(ctx)
  if (editor?.editRow === undefined) {
    warn('sentinel: 宿主未提供 configEditor，旧 orchestrator 行的哨兵/心跳配置仍兼容读取但未迁移到新行')
    return
  }
  const run = async (): Promise<void> => {
    const loader = (ctx as unknown as { loader?: { await?: () => Promise<void> } }).loader
    if (typeof loader?.await === 'function') await loader.await()
    if (Object.keys(missingLegacy).length > 0) {
      await editor.editRow!(ownEntry, current => ({ ...missingLegacy, ...current }))
    }
    const rootEntry = legacyEntryOf(ctx)
    if (rootEntry !== undefined) {
      await editor.editRow!(rootEntry, current => {
        const next = { ...current }
        for (const key of CONFIG_KEYS) Reflect.deleteProperty(next, key)
        return next
      })
    }
  }
  void Promise.resolve().then(run).catch(error => {
    warn(`sentinel: 旧 orchestrator 行的哨兵/心跳配置迁移失败，继续按兼容读取运行：${errorMessageOf(error)}`)
  })
}
