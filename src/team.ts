// 官方 Agent Teams 任务投影的只读适配：写任务门禁与 orch_mode start 只看官方公开投影，不写、不缓存、不复制 overlap 告警。

const read = (target: unknown, key: string): unknown => target !== null && typeof target === 'object' ? Reflect.get(target, key) : undefined
/** 可选宿主服务/日志的安全方法调用：缺失、非函数或抛错统一吞为 undefined。 */
export const invoke = (target: unknown, key: string, ...args: unknown[]): unknown => {
  try {
    const member: unknown = read(target, key)
    return typeof member === 'function' ? Reflect.apply(member, target, args) : undefined
  } catch { return undefined }
}

const describeError = (error: unknown): string => error instanceof Error ? error.message : String(error)

export type TeamProjectionRead =
  | { readonly ok: true; readonly enabled: boolean | undefined; readonly tasks: readonly unknown[] }
  | { readonly ok: false; readonly reason: string }

/**
 * 从宿主公开面读取调用者所在 Team 根的 agentTeam 投影：subagents.rootOf(caller) → root.session →
 * sessionProjections.getProjections(root.session, ['agentTeam'])。服务、投影 key、failure 或任何抛错都返回不可用，
 * 由调用方 fail-closed；不接触 agentTeams 内部 API，也不维持镜像。
 */
export const teamProjectionOf = (ctx: unknown, caller: unknown): TeamProjectionRead => {
  try {
    if (caller === null || typeof caller !== 'object') return { ok: false, reason: '调用者会话不可用' }
    const subagents = invoke(ctx, 'get', 'subagents'), rootOf = read(subagents, 'rootOf')
    if (typeof rootOf !== 'function') return { ok: false, reason: '宿主 subagents.rootOf 不可用' }
    const root: unknown = Reflect.apply(rootOf, subagents, [caller]), session = read(root, 'session')
    if (session === null || typeof session !== 'object') return { ok: false, reason: '无法定位官方 Team 根会话' }
    const projections = invoke(ctx, 'get', 'sessionProjections'), getProjections = read(projections, 'getProjections')
    if (typeof getProjections !== 'function') return { ok: false, reason: '宿主 sessionProjections.getProjections 不可用' }
    const snapshot: unknown = Reflect.apply(getProjections, projections, [session, ['agentTeam']])
    if (read(snapshot, 'error') !== undefined) return { ok: false, reason: `官方 Agent Teams 投影失败：${describeError(read(snapshot, 'error'))}` }
    const view = read(read(snapshot, 'values'), 'agentTeam')
    if (view === null || typeof view !== 'object') return { ok: false, reason: '官方 Agent Teams 投影缺失（agentTeam key 不可用）' }
    const failure = read(view, 'failure')
    if (failure !== undefined) return { ok: false, reason: `官方 Agent Teams 投影失败：${describeError(failure)}` }
    const tasks = read(view, 'tasks')
    if (!Array.isArray(tasks)) return { ok: false, reason: '官方 Agent Teams 投影缺少任务列表' }
    const enabled = read(view, 'enabled')
    return { ok: true, enabled: typeof enabled === 'boolean' ? enabled : undefined, tasks }
  } catch (error) {
    return { ok: false, reason: `官方 Agent Teams 投影读取抛错：${describeError(error)}` }
  }
}

/** 写任务门禁的唯一合格谓词：官方投影里存在本人 in_progress 且 write_scopes 至少含一个非空字符串的任务。 */
export const writableTaskOf = (ctx: unknown, caller: unknown): { readonly ok: true } | { readonly ok: false; readonly reason: string } => {
  const id = read(caller, 'id')
  if (typeof id !== 'string' || id === '') return { ok: false, reason: '无法确认调用者会话身份' }
  const projection = teamProjectionOf(ctx, caller)
  if (!projection.ok) return { ok: false, reason: `官方 Team 任务投影不可用（${projection.reason}）` }
  const eligible = projection.tasks.some(task => {
    const scopes = read(task, 'writeScopes')
    return read(task, 'status') === 'in_progress' && read(task, 'ownerId') === id
      && Array.isArray(scopes) && scopes.some(scope => typeof scope === 'string' && scope.length > 0)
  })
  return eligible ? { ok: true } : { ok: false, reason: '没有本人名下 status=in_progress 且 write_scopes 至少含一个非空项的官方团队任务' }
}

export const inProgressTaskIds = (tasks: readonly unknown[]): string[] =>
  tasks.filter(task => read(task, 'status') === 'in_progress').map(task => String(read(task, 'id')))
