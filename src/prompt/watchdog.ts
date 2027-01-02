// 汇报超时提醒：协调者派出的子代理从激活起超过阈值仍未结束，就向协调者投递一次提醒。
// subagent/end（子代理结束/最终答复）是唯一的「已汇报」边；只提醒，不取消、不改任务状态。
import { randomUUID } from 'node:crypto'
import { agentById, parentSessionIdOf } from '../host/agents.ts'
import { agentsOf } from '../host/context.ts'
import type { Context } from '../host/context.ts'
import { COORDINATOR_PRESET, SENTINEL_PRESET, presetOf } from '../guard/guards.ts'
import type { GuardAgent } from '../guard/guards.ts'

export const DEFAULT_WATCHDOG_TIMEOUT_MS = 15 * 60_000
export const DEFAULT_WATCHDOG_INTERVAL_MS = 5 * 60_000
const MINUTE_MS = 60_000

/** 提醒投递给父会话的消息（结构兼容 DSH 的 UserMessage）。 */
export interface WatchdogMessage {
  id: string
  role: 'user'
  content: Array<{ type: 'text'; text: string }>
  source: { kind: string; form: 'notice'; summary: string }
}

export interface WatchdogParent {
  followup(message: WatchdogMessage): void
}

export interface TrackedChild {
  id: string
  preset: string
  /** 本次激活（subagent/start）的时间；subagent/end 即视为已汇报并删除表项。 */
  activatedAt: number
  /** 本次激活已提醒过；投递失败不置位，等下次巡检重试。 */
  alerted: boolean
  parent: WatchdogParent
}

export interface WatchdogOptions {
  timeoutMs?: number | (() => number)
  intervalMs?: number | (() => number)
  enabled?: () => boolean
  now?: () => number
}

export interface OverdueChild extends TrackedChild {
  elapsedMs: number
}

const readNumber = (value: number | (() => number) | undefined, fallback: number): number =>
  typeof value === 'function' ? value() : value ?? fallback

const fieldOf = (value: unknown, key: string): unknown =>
  value === null || typeof value !== 'object' ? undefined : (value as Record<string, unknown>)[key]

const idOf = (value: unknown): string | undefined => {
  const direct = fieldOf(value, 'id')
  if (typeof direct === 'string') return direct
  const id = fieldOf(fieldOf(value, 'agent'), 'id')
  return typeof id === 'string' ? id : undefined
}

const isGuardAgent = (value: unknown): value is GuardAgent =>
  value !== null && typeof value === 'object'

const asAgent = (value: unknown): GuardAgent | undefined =>
  isGuardAgent(value) ? value : undefined

const parentOf = (value: unknown): WatchdogParent | undefined => {
  if (value === null || typeof value !== 'object') return undefined
  return typeof (value as { followup?: unknown }).followup === 'function' ? value as WatchdogParent : undefined
}

/** 纯判定：激活满 timeoutMs 且本次激活尚未提醒过的子代理。 */
function findOverdue(children: Iterable<TrackedChild>, now: number, timeoutMs: number): OverdueChild[] {
  const overdue: OverdueChild[] = []
  for (const child of children) {
    const elapsedMs = now - child.activatedAt
    if (child.alerted || elapsedMs < timeoutMs) continue
    overdue.push({ ...child, elapsedMs })
  }
  return overdue
}

/** 提醒文案明确「只提醒不改状态」，避免协调者误以为提醒已经动过任务。 */
function watchdogMessage(child: OverdueChild): WatchdogMessage {
  const minutes = Math.max(1, Math.round(child.elapsedMs / MINUTE_MS))
  const summary = `子代理 ${child.preset} 已 ${minutes} 分钟未汇报（自派出起算）`
  return {
    id: randomUUID(),
    role: 'user',
    content: [{
      type: 'text',
      text: `[系统·汇报超时] ${summary}，可能卡住。用 list_agents 查看；需要追问用 send_message，确认走错方向用 interrupt_agent。看门狗只提醒，不取消、不改任务状态。`,
    }],
    source: { kind: 'orchestrator-watchdog', form: 'notice', summary },
  }
}

export interface Watchdog {
  scan: () => OverdueChild[]
  stop: () => void
}

/** 接线：subagent/start 建档，subagent/end 销档，定时器只做纯判定与一次投递。 */
export function createWatchdog(ctx: Context, {
  timeoutMs = DEFAULT_WATCHDOG_TIMEOUT_MS,
  intervalMs = DEFAULT_WATCHDOG_INTERVAL_MS,
  enabled = () => true,
  now = () => Date.now(),
}: WatchdogOptions = {}): Watchdog {
  const currentTimeoutMs = (): number => readNumber(timeoutMs, DEFAULT_WATCHDOG_TIMEOUT_MS)
  const currentIntervalMs = (): number => readNumber(intervalMs, DEFAULT_WATCHDOG_INTERVAL_MS)
  const children = new Map<string, TrackedChild>()
  const warn = (message: string): void => { try { ctx.logger?.warn?.(message) } catch { /* 忽略 */ } }
  const presetOfChild = (service: Context['agents'] | undefined, id: string, info: unknown): string => {
    const preset = presetOf(ctx, service === undefined ? undefined : asAgent(agentById(service, id)))
    const provider = fieldOf(info, 'provider')
    return preset ?? (typeof provider === 'string' ? provider : 'subagent')
  }

  let warnedNoAgents = false
  ctx.on('subagent/start', info => {
    const id = idOf(info)
    const parentSessionId = parentSessionIdOf(info)
    if (id === undefined || parentSessionId === undefined) return
    // 宿主只以单个 info 调监听器；父 agent 按 parentSessionId 从 agents 服务反查。
    const service = agentsOf(ctx)
    if (service === undefined) {
      if (!warnedNoAgents) {
        warnedNoAgents = true
        warn('orchestrator: agents 服务不可用，汇报超时提醒无法解析父会话')
      }
      return
    }
    const parent = asAgent(agentById(service, parentSessionId))
    const target = parentOf(parent)
    if (target === undefined || presetOf(ctx, parent) !== COORDINATOR_PRESET) return
    const preset = presetOfChild(service, id, info)
    if (preset === SENTINEL_PRESET) return
    children.set(id, { id, preset, activatedAt: now(), alerted: false, parent: target })
  })
  ctx.on('subagent/end', info => {
    const id = idOf(info)
    if (id !== undefined) children.delete(id)
  })

  const scan = (): OverdueChild[] => {
    const overdue = findOverdue(children.values(), now(), currentTimeoutMs())
    for (const child of overdue) {
      try {
        child.parent.followup(watchdogMessage(child))
        const tracked = children.get(child.id)
        if (tracked !== undefined) tracked.alerted = true
      } catch (error) {
        warn(`orchestrator watchdog: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    return overdue
  }

  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  function schedule(): void {
    if (stopped) return
    timer = setTimeout(tick, currentIntervalMs())
    timer.unref?.()
  }
  function tick(): void {
    if (stopped) return
    if (enabled()) scan()
    schedule()
  }
  const stop = (): void => {
    stopped = true
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }
  if (enabled()) scan()
  schedule()
  ctx.effect?.(() => stop)
  return { scan, stop }
}
