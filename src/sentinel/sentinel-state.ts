// 哨兵私有状态：限频/去重/退避与原子落盘。
// 全部落在 $DSH_HOME/state/orchestrator；对目标仓库只读 state.json，不写目标文件。
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'
import { orchestratorStateDir } from '../guard/dispatch-ledger.ts'

export { latestBindingsByTarget, readSentinelBindings, readSessionEvents, sentinelBindingsPath, type SentinelBinding } from '../guard/dispatch-ledger.ts'

export const SENTINEL_STATE_FILE = 'sentinel-state.json'

export const sentinelStorePath = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string =>
  join(orchestratorStateDir(env, home), SENTINEL_STATE_FILE)

const errorSummarySchema = z.object({
  at: z.number().nonnegative(),
  code: z.string().min(1),
  message: z.string().max(400),
})
export type SentinelErrorSummary = z.infer<typeof errorSummarySchema>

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
