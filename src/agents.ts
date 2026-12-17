// 宿主 `agents` 服务与 `subagent/*` 载荷的通用反查。
// 宿主事件只把 info 传给监听器（`(this, info)`），父 agent 要用 `agents.get(info.parentSessionId)` 取。
import type { Context } from './context.ts'
import { agentsOf } from './context.ts'

export const agentById = (service: unknown, id: string): unknown => {
  if (service === null || typeof service !== 'object') return undefined
  const get = Reflect.get(service, 'get')
  if (typeof get !== 'function') return undefined
  return get.call(service, id)
}

/** 宿主 `agentPresets` 投影出的当前有效 preset；服务缺失、方法异常或返回值不是非空字符串一律 undefined。 */
export const effectivePresetOf = (ctx: Context, agent: unknown): string | undefined => {
  if (agent === null || typeof agent !== 'object') return undefined
  let registry: unknown
  try { registry = ctx.get?.('agentPresets') } catch { return undefined }
  if (registry === null || typeof registry !== 'object') return undefined
  const presetForSession = Reflect.get(registry, 'presetForSession')
  if (typeof presetForSession !== 'function') return undefined
  try {
    const value: unknown = presetForSession.call(registry, Reflect.get(agent, 'session'))
    return typeof value === 'string' && value !== '' ? value : undefined
  } catch { return undefined }
}

/** 只读查询 live 目标的当前有效 preset；非 live、`agents` 不可用或读取异常均按 undefined 降级。 */
export const livePresetOf = (ctx: Context, id: string): string | undefined => {
  try { return effectivePresetOf(ctx, agentById(agentsOf(ctx), id)) } catch { return undefined }
}

export const parentSessionIdOf = (info: unknown): string | undefined => {
  if (info === null || typeof info !== 'object') return undefined
  const id: unknown = Reflect.get(info, 'parentSessionId')
  if (typeof id !== 'string' || id === '') return undefined
  return id
}
