// 派发并发准入：只读宿主官方 agents 运行态，仅为本插件已准入、宿主尚未反映为 running 的启动窗口保留瞬时名额。
import type { Context } from '../host/context.ts'
import { agentsOf } from '../host/context.ts'

export const DEFAULT_MAX_ACTIVE_TASK_SESSIONS = 4

interface DispatchGate {
  readLimit?: () => number
  readonly held: Set<symbol>
}

interface LiveSnapshot {
  readonly id: string
  readonly status: 'idle' | 'running'
  readonly origin: 'subagent' | 'side' | 'rewind' | undefined
}

interface DispatchAdmission {
  readonly ok: true
  readonly release: () => void
}

interface DispatchRejection {
  readonly ok: false
  readonly message: string
}

const ROOT = Symbol.for('cordis.root')
const gates = new WeakMap<object, DispatchGate>()
const UNAVAILABLE_MESSAGE = '宿主运行态不可用，无法校验并行任务会话上限，本次未创建会话、未投递任务。请确认宿主 agents 服务可用后重试。'

const rootOf = (ctx: Context): object => {
  const root: unknown = Reflect.get(ctx, ROOT)
  return typeof root === 'object' && root !== null ? root : ctx
}

const gateOf = (ctx: Context): DispatchGate => {
  const root = rootOf(ctx)
  let gate = gates.get(root)
  if (gate === undefined) {
    gate = { held: new Set() }
    gates.set(root, gate)
  }
  return gate
}

/** 根插件在 apply 时绑定热读 getter；只解除接线，仍存活的调用由自身 finally 释放。 */
export const bindDispatchLimit = (ctx: Context, readLimit: () => number): (() => void) => {
  const gate = gateOf(ctx)
  gate.readLimit = readLimit
  return () => {
    if (gate.readLimit === readLimit) delete gate.readLimit
  }
}

const objectOf = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined

const snapshotOf = (value: unknown): LiveSnapshot => {
  const agent = objectOf(value)
  const session = objectOf(agent?.session)
  const header = objectOf(session?.header)
  const id = agent?.id
  const status = agent?.status
  const origin = header?.origin
  if (agent === undefined || session === undefined || header === undefined) throw new Error('unreadable agent')
  if (typeof id !== 'string' || id === '') throw new Error('unreadable agent id')
  if (status !== 'idle' && status !== 'running') throw new Error('unreadable agent status')
  if (origin !== undefined && origin !== 'subagent' && origin !== 'side' && origin !== 'rewind') throw new Error('unreadable session origin')
  return { id, status, origin }
}

const fullMessage = (used: number, limit: number): string =>
  `已达并行任务会话上限（已占用 ${used}/${limit}）。本次未创建新会话、未投递任务，也不会自动排队。请等已有任务结束并空闲后再派发；向正在运行的任务续派不受限。不要立即重复调用或换会话绕过；如需更多并行，请用户在「设置 → 智能编排 → 派发并发」调高「并行任务会话上限」。`

/**
 * 同步完成计数、比较与占位，中间不 await，保证同一 root 的并发调用不超卖。
 * 复用已在 running 的目标只追加到现有 inbox，不新增同时运行的会话，因此不占名额。
 */
export const admitDispatch = (ctx: Context, callerId: string, reuseSessionId?: string): DispatchAdmission | DispatchRejection => {
  try {
    const gate = gateOf(ctx)
    const limit = gate.readLimit === undefined ? DEFAULT_MAX_ACTIVE_TASK_SESSIONS : gate.readLimit()
    if (!Number.isSafeInteger(limit) || limit < 1) return { ok: false, message: UNAVAILABLE_MESSAGE }
    const service = objectOf(agentsOf(ctx))
    const list = service?.list
    const get = service?.get
    if (service === undefined || typeof list !== 'function' || typeof get !== 'function') {
      return { ok: false, message: UNAVAILABLE_MESSAGE }
    }
    const listed: unknown = Reflect.apply(list, service, [])
    if (!Array.isArray(listed)) return { ok: false, message: UNAVAILABLE_MESSAGE }
    const live = listed.map(snapshotOf)
    // 新建时也读一次 get，确保复用所需的另一半官方服务可用，避免半可用服务悄悄放行。
    const targetValue: unknown = Reflect.apply(get, service, [reuseSessionId ?? callerId])
    const target = targetValue === undefined ? undefined : snapshotOf(targetValue)
    if (reuseSessionId !== undefined && target?.status === 'running') return { ok: true, release: () => {} }
    const running = live.filter(agent => agent.id !== callerId && agent.status === 'running' && agent.origin !== 'subagent').length
    const used = running + gate.held.size
    if (used >= limit) return { ok: false, message: fullMessage(used, limit) }
    const token = Symbol('dispatch-slot')
    gate.held.add(token)
    let released = false
    return {
      ok: true,
      release: () => {
        if (released) return
        released = true
        gate.held.delete(token)
      },
    }
  } catch {
    return { ok: false, message: UNAVAILABLE_MESSAGE }
  }
}
