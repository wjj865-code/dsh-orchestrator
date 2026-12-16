// 独立哨兵插件装配的只读审视运行时：周期找到期目标 → 独立无工具哨兵 → 严格校验 → 策略/去重 → 持久化判定 → followup。
// 提醒只是给协调者的建议，不改任务状态、证据、代码或 git；所有失败按退避吞掉，不让插件崩溃。
import { randomBytes, randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { homedir } from 'node:os'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { agentById } from './agents.ts'
import type { Context } from './context.ts'
import { workingDirectoryOf } from './context.ts'
import { COORDINATOR_PRESET, cwdOf, type GuardAgent } from './guards.ts'
import {
  evaluateProgressHeartbeat, extractProgressSignals, heartbeatNoticeCommitted, HEARTBEAT_RECENT_ACTIVITY_MS, renderHeartbeatNotice, renderHeartbeatReport, renderProgressSourceNotice,
  type HeartbeatReminder, type HeartbeatRunningEvidence, type ProgressSignals,
} from './progress-watch.ts'
import { auditDue, pruneCategoryNotices, pruneNoticeWindow, selectNotice, SENTINEL_DEFAULTS, sentinelBackoffMs } from './sentinel-policy.ts'
import {
  buildSentinelPacket, clipText, goalRevisionOf, humanSourceEvents, parseSentinelOutput, renderSentinelNotice, renderSentinelReport, SENTINEL_PRESET, sentinelTargetSignals,
  type BuiltSentinelPacket, type SentinelFinding,
} from './sentinel-protocol.ts'
import {
  latestBindingsByTarget, readSentinelBindings, readSessionEvents, sentinelBindingsPath, type SentinelBinding,
} from './dispatch-ledger.ts'
import {
  defaultHeartbeatState, readSentinelStore, sentinelStorePath, writeSentinelReport, writeSentinelStore,
  type SentinelHeartbeatState, type SentinelStore, type SentinelTargetState,
} from './sentinel-state.ts'
import { findStateRoot, peekStateAt, stateFileForRoot } from './state.ts'

export const DEFAULT_SENTINEL_AUDIT_TIMEOUT_MS = 5 * 60_000
export const DEFAULT_SENTINEL_MONITOR_MS = 2000
const MAX_TARGETS = 64
const TARGET_INACTIVE_RETENTION_MS = 7 * 24 * 60 * 60_000

type NumberSource = number | (() => number)

export interface SentinelOptions {
  enabled?: () => boolean
  heartbeatEnabled?: () => boolean
  intervalMs?: NumberSource
  minAgeMs?: NumberSource
  recheckMs?: NumberSource
  stallMs?: NumberSource
  duplicateMs?: NumberSource
  maxAuditsPerHour?: NumberSource
  maxNoticesPerHour?: NumberSource
  contextChars?: NumberSource
  timeoutMs?: NumberSource
  monitorMs?: NumberSource
  progressHeartbeatMs?: NumberSource
  progressStallMs?: NumberSource
  progressCooldownMs?: NumberSource
  progressSourceNotice?: () => boolean
  now?: () => number
  randomId?: () => string
  newMessageId?: () => string
  env?: NodeJS.ProcessEnv
  home?: string
}

export interface SentinelRuntime {
  /** 执行一次巡检；已有在飞调用时直接返回同一个完成 promise。 */
  scan: () => Promise<void>
  /** 配置热更新后调用：关闭立即取消在飞并停表；重新启用只恢复定时，不补审。 */
  refresh: () => void
  stop: () => void
}

interface SentinelMessage {
  id: string
  role: 'user'
  content: Array<{ type: 'text'; text: string }>
  source: { kind: 'orchestrator-sentinel' | 'orchestrator-progress'; form: 'notice'; summary: string }
}

interface AgentLike extends GuardAgent {
  id?: string
  session?: { id?: string; header?: { agentPreset?: string; cwd?: string } }
  followup?: (message: SentinelMessage) => void
}

interface SubagentResultLike { output?: unknown; stopReason?: string; diagnostic?: string }
interface SubagentActivationLike { childId?: string; result: Promise<SubagentResultLike>; dispose?: () => Promise<void> | void }
interface SubagentsLike { startActivation: (spec: Record<string, unknown>) => Promise<SubagentActivationLike> }
interface SessionQueryLike { readSession: (sessionId: string) => Promise<unknown> }
interface AgentsLike { get: (id: string) => unknown }
interface AgentPresetsLike { presetForSession: (session: unknown) => unknown }
interface AgentStatusInfoLike { agent?: { id?: unknown }; id?: unknown; status?: unknown }
interface SubagentRunInfoLike { id?: unknown; parentSessionId?: unknown; provider?: unknown }

const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object'

const readNumber = (value: NumberSource | undefined, fallback: number): number => {
  const resolved = typeof value === 'function' ? value() : value ?? fallback
  return typeof resolved === 'number' && Number.isFinite(resolved) ? resolved : fallback
}

const serviceOf = (ctx: Context, name: string): unknown => {
  try { return (ctx as unknown as { get?: (key: string) => unknown }).get?.(name) } catch { return undefined }
}

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

const effectivePresetOf = (ctx: Context, agent: unknown): string | undefined => {
  if (!isObject(agent)) return undefined
  const registry = serviceOf(ctx, 'agentPresets') as Partial<AgentPresetsLike> | undefined
  if (registry === undefined || typeof registry.presetForSession !== 'function') return undefined
  try {
    const value = registry.presetForSession(agent.session)
    return typeof value === 'string' && value !== '' ? value : undefined
  } catch { return undefined }
}

const followupOf = (agent: unknown): ((message: SentinelMessage) => void) | undefined => {
  if (!isObject(agent)) return undefined
  return typeof agent.followup === 'function' ? agent.followup as (message: SentinelMessage) => void : undefined
}

const raceAbort = async <T>(promise: Promise<T>, signal: AbortSignal): Promise<{ kind: 'value'; value: T } | { kind: 'aborted' }> => {
  let onAbort: (() => void) | undefined
  const aborted = new Promise<{ kind: 'aborted' }>(resolve => {
    if (signal.aborted) { resolve({ kind: 'aborted' }); return }
    onAbort = () => { resolve({ kind: 'aborted' }) }
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([promise.then(value => ({ kind: 'value' as const, value })), aborted])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

const safeDispose = (activation: SubagentActivationLike | undefined): void => {
  if (activation === undefined || typeof activation.dispose !== 'function') return
  try {
    void Promise.resolve(activation.dispose()).catch(() => undefined)
  } catch { /* 丢弃路径不因清理失败影响结果 */ }
}

const resultTextOf = (result: SubagentResultLike): string => {
  const output = result.output
  if (typeof output === 'string') return output
  if (!Array.isArray(output)) return ''
  return output.flatMap(block => isObject(block) && block.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('')
}

const pruneStore = (store: SentinelStore, now: number, duplicateMs: number): boolean => {
  let changed = false
  const audits = pruneNoticeWindow(store.audits, now)
  if (audits.length !== store.audits.length) { store.audits = audits; changed = true }
  for (const [id, target] of Object.entries(store.targets)) {
    if (now - target.lastSeenAt > TARGET_INACTIVE_RETENTION_MS) { delete store.targets[id]; changed = true; continue }
    const notices = pruneNoticeWindow(target.lastNoticeAt, now)
    if (notices.length !== target.lastNoticeAt.length) { target.lastNoticeAt = notices; changed = true }
    const categoryNotices = pruneCategoryNotices(target.categoryNotices, now, duplicateMs)
    if (Object.keys(categoryNotices).length !== Object.keys(target.categoryNotices).length) { target.categoryNotices = categoryNotices; changed = true }
  }
  const entries = Object.entries(store.targets)
  if (entries.length > MAX_TARGETS) {
    entries.sort((a, b) => b[1].lastSeenAt - a[1].lastSeenAt)
    store.targets = Object.fromEntries(entries.slice(0, MAX_TARGETS))
    changed = true
  }
  return changed
}

const reconcileTarget = (existing: SentinelTargetState | undefined, binding: SentinelBinding, goalRevision: string, now: number): SentinelTargetState => {
  if (existing !== undefined && existing.bindingId === binding.bindingId && existing.goalRevision === goalRevision) {
    return { ...existing, lastSeenAt: now }
  }
  return {
    bindingId: binding.bindingId,
    goalRevision,
    firstSeenAt: existing?.firstSeenAt ?? now,
    lastSeenAt: now,
    stallAudited: false,
    failures: 0,
    lastNoticeAt: pruneNoticeWindow(existing?.lastNoticeAt ?? [], now),
    categoryNotices: {},
    fingerprints: [],
    heartbeat: defaultHeartbeatState(binding.dispatchedAt),
  }
}

export function createSentinel(ctx: Context, options: SentinelOptions = {}): SentinelRuntime {
  const env = options.env ?? process.env
  const home = options.home ?? homedir()
  const storePath = sentinelStorePath(env, home)
  const bindingsPath = sentinelBindingsPath(env, home)
  const nowFn = options.now ?? (() => Date.now())
  const randomId = options.randomId ?? (() => randomBytes(4).toString('hex'))
  const newMessageId = options.newMessageId ?? (() => randomUUID())
  const enabled = options.enabled ?? (() => true)
  const heartbeatEnabled = options.heartbeatEnabled ?? (() => true)
  const warn = (message: string): void => { try { ctx.logger?.warn?.(message) } catch { /* 日志不可用不影响审视降级 */ } }
  const warned = new Set<string>()
  const warnOnce = (key: string, message: string): void => { if (warned.has(key)) return; warned.add(key); warn(message) }
  const missingServices = (): string[] => {
    const subagents = serviceOf(ctx, 'subagents') as Partial<SubagentsLike> | undefined
    const sessionQuery = serviceOf(ctx, 'sessionQuery') as Partial<SessionQueryLike> | undefined
    const agents = serviceOf(ctx, 'agents') as Partial<AgentsLike> | undefined
    const agentPresets = serviceOf(ctx, 'agentPresets') as Partial<AgentPresetsLike> | undefined
    const missing: string[] = []
    if (subagents === undefined || typeof subagents.startActivation !== 'function') missing.push('subagents.startActivation')
    if (sessionQuery === undefined || typeof sessionQuery.readSession !== 'function') missing.push('sessionQuery.readSession')
    if (agents === undefined || typeof agents.get !== 'function') missing.push('agents.get')
    if (agentPresets === undefined || typeof agentPresets.presetForSession !== 'function') missing.push('agentPresets.presetForSession')
    return missing
  }
  const missingHeartbeatServices = (): string[] => {
    const sessionQuery = serviceOf(ctx, 'sessionQuery') as Partial<SessionQueryLike> | undefined
    const agents = serviceOf(ctx, 'agents') as Partial<AgentsLike> | undefined
    const agentPresets = serviceOf(ctx, 'agentPresets') as Partial<AgentPresetsLike> | undefined
    const missing: string[] = []
    if (sessionQuery === undefined || typeof sessionQuery.readSession !== 'function') missing.push('sessionQuery.readSession')
    if (agents === undefined || typeof agents.get !== 'function') missing.push('agents.get')
    if (agentPresets === undefined || typeof agentPresets.presetForSession !== 'function') missing.push('agentPresets.presetForSession')
    return missing
  }
  const ms = (value: NumberSource | undefined, fallbackMinutes: number): number => Math.max(0, readNumber(value, fallbackMinutes * 60_000))
  const current = {
    intervalMs: (): number => Math.max(1, ms(options.intervalMs, SENTINEL_DEFAULTS.sentinelIntervalMinutes)),
    minAgeMs: (): number => ms(options.minAgeMs, SENTINEL_DEFAULTS.sentinelMinAgeMinutes),
    recheckMs: (): number => ms(options.recheckMs, SENTINEL_DEFAULTS.sentinelRecheckMinutes),
    stallMs: (): number => ms(options.stallMs, SENTINEL_DEFAULTS.sentinelStallMinutes),
    duplicateMs: (): number => ms(options.duplicateMs, SENTINEL_DEFAULTS.sentinelDuplicateMinutes),
    maxAudits: (): number => Math.max(0, Math.trunc(readNumber(options.maxAuditsPerHour, SENTINEL_DEFAULTS.sentinelMaxAuditsPerHour))),
    maxNotices: (): number => Math.max(0, Math.trunc(readNumber(options.maxNoticesPerHour, SENTINEL_DEFAULTS.sentinelMaxNoticesPerHour))),
    contextChars: (): number => Math.max(0, Math.floor(readNumber(options.contextChars, SENTINEL_DEFAULTS.sentinelContextChars))),
    timeoutMs: (): number => Math.max(1, readNumber(options.timeoutMs, DEFAULT_SENTINEL_AUDIT_TIMEOUT_MS)),
    monitorMs: (): number => Math.max(0, readNumber(options.monitorMs, DEFAULT_SENTINEL_MONITOR_MS)),
    heartbeatMs: (): number => ms(options.progressHeartbeatMs, 10),
    heartbeatStallMs: (): number => ms(options.progressStallMs, 20),
    heartbeatCooldownMs: (): number => ms(options.progressCooldownMs, 15),
  }
  const showSourceNotice = options.progressSourceNotice ?? (() => false)
  const runningAgents = new Set<string>()
  const directChildren = new Map<string, Map<string, string>>()
  const eventOn = (ctx as unknown as { on?: (event: string, handler: (info: unknown) => void) => unknown }).on
  if (typeof eventOn === 'function') {
    eventOn.call(ctx, 'agent/status', info => {
      if (!isObject(info)) return
      const payload = info as AgentStatusInfoLike
      const id = isObject(payload.agent) && typeof payload.agent.id === 'string' ? payload.agent.id : typeof payload.id === 'string' ? payload.id : undefined
      if (id === undefined || id === '') return
      if (payload.status === 'running') runningAgents.add(id)
      else runningAgents.delete(id)
    })
    eventOn.call(ctx, 'subagent/start', info => {
      if (!isObject(info)) return
      const payload = info as SubagentRunInfoLike
      const id = typeof payload.id === 'string' ? payload.id : undefined
      const parent = typeof payload.parentSessionId === 'string' ? payload.parentSessionId : undefined
      if (id === undefined || parent === undefined) return
      const registry = serviceOf(ctx, 'agents') as Partial<AgentsLike> | undefined
      const child = registry !== undefined && typeof registry.get === 'function' ? agentById(registry, id) : undefined
      const preset = effectivePresetOf(ctx, child)
        ?? (isObject(child) && isObject(child.session) && isObject(child.session.header) && typeof child.session.header.agentPreset === 'string'
          ? child.session.header.agentPreset
          : typeof payload.provider === 'string' ? payload.provider : 'subagent')
      if (preset === SENTINEL_PRESET) return
      const children = directChildren.get(parent) ?? new Map<string, string>()
      children.set(id, preset)
      directChildren.set(parent, children)
    })
    eventOn.call(ctx, 'subagent/end', info => {
      if (!isObject(info)) return
      const id = typeof (info as SubagentRunInfoLike).id === 'string' ? (info as SubagentRunInfoLike).id as string : undefined
      if (id === undefined) return
      for (const [parent, children] of directChildren) {
        children.delete(id)
        if (children.size === 0) directChildren.delete(parent)
      }
    })
  }

  interface InFlight {
    controller: AbortController
    cancelled: boolean
    cancelReason?: string
    timedOut: boolean
    promise?: Promise<void>
    activation?: SubagentActivationLike
    timeoutTimer?: ReturnType<typeof setTimeout>
    monitorTimer?: ReturnType<typeof setInterval>
  }
  let inFlight: InFlight | undefined
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  const rollbackAttempt = (binding: SentinelBinding, goalRevision: string, startedAt: number, previous: { lastAuditAt?: number; lastAuditedProgressSeq?: number }): void => {
    try {
      const store = readSentinelStore(storePath)
      const target = store.targets[binding.targetSessionId]
      if (target === undefined || target.bindingId !== binding.bindingId || target.goalRevision !== goalRevision || target.lastAuditAt !== startedAt) return
      if (previous.lastAuditAt === undefined) delete target.lastAuditAt
      else target.lastAuditAt = previous.lastAuditAt
      if (previous.lastAuditedProgressSeq === undefined) delete target.lastAuditedProgressSeq
      else target.lastAuditedProgressSeq = previous.lastAuditedProgressSeq
      store.updatedAt = nowFn()
      writeSentinelStore(storePath, store)
    } catch (error) {
      warn(`orchestrator sentinel: 回滚未投递审视状态失败：${errorText(error)}`)
    }
  }

  const recordFailure = (
    binding: SentinelBinding,
    goalRevision: string,
    previous: { lastAuditAt?: number; lastAuditedProgressSeq?: number },
    code: string,
    message: string,
  ): void => {
    const at = nowFn()
    try {
      const store = readSentinelStore(storePath)
      const target = store.targets[binding.targetSessionId]
      if (target === undefined || target.bindingId !== binding.bindingId || target.goalRevision !== goalRevision) return
      const failuresBefore = target.failures
      target.failures = failuresBefore + 1
      target.backoffUntil = at + sentinelBackoffMs(failuresBefore)
      target.lastError = { at, code, message: clipText(message, 400) }
      target.lastAuditFinishedAt = at
      if (previous.lastAuditedProgressSeq === undefined) delete target.lastAuditedProgressSeq
      else target.lastAuditedProgressSeq = previous.lastAuditedProgressSeq
      target.lastSeenAt = at
      store.updatedAt = at
      writeSentinelStore(storePath, store)
    } catch (error) {
      warn(`orchestrator sentinel: 记录失败退避状态失败：${errorText(error)}`)
    }
  }

  const clearInFlightTimers = (cur: InFlight): void => {
    if (cur.timeoutTimer !== undefined) { clearTimeout(cur.timeoutTimer); cur.timeoutTimer = undefined }
    if (cur.monitorTimer !== undefined) { clearInterval(cur.monitorTimer); cur.monitorTimer = undefined }
  }

  const cancelInFlight = (reason: string): void => {
    const cur = inFlight
    if (cur === undefined || cur.cancelled) return
    cur.cancelled = true
    cur.cancelReason = reason
    try { cur.controller.abort() } catch { /* 已取消 */ }
    safeDispose(cur.activation)
  }

  const runHeartbeatScan = async (cur: InFlight): Promise<void> => {
    if (!heartbeatEnabled() || stopped || cur.cancelled) return
    const scanStarted = nowFn()
    const missing = missingHeartbeatServices()
    if (missing.length > 0) {
      warnOnce(`heartbeat-missing:${missing.join(',')}`, `orchestrator progress: 进度心跳缺少服务 ${missing.join('、')}（宿主未提供），已降级跳过（不调用模型）`)
      return
    }
    const sessionReader = serviceOf(ctx, 'sessionQuery') as SessionQueryLike
    const agentRegistry = serviceOf(ctx, 'agents') as AgentsLike
    let store = readSentinelStore(storePath)
    let dirty = pruneStore(store, scanStarted, current.duplicateMs())
    const bindings = latestBindingsByTarget(readSentinelBindings(bindingsPath))
    const targetIds = [...bindings.keys()].sort()

    for (const targetId of targetIds) {
      if (stopped || cur.cancelled || !heartbeatEnabled()) break
      const binding = bindings.get(targetId)
      if (binding === undefined) continue
      const firstLive = agentById(agentRegistry, targetId)
      if (firstLive === undefined || firstLive === null) continue
      if (effectivePresetOf(ctx, firstLive) !== COORDINATOR_PRESET) continue
      if (followupOf(firstLive) === undefined) continue
      const firstCwd = workingDirectoryOf(ctx, firstLive as Agent) ?? cwdOf(firstLive as GuardAgent)
      const firstRoot = findStateRoot(firstCwd)
      const firstState = peekStateAt(stateFileForRoot(firstRoot))
      if (firstState === undefined || !firstState.active) continue

      const sourceEvents = await readSessionEvents(ctx, binding.sourceSessionId)
      if (sourceEvents === undefined) {
        warnOnce(`heartbeat-source:${binding.sourceSessionId}`, `orchestrator progress: 进度心跳暂时读不到来源会话 ${binding.sourceSessionId} 的原始日志，本轮跳过`)
        continue
      }
      if (stopped || cur.cancelled || !heartbeatEnabled()) break
      const targetEvents = await readSessionEvents(ctx, targetId)
      if (targetEvents === undefined) {
        warnOnce(`heartbeat-target:${targetId}`, `orchestrator progress: 进度心跳暂时读不到协调者会话 ${targetId} 的原始日志，本轮跳过`)
        continue
      }
      if (stopped || cur.cancelled || !heartbeatEnabled()) break
      // 异步读日志期间目标可能换绑、离开 active 或被替换；发送前重新核实精确 live 与 active。
      const latest = latestBindingsByTarget(readSentinelBindings(bindingsPath)).get(targetId)
      if (latest === undefined || latest.bindingId !== binding.bindingId) continue
      const liveTarget = agentById(agentRegistry, targetId)
      if (liveTarget === undefined || liveTarget === null || !isObject(liveTarget) || liveTarget.id !== targetId) continue
      if (effectivePresetOf(ctx, liveTarget) !== COORDINATOR_PRESET) continue
      if (followupOf(liveTarget) === undefined) continue
      const cwd = workingDirectoryOf(ctx, liveTarget as unknown as Agent) ?? cwdOf(liveTarget as GuardAgent)
      const root = findStateRoot(cwd)
      const orchState = peekStateAt(stateFileForRoot(root))
      if (orchState === undefined || !orchState.active) continue

      const goalRevision = goalRevisionOf(binding.bindingId, humanSourceEvents(sourceEvents).map(item => item.seq))
      const target = reconcileTarget(store.targets[targetId], binding, goalRevision, scanStarted)
      const heartbeat = target.heartbeat ?? defaultHeartbeatState(binding.dispatchedAt)
      const signals: ProgressSignals = extractProgressSignals(binding, targetEvents)
      const running: HeartbeatRunningEvidence = {
        agentRunning: runningAgents.has(targetId),
        activeSubagents: directChildren.get(targetId)?.size ?? 0,
        pendingToolCalls: signals.pendingToolCalls,
        recentActivity: signals.latestActivityAt > 0 && scanStarted - signals.latestActivityAt <= HEARTBEAT_RECENT_ACTIVITY_MS,
      }
      const evaluation = evaluateProgressHeartbeat({
        state: heartbeat, binding, signals, now: scanStarted,
        config: { heartbeatMs: current.heartbeatMs(), stallMs: current.heartbeatStallMs(), cooldownMs: current.heartbeatCooldownMs() },
        evidence: running,
      })
      target.heartbeat = evaluation.state
      target.lastSeenAt = scanStarted
      store.targets[targetId] = target
      dirty = true
      store.updatedAt = scanStarted

      const reminder: HeartbeatReminder | undefined = evaluation.reminder
      if (reminder === undefined) continue
      if (stopped || cur.cancelled || !heartbeatEnabled()) break
      if (peekStateAt(stateFileForRoot(root))?.active !== true) continue
      // 再次确认目标仍在线且 followup 未变，随后才允许入箱。
      const exactTarget = agentById(agentRegistry, targetId)
      if (exactTarget !== liveTarget || followupOf(exactTarget) === undefined) continue

      let reportFile: { absolutePath: string; relativePath: string } | undefined
      try {
        const report = renderHeartbeatReport({ binding, goalRevision, signals, reminder, now: scanStarted, state: evaluation.state })
        reportFile = writeSentinelReport(root, report, scanStarted, randomId, 'heartbeat')
      } catch (error) {
        warn(`orchestrator progress: 心跳报告写入失败，仍发送短提醒且不引用报告路径：${errorText(error)}`)
      }
      const notice = renderHeartbeatNotice({
        reminder, ...(reportFile === undefined ? {} : { reportRelativePath: reportFile.relativePath }),
      })
      const message: SentinelMessage = {
        id: newMessageId(), role: 'user', content: [{ type: 'text', text: notice.text }],
        source: { kind: 'orchestrator-progress', form: 'notice', summary: notice.summary },
      }
      // 与哨兵相同的至多一次语义：先把本次催办次数/冷却落盘，followup 抛错则回滚为未催办。
      target.heartbeat = heartbeatNoticeCommitted(evaluation.state, reminder, scanStarted)
      try {
        writeSentinelStore(storePath, store)
      } catch (error) {
        target.heartbeat = evaluation.state
        if (reportFile !== undefined) { try { rmSync(reportFile.absolutePath, { force: true }) } catch { /* 孤立报告清理失败只告警 */ } }
        warn(`orchestrator progress: 心跳催办状态落盘失败，已放弃本次入箱：${errorText(error)}`)
        continue
      }
      let delivered = false
      try {
        const followup = followupOf(exactTarget)
        if (followup === undefined) throw new Error('目标 followup 不可用')
        followup.call(exactTarget, message)
        delivered = true
      } catch (error) {
        target.heartbeat = evaluation.state
        try { writeSentinelStore(storePath, store) } catch (rollbackError) {
          warn(`orchestrator progress: 心跳投递失败后的状态回滚失败：${errorText(rollbackError)}`)
        }
        if (reportFile !== undefined) { try { rmSync(reportFile.absolutePath, { force: true }) } catch { /* 未投递不留报告 */ } }
        warn(`orchestrator progress: 向协调者 ${targetId} 投递心跳失败，不记成功并回滚次数/冷却：${errorText(error)}`)
      }
      if (!delivered) continue

      if (showSourceNotice() && !stopped && !cur.cancelled && heartbeatEnabled()) {
        const latestSource = latestBindingsByTarget(readSentinelBindings(bindingsPath)).get(targetId)
        if (latestSource?.bindingId === binding.bindingId && binding.sourceSessionId !== targetId) {
          const sourceAgent = agentById(agentRegistry, binding.sourceSessionId)
          if (isObject(sourceAgent) && sourceAgent.id === binding.sourceSessionId && sourceAgent !== exactTarget) {
            const sourceFollowup = followupOf(sourceAgent)
            if (sourceFollowup !== undefined) {
              const sourceNotice = renderProgressSourceNotice({
                targetSessionId: targetId, reminder,
                ...(reportFile === undefined ? {} : { reportRelativePath: reportFile.relativePath }),
              })
              const sourceMessage: SentinelMessage = {
                id: newMessageId(), role: 'user', content: [{ type: 'text', text: sourceNotice.text }],
                source: { kind: 'orchestrator-progress', form: 'notice', summary: sourceNotice.summary },
              }
              try { sourceFollowup.call(sourceAgent, sourceMessage) } catch (error) {
                warn(`orchestrator progress: 可选源主会话只读知情投递失败（不回滚已成功的协调者催办）：${errorText(error)}`)
              }
            }
          }
        }
      }
    }

    if (dirty) {
      store.updatedAt = nowFn()
      try { writeSentinelStore(storePath, store) } catch (error) { warn(`orchestrator progress: 保存心跳锚点状态失败：${errorText(error)}`) }
    }
  }

  const runScan = async (cur: InFlight): Promise<void> => {
    // 共享 tick：先跑纯本地进度心跳（不调模型），再按自己的开关决定是否进入 LLM 哨兵审视。
    if (heartbeatEnabled()) await runHeartbeatScan(cur)
    if (cur.cancelled || stopped || !enabled()) return
    const startedAt = nowFn()
    const subagents = serviceOf(ctx, 'subagents') as Partial<SubagentsLike> | undefined
    const sessionQuery = serviceOf(ctx, 'sessionQuery') as Partial<SessionQueryLike> | undefined
    const agents = serviceOf(ctx, 'agents') as Partial<AgentsLike> | undefined
    const agentPresets = serviceOf(ctx, 'agentPresets') as Partial<AgentPresetsLike> | undefined
    const missing = missingServices()
    if (missing.length > 0) {
      warnOnce(`missing:${missing.join(',')}`, `orchestrator sentinel: 哨兵缺少服务 ${missing.join('、')}（宿主未提供），只读审视已降级跳过（不发起模型调用）`)
      return
    }
    const subagentService = subagents as SubagentsLike
    const sessionReader = sessionQuery as SessionQueryLike
    const agentRegistry = agents as AgentsLike

    let store = readSentinelStore(storePath)
    let dirty = pruneStore(store, startedAt, current.duplicateMs())
    const bindings = latestBindingsByTarget(readSentinelBindings(bindingsPath))
    const targetIds = [...bindings.keys()].sort()

    for (const targetId of targetIds) {
      if (cur.cancelled || stopped || !enabled()) return
      const binding = bindings.get(targetId)
      if (binding === undefined) continue
      const liveAgent = agentById(agentRegistry, targetId)
      if (liveAgent === undefined || liveAgent === null) continue
      if (effectivePresetOf(ctx, liveAgent) !== COORDINATOR_PRESET) continue
      if (followupOf(liveAgent) === undefined) continue
      const cwd = workingDirectoryOf(ctx, liveAgent as Agent) ?? cwdOf(liveAgent as GuardAgent)
      const root = findStateRoot(cwd)
      const orchState = peekStateAt(stateFileForRoot(root))
      if (orchState === undefined || !orchState.active) continue

      const sourceEvents = await readSessionEvents(ctx, binding.sourceSessionId)
      if (sourceEvents === undefined) {
        warnOnce(`source:${binding.sourceSessionId}`, `orchestrator sentinel: 暂时读不到来源会话 ${binding.sourceSessionId} 的原始日志，本轮跳过`)
        continue
      }
      const humanSeqs = humanSourceEvents(sourceEvents).map(item => item.seq)
      if (humanSeqs.length === 0) continue
      const goalRevision = goalRevisionOf(binding.bindingId, humanSeqs)
      const existing = store.targets[targetId]
      const wasExisting = existing !== undefined && existing.bindingId === binding.bindingId && existing.goalRevision === goalRevision
      const target = reconcileTarget(existing, binding, goalRevision, startedAt)
      if (!wasExisting) { store.targets[targetId] = target; dirty = true }

      const targetEvents = await readSessionEvents(ctx, targetId)
      if (targetEvents === undefined) {
        warnOnce(`target:${targetId}`, `orchestrator sentinel: 暂时读不到目标会话 ${targetId} 的原始日志，本轮跳过`)
        continue
      }
      const signals = sentinelTargetSignals(targetEvents, binding.targetSeqAtDispatch)
      const observedProgressSeq = target.lastProgressSeq ?? -1
      const progressSeq = signals.progressSeq
      if (progressSeq > observedProgressSeq) {
        target.lastProgressSeq = progressSeq
        target.stallAudited = false
        dirty = true
      } else if (target.lastProgressSeq === undefined) {
        target.lastProgressSeq = progressSeq
        dirty = true
      }
      const observedProgressAt = Math.max(binding.dispatchedAt, signals.latestProgressAt)
      if ((target.lastProgressAt ?? 0) < observedProgressAt) { target.lastProgressAt = observedProgressAt; dirty = true }
      if (!signals.hasHandoff) continue

      const due = auditDue({
        now: startedAt, dispatchedAt: binding.dispatchedAt, progressSeq, state: target,
        minAgeMs: current.minAgeMs(), recheckMs: current.recheckMs(), stallMs: current.stallMs(),
      })
      if (!due.due) continue
      const auditWindow = pruneNoticeWindow(store.audits, startedAt)
      if (auditWindow.length >= current.maxAudits()) continue
      if (target.failures > 0 && target.backoffUntil === undefined) { /* 损坏状态无退避信息时按当前门槛重试 */ }

      const packet: BuiltSentinelPacket = buildSentinelPacket({
        binding, sourceEvents, targetEvents, now: startedAt, contextChars: current.contextChars(),
      })
      if (packet.goalRevision !== goalRevision) continue
      const previous = { lastAuditAt: target.lastAuditAt, lastAuditedProgressSeq: target.lastAuditedProgressSeq }
      target.lastAuditAt = startedAt
      target.lastAuditedProgressSeq = progressSeq
      target.lastSeenAt = startedAt
      store.audits = [...auditWindow, startedAt]
      store.updatedAt = startedAt
      try {
        writeSentinelStore(storePath, store)
      } catch (error) {
        warn(`orchestrator sentinel: 审视前持久化限频状态失败，已放弃本次调用：${errorText(error)}`)
        return
      }
      // 预写成功后，本次尝试的后续状态一律在结果回来时从磁盘重新读取并提交，不能再回写这份旧快照。
      dirty = false

      // 预写状态成功后才真正启动模型调用；从这里起每步失败都进入退避，不抛出到定时器。
      const timeout = setTimeout(() => {
        cur.timedOut = true
        try { cur.controller.abort() } catch { /* 已取消 */ }
        safeDispose(cur.activation)
      }, current.timeoutMs())
      cur.timeoutTimer = timeout

      const monitorMs = current.monitorMs()
      if (monitorMs > 0) {
        const monitor = (): void => {
          if (cur.cancelled || cur.timedOut) return
          const alive = agentById(agentRegistry, targetId)
          if (alive === undefined || alive === null || followupOf(alive) === undefined) { cancelInFlight('target-gone'); return }
          if (effectivePresetOf(ctx, alive) !== COORDINATOR_PRESET) { cancelInFlight('preset-changed'); return }
          const latest = latestBindingsByTarget(readSentinelBindings(bindingsPath)).get(targetId)
          if (latest === undefined || latest.bindingId !== binding.bindingId) { cancelInFlight('binding-changed'); return }
          const activeNow = peekStateAt(stateFileForRoot(root))
          if (activeNow === undefined || !activeNow.active) cancelInFlight('target-inactive')
        }
        cur.monitorTimer = setInterval(monitor, monitorMs)
        cur.monitorTimer.unref?.()
      }

      const spec: Record<string, unknown> = {
        provider: 'spawn',
        agentPreset: SENTINEL_PRESET,
        label: 'sentinel',
        parent: liveAgent,
        prompt: [{ type: 'text', text: packet.text }],
        delivery: 'caller',
        signal: cur.controller.signal,
      }
      const startPromise = Promise.resolve().then(() => subagentService.startActivation(spec))
      let started: { kind: 'value'; value: SubagentActivationLike } | { kind: 'aborted' }
      try {
        started = await raceAbort(startPromise, cur.controller.signal)
      } catch (error) {
        if (cur.cancelled && !cur.timedOut) { rollbackAttempt(binding, goalRevision, startedAt, previous); return }
        if (cur.timedOut) recordFailure(binding, goalRevision, previous, 'timeout', '哨兵启动超时')
        else recordFailure(binding, goalRevision, previous, 'start-failed', errorText(error))
        return
      }
      if (started.kind === 'aborted' || cur.cancelled || cur.timedOut) {
        if (started.kind === 'value') safeDispose(started.value)
        else void startPromise.then(activation => safeDispose(activation), () => undefined)
        if (cur.cancelled && !cur.timedOut) rollbackAttempt(binding, goalRevision, startedAt, previous)
        else if (cur.timedOut) recordFailure(binding, goalRevision, previous, 'timeout', '哨兵启动超时')
        return
      }
      const activation = started.value
      cur.activation = activation
      if (cur.cancelled || cur.timedOut) {
        safeDispose(activation)
        if (cur.cancelled && !cur.timedOut) rollbackAttempt(binding, goalRevision, startedAt, previous)
        else if (cur.timedOut) recordFailure(binding, goalRevision, previous, 'timeout', '哨兵审视超时')
        return
      }
      const resultPromise = Promise.resolve().then(() => activation.result)
      let settled: { kind: 'value'; value: SubagentResultLike } | { kind: 'aborted' }
      try {
        settled = await raceAbort(resultPromise, cur.controller.signal)
      } catch (error) {
        if (cur.cancelled && !cur.timedOut) { rollbackAttempt(binding, goalRevision, startedAt, previous); return }
        if (cur.timedOut) recordFailure(binding, goalRevision, previous, 'timeout', '哨兵审视超时')
        else recordFailure(binding, goalRevision, previous, 'result-failed', errorText(error))
        return
      }
      if (settled.kind === 'aborted' || cur.cancelled || cur.timedOut) {
        if (cur.cancelled && !cur.timedOut) rollbackAttempt(binding, goalRevision, startedAt, previous)
        else if (cur.timedOut) recordFailure(binding, goalRevision, previous, 'timeout', '哨兵审视超时')
        return
      }
      const result = settled.value
      const finishedAt = nowFn()

      // 结果回来后重新核实：目标仍精确在线、仍是协调者、绑定未换、源目标版本未改、active 仍为 true。
      const revalidated = await (async (): Promise<{ ok: true; agent: AgentLike; root: string } | { ok: false; reason: string }> => {
        if (stopped || !enabled()) return { ok: false, reason: 'disabled' }
        const live = agentById(agentRegistry, targetId)
        if (live === undefined || live === null || followupOf(live) === undefined) return { ok: false, reason: 'target-gone' }
        if (effectivePresetOf(ctx, live) !== COORDINATOR_PRESET) return { ok: false, reason: 'preset-changed' }
        const latest = latestBindingsByTarget(readSentinelBindings(bindingsPath)).get(targetId)
        if (latest === undefined || latest.bindingId !== binding.bindingId || latest.sourceSessionId !== binding.sourceSessionId || latest.targetSeqAtDispatch !== binding.targetSeqAtDispatch) {
          return { ok: false, reason: 'binding-changed' }
        }
        const sourceNow = await readSessionEvents(ctx, binding.sourceSessionId)
        if (sourceNow === undefined) return { ok: false, reason: 'source-unreadable' }
        const revisionNow = goalRevisionOf(binding.bindingId, humanSourceEvents(sourceNow).map(item => item.seq))
        if (revisionNow !== goalRevision) return { ok: false, reason: 'goal-revised' }
        const cwdNow = workingDirectoryOf(ctx, live as Agent) ?? cwdOf(live as GuardAgent)
        const rootNow = findStateRoot(cwdNow)
        const stateNow = peekStateAt(stateFileForRoot(rootNow))
        if (stateNow === undefined || !stateNow.active) return { ok: false, reason: 'target-inactive' }
        return { ok: true, agent: live as AgentLike, root: rootNow }
      })()
      if (!revalidated.ok) {
        rollbackAttempt(binding, goalRevision, startedAt, previous)
        return
      }
      if (result === null || typeof result !== 'object') {
        recordFailure(binding, goalRevision, previous, 'result-invalid', '哨兵结果不是对象')
        return
      }
      if (result.stopReason !== 'completed') {
        const code = `stop-${typeof result.stopReason === 'string' && result.stopReason !== '' ? result.stopReason : 'unknown'}`
        recordFailure(binding, goalRevision, previous, code, `哨兵未正常完成（stopReason=${String(result.stopReason)}）${result.diagnostic === undefined ? '' : `：${result.diagnostic}`}`)
        return
      }
      const parsed = parseSentinelOutput(resultTextOf(result), new Set(packet.refs))
      if (!parsed.ok) {
        recordFailure(binding, goalRevision, previous, `parse-${parsed.reason}`, `哨兵输出未通过协议校验：${parsed.detail}`)
        return
      }

      const freshStore = readSentinelStore(storePath)
      pruneStore(freshStore, finishedAt, current.duplicateMs())
      const freshTarget = freshStore.targets[targetId]
      if (freshTarget === undefined || freshTarget.bindingId !== binding.bindingId || freshTarget.goalRevision !== goalRevision) {
        rollbackAttempt(binding, goalRevision, startedAt, previous)
        return
      }
      const previousTarget = structuredClone(freshTarget)
      const findings: SentinelFinding[] = parsed.output.findings
      const selection = selectNotice({
        targetId, goalRevision, findings, state: previousTarget, now: finishedAt,
        duplicateMs: current.duplicateMs(), maxNoticesPerHour: current.maxNotices(),
      })
      const qualifiedDeferred = selection.deferred.filter(item => item.reason !== 'below-threshold')
      const outcome = {
        at: finishedAt,
        findings: findings.length,
        deferred: qualifiedDeferred.map(item => ({ category: item.finding.category, severity: item.finding.severity, confidence: item.finding.confidence })),
      }
      freshTarget.lastAuditAt = startedAt
      freshTarget.lastAuditFinishedAt = finishedAt
      freshTarget.lastAuditedProgressSeq = progressSeq
      freshTarget.lastSeenAt = finishedAt
      freshTarget.failures = 0
      delete freshTarget.backoffUntil
      delete freshTarget.lastError
      freshTarget.stallAudited = due.stalled
      freshStore.updatedAt = finishedAt

      if (selection.delivered === undefined) {
        freshTarget.lastAuditOutcome = outcome
        freshStore.targets[targetId] = freshTarget
        try { writeSentinelStore(storePath, freshStore) } catch (error) { warn(`orchestrator sentinel: 保存审视结论失败：${errorText(error)}`) }
        return
      }

      const candidate = selection.delivered
      const report = renderSentinelReport({
        targetSessionId: targetId, binding, goalRevision, finding: candidate.finding, generatedAt: finishedAt,
      })
      let reportFile: { absolutePath: string; relativePath: string }
      try {
        reportFile = writeSentinelReport(revalidated.root, report, finishedAt, randomId)
      } catch (error) {
        recordFailure(binding, goalRevision, previous, 'report-write-failed', `哨兵报告写入失败：${errorText(error)}`)
        return
      }
      const notice = renderSentinelNotice({ finding: candidate.finding, reportRelativePath: reportFile.relativePath })
      const message: SentinelMessage = {
        id: newMessageId(), role: 'user', content: [{ type: 'text', text: notice.text }],
        source: { kind: 'orchestrator-sentinel', form: 'notice', summary: notice.summary },
      }
      const categoryNotices = pruneCategoryNotices(freshTarget.categoryNotices, finishedAt, current.duplicateMs())
      categoryNotices[candidate.categoryKey] = finishedAt
      freshTarget.categoryNotices = categoryNotices
      freshTarget.fingerprints = [...freshTarget.fingerprints, { hash: candidate.fingerprint, at: finishedAt }]
      freshTarget.lastNoticeAt = [...pruneNoticeWindow(freshTarget.lastNoticeAt, finishedAt), finishedAt]
      freshTarget.lastAuditOutcome = {
        ...outcome,
        delivered: { category: candidate.finding.category, severity: candidate.finding.severity, confidence: candidate.finding.confidence },
      }
      freshStore.targets[targetId] = freshTarget
      try {
        writeSentinelStore(storePath, freshStore)
      } catch (error) {
        try { removeReport(reportFile.absolutePath) } catch { /* 孤立报告清理失败只告警 */ }
        recordFailure(binding, goalRevision, previous, 'state-commit-failed', `投递判定落盘失败：${errorText(error)}`)
        return
      }

      try {
        const followup = followupOf(revalidated.agent)
        if (followup === undefined) throw new Error('目标 followup 不可用')
        followup.call(revalidated.agent, message)
      } catch (error) {
        try { removeReport(reportFile.absolutePath) } catch { /* 报告清理失败不回滚已判定未投递语义 */ }
        // 回滚已投递判定（指纹、类别冷却、小时窗口、消耗的进展），并从这个版本已有失败次数开始退避。
        try {
          const rollbackStore = readSentinelStore(storePath)
          const rollbackTarget = structuredClone(previousTarget)
          rollbackTarget.lastAuditAt = startedAt
          rollbackTarget.lastAuditFinishedAt = finishedAt
          rollbackTarget.lastSeenAt = finishedAt
          rollbackTarget.failures = previousTarget.failures + 1
          rollbackTarget.backoffUntil = finishedAt + sentinelBackoffMs(previousTarget.failures)
          rollbackTarget.lastError = { at: finishedAt, code: 'followup-failed', message: clipText(errorText(error), 400) }
          if (previous.lastAuditedProgressSeq === undefined) delete rollbackTarget.lastAuditedProgressSeq
          else rollbackTarget.lastAuditedProgressSeq = previous.lastAuditedProgressSeq
          rollbackStore.targets[targetId] = rollbackTarget
          rollbackStore.updatedAt = finishedAt
          writeSentinelStore(storePath, rollbackStore)
        } catch (rollbackError) {
          warn(`orchestrator sentinel: followup 失败后的状态回滚失败：${errorText(rollbackError)}`)
        }
        warn(`orchestrator sentinel: 向协调者 ${targetId} 投递提醒失败，已回滚投递判定并退避：${errorText(error)}`)
        return
      }
      return
    }

    if (dirty && !cur.cancelled && !stopped) {
      store.updatedAt = startedAt
      try { writeSentinelStore(storePath, store) } catch (error) { warn(`orchestrator sentinel: 保存观察状态失败：${errorText(error)}`) }
    }
  }

  const active = (): boolean => enabled() || heartbeatEnabled()
  const scan = (): Promise<void> => {
    if (stopped) return Promise.resolve()
    if (!active()) { cancelInFlight('disabled'); return Promise.resolve() }
    if (inFlight !== undefined) return inFlight.promise ?? Promise.resolve()
    const cur: InFlight = { controller: new AbortController(), cancelled: false, timedOut: false }
    inFlight = cur
    const promise = runScan(cur)
      .catch(error => { warn(`orchestrator sentinel: 审视/心跳巡检异常：${errorText(error)}`) })
      .finally(() => {
        clearInFlightTimers(cur)
        if (inFlight === cur) inFlight = undefined
        if (!stopped && active() && timer === undefined) armTimer()
      })
    cur.promise = promise
    return promise
  }

  const clearTimer = (): void => {
    if (timer !== undefined) { clearTimeout(timer); timer = undefined }
  }
  const armTimer = (): void => {
    if (stopped || timer !== undefined || !active()) return
    timer = setTimeout(() => {
      timer = undefined
      if (stopped) return
      if (!active()) { cancelInFlight('disabled'); return }
      void scan()
    }, current.intervalMs())
    timer.unref?.()
  }
  const refresh = (): void => {
    if (stopped) return
    if (!active()) { cancelInFlight('disabled'); clearTimer(); return }
    armTimer()
  }
  const stop = (): void => {
    stopped = true
    clearTimer()
    cancelInFlight('stopped')
  }

  // 启动不补审也不补发心跳：只安放 unref 定时器，首个 tick 在一个 interval 之后；关闭/卸载立即取消在飞。
  if (active()) armTimer()
  ctx.effect?.(() => stop)
  return { scan, refresh, stop }
}

const removeReport = (absolutePath: string): void => {
  rmSync(absolutePath, { force: true })
}
