import test from 'node:test'
import assert from 'node:assert/strict'
import {
  HEARTBEAT_MAX_NOTICES, evaluateProgressHeartbeat, extractProgressSignals, heartbeatCooldownForNext, heartbeatNoticeCommitted, isCommunicationOrControlTool,
  renderHeartbeatNotice, renderHeartbeatReport, renderProgressSourceNotice,
} from '../../src/progress-watch.ts'
import type { HeartbeatReminder, HeartbeatRunningEvidence, ProgressSignals } from '../../src/progress-watch.ts'
import { defaultHeartbeatState } from '../../src/sentinel-state.ts'

const MIN = 60_000
const T0 = 1_700_000_000_000
const BINDING = { bindingId: 'b-1', sourceSessionId: 'assistant-1', targetSessionId: 'target-1', dispatchedAt: T0, targetSeqAtDispatch: 1 }

const user = (seq: number, time: number, kind = 'user', extra: Record<string, unknown> = {}, text = '消息') => ({
  seq, time, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }], source: { kind, ...extra } },
})
const assistant = (seq: number, time: number, text = '我在看') => ({
  seq, time, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } } },
})
const toolCall = (seq: number, time: number, callId: string, name: string, args: Record<string, unknown> = {}) => ({
  seq, time, type: 'tool/call', data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) },
})
const toolResult = (seq: number, time: number, callId: string, failed = false) => ({
  seq, time, type: 'tool/result', data: {
    turn: 1, step: 1,
    message: { role: 'tool', toolCallId: callId, isError: failed, content: [{ type: 'text', text: failed ? 'boom' : 'ok' }], source: { kind: 'tool', callId } },
    ...(failed ? { error: { name: 'ToolError', code: 'E', reason: 'boom' } } : {}),
  },
})
const signal = (overrides: Partial<ProgressSignals> = {}): ProgressSignals => ({
  progressSinceReport: [], pendingToolCalls: 0, latestActivityAt: 0, ...overrides,
})
const progress = (seq: number, time: number, kind: 'tool' | 'subagent' = 'tool', name = 'pwsh') => ({ seq, time, kind, name })
const evidence = (overrides: Partial<HeartbeatRunningEvidence> = {}): HeartbeatRunningEvidence => ({
  agentRunning: false, activeSubagents: 0, pendingToolCalls: 0, recentActivity: false, ...overrides,
})
const config = { heartbeatMs: 10 * MIN, stallMs: 20 * MIN, cooldownMs: 15 * MIN }
const reportPath = '.dsh-orch/reports/heartbeat-20261217T013500123Z-abcdef12.md'

test('信号：成功工具结果与 completed 子代理结算才算确认进展；失败、控制类、assistant、tool/call、启动子代理都不算', () => {
  const events = [
    { seq: 0, time: T0, type: 'agent/inbox/spliced', data: {} },
    user(1, T0 + MIN, 'user', {}, '任务'),
    assistant(2, T0 + 2 * MIN),
    toolCall(3, T0 + 3 * MIN, 'c1', 'pwsh', { command: 'pnpm test' }),
    toolResult(4, T0 + 4 * MIN, 'c1'),
    toolCall(5, T0 + 5 * MIN, 'c2', 'write', { path: 'a.ts' }),
    toolResult(6, T0 + 6 * MIN, 'c2', true),
    toolCall(7, T0 + 7 * MIN, 'c3', 'session_send_message', { session_id: 'other', message: '错发' }),
    toolResult(8, T0 + 8 * MIN, 'c3'),
    toolCall(9, T0 + 9 * MIN, 'c4', 'session_send_message', { session_id: 'assistant-1', message: '失败' }),
    toolResult(10, T0 + 10 * MIN, 'c4', true),
    toolCall(11, T0 + 11 * MIN, 'c5', 'list_agents'),
    toolResult(12, T0 + 12 * MIN, 'c5'),
    toolCall(13, T0 + 13 * MIN, 'c6', 'subagent', { task: '干活' }),
    toolResult(14, T0 + 14 * MIN, 'c6'),
    user(15, T0 + 15 * MIN, 'subagent-settled', { stopReason: 'completed', senderSessionId: 'child-1' }, '完成了'),
    user(16, T0 + 16 * MIN, 'subagent-settled', { stopReason: 'error', senderSessionId: 'child-2' }, '失败了'),
    user(17, T0 + 17 * MIN, 'subagent-settled', { stopReason: 'aborted', senderSessionId: 'child-3' }, '被中止'),
    toolCall(18, T0 + 18 * MIN, 'c7', 'team_task_update', { id: 'x' }),
    toolResult(19, T0 + 19 * MIN, 'c7'),
    toolCall(20, T0 + 20 * MIN, 'c8', 'orch_mode', { action: 'phase' }),
    toolResult(21, T0 + 21 * MIN, 'c8'),
    toolCall(22, T0 + 22 * MIN, 'c9', 'pwsh', { command: '待结果' }),
  ]
  const s = extractProgressSignals(BINDING, events)
  assert.deepEqual(s.progressSinceReport.map(item => [item.seq, item.kind, item.name]), [[4, 'tool', 'pwsh'], [15, 'subagent', 'subagent-settled']])
  assert.equal(s.lastConfirmedProgressSeq, 15)
  assert.equal(s.lastProgressSinceReportSeq, 15)
  assert.equal(s.lastProgressSinceReportAt, T0 + 15 * MIN)
  assert.equal(s.lastReportSeq, undefined, '失败/发错会话/仅调用都不算成功汇报')
  assert.equal(s.pendingToolCalls, 1, '只统计尚无配对结果的工具调用')
  assert.equal(s.latestActivityAt, T0 + 22 * MIN, '活动仅用于措辞，来自工作类日志')
  for (const name of ['session_send_message', 'send_message', 'list_agents', 'wait_agent', 'interrupt_agent', 'subagent', 'subagent_fork', 'team_task_update', 'ask_user_question', 'orch_mode', 'present', 'update_goal']) {
    assert.equal(isCommunicationOrControlTool(name), true, name)
  }
  for (const name of ['pwsh', 'bash', 'read', 'write', 'edit', 'glob', 'grep']) assert.equal(isCommunicationOrControlTool(name), false, name)
})

test('信号：只有 session_send_message 成功且 session_id 精确等于绑定源才算成功对外汇报；汇报后开后新区间', () => {
  const events = [
    user(1, T0 + MIN, 'user', {}, '任务'),
    toolCall(2, T0 + 2 * MIN, 'c1', 'session_send_message', { session_id: 'assistant-OTHER', message: '错' }),
    toolResult(3, T0 + 3 * MIN, 'c1'),
    toolCall(4, T0 + 4 * MIN, 'c2', 'session_send_message', { session_id: 'assistant-1', message: '阶段完成' }),
    toolResult(5, T0 + 5 * MIN, 'c2'),
    toolCall(6, T0 + 6 * MIN, 'c3', 'pwsh'),
    toolResult(7, T0 + 7 * MIN, 'c3'),
    toolCall(8, T0 + 8 * MIN, 'c4', 'session_send_message', { session_id: 'assistant-1', message: '失败' }),
    toolResult(9, T0 + 9 * MIN, 'c4', true),
    toolCall(10, T0 + 10 * MIN, 'c5', 'session_send_message', { message: '没写 session_id' }),
    toolResult(11, T0 + 11 * MIN, 'c5'),
  ]
  const s = extractProgressSignals(BINDING, events)
  assert.equal(s.lastReportSeq, 5)
  assert.equal(s.lastReportAt, T0 + 5 * MIN)
  assert.deepEqual(s.progressSinceReport.map(item => item.seq), [7])
  assert.equal(s.lastProgressSinceReportSeq, 7)
  assert.equal(s.lastConfirmedProgressSeq, 7)

  const beforeReport = extractProgressSignals(BINDING, [toolCall(2, T0 + 2 * MIN, 'c1', 'pwsh'), toolResult(3, T0 + 3 * MIN, 'c1'), toolCall(4, T0 + 4 * MIN, 'c2', 'session_send_message', { session_id: 'assistant-1' }), toolResult(5, T0 + 5 * MIN, 'c2')])
  assert.equal(beforeReport.lastReportSeq, 5)
  assert.deepEqual(beforeReport.progressSinceReport, [], '成功汇报把本无汇报区间的旧进展清零')
  assert.equal(beforeReport.lastConfirmedProgressSeq, 3)
})

test('判定：无进展满 20 分钟催一次卡点说明；有确认进展且久未汇报满 10 分钟催阶段汇报', () => {
  const state = defaultHeartbeatState(T0)
  const before = evaluateProgressHeartbeat({ state, binding: BINDING, signals: signal(), now: T0 + 19 * MIN, config })
  assert.equal(before.reminder, undefined)
  assert.equal(before.state.notices, 0)
  const stall = evaluateProgressHeartbeat({ state, binding: BINDING, signals: signal(), now: T0 + 20 * MIN, config, evidence: evidence({ agentRunning: true }) })
  assert.equal(stall.reminder?.kind, 'stall')
  assert.equal(stall.reminder?.number, 1)
  assert.equal(stall.reminder?.quietMinutes, 20)
  assert.equal(stall.reminder?.nextCooldownMinutes, 15)

  const progressSignals = signal({ progressSinceReport: [progress(4, T0 + 2 * MIN)], lastProgressSinceReportSeq: 4, lastProgressSinceReportAt: T0 + 2 * MIN, lastConfirmedProgressSeq: 4, lastConfirmedProgressAt: T0 + 2 * MIN, pendingToolCalls: 1, latestActivityAt: T0 + 9 * MIN })
  const tooEarly = evaluateProgressHeartbeat({ state, binding: BINDING, signals: progressSignals, now: T0 + 9 * MIN, config })
  assert.equal(tooEarly.reminder, undefined)
  assert.equal(tooEarly.state.lastProgressSeq, 4, '锚点即使未到时间也要先记录')
  const report = evaluateProgressHeartbeat({ state, binding: BINDING, signals: progressSignals, now: T0 + 10 * MIN, config })
  assert.equal(report.reminder?.kind, 'report')
  assert.equal(report.reminder?.minutesSinceReport, 10)
  assert.equal(report.reminder?.progressCount, 1)
  assert.equal(report.reminder?.lastProgressSeq, 4)
  assert.equal(report.reminder?.number, 1)
  assert.equal(report.reminder?.nextCooldownMinutes, 15)
})

test('判定：冷却 15→30、最多 3 次；停滞提醒同一无进展周期只一次；通知/失败本身不刷新进度锚点', () => {
  const t = (minutes: number): number => T0 + minutes * MIN
  const p = signal({ progressSinceReport: [progress(4, t(2))], lastProgressSinceReportSeq: 4, lastProgressSinceReportAt: t(2), lastConfirmedProgressSeq: 4, lastConfirmedProgressAt: t(2) })
  let state = defaultHeartbeatState(T0)
  const first = evaluateProgressHeartbeat({ state, binding: BINDING, signals: p, now: t(10), config })
  assert.equal(first.reminder?.kind, 'report')
  assert.equal(first.reminder?.number, 1)
  state = heartbeatNoticeCommitted(first.state, first.reminder!, t(10))
  assert.equal(state.notices, 1)
  assert.equal(state.lastNoticeAt, t(10))
  assert.equal(state.lastNoticeKind, 'report')
  assert.equal(state.lastProgressRemindedSeq, 4)
  // 心跳通知本身进入日志不构成新确认进展：14 分钟时仍在冷却，且不因通知刷新 quiet。
  assert.equal(evaluateProgressHeartbeat({ state, binding: BINDING, signals: p, now: t(24), config }).reminder, undefined)
  const second = evaluateProgressHeartbeat({ state, binding: BINDING, signals: p, now: t(25), config })
  assert.equal(second.reminder?.kind, 'stall', '同一进展已催阶段后，无新进展静默满 20 分钟可补一次卡点说明')
  assert.equal(second.reminder?.number, 2)
  assert.equal(second.reminder?.quietMinutes, 23)
  assert.equal(second.reminder?.nextCooldownMinutes, 30)
  state = heartbeatNoticeCommitted(second.state, second.reminder!, t(25))
  assert.equal(state.notices, 2)
  assert.equal(state.stallNotified, true)
  assert.equal(evaluateProgressHeartbeat({ state, binding: BINDING, signals: p, now: t(54), config }).reminder, undefined, '第二次后冷却 30 分钟')
  assert.equal(evaluateProgressHeartbeat({ state, binding: BINDING, signals: p, now: t(200), config }).reminder, undefined, '同一无进展周期卡点说明只发一次，无新进展不再催')
  assert.equal(state.lastProgressAt, t(2), '通知不重置确认进展时间')
  assert.equal(state.lastReportAt, undefined)
})

test('判定：新确认进展开启新周期但不清零无汇报次数；第三次后达到上限；成功对外汇报才清零次数与冷却', () => {
  const t = (minutes: number): number => T0 + minutes * MIN
  const p1 = signal({ progressSinceReport: [progress(4, t(2))], lastProgressSinceReportSeq: 4, lastProgressSinceReportAt: t(2), lastConfirmedProgressSeq: 4, lastConfirmedProgressAt: t(2) })
  let state = defaultHeartbeatState(T0)
  let ev = evaluateProgressHeartbeat({ state, binding: BINDING, signals: p1, now: t(10), config })
  state = heartbeatNoticeCommitted(ev.state, ev.reminder!, t(10))
  const p2 = signal({ progressSinceReport: [progress(4, t(2)), progress(6, t(12))], lastProgressSinceReportSeq: 6, lastProgressSinceReportAt: t(12), lastConfirmedProgressSeq: 6, lastConfirmedProgressAt: t(12) })
  ev = evaluateProgressHeartbeat({ state, binding: BINDING, signals: p2, now: t(25), config })
  assert.equal(ev.reminder?.kind, 'report')
  assert.equal(ev.reminder?.number, 2)
  assert.equal(ev.reminder?.nextCooldownMinutes, 30)
  assert.equal(ev.state.stallNotified, false, '新确认进展开新的无进展周期')
  assert.equal(ev.state.notices, 1, '新进展不清零无汇报次数')
  state = heartbeatNoticeCommitted(ev.state, ev.reminder!, t(25))
  ev = evaluateProgressHeartbeat({ state, binding: BINDING, signals: p2, now: t(55), config })
  assert.equal(ev.reminder?.kind, 'stall')
  assert.equal(ev.reminder?.number, 3)
  assert.equal(ev.reminder?.nextCooldownMinutes, 0)
  state = heartbeatNoticeCommitted(ev.state, ev.reminder!, t(55))
  assert.equal(state.notices, HEARTBEAT_MAX_NOTICES)
  const p3 = signal({ progressSinceReport: [progress(4, t(2)), progress(6, t(12)), progress(8, t(60))], lastProgressSinceReportSeq: 8, lastProgressSinceReportAt: t(60), lastConfirmedProgressSeq: 8, lastConfirmedProgressAt: t(60) })
  assert.equal(evaluateProgressHeartbeat({ state, binding: BINDING, signals: p3, now: t(300), config }).reminder, undefined, '同一无汇报间隔最多 3 次')

  const reported = signal({
    lastReportSeq: 70, lastReportAt: t(70), progressSinceReport: [progress(72, t(72))], lastProgressSinceReportSeq: 72, lastProgressSinceReportAt: t(72), lastConfirmedProgressSeq: 72, lastConfirmedProgressAt: t(72),
  })
  ev = evaluateProgressHeartbeat({ state, binding: BINDING, signals: reported, now: t(71), config })
  assert.equal(ev.state.notices, 0, '成功汇报清零次数')
  assert.equal(ev.state.lastNoticeAt, undefined)
  assert.equal(ev.state.lastNoticeKind, undefined)
  assert.equal(ev.state.stallNotified, false)
  assert.equal(ev.state.lastProgressRemindedSeq, 70)
  assert.equal(ev.state.lastReportSeq, 70)
  assert.equal(ev.reminder, undefined, '汇报后不足 10 分钟不催')
  ev = evaluateProgressHeartbeat({ state: ev.state, binding: BINDING, signals: reported, now: t(80), config })
  assert.equal(ev.reminder?.kind, 'report')
  assert.equal(ev.reminder?.number, 1)
  assert.equal(ev.reminder?.nextCooldownMinutes, 15)
  assert.equal(ev.reminder?.minutesSinceReport, 10)
})

test('判定：仍在运行的迹象只影响措辞，不刷新确认进展锚点；无任何进展仍按静默时间催说明', () => {
  const running = evidence({ agentRunning: true, activeSubagents: 2, pendingToolCalls: 3, recentActivity: true })
  const ev = evaluateProgressHeartbeat({ state: defaultHeartbeatState(T0), binding: BINDING, signals: signal({ pendingToolCalls: 3, latestActivityAt: T0 + 19 * MIN }), now: T0 + 20 * MIN, config, evidence: running })
  assert.equal(ev.reminder?.kind, 'stall', '有成堆运行证据但没有确认进展，不能当作阶段汇报')
  assert.equal(ev.reminder?.quietMinutes, 20)
  assert.equal(ev.state.lastProgressSeq, undefined, 'running/pending 等不写入确认进展锚点')
  assert.equal(ev.state.lastProgressAt, undefined)
  const notice = renderHeartbeatNotice({ reminder: ev.reminder!, reportRelativePath: reportPath })
  assert.match(notice.text, /协调者运行中、2个子代理活跃、3个工具未完成、近期有活动/)
  assert.match(notice.text, /不判定卡死/)
  assert.ok(notice.text.length <= 200)
})

test('判定：reuse 新派发（dispatchedAt 变化）重置心跳次数/冷却/锚点；旧新不同报告的计时互不串', () => {
  const old = { ...defaultHeartbeatState(T0), notices: 2, lastNoticeAt: T0 + 25 * MIN, lastNoticeKind: 'stall' as const, stallNotified: true, lastReportSeq: 5, lastReportAt: T0 + 5 * MIN, lastProgressSeq: 8, lastProgressRemindedSeq: 4 }
  const T1 = T0 + 100 * MIN
  const reused = { ...BINDING, bindingId: 'b-2', dispatchedAt: T1, targetSeqAtDispatch: 50 }
  const signals = signal()
  const ev = evaluateProgressHeartbeat({ state: old, binding: reused, signals, now: T1 + 19 * MIN, config })
  assert.equal(ev.state.dispatchedAt, T1)
  assert.equal(ev.state.notices, 0)
  assert.equal(ev.state.lastNoticeAt, undefined)
  assert.equal(ev.state.lastReportAt, undefined)
  assert.equal(ev.state.lastProgressSeq, undefined)
  assert.equal(ev.reminder, undefined)
  const ev2 = evaluateProgressHeartbeat({ state: ev.state, binding: reused, signals, now: T1 + 20 * MIN, config })
  assert.equal(ev2.reminder?.kind, 'stall')
  assert.equal(ev2.reminder?.number, 1, '新绑定重新从第 1 次开始')
  assert.equal(ev2.reminder?.quietMinutes, 20)
  assert.deepEqual([0, 1, 2, 3].map(n => heartbeatCooldownForNext(n, 15 * MIN) / MIN), [0, 15, 30, 0])
})

test('模板：固定四字段短提醒含报告路径也硬 ≤200 字；报告失败省略路径且不引用假路径', () => {
  const base: HeartbeatReminder = {
    kind: 'report', number: 2, maxNotices: 3, nextCooldownMinutes: 30, minutesSinceReport: 25, quietMinutes: 20,
    progressCount: 3, lastProgressSeq: 48, progressSeqAtNotice: 48, evidence: evidence({ agentRunning: true }),
  }
  const report = renderHeartbeatNotice({ reminder: base, reportRelativePath: reportPath })
  assert.ok(report.text.length <= 200, `actual=${report.text.length}`)
  assert.match(report.text, /^\[系统·进度心跳｜只读催办\] 结论：/)
  for (const field of ['结论：', '；改动：无（只读）；验证：', '；风险：']) assert.ok(report.text.includes(field), field)
  assert.ok(report.text.includes(`详情：${reportPath}`))
  assert.match(report.text, /第2\/3次，下次冷却30分钟/)
  assert.ok(report.summary.length <= 120)
  assert.equal(report.text.includes('\n'), false)

  const stall = renderHeartbeatNotice({
    reminder: { ...base, kind: 'stall', number: 3, nextCooldownMinutes: 0, quietMinutes: 99, progressSeqAtNotice: undefined, evidence: evidence({ agentRunning: true, activeSubagents: 2, pendingToolCalls: 3, recentActivity: true }) },
    reportRelativePath: reportPath,
  })
  assert.ok(stall.text.length <= 200, `actual=${stall.text.length}`)
  assert.match(stall.text, /不判定卡死/)
  assert.match(stall.text, /已达3次上限/)
  assert.ok(stall.text.includes(reportPath))

  const noReport = renderHeartbeatNotice({ reminder: base })
  assert.ok(noReport.text.length <= 200)
  assert.equal(noReport.text.includes('详情：'), false)
  assert.equal(noReport.text.includes('.dsh-orch/reports'), false)
  assert.ok(noReport.text.endsWith('。'))
})

test('模板：完整报告含证据/状态/第 N 次/冷却/运行迹象与边界；可选源提示只读知情且不代表协调者已汇报', () => {
  const reminder: HeartbeatReminder = {
    kind: 'stall', number: 2, maxNotices: 3, nextCooldownMinutes: 30, minutesSinceReport: 30, quietMinutes: 25,
    progressCount: 1, lastProgressSeq: 6, evidence: evidence({ agentRunning: true, activeSubagents: 1, pendingToolCalls: 2, recentActivity: true }),
  }
  const signals = signal({ lastReportSeq: 5, lastReportAt: T0 + 5 * MIN, lastConfirmedProgressSeq: 6, lastConfirmedProgressAt: T0 + 12 * MIN, lastProgressSinceReportSeq: 6, lastProgressSinceReportAt: T0 + 12 * MIN, progressSinceReport: [progress(6, T0 + 12 * MIN, 'subagent', 'subagent-settled')], pendingToolCalls: 2, latestActivityAt: T0 + 36 * MIN })
  const report = renderHeartbeatReport({ binding: BINDING, goalRevision: 'rev-1', signals, reminder, now: T0 + 37 * MIN, state: defaultHeartbeatState(T0) })
  for (const text of ['# 进度心跳报告', '协调者会话：target-1', '绑定源主会话：assistant-1', '卡点说明', '第 2/3 次', '下次冷却：下次冷却30分钟', '无确认进展 25 分钟', '最近成功对外汇报 seq：T5', 'seq T6', 'completed 子代理结算', '未完成工具调用：2', '协调者运行中', '不调用模型', '不修改任务状态', '不等于停摆或死锁']) {
    assert.ok(report.includes(text), text)
  }
  const source = renderProgressSourceNotice({ targetSessionId: 'target-1', reminder, reportRelativePath: reportPath })
  assert.match(source.text, /协调者会话 target-1/)
  assert.match(source.text, /只读知情，不能判定卡死，无需回复或转发/)
  assert.match(source.text, /不代表协调者已汇报/)
  assert.ok(source.text.includes(reportPath))
  assert.ok(source.summary.length <= 120)
  const sourceNoReport = renderProgressSourceNotice({ targetSessionId: 'target-1', reminder })
  assert.equal(sourceNoReport.text.includes('参考报告'), false)
})
