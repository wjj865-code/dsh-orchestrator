// 独立轻量哨兵插件入口：自有配置与生命周期，只在事件服务可用时创建共享的哨兵/进度心跳运行时。
// 旧版把 14 个键写在 orchestrator 行覆盖里；新行优先读自己的配置，缺失键回落旧行并可经宿主 configEditor 迁移。
import Schema from '@deepseek-ai/schemastery'
import { z, type ZodType } from 'zod'
import type { Context, LoaderEntry } from '../host/context.ts'
import { SENTINEL_PRESET } from '../guard/guards.ts'
import { presetModelsFromRawConfig, resolvePresetRoute } from '../prompt/preset-models.ts'
import { PROGRESS_HEARTBEAT_DEFAULTS } from './progress-watch.ts'
import { createSentinel, type SentinelRuntime } from './sentinel.ts'
import { SENTINEL_DEFAULTS } from './sentinel-policy.ts'
import { parseVolatileConfig, unwrapVolatileConfig } from '../host/volatile-config.ts'

export const name = 'dsh-orchestrator-sentinel'
export const inject: string[] = []

const DEFAULTS = { ...SENTINEL_DEFAULTS, ...PROGRESS_HEARTBEAT_DEFAULTS }
const INTEGER_KEYS: ReadonlySet<string> = new Set(['sentinelMaxAuditsPerHour', 'sentinelMaxNoticesPerHour', 'sentinelContextChars'])
export type SentinelConfig = { -readonly [K in keyof typeof DEFAULTS]: typeof DEFAULTS[K] extends boolean ? boolean : number }

export const sentinelConfigSchema = z.object(Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => {
  if (typeof value === 'boolean') return [key, z.boolean().default(value)]
  const number = INTEGER_KEYS.has(key) ? z.number().int() : z.number()
  return [key, number.positive().default(value)]
}))) as unknown as ZodType<SentinelConfig>
/** 宿主设置面板的 schema；volatile 字段允许 loader 在不重挂插件的情况下热更新。 */
export const Config = Schema.object(Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => {
  return [key, typeof value === 'boolean' ? Schema.boolean().default(value).volatile() : Schema.number().default(value).volatile()]
}))).loose()

const CONFIG_KEYS = Object.keys(DEFAULTS) as ReadonlyArray<keyof SentinelConfig>
type RawConfig = Record<string, unknown>
const isRecord = (value: unknown): value is RawConfig => value !== null && typeof value === 'object' && !Array.isArray(value)

const pickConfigKeys = (raw: unknown): RawConfig => {
  const picked: RawConfig = {}
  if (isRecord(raw)) for (const key of CONFIG_KEYS) if (raw[key] !== undefined) picked[key] = raw[key]
  return picked
}

const legacyEntry = (ctx: Context): LoaderEntry | undefined => {
  try { return [...ctx.loader.entries()].find(entry => entry.options.id === 'orchestrator' && !entry.options.group) } catch { return undefined }
}

type ConfigEditorLike = { editRow?: (entry: LoaderEntry, change: (current: RawConfig, inherited: RawConfig) => RawConfig) => Promise<void> }

export function apply(ctx: Context, rawConfig: unknown = {}): void {
  const warn = (message: string): void => { try { ctx.logger?.warn?.(message) } catch { /* 忽略 */ } }
  const ownEntry = ctx.fiber?.entry
  // 经宿主 Loader 挂载时 options.config 才是用户显式写入的原始层；直接调用 apply 时入参即显式配置。
  const ownRaw = (): unknown => ownEntry === undefined ? unwrapVolatileConfig(rawConfig) : ownEntry.options.config ?? {}
  const legacyRaw = (): RawConfig => pickConfigKeys(legacyEntry(ctx)?.options.config)
  const getConfig = (): SentinelConfig => parseVolatileConfig(sentinelConfigSchema, { ...legacyRaw(), ...pickConfigKeys(ownRaw()) }, 'sentinel: 哨兵与心跳配置非法，已回落默认值', warn)
  let config = getConfig()
  let runtime: SentinelRuntime | undefined
  const sync = (): void => {
    config = getConfig()
    if (!config.sentinel && !config.progressHeartbeat) {
      runtime?.stop()
      runtime = undefined
      return
    }
    if (ctx.on === undefined) {
      warn('sentinel: 事件服务不可用，哨兵与进度心跳未启用（无法热更新关闭与卸载清理）')
      return
    }
    if (runtime !== undefined) { runtime.refresh(); return }
    try {
      runtime = createSentinel(ctx, {
        enabled: () => config.sentinel,
        heartbeatEnabled: () => config.progressHeartbeat,
        intervalMs: () => config.sentinelIntervalMinutes * 60_000,
        minAgeMs: () => config.sentinelMinAgeMinutes * 60_000,
        recheckMs: () => config.sentinelRecheckMinutes * 60_000,
        stallMs: () => config.sentinelStallMinutes * 60_000,
        duplicateMs: () => config.sentinelDuplicateMinutes * 60_000,
        maxAuditsPerHour: () => config.sentinelMaxAuditsPerHour,
        maxNoticesPerHour: () => config.sentinelMaxNoticesPerHour,
        contextChars: () => config.sentinelContextChars,
        progressHeartbeatMs: () => config.progressHeartbeatMinutes * 60_000,
        progressStallMs: () => config.progressStallMinutes * 60_000,
        progressCooldownMs: () => config.progressCooldownMinutes * 60_000,
        // 根 orchestrator 行的 presetModels 每次启动前重读；热改后下一次哨兵启动即生效。
        modelRoute: () => resolvePresetRoute(presetModelsFromRawConfig(legacyEntry(ctx)?.options.config), SENTINEL_PRESET),
      })
    } catch (error) {
      warn(`sentinel: 哨兵运行时初始化失败，已降级关闭：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (ctx.on !== undefined) ctx.on('loader/volatile-update', sync)
  sync()

  // 旧 orchestrator 行兼容：先写新行（新行显式键优先、保留未知键）再清旧行同名键；失败只 warn，运行期回落继续生效。
  const legacy = legacyRaw()
  if (ownEntry === undefined || Object.keys(legacy).length === 0) return
  let editor: ConfigEditorLike | undefined
  try { editor = ctx.get('configEditor') as ConfigEditorLike | undefined } catch { /* 宿主不提供迁移能力 */ }
  const editRow = editor?.editRow?.bind(editor)
  if (editRow === undefined) {
    warn('sentinel: 宿主未提供 configEditor，旧 orchestrator 行的哨兵/心跳配置仍兼容读取但未迁移到新行')
    return
  }
  const ownKeys = Object.keys(pickConfigKeys(ownEntry.options.config))
  const missing = Object.fromEntries(Object.entries(legacy).filter(([key]) => !ownKeys.includes(key)))
  void Promise.resolve().then(async () => {
    await ctx.loader?.await?.()
    if (Object.keys(missing).length > 0) await editRow(ownEntry, current => ({ ...missing, ...current }))
    const rootEntry = legacyEntry(ctx)
    if (rootEntry === undefined) return
    await editRow(rootEntry, current => {
      const next = { ...current }
      for (const key of CONFIG_KEYS) Reflect.deleteProperty(next, key)
      return next
    })
  }).catch(error => { warn(`sentinel: 旧 orchestrator 行的哨兵/心跳配置迁移失败，继续按兼容读取运行：${error instanceof Error ? error.message : String(error)}`) })
}
