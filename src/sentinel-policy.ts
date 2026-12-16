// 哨兵策略的纯函数：何时允许审视、哪些发现值得打扰协调者、类别闸与精确指纹。
import { createHash } from 'node:crypto'
import type { SentinelFinding, SentinelCategory, SentinelSeverity } from './sentinel-protocol.ts'
import type { SentinelTargetState } from './sentinel-state.ts'

export const SENTINEL_DEFAULTS = {
  sentinel: false,
  sentinelIntervalMinutes: 5,
  sentinelMinAgeMinutes: 10,
  sentinelRecheckMinutes: 15,
  sentinelStallMinutes: 20,
  sentinelDuplicateMinutes: 60,
  sentinelMaxAuditsPerHour: 6,
  sentinelMaxNoticesPerHour: 3,
  sentinelContextChars: 16000,
} as const

export const ROLLING_HOUR_MS = 60 * 60_000
export const SENTINEL_FAILURE_BASE_MS = 15 * 60_000
export const SENTINEL_FAILURE_MAX_MS = 60 * 60_000

/** 失败/解析失败：第 1 次 15 分钟，第 2 次 30 分钟，其后封顶 60 分钟。 */
export function sentinelBackoffMs(failuresBefore: number): number {
  const exponent = Math.max(0, Math.min(30, Math.trunc(failuresBefore)))
  return Math.min(SENTINEL_FAILURE_MAX_MS, SENTINEL_FAILURE_BASE_MS * 2 ** exponent)
}

export const severityRank = (severity: SentinelSeverity): number => severity === 'high' ? 3 : severity === 'medium' ? 2 : 1

/** 达到投递门槛：置信度 >= 0.75 且 medium/high；low 只记录不提醒。 */
export const isNoticeQualified = (finding: SentinelFinding): boolean =>
  finding.confidence >= 0.75 && (finding.severity === 'high' || finding.severity === 'medium')

/** high 优先，其次置信度高；完全并列保留模型输出顺序（Array.sort 稳定）。 */
export const rankFindings = (findings: readonly SentinelFinding[]): SentinelFinding[] =>
  [...findings].sort((a, b) => severityRank(b.severity) - severityRank(a.severity) || b.confidence - a.confidence)

export const categoryGateKey = (targetId: string, goalRevision: string, category: SentinelCategory): string =>
  createHash('sha256').update(targetId).update('\0').update(goalRevision).update('\0').update(category).digest('hex')

export const findingFingerprint = (targetId: string, goalRevision: string, finding: Pick<SentinelFinding, 'category' | 'evidence'>): string => {
  const evidence = [...finding.evidence].sort().join('\0')
  return createHash('sha256').update(targetId).update('\0').update(goalRevision).update('\0').update(finding.category).update('\0').update(evidence).digest('hex')
}

export const pruneNoticeWindow = (timestamps: readonly number[], now: number, windowMs = ROLLING_HOUR_MS): number[] =>
  timestamps.filter(at => now - at < windowMs)

export const pruneCategoryNotices = (notices: Readonly<Record<string, number>>, now: number, duplicateMs: number): Record<string, number> => {
  const kept: Record<string, number> = {}
  for (const [key, at] of Object.entries(notices)) {
    if (now - at < duplicateMs) kept[key] = at
  }
  return kept
}

export type AuditWaitReason = 'backoff' | 'min-age' | 'initial' | 'waiting-recheck' | 'recheck' | 'stalled' | 'waiting-stall' | 'stall'
export interface AuditDueResult { due: boolean; stalled: boolean; reason: AuditWaitReason }

/** 首次只受 minAge；之后有新增进展须满 recheck；无进展只有静默满 stall 才允许一次停滞审视。 */
export function auditDue(input: {
  now: number
  dispatchedAt: number
  progressSeq: number
  state: Pick<SentinelTargetState, 'lastAuditAt' | 'lastAuditedProgressSeq' | 'lastProgressAt' | 'stallAudited' | 'backoffUntil'>
  minAgeMs: number
  recheckMs: number
  stallMs: number
}): AuditDueResult {
  const { now, dispatchedAt, progressSeq, state } = input
  if (state.backoffUntil !== undefined && now < state.backoffUntil) return { due: false, stalled: false, reason: 'backoff' }
  if (state.lastAuditAt === undefined) {
    return now - dispatchedAt >= input.minAgeMs
      ? { due: true, stalled: false, reason: 'initial' }
      : { due: false, stalled: false, reason: 'min-age' }
  }
  const hasNewProgress = progressSeq > (state.lastAuditedProgressSeq ?? -1)
  if (hasNewProgress) {
    return now - state.lastAuditAt >= input.recheckMs
      ? { due: true, stalled: false, reason: 'recheck' }
      : { due: false, stalled: false, reason: 'waiting-recheck' }
  }
  if (state.stallAudited === true) return { due: false, stalled: false, reason: 'stalled' }
  const quietSince = Math.max(dispatchedAt, state.lastProgressAt ?? 0)
  return now - quietSince >= input.stallMs
    ? { due: true, stalled: true, reason: 'stall' }
    : { due: false, stalled: false, reason: 'waiting-stall' }
}

export type DeferredReason = 'below-threshold' | 'duplicate' | 'category-cooldown' | 'hourly-cap' | 'lower-priority'
export interface NoticeCandidate { finding: SentinelFinding; fingerprint: string; categoryKey: string }
export interface NoticeSelection {
  delivered?: NoticeCandidate
  qualifiedCount: number
  deferred: Array<{ finding: SentinelFinding; reason: DeferredReason }>
  activeNoticeWindow: number[]
}

/** 每次最多选一条：按 high/置信度从高到低，跳过低门槛、旧指纹、类别冷却与目标小时上限。 */
export function selectNotice(input: {
  targetId: string
  goalRevision: string
  findings: readonly SentinelFinding[]
  state: Pick<SentinelTargetState, 'fingerprints' | 'categoryNotices' | 'lastNoticeAt'>
  now: number
  duplicateMs: number
  maxNoticesPerHour: number
}): NoticeSelection {
  const ranked = rankFindings(input.findings)
  const window = pruneNoticeWindow(input.state.lastNoticeAt, input.now)
  const fingerprints = new Set(input.state.fingerprints.map(item => item.hash))
  const deferred: NoticeSelection['deferred'] = []
  let delivered: NoticeCandidate | undefined
  let qualifiedCount = 0
  for (const finding of ranked) {
    if (!isNoticeQualified(finding)) {
      deferred.push({ finding, reason: 'below-threshold' })
      continue
    }
    qualifiedCount += 1
    const fingerprint = findingFingerprint(input.targetId, input.goalRevision, finding)
    const categoryKey = categoryGateKey(input.targetId, input.goalRevision, finding.category)
    if (fingerprints.has(fingerprint)) { deferred.push({ finding, reason: 'duplicate' }); continue }
    const categoryAt = input.state.categoryNotices[categoryKey]
    if (categoryAt !== undefined && input.now - categoryAt < input.duplicateMs) {
      deferred.push({ finding, reason: 'category-cooldown' })
      continue
    }
    if (delivered !== undefined) { deferred.push({ finding, reason: 'lower-priority' }); continue }
    if (window.length >= input.maxNoticesPerHour) { deferred.push({ finding, reason: 'hourly-cap' }); continue }
    delivered = { finding, fingerprint, categoryKey }
  }
  return { ...(delivered === undefined ? {} : { delivered }), qualifiedCount, deferred, activeNoticeWindow: window }
}
