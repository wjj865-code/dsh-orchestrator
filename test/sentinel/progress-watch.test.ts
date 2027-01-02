import test from 'node:test'
import assert from 'node:assert/strict'
import { HEARTBEAT_MAX_NOTICES, evaluateProgressHeartbeat, extractProgressSignals, heartbeatNoticeCommitted, renderHeartbeatNotice } from '../../src/sentinel/progress-watch.ts'
import type { HeartbeatReminder, ProgressSignals } from '../../src/sentinel/progress-watch.ts'
import { defaultHeartbeatState } from '../../src/sentinel/sentinel-state.ts'

const MIN = 60_000, T0 = 1_700_000_000_000
const BINDING = { bindingId: 'b-1', sourceSessionId: 'assistant-1', targetSessionId: 'target-1', dispatchedAt: T0, targetSeqAtDispatch: 1 }
const user = (seq: number, time: number, kind = 'user', extra: Record<string, unknown> = {}, text = '消息') => ({ seq, time, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }], source: { kind, ...extra } } })
const assistant = (seq: number, time: number, text = '我在看') => ({ seq, time, type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } } } })
const toolCall = (seq: number, time: number, callId: string, name: string, args: Record<string, unknown> = {}) => ({ seq, time, type: 'tool/call', data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) } })
const toolResult = (seq: number, time: number, callId: string, failed = false) => ({ seq, time, type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, isError: failed, content: [{ type: 'text', text: failed ? 'boom' : 'ok' }], source: { kind: 'tool', callId } }, ...(failed ? { error: { name: 'ToolError', code: 'E', reason: 'boom' } } : {}) } })
const signal = (overrides: Partial<ProgressSignals> = {}): ProgressSignals => ({ progressSinceReport: [], ...overrides })
const progress = (seq: number, time: number, kind: 'tool' | 'subagent' = 'tool', name = 'pwsh') => ({ seq, time, kind, name })
const config = { heartbeatMs: 10 * MIN, stallMs: 20 * MIN, cooldownMs: 15 * MIN }
test('信号：成功工具结果与 completed 子代理结算才算确认进展；失败、控制类、assistant、tool/call、未配对调用都不算', () => {
  const events = [
    { seq: 0, time: T0, type: 'agent/inbox/spliced', data: {} }, user(1, T0 + MIN, 'user', {}, '任务'), assistant(2, T0 + 2 * MIN),
    toolCall(3, T0 + 3 * MIN, 'c1', 'pwsh', { command: 'pnpm test' }), toolResult(4, T0 + 4 * MIN, 'c1'),
    toolCall(5, T0 + 5 * MIN, 'c2', 'write', { path: 'a.ts' }), toolResult(6, T0 + 6 * MIN, 'c2', true),
    toolCall(7, T0 + 7 * MIN, 'c3', 'session_send_message', { session_id: 'other', message: '错发' }), toolResult(8, T0 + 8 * MIN, 'c3'),
    toolCall(9, T0 + 9 * MIN, 'c4', 'session_send_message', { session_id: 'assistant-1', message: '失败' }), toolResult(10, T0 + 10 * MIN, 'c4', true),
    toolCall(11, T0 + 11 * MIN, 'c5', 'list_agents'), toolResult(12, T0 + 12 * MIN, 'c5'),
    toolCall(13, T0 + 13 * MIN, 'c6', 'subagent', { task: '干活' }), toolResult(14, T0 + 14 * MIN, 'c6'),
    user(15, T0 + 15 * MIN, 'subagent-settled', { stopReason: 'completed', senderSessionId: 'child-1' }, '完成了'),
    user(16, T0 + 16 * MIN, 'subagent-settled', { stopReason: 'error', senderSessionId: 'child-2' }, '失败了'),
    user(17, T0 + 17 * MIN, 'subagent-settled', { stopReason: 'aborted', senderSessionId: 'child-3' }, '被中止'),
    toolCall(18, T0 + 18 * MIN, 'c7', 'team_task_update', { id: 'x' }), toolResult(19, T0 + 19 * MIN, 'c7'),
    toolCall(20, T0 + 20 * MIN, 'c8', 'orch_mode', { action: 'phase' }), toolResult(21, T0 + 21 * MIN, 'c8'),
    toolCall(22, T0 + 22 * MIN, 'c9', 'pwsh', { command: '待结果' }),
  ]
  const s = extractProgressSignals(BINDING, events)
  assert.deepEqual(s.progressSinceReport.map(item => [item.seq, item.kind, item.name]), [[4, 'tool', 'pwsh'], [15, 'subagent', 'subagent-settled']])
  assert.deepEqual([s.lastConfirmedProgressSeq, s.lastProgressSinceReportSeq, s.lastProgressSinceReportAt, s.lastReportSeq], [15, 15, T0 + 15 * MIN, undefined], '失败/发错会话/仅调用都不算成功汇报')
})
test('信号：只有 session_send_message 成功且 session_id 精确等于绑定源才算成功对外汇报；汇报后开后新区间', () => {
  const events = [
    user(1, T0 + MIN, 'user', {}, '任务'),
    toolCall(2, T0 + 2 * MIN, 'c1', 'session_send_message', { session_id: 'assistant-OTHER', message: '错' }), toolResult(3, T0 + 3 * MIN, 'c1'),
    toolCall(4, T0 + 4 * MIN, 'c2', 'session_send_message', { session_id: 'assistant-1', message: '阶段完成' }), toolResult(5, T0 + 5 * MIN, 'c2'),
    toolCall(6, T0 + 6 * MIN, 'c3', 'pwsh'), toolResult(7, T0 + 7 * MIN, 'c3'),
    toolCall(8, T0 + 8 * MIN, 'c4', 'session_send_message', { session_id: 'assistant-1', message: '失败' }), toolResult(9, T0 + 9 * MIN, 'c4', true),
    toolCall(10, T0 + 10 * MIN, 'c5', 'session_send_message', { message: '没写 session_id' }), toolResult(11, T0 + 11 * MIN, 'c5'),
  ]
  const s = extractProgressSignals(BINDING, events)
  assert.deepEqual([s.lastReportSeq, s.lastReportAt, s.lastProgressSinceReportSeq, s.lastConfirmedProgressSeq, s.progressSinceReport.map(item => item.seq)], [5, T0 + 5 * MIN, 7, 7, [7]])
  const beforeReport = extractProgressSignals(BINDING, [toolCall(2, T0 + 2 * MIN, 'c1', 'pwsh'), toolResult(3, T0 + 3 * MIN, 'c1'), toolCall(4, T0 + 4 * MIN, 'c2', 'session_send_message', { session_id: 'assistant-1' }), toolResult(5, T0 + 5 * MIN, 'c2')])
  assert.deepEqual([beforeReport.lastReportSeq, beforeReport.progressSinceReport, beforeReport.lastConfirmedProgressSeq], [5, [], 3], '成功汇报把本无汇报区间的旧进展清零')
})
test('判定：无进展满 20 分钟催一次卡点说明；有确认进展且久未汇报满 10 分钟催阶段汇报', () => {
  const state = defaultHeartbeatState(T0)
  const before = evaluateProgressHeartbeat({ state, binding: BINDING, signals: signal(), now: T0 + 19 * MIN, config })
  assert.deepEqual([before.reminder, before.state.notices], [undefined, 0])
  const stall = evaluateProgressHeartbeat({ state, binding: BINDING, signals: signal(), now: T0 + 20 * MIN, config })
  assert.deepEqual([stall.reminder?.kind, stall.reminder?.number, stall.reminder?.quietMinutes, stall.reminder?.nextCooldownMinutes], ['stall', 1, 20, 15])
  const progressSignals = signal({ progressSinceReport: [progress(4, T0 + 2 * MIN)], lastProgressSinceReportSeq: 4, lastProgressSinceReportAt: T0 + 2 * MIN, lastConfirmedProgressSeq: 4, lastConfirmedProgressAt: T0 + 2 * MIN })
  const tooEarly = evaluateProgressHeartbeat({ state, binding: BINDING, signals: progressSignals, now: T0 + 9 * MIN, config })
  assert.deepEqual([tooEarly.reminder, tooEarly.state.lastProgressSeq], [undefined, 4], '锚点即使未到时间也要先记录')
  const report = evaluateProgressHeartbeat({ state, binding: BINDING, signals: progressSignals, now: T0 + 10 * MIN, config })
  assert.deepEqual([report.reminder?.kind, report.reminder?.minutesSinceReport, report.reminder?.progressCount, report.reminder?.lastProgressSeq, report.reminder?.number, report.reminder?.nextCooldownMinutes], ['report', 10, 1, 4, 1, 15])
})
test('判定：冷却 15→30、同一无进展周期的停滞提醒只一次；通知/失败本身不刷新进度锚点', () => {
  const t = (minutes: number): number => T0 + minutes * MIN
  const p = signal({ progressSinceReport: [progress(4, t(2))], lastProgressSinceReportSeq: 4, lastProgressSinceReportAt: t(2), lastConfirmedProgressSeq: 4, lastConfirmedProgressAt: t(2) })
  let state = defaultHeartbeatState(T0)
  const first = evaluateProgressHeartbeat({ state, binding: BINDING, signals: p, now: t(10), config })
  assert.deepEqual([first.reminder?.kind, first.reminder?.number], ['report', 1])
  state = heartbeatNoticeCommitted(first.state, first.reminder!, t(10))
  assert.deepEqual([state.notices, state.lastNoticeAt, state.lastNoticeKind, state.lastProgressRemindedSeq], [1, t(10), 'report', 4])
  assert.equal(evaluateProgressHeartbeat({ state, binding: BINDING, signals: p, now: t(24), config }).reminder, undefined, '14 分钟时仍在冷却，通知本身不刷新 quiet')
  const second = evaluateProgressHeartbeat({ state, binding: BINDING, signals: p, now: t(25), config })
  assert.deepEqual([second.reminder?.kind, second.reminder?.number, second.reminder?.quietMinutes, second.reminder?.nextCooldownMinutes], ['stall', 2, 23, 30])
  state = heartbeatNoticeCommitted(second.state, second.reminder!, t(25))
  assert.deepEqual([state.notices, state.stallNotified], [2, true])
  assert.equal(evaluateProgressHeartbeat({ state, binding: BINDING, signals: p, now: t(54), config }).reminder, undefined, '第二次后冷却 30 分钟')
  assert.equal(evaluateProgressHeartbeat({ state, binding: BINDING, signals: p, now: t(200), config }).reminder, undefined, '同一无进展周期卡点说明只发一次')
  assert.deepEqual([state.lastProgressAt, state.lastReportAt], [t(2), undefined], '通知不重置确认进展时间')
})
test('判定：新确认进展开启新周期但不清零无汇报次数；第三次后达到上限；成功对外汇报才清零次数与冷却', () => {
  const t = (minutes: number): number => T0 + minutes * MIN
  const p1 = signal({ progressSinceReport: [progress(4, t(2))], lastProgressSinceReportSeq: 4, lastProgressSinceReportAt: t(2), lastConfirmedProgressSeq: 4, lastConfirmedProgressAt: t(2) })
  let state = defaultHeartbeatState(T0)
  let ev = evaluateProgressHeartbeat({ state, binding: BINDING, signals: p1, now: t(10), config })
  state = heartbeatNoticeCommitted(ev.state, ev.reminder!, t(10))
  const p2 = signal({ progressSinceReport: [progress(4, t(2)), progress(6, t(12))], lastProgressSinceReportSeq: 6, lastProgressSinceReportAt: t(12), lastConfirmedProgressSeq: 6, lastConfirmedProgressAt: t(12) })
  ev = evaluateProgressHeartbeat({ state, binding: BINDING, signals: p2, now: t(25), config })
  assert.deepEqual([ev.reminder?.kind, ev.reminder?.number, ev.reminder?.nextCooldownMinutes, ev.state.stallNotified, ev.state.notices], ['report', 2, 30, false, 1], '新进展开新无进展周期但不清零无汇报次数')
  state = heartbeatNoticeCommitted(ev.state, ev.reminder!, t(25))
  ev = evaluateProgressHeartbeat({ state, binding: BINDING, signals: p2, now: t(55), config })
  assert.deepEqual([ev.reminder?.kind, ev.reminder?.number, ev.reminder?.nextCooldownMinutes], ['stall', 3, 0])
  state = heartbeatNoticeCommitted(ev.state, ev.reminder!, t(55))
  assert.equal(state.notices, HEARTBEAT_MAX_NOTICES)
  const p3 = signal({ progressSinceReport: [progress(4, t(2)), progress(6, t(12)), progress(8, t(60))], lastProgressSinceReportSeq: 8, lastProgressSinceReportAt: t(60), lastConfirmedProgressSeq: 8, lastConfirmedProgressAt: t(60) })
  assert.equal(evaluateProgressHeartbeat({ state, binding: BINDING, signals: p3, now: t(300), config }).reminder, undefined, '同一无汇报间隔最多 3 次')
  const reported = signal({ lastReportSeq: 70, lastReportAt: t(70), progressSinceReport: [progress(72, t(72))], lastProgressSinceReportSeq: 72, lastProgressSinceReportAt: t(72), lastConfirmedProgressSeq: 72, lastConfirmedProgressAt: t(72) })
  ev = evaluateProgressHeartbeat({ state, binding: BINDING, signals: reported, now: t(71), config })
  assert.deepEqual([ev.state.notices, ev.state.lastNoticeAt, ev.state.lastNoticeKind, ev.state.stallNotified, ev.state.lastProgressRemindedSeq, ev.state.lastReportSeq, ev.reminder], [0, undefined, undefined, false, 70, 70, undefined], '成功汇报清零次数与冷却')
  ev = evaluateProgressHeartbeat({ state: ev.state, binding: BINDING, signals: reported, now: t(80), config })
  assert.deepEqual([ev.reminder?.kind, ev.reminder?.number, ev.reminder?.nextCooldownMinutes, ev.reminder?.minutesSinceReport], ['report', 1, 15, 10])
})
test('判定：只有未配对调用、失败结果和 assistant 文本，无确认进展仍按静默时间催卡点且不写进展锚点', () => {
  const events = [assistant(1, T0 + MIN, '正在处理'), toolCall(2, T0 + 2 * MIN, 'c1', 'pwsh', { command: '长时间任务' }), toolCall(3, T0 + 3 * MIN, 'c2', 'write', { path: 'a.ts' }), toolResult(4, T0 + 4 * MIN, 'c2', true)]
  const signals = extractProgressSignals(BINDING, events)
  assert.deepEqual([signals.progressSinceReport, signals.lastConfirmedProgressSeq, signals.lastReportSeq], [[], undefined, undefined], '未配对调用与失败结果不是确认进展')
  const ev = evaluateProgressHeartbeat({ state: defaultHeartbeatState(T0), binding: BINDING, signals, now: T0 + 20 * MIN, config })
  assert.deepEqual([ev.reminder?.kind, ev.reminder?.quietMinutes, ev.state.lastProgressSeq, ev.state.lastProgressAt], ['stall', 20, undefined, undefined], '有未完成调用但没有确认进展，不能当作阶段汇报，也不写确认进展锚点')
})
test('判定：reuse 新派发（dispatchedAt 变化）重置心跳次数/冷却/锚点；新绑定从第 1 次重新计数', () => {
  const old = { ...defaultHeartbeatState(T0), notices: 2, lastNoticeAt: T0 + 25 * MIN, lastNoticeKind: 'stall' as const, stallNotified: true, lastReportSeq: 5, lastReportAt: T0 + 5 * MIN, lastProgressSeq: 8, lastProgressRemindedSeq: 4 }
  const T1 = T0 + 100 * MIN, reused = { ...BINDING, bindingId: 'b-2', dispatchedAt: T1, targetSeqAtDispatch: 50 }
  const ev = evaluateProgressHeartbeat({ state: old, binding: reused, signals: signal(), now: T1 + 19 * MIN, config })
  assert.deepEqual([ev.state.dispatchedAt, ev.state.notices, ev.state.lastNoticeAt, ev.state.lastReportAt, ev.state.lastProgressSeq, ev.reminder], [T1, 0, undefined, undefined, undefined, undefined])
  const ev2 = evaluateProgressHeartbeat({ state: ev.state, binding: reused, signals: signal(), now: T1 + 20 * MIN, config })
  assert.deepEqual([ev2.reminder?.kind, ev2.reminder?.number, ev2.reminder?.quietMinutes], ['stall', 1, 20], '新绑定重新从第 1 次开始')
})
test('模板：固定四字段短提醒，阶段/卡点两种文案都硬 ≤200 字且不含详情或报告路径', () => {
  const base: HeartbeatReminder = {
    kind: 'report', number: 2, maxNotices: 3, nextCooldownMinutes: 30, minutesSinceReport: 25, quietMinutes: 20,
    progressCount: 3, lastProgressSeq: 48, progressSeqAtNotice: 48,
  }
  const report = renderHeartbeatNotice({ reminder: base })
  const stall = renderHeartbeatNotice({ reminder: { ...base, kind: 'stall', number: 3, nextCooldownMinutes: 0, quietMinutes: 99, progressSeqAtNotice: undefined } })
  assert.ok(report.text.length <= 200 && stall.text.length <= 200, `report=${report.text.length} stall=${stall.text.length}`)
  for (const [notice, kind] of [[report, 'report'], [stall, 'stall']] as const) {
    for (const field of ['结论：', '改动：无（只读）', '验证：', '风险：']) assert.ok(notice.text.includes(field), `${kind} 缺 ${field}`)
    assert.equal(notice.text.includes('\n'), false); assert.equal(notice.text.includes('详情：'), false); assert.equal(notice.text.includes('.dsh-orch/reports'), false)
  }
  assert.ok(report.text.includes('25') && report.text.includes('3') && report.text.includes('T48') && report.text.includes('30'), '阶段文案带上分钟、进展数、末序号与冷却')
  assert.ok(stall.text.includes('99') && stall.text.includes('3/3'), '卡点文案带上静默分钟与次数上限')
  assert.notEqual(report.text, stall.text)
})
