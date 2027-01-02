import test from 'node:test'
import assert from 'node:assert/strict'
import {
  auditDue, categoryGateKey, findingFingerprint, isNoticeQualified, pruneCategoryNotices, pruneNoticeWindow, rankFindings, selectNotice, sentinelBackoffMs,
} from '../../src/sentinel/sentinel-policy.ts'
import type { SentinelFinding } from '../../src/sentinel/sentinel-protocol.ts'

const MIN = 60_000
const f = (overrides: Partial<SentinelFinding> = {}): SentinelFinding => ({
  category: 'instruction', severity: 'high', confidence: 0.9, summary: '问题', evidence: ['goal:S1'], suggestion: '核对', ...overrides,
})
const baseState = { lastNoticeAt: [] as number[], categoryNotices: {} as Record<string, number>, fingerprints: [] as Array<{ hash: string; at: number }> }

test('策略：只有 confidence>=0.75 且 medium/high 合格；low 永不合格', () => {
  assert.equal(isNoticeQualified(f()), true)
  assert.equal(isNoticeQualified(f({ severity: 'medium', confidence: 0.75 })), true)
  assert.equal(isNoticeQualified(f({ confidence: 0.7499 })), false)
  assert.equal(isNoticeQualified(f({ severity: 'low', confidence: 1 })), false)
})

test('策略：high 优先，其次置信度高；每次最多投递一条，其余合格只进 deferred', () => {
  const findings = [
    f({ summary: '中置信', severity: 'medium', confidence: 0.8 }),
    f({ summary: '低置信', confidence: 0.7, severity: 'high' }),
    f({ summary: '高置信', confidence: 0.95, severity: 'high' }),
    f({ summary: '低严重度', confidence: 1, severity: 'low' }),
    f({ summary: '次高', severity: 'medium', confidence: 0.9 }),
  ]
  assert.deepEqual(rankFindings(findings).map(item => item.summary), ['高置信', '低置信', '次高', '中置信', '低严重度'])
  const selection = selectNotice({ targetId: 't', goalRevision: 'r', findings, state: baseState, now: 1000, duplicateMs: 60 * MIN, maxNoticesPerHour: 3 })
  assert.equal(selection.delivered?.finding.summary, '高置信')
  assert.equal(selection.qualifiedCount, 3)
  const deferred = selection.deferred.map(item => [item.finding.summary, item.reason])
  assert.deepEqual(deferred, [
    ['低置信', 'below-threshold'],
    ['次高', 'lower-priority'],
    ['中置信', 'lower-priority'],
    ['低严重度', 'below-threshold'],
  ])
})

test('策略：精确指纹同版本永不再投；不同证据/类别/版本算不同指纹', () => {
  const a = f({ evidence: ['goal:S1', 'progress:T2'] })
  const b = f({ evidence: ['progress:T2', 'goal:S1'] })
  assert.equal(findingFingerprint('t', 'r', a), findingFingerprint('t', 'r', b), '证据排序后同指纹')
  assert.notEqual(findingFingerprint('t', 'r', a), findingFingerprint('t', 'r', f({ evidence: ['goal:S1'] })))
  assert.notEqual(findingFingerprint('t', 'r', a), findingFingerprint('t', 'r2', a))
  assert.notEqual(findingFingerprint('t', 'r', a), findingFingerprint('t2', 'r', a))
  assert.notEqual(categoryGateKey('t', 'r', 'route'), categoryGateKey('t', 'r', 'drift'))
  const fp = findingFingerprint('t', 'r', a)
  const state = { ...baseState, fingerprints: [{ hash: fp, at: 1 }] }
  const selection = selectNotice({ targetId: 't', goalRevision: 'r', findings: [a], state, now: 10 * 24 * 60 * MIN, duplicateMs: 60 * MIN, maxNoticesPerHour: 3 })
  assert.equal(selection.delivered, undefined)
  assert.equal(selection.deferred[0]?.reason, 'duplicate')
  const otherVersion = selectNotice({ targetId: 't', goalRevision: 'r2', findings: [a], state, now: 1000, duplicateMs: 60 * MIN, maxNoticesPerHour: 3 })
  assert.equal(otherVersion.delivered !== undefined, true)
})

test('策略：类别闸在 duplicateMinutes 内每类最多一次；冷却后不同证据可再投，被挡时下一条合格项可成为最高可投递项', () => {
  const categoryKey = categoryGateKey('t', 'r', 'instruction')
  const state = { ...baseState, categoryNotices: { [categoryKey]: 1000 } }
  const again = f({ summary: '同类新证据', evidence: ['progress:T9'] })
  const route = f({ category: 'route', summary: '不同类', evidence: ['telemetry:REPEATS'] })
  const blocked = selectNotice({ targetId: 't', goalRevision: 'r', findings: [again], state, now: 1000 + 59 * MIN, duplicateMs: 60 * MIN, maxNoticesPerHour: 3 })
  assert.equal(blocked.delivered, undefined)
  assert.equal(blocked.deferred[0]?.reason, 'category-cooldown')
  const fallthrough = selectNotice({ targetId: 't', goalRevision: 'r', findings: [again, route], state, now: 1000 + 59 * MIN, duplicateMs: 60 * MIN, maxNoticesPerHour: 3 })
  assert.equal(fallthrough.delivered?.finding.category, 'route')
  assert.ok(fallthrough.deferred.some(item => item.reason === 'category-cooldown'))
  const cooled = selectNotice({ targetId: 't', goalRevision: 'r', findings: [again], state, now: 1000 + 60 * MIN, duplicateMs: 60 * MIN, maxNoticesPerHour: 3 })
  assert.equal(cooled.delivered?.finding.summary, '同类新证据')
  assert.deepEqual(Object.keys(pruneCategoryNotices(state.categoryNotices, 1000 + 60 * MIN, 60 * MIN)), [])
})

test('策略：每目标滚动一小时最多 maxNoticesPerHour 条；过期时间戳按时释放', () => {
  const state = { ...baseState, lastNoticeAt: [1000, 2000, 3000] }
  const at = (now: number, max = 3) => selectNotice({ targetId: 't', goalRevision: 'r', findings: [f()], state, now, duplicateMs: 60 * MIN, maxNoticesPerHour: max })
  assert.equal(at(4000).deferred[0]?.reason, 'hourly-cap')
  assert.equal(at(1000 + 60 * MIN).delivered !== undefined, true, '最早时间戳满一小时滚出窗口')
  assert.equal(at(4000, 0).deferred[0]?.reason, 'hourly-cap')
  assert.deepEqual(pruneNoticeWindow([0, 1, 2, 10], 10, 5), [10])
})

test('策略：首次只受 minAge；之后有新增进展须满 recheck；无进展静默满 stall 才允许一次', () => {
  const at = 10 * MIN
  const base = { now: at, dispatchedAt: 0, progressSeq: 5, state: {} as Record<string, unknown>, minAgeMs: 10 * MIN, recheckMs: 15 * MIN, stallMs: 20 * MIN }
  const firstBefore = auditDue({ ...base, state: { lastAuditAt: undefined, lastAuditedProgressSeq: undefined, lastProgressAt: 5 * MIN, stallAudited: false }, now: 9 * MIN })
  assert.equal(firstBefore.due, false)
  assert.equal(firstBefore.reason, 'min-age')
  const first = auditDue({ ...base, state: { lastAuditAt: undefined, lastAuditedProgressSeq: undefined, lastProgressAt: 5 * MIN, stallAudited: false }, now: 10 * MIN })
  assert.equal(first.due, true)
  assert.equal(first.stalled, false)
  const audited = { lastAuditAt: at, lastAuditedProgressSeq: 5, lastProgressAt: 5 * MIN, stallAudited: false }
  assert.equal(auditDue({ ...base, state: audited, now: at + 10 * MIN }).reason, 'waiting-stall', '无新进展且未静默满 20 分钟')
  assert.equal(auditDue({ ...base, state: audited, progressSeq: 8, now: at + 14 * MIN }).reason, 'waiting-recheck', '有新进展但未满 recheck')
  const recheck = auditDue({ ...base, state: audited, progressSeq: 8, now: at + 15 * MIN })
  assert.equal(recheck.due, true)
  assert.equal(recheck.stalled, false)
  const stall = auditDue({ ...base, state: audited, now: at + 15 * MIN })
  assert.equal(stall.due, true)
  assert.equal(stall.stalled, true)
  assert.equal(auditDue({ ...base, state: { ...audited, stallAudited: true }, now: at + 120 * MIN }).reason, 'stalled')
  assert.equal(auditDue({ ...base, state: { ...audited, backoffUntil: at + 20 * MIN }, progressSeq: 8, now: at + 19 * MIN }).reason, 'backoff')
})

test('策略：失败退避 15→30→60 分钟封顶', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 100].map(sentinelBackoffMs), [15 * MIN, 30 * MIN, 60 * MIN, 60 * MIN, 60 * MIN, 60 * MIN])
})
