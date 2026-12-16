// 进度心跳纯逻辑：只读原始日志信号，判定是否催协调者向源主会话阶段汇报或说明卡点。
// 不调用模型/工具，不取消、不判定死锁；通知自身、失败与仍在运行迹象都不刷新确认进展锚点。
import { defaultHeartbeatState, type SentinelBinding, type SentinelHeartbeatState } from './sentinel-state.ts'

export const HEARTBEAT_MAX_NOTICES = 3
export const HEARTBEAT_RECENT_ACTIVITY_MS = 5 * 60_000
export const PROGRESS_HEARTBEAT_DEFAULTS = {
  progressHeartbeat: true,
  progressHeartbeatMinutes: 10,
  progressStallMinutes: 20,
  progressCooldownMinutes: 15,
  progressSourceNotice: false,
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
  pendingToolCalls: number
  /** 仅由工作类日志事件推得；不含插件提醒、用户消息或失败通知。 */
  latestActivityAt: number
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

/** 从目标原始日志提取确认进展、成功对外汇报与仅在途证据；各类锚点全部来自日志时间与 seq。 */
export function extractProgressSignals(binding: Pick<SentinelBinding, 'sourceSessionId' | 'targetSeqAtDispatch'>, events: readonly unknown[]): ProgressSignals {
  const calls = new Map<string, ToolCallInfo>()
  const pending = new Set<string>()
  const confirmed: ConfirmedProgressSignal[] = []
  const reports: Array<{ seq: number; time: number }> = []
  let latestActivityAt = 0
  for (const event of rawEvents(events)) {
    if (event.seq < binding.targetSeqAtDispatch) continue
    const data = isObject(event.data) ? event.data : undefined
    if (event.type === 'assistant/message' || event.type === 'tool/call' || event.type === 'tool/result') {
      latestActivityAt = Math.max(latestActivityAt, event.time)
    }
    if (event.type === 'tool/call') {
      const callId = stringAt(data, 'callId')
      if (callId === undefined || callId === '') continue
      pending.add(callId)
      const name = stringAt(data, 'name')
      if (name !== undefined && name !== '') calls.set(callId, { name, arguments: data?.arguments })
      continue
    }
    if (event.type === 'tool/result') {
      const message = recordAt(data, 'message')
      const callId = stringAt(message, 'toolCallId') ?? stringAt(message, 'callId') ?? stringAt(data, 'callId') ?? stringAt(sourceOf(message), 'callId')
      if (callId !== undefined) pending.delete(callId)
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
    pendingToolCalls: pending.size,
    latestActivityAt,
  }
}

export interface HeartbeatRunningEvidence {
  agentRunning: boolean
  activeSubagents: number
  pendingToolCalls: number
  recentActivity: boolean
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
  evidence: HeartbeatRunningEvidence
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
  evidence?: Partial<HeartbeatRunningEvidence>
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
  const evidence: HeartbeatRunningEvidence = {
    agentRunning: input.evidence?.agentRunning === true,
    activeSubagents: Math.max(0, Math.trunc(input.evidence?.activeSubagents ?? 0)),
    pendingToolCalls: Math.max(0, Math.trunc(input.evidence?.pendingToolCalls ?? 0)),
    recentActivity: input.evidence?.recentActivity === true,
  }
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
        lastProgressSeq, progressSeqAtNotice: lastProgressSeq, evidence,
      },
    }
  }
  if (!state.stallNotified && now - quietSince >= config.stallMs) {
    return {
      state,
      reminder: {
        kind: 'stall', number, maxNotices: HEARTBEAT_MAX_NOTICES, nextCooldownMinutes,
        minutesSinceReport, quietMinutes, progressCount: signals.progressSinceReport.length,
        ...(lastProgressSeq === undefined ? {} : { lastProgressSeq }), evidence,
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

export function describeRunningEvidence(evidence: HeartbeatRunningEvidence): string {
  const parts: string[] = []
  if (evidence.agentRunning) parts.push('协调者运行中')
  if (evidence.activeSubagents > 0) parts.push(`${evidence.activeSubagents}个子代理活跃`)
  if (evidence.pendingToolCalls > 0) parts.push(`${evidence.pendingToolCalls}个工具未完成`)
  if (evidence.recentActivity) parts.push('近期有活动')
  return parts.length === 0 ? '暂未见仍在运行迹象（不等于已停摆）' : parts.join('、')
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
  reportRelativePath?: string
}

/** 固定四字段短提醒；含报告路径也硬限制在 200 字以内。报告缺失时不引用任何路径。 */
export function renderHeartbeatNotice(input: HeartbeatNoticeInput): { text: string; summary: string } {
  const { reminder } = input
  const label = HEARTBEAT_KIND_LABEL[reminder.kind]
  const conclusion = reminder.kind === 'report'
    ? `距上次汇报或派发已${reminder.minutesSinceReport}分钟且有新进展，请简要汇报阶段与下一步`
    : `已${reminder.quietMinutes}分钟无新确认进展，请说明卡点；不判定卡死`
  const evidence = reminder.kind === 'report'
    ? `确认进展${reminder.progressCount}项${reminder.lastProgressSeq === undefined ? '' : `，最后T${reminder.lastProgressSeq}`}；第${reminder.number}/${reminder.maxNotices}次，${cooldownText(reminder)}`
    : `无进展${reminder.quietMinutes}分钟；${describeRunningEvidence(reminder.evidence)}；第${reminder.number}/${reminder.maxNotices}次，${cooldownText(reminder)}`
  const risk = reminder.kind === 'report'
    ? '仅据日志推断，可能正在汇报途中'
    : '未确认进展不等于停摆，仅据日志，可能误报'
  const prefix = '[系统·进度心跳｜只读催办] '
  const middle = '；改动：无（只读）；验证：'
  const riskLabel = '；风险：'
  const tail = input.reportRelativePath === undefined ? '。' : `。详情：${input.reportRelativePath}`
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

export interface HeartbeatReportInput {
  binding: Pick<SentinelBinding, 'bindingId' | 'sourceSessionId' | 'targetSessionId' | 'dispatchedAt'>
  goalRevision?: string
  signals: ProgressSignals
  reminder: HeartbeatReminder
  now: number
  state?: SentinelHeartbeatState
}

/** 完整本地证据报告；只复述日志信号与本次催办，不写任务状态/代码，也不声称死锁。 */
export function renderHeartbeatReport(input: HeartbeatReportInput): string {
  const { binding, signals, reminder, now } = input
  const iso = (at: number | undefined): string => at === undefined ? '无' : new Date(at).toISOString()
  const evidence = reminder.kind === 'report'
    ? `距上次成功汇报或派发 ${reminder.minutesSinceReport} 分钟；期间新确认进展 ${reminder.progressCount} 项，最后 seq T${reminder.lastProgressSeq ?? '?'}。`
    : `自最后确认进展/成功汇报/派发起无确认进展 ${reminder.quietMinutes} 分钟；不等于停摆或死锁。`
  const progressRows = signals.progressSinceReport.slice(-20).map(item => `- seq T${item.seq}（${new Date(item.time).toISOString()}）${item.kind === 'subagent' ? 'completed 子代理结算' : `工具结果成功：${item.name}`}`)
  return [
    '# 进度心跳报告（本地只读催办，非命令）',
    '',
    `- 生成时间：${new Date(now).toISOString()}`,
    `- 协调者会话：${binding.targetSessionId}`,
    `- 绑定源主会话：${binding.sourceSessionId}`,
    `- 关联：${binding.bindingId}`,
    `- 派发时间：${new Date(binding.dispatchedAt).toISOString()}`,
    ...(input.goalRevision === undefined ? [] : [`- 目标版本：${input.goalRevision}`]),
    '',
    '## 本次催办',
    '',
    `- 类型：${HEARTBEAT_KIND_LABEL[reminder.kind]}（${reminder.kind}）`,
    `- 第 ${reminder.number}/${reminder.maxNotices} 次（同一无汇报间隔上限 ${reminder.maxNotices} 次）`,
    `- 下次冷却：${cooldownText(reminder)}`,
    `- 距上次成功汇报或派发：${reminder.minutesSinceReport} 分钟`,
    `- 无确认进展时长：${reminder.quietMinutes} 分钟`,
    '',
    '## 日志证据与状态',
    '',
    `- ${evidence}`,
    `- 最近成功对外汇报 seq：${signals.lastReportSeq === undefined ? '无' : `T${signals.lastReportSeq}（${iso(signals.lastReportAt)}）`}`,
    `- 本轮绑定内最后确认进展：${signals.lastConfirmedProgressSeq === undefined ? '无' : `T${signals.lastConfirmedProgressSeq}（${iso(signals.lastConfirmedProgressAt)}）`}`,
    `- 最近成功汇报后的确认进展数：${signals.progressSinceReport.length}`,
    `- 未完成工具调用：${signals.pendingToolCalls}`,
    `- 最近工作日志活动：${iso(signals.latestActivityAt === 0 ? undefined : signals.latestActivityAt)}`,
    '',
    '### 确认进展条目（仅成功工具结果与 completed 子代理结算）',
    '',
    ...(progressRows.length === 0 ? ['- 无'] : progressRows),
    '',
    '## 仍可能在运行（仅用于措辞，不刷新确认进展时间）',
    '',
    `- ${describeRunningEvidence(reminder.evidence)}`,
    '',
    '## 边界',
    '',
    '本报告由本地插件读取原始会话日志后生成，不调用模型、不取消工作、不修改任务状态、证据或代码。',
    '已催办不代表协调者已汇报；未确认进展不等于停摆或死锁。通知本身、失败与重试都不会重置确认进展锚点。',
    '',
  ].join('\n')
}

/** 可选源主会话只读知情；不要求回复，不暗示协调者已经汇报。 */
export function renderProgressSourceNotice(input: { targetSessionId: string; reminder: HeartbeatReminder; reportRelativePath?: string }): { text: string; summary: string } {
  const { targetSessionId, reminder } = input
  const label = HEARTBEAT_KIND_LABEL[reminder.kind]
  const text = `[系统·进度知情｜只读提示] 协调者会话 ${targetSessionId} 的进度心跳已催办第 ${reminder.number} 次（${label}）。只读知情，不能判定卡死，无需回复或转发；不代表协调者已汇报。${input.reportRelativePath === undefined ? '' : `参考报告：${input.reportRelativePath}`}`
  return { text, summary: `协调者 ${targetSessionId} 第 ${reminder.number} 次进度心跳（只读知情，不代表已汇报）` }
}
