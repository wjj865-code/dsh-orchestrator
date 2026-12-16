// 宿主可能把 volatile 字段解析成稳定引用；运行时校验前先取当前快照。
import type { ZodType } from 'zod'

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

const unwrapVolatile = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object' || !(VOLATILE_WRITE in value)) return value
  const get = (value as { get?: unknown }).get
  return typeof get === 'function' ? get.call(value) : undefined
}

export const unwrapVolatileConfig = (raw: unknown): unknown => {
  const value = unwrapVolatile(raw)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, unwrapVolatile(item)]))
}

/** 两个插件入口共用的校验：非法配置只 warn 并回落该入口自己的默认值。 */
export const parseVolatileConfig = <T>(schema: ZodType<T>, raw: unknown, label: string, warn: (message: string) => void): T => {
  const parsed = schema.safeParse(unwrapVolatileConfig(raw) ?? {})
  if (parsed.success) return parsed.data
  warn(`${label}：${parsed.error.issues.map(issue => issue.message).join('；')}`)
  return schema.parse({})
}
