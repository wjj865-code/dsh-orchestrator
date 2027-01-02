import test from 'node:test'
import assert from 'node:assert/strict'
import { auditDue, categoryGateKey, findingFingerprint, pruneCategoryNotices, pruneNoticeWindow, rankFindings, selectNotice, sentinelBackoffMs } from '../../src/sentinel/sentinel-policy.ts'
import type { SentinelFinding } from '../../src/sentinel/sentinel-protocol.ts'

const MIN = 60_000
const f = (overrides: Partial<SentinelFinding> = {}): SentinelFinding => ({ category: 'instruction', severity: 'high', confidence: 0.9, summary: '问题', evidence: ['goal:S1'], suggestion: '核对', ...overrides })
const emptyState = { lastNoticeAt: [] as number[], categoryNotices: {} as Record<string, number>, fingerprints: [] as Array<{ hash: string; at: number }> }
const pick = (findings: SentinelFinding[], state = emptyState, now = 1000, goalRevision = 'r', maxNoticesPerHour = 3) => selectNotice({ targetId: 't', goalRevision, findings, state, now, duplicateMs: 60 * MIN, maxNoticesPerHour })
test('策略：confidence≥0.75 且 medium/high 才合格，high 优先再置信度，每次一条，其余合格只进 deferred', () => {
  const boundary = pick([f({ severity: 'medium', confidence: 0.75 })]); assert.equal(boundary.delivered?.finding.summary, '问题', '0.75 medium 过门槛且可投递')
  const findings = [f({ summary: '中置信', severity: 'medium', confidence: 0.8 }), f({ summary: '低置信', confidence: 0.7 }), f({ summary: '高置信', confidence: 0.95 }), f({ summary: '低严重度', confidence: 1, severity: 'low' }), f({ summary: '次高', severity: 'medium', confidence: 0.9 })]
  assert.deepEqual(rankFindings(findings).map(item => item.summary), ['高置信', '低置信', '次高', '中置信', '低严重度'])
  const selection = pick(findings); assert.deepEqual([selection.delivered?.finding.summary, selection.qualifiedCount], ['高置信', 3])
  assert.deepEqual(selection.deferred.map(item => [item.finding.summary, item.reason]), [['低置信', 'below-threshold'], ['次高', 'lower-priority'], ['中置信', 'lower-priority'], ['低严重度', 'below-threshold']])
  assert.deepEqual([pick([f({ confidence: 0.7499 })]).deferred[0]?.reason, pick([f({ severity: 'low', confidence: 1 })]).deferred[0]?.reason, boundary.deferred.length], ['below-threshold', 'below-threshold', 0])
})
test('策略：精确指纹同版本永不再投；证据/类别/目标/版本不同指纹不同', () => {
  const a = f({ evidence: ['goal:S1', 'progress:T2'] }), fp = findingFingerprint('t', 'r', a)
  assert.equal(findingFingerprint('t', 'r', f({ evidence: ['progress:T2', 'goal:S1'] })), fp, '证据排序后同指纹')
  const variants = [findingFingerprint('t', 'r', f({ evidence: ['goal:S1'] })), findingFingerprint('t', 'r2', a), findingFingerprint('t2', 'r', a), findingFingerprint('t', 'r', f({ category: 'route' })), categoryGateKey('t', 'r', 'route'), categoryGateKey('t', 'r', 'drift')]
  assert.equal(new Set([fp, ...variants]).size, 7, '证据/类别/目标/版本任一不同即不同指纹，类别闸按类别分桶')
  const state = { ...emptyState, fingerprints: [{ hash: fp, at: 1 }] }, stale = pick([a], state, 10 * 24 * 60 * MIN)
  assert.deepEqual([stale.delivered, stale.deferred[0]?.reason], [undefined, 'duplicate'], '冷却期早已过后同指纹仍去重'); assert.equal(pick([a], state, 1000, 'r2').delivered !== undefined, true, 'goal 版本不同则不被旧指纹去重')
})
test('策略：类别闸在 duplicateMinutes 内每类一次；冷却后同证据可再投，被挡时下一条合格项可成为最高可投递项', () => {
  const again = f({ summary: '同类新证据', evidence: ['progress:T9'] }), route = f({ category: 'route', summary: '不同类', evidence: ['telemetry:REPEATS'] })
  const state = { ...emptyState, categoryNotices: { [categoryGateKey('t', 'r', 'instruction')]: 1000 } }
  const blocked = pick([again], state, 1000 + 59 * MIN); assert.deepEqual([blocked.delivered, blocked.deferred[0]?.reason], [undefined, 'category-cooldown'])
  const fallthrough = pick([again, route], state, 1000 + 59 * MIN)
  assert.equal(fallthrough.delivered?.finding.category, 'route'); assert.ok(fallthrough.deferred.some(item => item.reason === 'category-cooldown'))
  assert.equal(pick([again], state, 1000 + 60 * MIN).delivered?.finding.summary, '同类新证据'); assert.deepEqual(Object.keys(pruneCategoryNotices(state.categoryNotices, 1000 + 60 * MIN, 60 * MIN)), [])
})
test('策略：每目标滚动一小时最多 maxNoticesPerHour 条；过期时间戳按时释放', () => {
  const state = { ...emptyState, lastNoticeAt: [1000, 2000, 3000] }, at = (now: number, max = 3) => pick([f()], state, now, 'r', max)
  assert.equal(at(4000).deferred[0]?.reason, 'hourly-cap'); assert.equal(at(1000 + 60 * MIN).delivered !== undefined, true, '最早时间戳满一小时滚出窗口')
  assert.equal(at(4000, 0).deferred[0]?.reason, 'hourly-cap'); assert.deepEqual(pruneNoticeWindow([0, 1, 2, 10], 10, 5), [10])
})
test('策略：首次只受 minAge；之后有新增进展须满 recheck；无进展静默满 stall 才允许一次', () => {
  const at = 10 * MIN, base = { dispatchedAt: 0, minAgeMs: 10 * MIN, recheckMs: 15 * MIN, stallMs: 20 * MIN }
  const fresh = { lastAuditAt: undefined, lastAuditedProgressSeq: undefined, lastProgressAt: 5 * MIN, stallAudited: false }, audited = { lastAuditAt: at, lastAuditedProgressSeq: 5, lastProgressAt: 5 * MIN, stallAudited: false }
  const rows: Array<[Parameters<typeof auditDue>[0], ReturnType<typeof auditDue>]> = [
    [{ ...base, now: 9 * MIN, progressSeq: 5, state: fresh }, { due: false, stalled: false, reason: 'min-age' }], [{ ...base, now: at, progressSeq: 5, state: fresh }, { due: true, stalled: false, reason: 'initial' }],
    [{ ...base, now: at + 10 * MIN, progressSeq: 5, state: audited }, { due: false, stalled: false, reason: 'waiting-stall' }], [{ ...base, now: at + 14 * MIN, progressSeq: 8, state: audited }, { due: false, stalled: false, reason: 'waiting-recheck' }],
    [{ ...base, now: at + 15 * MIN, progressSeq: 8, state: audited }, { due: true, stalled: false, reason: 'recheck' }], [{ ...base, now: at + 15 * MIN, progressSeq: 5, state: audited }, { due: true, stalled: true, reason: 'stall' }],
    [{ ...base, now: at + 120 * MIN, progressSeq: 5, state: { ...audited, stallAudited: true } }, { due: false, stalled: false, reason: 'stalled' }], [{ ...base, now: at + 19 * MIN, progressSeq: 8, state: { ...audited, backoffUntil: at + 20 * MIN } }, { due: false, stalled: false, reason: 'backoff' }],
  ]
  for (const [input, expected] of rows) assert.deepEqual(auditDue(input), expected)
})
test('策略：失败退避 15→30→60 分钟封顶', () => { assert.deepEqual([0, 1, 2, 3, 4, 100].map(sentinelBackoffMs), [15, 30, 60, 60, 60, 60].map(minute => minute * MIN)) })
