// 进度心跳纯逻辑：只读原始日志信号，判定是否催协调者阶段汇报或说明卡点。
// 不调用模型/工具，不取消、不判定死锁；通知自身、失败与重试都不刷新确认进展锚点。
import { defaultHeartbeatState, type SentinelBinding, type SentinelHeartbeatState } from './sentinel-state.ts'

export const HEARTBEAT_MAX_NOTICES = 3
export const PROGRESS_HEARTBEAT_DEFAULTS = {
  progressHeartbeat: true,
  progressHeartbeatMinutes: 10,
  progressStallMinutes: 20,
  progressCooldownMinutes: 15,
} as const
export type HeartbeatKind = 'report' | 'stall'
export const HEARTBEAT_KIND_LABEL: Record<HeartbeatKind, string> = { report: '阶段汇报', stall: '卡点说明' }

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)

const recordAt = (value: unknown, key: string): Record<string, unknown> | undefined => {
  if (!isObject(value)) return undefined
  return isObject(value[key]) ? value[key] as Record<string, unknown> : undefined
}

const stringAt = (value: unknown, key: string): string | undefined => {
  if (!isObject(value)) return undefined
  const field = value[key]
  return typeof field === 'string' ? field : undefined
}

const sourceOf = (value: unknown): Record<string, unknown> | undefined => recordAt(value, 'source')

// 沟通/控制类工具即使成功也不代表工作向前推进；session_send_message 只用于识别成功对外汇报。
const CONTROL_TOOL_EXACT: ReadonlySet<string> = new Set([
  'session_send_message', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent',
  'subagent', 'subagent_fork', 'ask_user_question', 'present', 'orch_mode', 'workspace_active_branches',
  'enter_worktree', 'create_worktree', 'exit_worktree', 'get_goal', 'create_goal', 'update_goal',
  'todo_write', 'todo_read', 'schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit',
])
const CONTROL_TOOL_PREFIX = /^(?:team_task_|schedule_|subagent_|agent_team_)/

export function isCommunicationOrControlTool(name: string): boolean {
  return CONTROL_TOOL_EXACT.has(name) || CONTROL_TOOL_PREFIX.test(name)
}

export interface ConfirmedProgressSignal {
  seq: number
  time: number
  kind: 'tool' | 'subagent'
  name: string
}

export interface ProgressSignals {
  /** 本轮绑定内最近一次成功的对外汇报（session_send_message → 绑定源会话且结果成功）。 */
  lastReportSeq?: number
  lastReportAt?: number
  /** 本轮绑定内所有确认进展（工具成功结果 / completed 子代理结算），用于判断是否出现新确认进展。 */
  lastConfirmedProgressSeq?: number
  lastConfirmedProgressAt?: number
  /** 最近一次成功对外汇报之后的新确认进展；汇报本身会把该区间清零。 */
  progressSinceReport: ConfirmedProgressSignal[]
  lastProgressSinceReportSeq?: number
  lastProgressSinceReportAt?: number
}

interface ToolCallInfo { name: string; arguments: unknown }

const rawEvents = (events: readonly unknown[]): Array<{ seq: number; time: number; type: string; data: unknown }> => {
  const result: Array<{ seq: number; time: number; type: string; data: unknown }> = []
  for (const raw of events) {
    if (!isObject(raw)) continue
    const { seq, type } = raw
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0 || typeof type !== 'string') continue
    const time = typeof raw.time === 'number' && Number.isFinite(raw.time) ? raw.time : 0
    result.push({ seq, time, type, data: raw.data })
  }
  return result.sort((a, b) => a.seq - b.seq)
}

const reportTargetsSource = (rawArguments: unknown, sourceSessionId: string): boolean => {
  if (sourceSessionId === '') return false
  let args: unknown = rawArguments
  if (typeof args === 'string') {
    try { args = JSON.parse(args) } catch { return false }
  }
  return stringAt(args, 'session_id') === sourceSessionId
}

/** 从目标原始日志提取确认进展与成功对外汇报；各类锚点全部来自日志时间与 seq。 */
export function extractProgressSignals(binding: Pick<SentinelBinding, 'sourceSessionId' | 'targetSeqAtDispatch'>, events: readonly unknown[]): ProgressSignals {
  const calls = new Map<string, ToolCallInfo>()
  const confirmed: ConfirmedProgressSignal[] = []
  const reports: Array<{ seq: number; time: number }> = []
  for (const event of rawEvents(events)) {
    if (event.seq < binding.targetSeqAtDispatch) continue
    const data = isObject(event.data) ? event.data : undefined
    if (event.type === 'tool/call') {
      const callId = stringAt(data, 'callId')
      if (callId === undefined || callId === '') continue
      const name = stringAt(data, 'name')
      if (name !== undefined && name !== '') calls.set(callId, { name, arguments: data?.arguments })
      continue
    }
    if (event.type === 'tool/result') {
      const message = recordAt(data, 'message')
      const callId = stringAt(message, 'toolCallId') ?? stringAt(message, 'callId') ?? stringAt(data, 'callId') ?? stringAt(sourceOf(message), 'callId')
      const failed = message?.isError === true || data?.error !== undefined
      if (failed) continue
      const call = callId === undefined ? undefined : calls.get(callId)
      if (call === undefined) continue
      if (call.name === 'session_send_message') {
        if (reportTargetsSource(call.arguments, binding.sourceSessionId)) reports.push({ seq: event.seq, time: event.time })
        continue
      }
      if (isCommunicationOrControlTool(call.name)) continue
      confirmed.push({ seq: event.seq, time: event.time, kind: 'tool', name: call.name })
      continue
    }
    if (event.type === 'user/message') {
      if (stringAt(sourceOf(data), 'kind') !== 'subagent-settled') continue
      if (stringAt(sourceOf(data), 'stopReason') !== 'completed') continue
      confirmed.push({ seq: event.seq, time: event.time, kind: 'subagent', name: 'subagent-settled' })
    }
  }
  const lastReport = reports.length === 0 ? undefined : reports[reports.length - 1]
  const progressSinceReport = confirmed.filter(item => lastReport === undefined || item.seq > lastReport.seq)
  const lastOverall = confirmed.length === 0 ? undefined : confirmed[confirmed.length - 1]
  const lastSinceReport = progressSinceReport.length === 0 ? undefined : progressSinceReport[progressSinceReport.length - 1]
  return {
    ...(lastReport === undefined ? {} : { lastReportSeq: lastReport.seq, lastReportAt: lastReport.time }),
    ...(lastOverall === undefined ? {} : { lastConfirmedProgressSeq: lastOverall.seq, lastConfirmedProgressAt: lastOverall.time }),
    progressSinceReport,
    ...(lastSinceReport === undefined ? {} : { lastProgressSinceReportSeq: lastSinceReport.seq, lastProgressSinceReportAt: lastSinceReport.time }),
  }
}

export interface HeartbeatConfig {
  heartbeatMs: number
  stallMs: number
  cooldownMs: number
}

export interface HeartbeatReminder {
  kind: HeartbeatKind
  /** 本次是同一无汇报间隔内第 N 次（1..3）。 */
  number: number
  maxNotices: number
  /** 本次成功入箱后的下次冷却；已达 .number===maxNotices 时为 0。 */
  nextCooldownMinutes: number
  minutesSinceReport: number
  quietMinutes: number
  progressCount: number
  lastProgressSeq?: number
  progressSeqAtNotice?: number
}

export interface HeartbeatEvaluation {
  /** 更新锚点、新进展/新成功汇报复位之后的状态；通知计数只在真正入箱后由 heartbeatNoticeCommitted 推进。 */
  state: SentinelHeartbeatState
  reminder?: HeartbeatReminder
}

/** 同一无汇报间隔内已发 n 次后的等待冷却：1→C，2→2C；第 3 次后达到上限不再等待。 */
export function heartbeatCooldownForNext(noticesSent: number, cooldownMs: number): number {
  if (noticesSent <= 0 || noticesSent >= HEARTBEAT_MAX_NOTICES) return 0
  return cooldownMs * 2 ** (noticesSent - 1)
}

export function evaluateProgressHeartbeat(input: {
  state: SentinelHeartbeatState
  binding: Pick<SentinelBinding, 'dispatchedAt'>
  signals: ProgressSignals
  now: number
  config: HeartbeatConfig
}): HeartbeatEvaluation {
  const { binding, signals, now, config } = input
  let state: SentinelHeartbeatState = { ...input.state, stallNotified: input.state.stallNotified ?? false, notices: input.state.notices ?? 0 }
  if (state.dispatchedAt !== binding.dispatchedAt) {
    state = defaultHeartbeatState(binding.dispatchedAt)
  }
  if (state.dispatchedAt === undefined) state.dispatchedAt = binding.dispatchedAt

  const newReport = signals.lastReportSeq !== undefined
    && (state.lastReportSeq === undefined || signals.lastReportSeq > state.lastReportSeq)
  if (newReport) {
    state.lastReportSeq = signals.lastReportSeq
    state.lastReportAt = signals.lastReportAt
    state.notices = 0
    delete state.lastNoticeAt
    delete state.lastNoticeKind
    state.stallNotified = false
    // 汇报成功即清零阶段催办与卡点周期；新进展必须出现在这次汇报之后才算新的未汇报进展。
    state.lastProgressRemindedSeq = signals.lastReportSeq
  }

  if (signals.lastConfirmedProgressSeq !== undefined
    && (state.lastProgressSeq === undefined || signals.lastConfirmedProgressSeq > state.lastProgressSeq)) {
    state.lastProgressSeq = signals.lastConfirmedProgressSeq
    state.lastProgressAt = signals.lastConfirmedProgressAt
    // 只有新的确认进展或成功汇报才开启新的无进展周期；失败/心跳通知不走这里。
    state.stallNotified = false
  }

  const noReportAnchor = Math.max(binding.dispatchedAt, state.lastReportAt ?? 0)
  const notices = state.notices
  if (notices >= HEARTBEAT_MAX_NOTICES) return { state }
  const cooldown = notices > 0 && state.lastNoticeAt !== undefined ? heartbeatCooldownForNext(notices, config.cooldownMs) : 0
  if (notices > 0 && state.lastNoticeAt !== undefined && now - state.lastNoticeAt < cooldown) return { state }

  const number = notices + 1
  const nextCooldownMs = number >= HEARTBEAT_MAX_NOTICES ? 0 : heartbeatCooldownForNext(number, config.cooldownMs)
  const nextCooldownMinutes = Math.round(nextCooldownMs / 60_000)
  const minutesSinceReport = Math.max(0, Math.floor((now - noReportAnchor) / 60_000))
  const quietSince = Math.max(binding.dispatchedAt, state.lastReportAt ?? 0, signals.lastProgressSinceReportAt ?? 0)
  const quietMinutes = Math.max(0, Math.floor((now - quietSince) / 60_000))
  const lastProgressSeq = signals.lastProgressSinceReportSeq
  const unreportedProgress = lastProgressSeq !== undefined
    && (state.lastProgressRemindedSeq === undefined || lastProgressSeq > state.lastProgressRemindedSeq)

  if (now - noReportAnchor >= config.heartbeatMs && unreportedProgress) {
    return {
      state,
      reminder: {
        kind: 'report', number, maxNotices: HEARTBEAT_MAX_NOTICES, nextCooldownMinutes,
        minutesSinceReport, quietMinutes, progressCount: signals.progressSinceReport.length,
        lastProgressSeq, progressSeqAtNotice: lastProgressSeq,
      },
    }
  }
  if (!state.stallNotified && now - quietSince >= config.stallMs) {
    return {
      state,
      reminder: {
        kind: 'stall', number, maxNotices: HEARTBEAT_MAX_NOTICES, nextCooldownMinutes,
        minutesSinceReport, quietMinutes, progressCount: signals.progressSinceReport.length,
        ...(lastProgressSeq === undefined ? {} : { lastProgressSeq }),
      },
    }
  }
  return { state }
}

/** 仅在 followup 真正返回（入箱）后推进次数与冷却；抛错时调用方不要调用本函数。 */
export function heartbeatNoticeCommitted(state: SentinelHeartbeatState, reminder: HeartbeatReminder, now: number): SentinelHeartbeatState {
  return {
    ...state,
    notices: reminder.number,
    lastNoticeAt: now,
    lastNoticeKind: reminder.kind,
    ...(reminder.kind === 'report' && reminder.progressSeqAtNotice !== undefined ? { lastProgressRemindedSeq: reminder.progressSeqAtNotice } : {}),
    ...(reminder.kind === 'stall' ? { stallNotified: true } : {}),
  }
}

const clip = (text: string, max: number): string => {
  if (max <= 0) return ''
  if (text.length <= max) return text
  if (max === 1) return '…'
  return `${text.slice(0, max - 1)}…`
}

const cooldownText = (reminder: HeartbeatReminder): string =>
  reminder.nextCooldownMinutes > 0 ? `下次冷却${reminder.nextCooldownMinutes}分钟` : `已达${reminder.maxNotices}次上限`

export interface HeartbeatNoticeInput {
  reminder: HeartbeatReminder
}

/** 固定四字段短提醒，硬限制在 200 字以内。 */
export function renderHeartbeatNotice(input: HeartbeatNoticeInput): { text: string; summary: string } {
  const { reminder } = input
  const label = HEARTBEAT_KIND_LABEL[reminder.kind]
  const conclusion = reminder.kind === 'report'
    ? `距上次汇报或派发已${reminder.minutesSinceReport}分钟且有新进展，请简要汇报阶段与下一步`
    : `已${reminder.quietMinutes}分钟无新确认进展，请说明卡点；不判定卡死`
  const evidence = reminder.kind === 'report'
    ? `确认进展${reminder.progressCount}项${reminder.lastProgressSeq === undefined ? '' : `，最后T${reminder.lastProgressSeq}`}；第${reminder.number}/${reminder.maxNotices}次，${cooldownText(reminder)}`
    : `无进展${reminder.quietMinutes}分钟；第${reminder.number}/${reminder.maxNotices}次，${cooldownText(reminder)}`
  const risk = reminder.kind === 'report'
    ? '仅据日志推断，可能正在汇报途中'
    : '未确认进展不等于停摆，仅据日志，可能误报'
  const prefix = '[系统·进度心跳｜只读催办] '
  const middle = '；改动：无（只读）；验证：'
  const riskLabel = '；风险：'
  const tail = '。'
  const fixed = prefix.length + '结论：'.length + middle.length + riskLabel.length + tail.length
  const budget = Math.max(0, 200 - fixed)
  const riskLength = Math.min(risk.length, Math.min(24, Math.floor(budget * 0.24)))
  const evidenceLength = Math.min(evidence.length, Math.min(60, Math.floor(budget * 0.52)))
  const conclusionLength = Math.max(0, budget - riskLength - evidenceLength)
  const c = clip(conclusion, conclusionLength)
  const e = clip(evidence, evidenceLength)
  const r = clip(risk, riskLength)
  const text = `${prefix}结论：${c}${middle}${e}${riskLabel}${r}${tail}`
  return { text, summary: `${label}第${reminder.number}次进度心跳（只读催办）：${clip(conclusion, 48)}` }
}
