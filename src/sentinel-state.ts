// 哨兵私有状态：限频/去重/退避、原子落盘与不覆盖的提醒报告。
// 全部落在 $DSH_HOME/state/orchestrator；对目标仓库只读 state.json 与写自己的 reports/sentinel-*.md。
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { orchestratorStateDir } from './dispatch-ledger.ts'

export type { SentinelBinding } from './dispatch-ledger.ts'

export const SENTINEL_STATE_FILE = 'sentinel-state.json'

export const sentinelStorePath = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string =>
  join(orchestratorStateDir(env, home), SENTINEL_STATE_FILE)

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
