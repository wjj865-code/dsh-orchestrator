// 主会话入口的恢复与持久化；独立于 React，测试直接驱动这一生产实现。
import { ASSISTANT_AGENT_PRESET } from './coordinator-status/constants.ts'
import type { HostCtx, OpenMainResult, SessionsService } from './types.ts'

export const MAIN_SESSION_KEY = 'dsh-orch.main-session.v2'
export const ASSISTANT_PRESET = ASSISTANT_AGENT_PRESET

type StorageLike = { getItem(key: string): string | null; setItem(key: string, value: string): void }
type Projection = { readonly state?: string; readonly values?: { readonly agentPreset?: unknown } }
type Row = {
  readonly origin?: string; readonly parentId?: string; readonly parentSessionId?: string
  readonly projectionValues?: { readonly agentPreset?: unknown }
}
type Snapshot = {
  readonly phase?: string; readonly ids?: readonly string[]
  readonly byId?: Readonly<Record<string, Row | undefined>>
  readonly projectionsBySession?: Readonly<Record<string, Projection | undefined>>
}
type Sessions = {
  readonly create?: SessionsService['create']; readonly refresh?: () => Promise<void>
  readonly refreshProjections?: (sessionId: string) => Promise<void>
  readonly list?: { readonly getSnapshot?: () => Snapshot | null | undefined }
}
type Workspaces = {
  readonly list?: { readonly getSnapshot?: () => {
    readonly archivedSessionIds?: readonly string[]
  } | null | undefined }
}
type Slot = { readonly kind: 'id'; readonly id: string } | { readonly kind: 'absent' } | { readonly kind: 'invalid' }
type Check = 'ok' | 'missing' | 'foreign' | 'unknown'
type Existing = { readonly kind: 'one'; readonly id: string } | { readonly kind: 'none' | 'ambiguous' | 'unknown' }

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error)

const storage = (): StorageLike | undefined => {
  try { return (globalThis as { window?: { localStorage?: StorageLike } }).window?.localStorage } catch { return undefined }
}
/** 仅 getItem 明确返回 null 才是 absent；无存储、读取异常、空白/非字符串都归 invalid。 */
const readSlot = (): Slot => {
  try {
    const backend = storage()
    if (backend === undefined) return { kind: 'invalid' }
    const raw: unknown = backend.getItem(MAIN_SESSION_KEY)
    if (raw === null) return { kind: 'absent' }
    const id = typeof raw === 'string' ? raw.trim() : ''
    return id === '' ? { kind: 'invalid' } : { kind: 'id', id }
  } catch { return { kind: 'invalid' } }
}
// 抛错、静默失败或被并发改写都不报成功，也不覆盖已有值。
const saveIfAbsent = (sessionId: string): boolean => {
  if (readSlot().kind !== 'absent') return false
  try { storage()?.setItem(MAIN_SESSION_KEY, sessionId) } catch { return false }
  const saved = readSlot()
  return saved.kind === 'id' && saved.id === sessionId
}
const service = <T,>(ctx: HostCtx, name: string): T | undefined => {
  try { return ctx.get?.(name) as T | undefined } catch { return undefined }
}
const archivedSessionsOf = (ctx: HostCtx): readonly string[] | undefined => {
  try {
    const archived = service<Workspaces>(ctx, 'workspaces')?.list?.getSnapshot?.()?.archivedSessionIds
    return Array.isArray(archived) ? archived : undefined
  } catch { return undefined }
}
const readCabinId = async (): Promise<string | undefined> => {
  try {
    const response = await fetch('./api/dsh-orchestrator/cabin')
    if (!response.ok) return undefined
    const data: unknown = await response.json()
    const id = data !== null && typeof data === 'object' && 'workspaceId' in data ? data.workspaceId : undefined
    return typeof id === 'string' && id.trim() !== '' ? id : undefined
  } catch { return undefined }
}
/** 只认显式拉取完成后的 ready 目录；ids 是 Host 成员资格权威，byId 可能含本地 subagent。 */
const readySnapshot = (sessions: Sessions): Snapshot | undefined => {
  try {
    const snapshot = sessions.list?.getSnapshot?.()
    return snapshot?.phase === 'ready' && Array.isArray(snapshot.ids)
      && snapshot.byId !== null && typeof snapshot.byId === 'object' ? snapshot : undefined
  } catch { return undefined }
}
/** 只有显式投影基线 state=ready 的精确值才可信，冷列表 hints 不用于最终放行。 */
const presetFrom = (snapshot: Snapshot, sessionId: string): string | null | undefined => {
  const projection = snapshot.projectionsBySession?.[sessionId]
  const value = projection?.state === 'ready' ? projection.values?.agentPreset : undefined
  return value === null || typeof value === 'string' ? value : undefined
}
const isMainRow = (row: Row): boolean =>
  row.origin !== 'subagent' && row.parentId === undefined && row.parentSessionId === undefined
// stored、候选初筛、打开前复核共用；每次重读目录、归档与投影，必要时刷新投影。
const verify = async (ctx: HostCtx, sessions: Sessions, sessionId: string): Promise<Check> => {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const snapshot = readySnapshot(sessions)
    if (snapshot === undefined) return 'unknown'
    const row = snapshot.byId?.[sessionId]
    if (row === undefined || !snapshot.ids?.includes(sessionId)) return 'missing'
    if (!isMainRow(row)) return 'foreign'
    const archived = archivedSessionsOf(ctx)
    if (archived === undefined) return 'unknown'
    if (archived.includes(sessionId)) return 'foreign'
    const preset = presetFrom(snapshot, sessionId)
    if (preset !== undefined) return preset === ASSISTANT_PRESET ? 'ok' : 'foreign'
    if (attempt === 1 || typeof sessions.refreshProjections !== 'function') return 'unknown'
    try { await sessions.refreshProjections(sessionId) } catch { return 'unknown' }
  }
  return 'unknown'
}
const findExisting = async (ctx: HostCtx, sessions: Sessions): Promise<Existing> => {
  const snapshot = readySnapshot(sessions)
  if (snapshot === undefined) return { kind: 'unknown' }
  const archived = archivedSessionsOf(ctx)
  if (archived === undefined) return { kind: 'unknown' }
  const found: string[] = []
  for (const id of snapshot.ids ?? []) {
    if (archived.includes(id)) continue
    const row = snapshot.byId?.[id]
    if (row === undefined) return { kind: 'unknown' }
    if (!isMainRow(row)) continue
    const hint = row.projectionValues?.agentPreset
    if (hint !== undefined && hint !== ASSISTANT_PRESET) {
      if (hint === null || typeof hint === 'string') continue
      return { kind: 'unknown' }
    }
    const check = await verify(ctx, sessions, id)
    if (check === 'unknown' || check === 'missing') return { kind: 'unknown' }
    if (check === 'ok') found.push(id)
  }
  if (found.length > 1) return { kind: 'ambiguous' }
  return found.length === 1 ? { kind: 'one', id: found[0]! } : { kind: 'none' }
}
// 官方契约为同步 void；对 Promise/thenable 也 await，拒绝只算打开失败。
const open = async (ctx: HostCtx, sessionId: string): Promise<boolean> => {
  try { await ctx.uiWorkspace.openSession(sessionId); return true } catch { return false }
}
const MESSAGES = {
  unavailable: '主会话不存在、已归档或不是主助理，已保留原记录；请稍后重试或从侧栏选择。',
  unknown: '暂时无法确认主会话，已保留原记录，请稍后重试。',
  invalid: '本地主会话记录无法读取或已损坏，已保留原值，请稍后重试。',
  catalog: '宿主会话列表尚未就绪，已保留原记录，请稍后重试。',
  open: '打开主会话失败，入口记录未更改，请稍后重试。',
  save: '主会话已打开，但入口记录未能保存或已被其他窗口更新，请稍后重试。',
  ambiguous: '发现多个主会话候选，无法判断沿用哪一个；请从侧栏选择目标主会话。',
}
const checkReason = (check: Check): string => check === 'unknown' ? MESSAGES.unknown : MESSAGES.unavailable
const openMainOnce = async (ctx: HostCtx): Promise<OpenMainResult> => {
  const slot = readSlot()
  if (slot.kind === 'invalid') return { ok: false, reason: MESSAGES.invalid }
  const sessions = service<Sessions>(ctx, 'sessions')
  if (typeof sessions?.refresh !== 'function' || typeof sessions.list?.getSnapshot !== 'function') {
    return { ok: false, reason: MESSAGES.catalog }
  }
  if (readySnapshot(sessions) === undefined) {
    try { await sessions.refresh() } catch { return { ok: false, reason: MESSAGES.catalog } }
    if (readySnapshot(sessions) === undefined) return { ok: false, reason: MESSAGES.catalog }
  }
  if (slot.kind === 'id') {
    const check = await verify(ctx, sessions, slot.id)
    if (check !== 'ok') return { ok: false, reason: checkReason(check) }
    return await open(ctx, slot.id) ? { ok: true } : { ok: false, reason: MESSAGES.open }
  }
  const existing = await findExisting(ctx, sessions)
  if (existing.kind === 'unknown') return { ok: false, reason: MESSAGES.unknown }
  if (existing.kind === 'ambiguous') return { ok: false, reason: MESSAGES.ambiguous }
  let sessionId: string
  if (existing.kind === 'one') {
    // 扫描期间可能 await 过投影刷新；打开前用同一完整判据复核目录成员、顶层、preset 与归档。
    const check = await verify(ctx, sessions, existing.id)
    if (check !== 'ok') return { ok: false, reason: checkReason(check) }
    sessionId = existing.id
  } else {
    if (readSlot().kind !== 'absent') return { ok: false, reason: MESSAGES.save }
    const beforeLookup = readySnapshot(sessions)
    const beforeArchived = archivedSessionsOf(ctx)
    if (beforeLookup === undefined || beforeArchived === undefined) return { ok: false, reason: MESSAGES.catalog }
    const workspaceId = await readCabinId()
    if (workspaceId === undefined) {
      return { ok: false, reason: '指挥舱工作区尚未就绪，请稍后重试。' }
    }
    if (readSlot().kind !== 'absent') return { ok: false, reason: MESSAGES.save }
    // 宿主快照与归档列表变更时替换引用；等待期间有变化就退出，由用户重试。
    if (readySnapshot(sessions) !== beforeLookup || archivedSessionsOf(ctx) !== beforeArchived) {
      return { ok: false, reason: MESSAGES.unknown }
    }
    if (typeof sessions.create !== 'function') {
      return { ok: false, reason: '宿主 sessions.create 不可用，无法创建助理会话。' }
    }
    try { sessionId = await sessions.create({ workspaceId, agentPreset: ASSISTANT_PRESET }) } catch (error) {
      return { ok: false, reason: `创建助理会话失败：${errorText(error)}` }
    }
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { ok: false, reason: '创建助理会话失败：宿主未返回有效会话 id。' }
    }
  }
  if (!await open(ctx, sessionId)) return { ok: false, reason: MESSAGES.open }
  return saveIfAbsent(sessionId) ? { ok: true } : { ok: false, reason: MESSAGES.save }
}
const openings = new WeakMap<HostCtx, Promise<OpenMainResult>>()
export const openMain = (ctx: HostCtx): Promise<OpenMainResult> => {
  const pending = openings.get(ctx)
  if (pending !== undefined) return pending
  const attempt = openMainOnce(ctx).finally(() => {
    if (openings.get(ctx) === attempt) openings.delete(ctx)
  })
  openings.set(ctx, attempt)
  return attempt
}
