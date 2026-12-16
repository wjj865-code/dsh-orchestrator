// 派发关联账本：助理每次成功派发后记下来源、目标与目标日志水位。
// 归属派发侧的中性设施，哨兵插件只读取；文件名沿用 sentinel-bindings.jsonl 以兼容既有数据。
import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'

const DISPATCH_LEDGER_FILE = 'sentinel-bindings.jsonl'

export const orchestratorStateDir = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string =>
  join(env.DSH_HOME?.trim() || join(home, '.dsh'), 'state', 'orchestrator')

export const sentinelBindingsPath = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string =>
  join(orchestratorStateDir(env, home), DISPATCH_LEDGER_FILE)

const bindingSchema = z.object({
  bindingId: z.string().min(1),
  sourceSessionId: z.string().min(1),
  targetSessionId: z.string().min(1),
  dispatchedAt: z.number().int().nonnegative(),
  targetSeqAtDispatch: z.number().int().nonnegative(),
})
export type SentinelBinding = z.infer<typeof bindingSchema>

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
