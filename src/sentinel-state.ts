// 哨兵私有状态：关联账本、限频/去重/退避、原子落盘与不覆盖的提醒报告。
// 全部落在 $DSH_HOME/state/orchestrator；对目标仓库只读 state.json 与写自己的 reports/sentinel-*.md。
import { randomBytes, randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'

export const SENTINEL_BINDINGS_FILE = 'sentinel-bindings.jsonl'
export const SENTINEL_STATE_FILE = 'sentinel-state.json'

export const orchestratorStateDir = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string =>
  join(env.DSH_HOME?.trim() || join(home, '.dsh'), 'state', 'orchestrator')

export const sentinelBindingsPath = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string =>
  join(orchestratorStateDir(env, home), SENTINEL_BINDINGS_FILE)

export const sentinelStorePath = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string =>
  join(orchestratorStateDir(env, home), SENTINEL_STATE_FILE)

const bindingSchema = z.object({
  bindingId: z.string().min(1),
  sourceSessionId: z.string().min(1),
  targetSessionId: z.string().min(1),
  dispatchedAt: z.number().int().nonnegative(),
  targetSeqAtDispatch: z.number().int().nonnegative(),
})
export type SentinelBinding = z.infer<typeof bindingSchema>

const errorSummarySchema = z.object({
  at: z.number().nonnegative(),
  code: z.string().min(1),
  message: z.string().max(400),
})
export type SentinelErrorSummary = z.infer<typeof errorSummarySchema>

const outcomeSchema = z.object({
  at: z.number().nonnegative(),
  findings: z.number().int().nonnegative(),
  delivered: z.object({
    category: z.string(), severity: z.string(), confidence: z.number(),
  }).optional(),
  deferred: z.array(z.object({
    category: z.string(), severity: z.string(), confidence: z.number(),
  })).default([]),
})
export type SentinelAuditOutcome = z.infer<typeof outcomeSchema>

const fingerprintSchema = z.object({ hash: z.string().min(1), at: z.number().nonnegative() })

const heartbeatStateSchema = z.object({
  dispatchedAt: z.number().nonnegative().optional(),
  lastReportSeq: z.number().int().min(-1).optional(),
  lastReportAt: z.number().nonnegative().optional(),
  lastProgressSeq: z.number().int().min(-1).optional(),
  lastProgressAt: z.number().nonnegative().optional(),
  lastProgressRemindedSeq: z.number().int().min(-1).optional(),
  stallNotified: z.boolean().default(false),
  notices: z.number().int().nonnegative().default(0),
  lastNoticeAt: z.number().nonnegative().optional(),
  lastNoticeKind: z.enum(['report', 'stall']).optional(),
})
export type SentinelHeartbeatState = z.infer<typeof heartbeatStateSchema>
export const defaultHeartbeatState = (dispatchedAt?: number): SentinelHeartbeatState => ({
  ...(dispatchedAt === undefined ? {} : { dispatchedAt }),
  stallNotified: false,
  notices: 0,
})

const targetStateSchema = z.object({
  bindingId: z.string().min(1),
  goalRevision: z.string().min(1),
  firstSeenAt: z.number().nonnegative(),
  lastSeenAt: z.number().nonnegative(),
  lastAuditAt: z.number().nonnegative().optional(),
  lastAuditFinishedAt: z.number().nonnegative().optional(),
  lastAuditedProgressSeq: z.number().int().min(-1).optional(),
  lastProgressSeq: z.number().int().min(-1).optional(),
  lastProgressAt: z.number().nonnegative().optional(),
  stallAudited: z.boolean().default(false),
  failures: z.number().int().nonnegative().default(0),
  backoffUntil: z.number().nonnegative().optional(),
  lastError: errorSummarySchema.optional(),
  lastNoticeAt: z.array(z.number().nonnegative()).default([]),
  categoryNotices: z.record(z.string(), z.number().nonnegative()).default({}),
  fingerprints: z.array(fingerprintSchema).default([]),
  lastAuditOutcome: outcomeSchema.optional(),
  heartbeat: heartbeatStateSchema.optional(),
})
export type SentinelTargetState = z.infer<typeof targetStateSchema>

const storeSchema = z.object({
  version: z.literal(1),
  audits: z.array(z.number().nonnegative()).default([]),
  targets: z.record(z.string(), targetStateSchema).default({}),
  updatedAt: z.number().nonnegative().optional(),
})
export type SentinelStore = z.infer<typeof storeSchema>

export const emptySentinelStore = (): SentinelStore => ({ version: 1, audits: [], targets: {} })

/** 逐行读取账本：半行/坏行/未知版本条目都跳过，不让一条坏记录阻断其余关联。 */
export function readSentinelBindings(path: string): SentinelBinding[] {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { return [] }
  const bindings: SentinelBinding[] = []
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    let parsed: unknown
    try { parsed = JSON.parse(trimmed) } catch { continue }
    const result = bindingSchema.safeParse(parsed)
    if (result.success) bindings.push(result.data)
  }
  return bindings
}

/** 每个目标只取账本中最后派发的一条（同一毫秒按账本顺序靠后者）；旧关联不重复审视。 */
export function latestBindingsByTarget(bindings: readonly SentinelBinding[]): Map<string, SentinelBinding> {
  const latest = new Map<string, SentinelBinding>()
  for (const binding of bindings) {
    const current = latest.get(binding.targetSessionId)
    if (current === undefined || binding.dispatchedAt >= current.dispatchedAt) latest.set(binding.targetSessionId, binding)
  }
  return latest
}

const endsWithNewline = (path: string): boolean => {
  try {
    const size = statSync(path).size
    if (size === 0) return true
    const fd = openSync(path, 'r')
    try {
      const byte = Buffer.alloc(1)
      readSync(fd, byte, 0, 1, size - 1)
      return byte[0] === 0x0a
    } finally { closeSync(fd) }
  } catch { return true }
}

/** 追加一条关联；已有半行时先补换行，保证新记录不会被粘在坏行上。 */
export function appendSentinelBinding(input: {
  sourceSessionId: string
  targetSessionId: string
  targetSeqAtDispatch: number
  dispatchedAt?: number
  bindingId?: string
}, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): SentinelBinding {
  const binding: SentinelBinding = bindingSchema.parse({
    bindingId: input.bindingId ?? randomUUID(),
    sourceSessionId: input.sourceSessionId,
    targetSessionId: input.targetSessionId,
    dispatchedAt: input.dispatchedAt ?? Date.now(),
    targetSeqAtDispatch: input.targetSeqAtDispatch,
  })
  const path = sentinelBindingsPath(env, home)
  mkdirSync(dirname(path), { recursive: true })
  const prefix = existsSync(path) && !endsWithNewline(path) ? '\n' : ''
  appendFileSync(path, `${prefix}${JSON.stringify(binding)}\n`, 'utf8')
  return binding
}

/** 从目标原始日志求派发边界：取最后一条 inbox splice 的下一序号。真实 user/message 在其后出现。 */
export function dispatchWatermarkFromEvents(events: readonly unknown[]): number {
  let lastSplice = -1
  let maxSeq = -1
  for (const raw of events) {
    if (raw === null || typeof raw !== 'object') continue
    const seq = Reflect.get(raw, 'seq')
    if (typeof seq !== 'number' || !Number.isInteger(seq) || seq < 0) continue
    maxSeq = Math.max(maxSeq, seq)
    if (Reflect.get(raw, 'type') === 'agent/inbox/spliced') lastSplice = Math.max(lastSplice, seq)
  }
  return lastSplice >= 0 ? lastSplice + 1 : maxSeq + 1
}

interface SessionQueryLike { readSession?: (sessionId: string) => Promise<unknown> }

export const readSessionEvents = async (ctx: object, sessionId: string): Promise<readonly unknown[] | undefined> => {
  let query: unknown
  try { query = Reflect.get(ctx, 'get')?.call(ctx, 'sessionQuery') } catch { return undefined }
  if (query === null || typeof query !== 'object') return undefined
  const read = Reflect.get(query, 'readSession')
  if (typeof read !== 'function') return undefined
  try {
    const snapshot: unknown = await read.call(query, sessionId)
    if (snapshot === null || typeof snapshot !== 'object') return undefined
    const events = Reflect.get(snapshot, 'events')
    return Array.isArray(events) ? events : undefined
  } catch { return undefined }
}

/** 助理派发成功后调用：读取目标当前原始日志求边界并追加账本；失败由调用方吞掉，不影响派发结果。 */
export async function recordDispatchBinding(ctx: object, input: { sourceSessionId: string; targetSessionId: string }, options: { env?: NodeJS.ProcessEnv; now?: () => number; newId?: () => string } = {}): Promise<SentinelBinding> {
  let targetSeqAtDispatch = 0
  const events = await readSessionEvents(ctx, input.targetSessionId)
  if (events !== undefined) targetSeqAtDispatch = dispatchWatermarkFromEvents(events)
  return appendSentinelBinding({
    sourceSessionId: input.sourceSessionId,
    targetSessionId: input.targetSessionId,
    targetSeqAtDispatch,
    dispatchedAt: (options.now ?? Date.now)(),
    bindingId: (options.newId ?? randomUUID)(),
  }, options.env ?? process.env)
}

export function readSentinelStore(path: string): SentinelStore {
  let text: string
  try { text = readFileSync(path, 'utf8') } catch { return emptySentinelStore() }
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return emptySentinelStore() }
  const result = storeSchema.safeParse(parsed)
  return result.success ? result.data : emptySentinelStore()
}

export function writeSentinelStore(path: string, store: SentinelStore): void {
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  try {
    writeFileSync(temp, `${JSON.stringify(store, null, 2)}\n`, 'utf8')
    renameSync(temp, path)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* 临时文件清理失败不覆盖原错误 */ }
    throw error
  }
}

const compactUtc = (at: number): string => {
  const iso = new Date(at).toISOString()
  return iso.replace(/[-:]/g, '').replace('.', '')
}

const safeId = (value: string): string => value.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 8) || 'sentinel'

/**
 * 仅以独占创建写报告；重名时换随机后缀，绝不覆盖已有报告。返回相对目标根的路径。
 * prefix 默认 `sentinel` 保留原行为；进度心跳传 `heartbeat`。
 */
export function writeSentinelReport(root: string, content: string, at: number, randomId: () => string = () => randomBytes(4).toString('hex'), prefix = 'sentinel'): { absolutePath: string; relativePath: string } {
  const dir = join(root, '.dsh-orch', 'reports')
  mkdirSync(dir, { recursive: true })
  const safePrefix = prefix.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 24) || 'sentinel'
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const suffix = safeId(randomId()) + (attempt === 0 ? '' : `-${attempt}`)
    const filename = `${safePrefix}-${compactUtc(at)}-${suffix}.md`
    const absolutePath = join(dir, filename)
    try {
      writeFileSync(absolutePath, content, { encoding: 'utf8', flag: 'wx' })
      return { absolutePath, relativePath: `.dsh-orch/reports/${filename}` }
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error
    }
  }
  throw new Error('哨兵报告文件名连续冲突，未覆盖已有报告')
}

export const sentinelRelativeReportPath = (filename: string): string => `.dsh-orch/reports/${filename}`
