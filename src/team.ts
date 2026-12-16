// 官方 Agent Teams 任务板的只读适配：写域随任务状态即时派生，不写、不缓存、不复制 overlap 告警。

const read = (target: unknown, key: string): unknown => target !== null && typeof target === 'object' ? Reflect.get(target, key) : undefined
/** 可选宿主服务/日志的安全方法调用：缺失、非函数或抛错统一吞为 undefined。 */
export const invoke = (target: unknown, key: string, ...args: unknown[]): unknown => {
  try {
    const member: unknown = read(target, key)
    return typeof member === 'function' ? Reflect.apply(member, target, args) : undefined
  } catch { return undefined }
}

export const teamBoardOf = (ctx: unknown, caller: unknown): { readonly available: boolean; readonly tasks: readonly unknown[] } => {
  const tasks = invoke(invoke(ctx, 'get', 'agentTeams'), 'isEnabled', caller) === true && invoke(invoke(ctx, 'get', 'agentTeams'), 'listTasks', caller)
  return Array.isArray(tasks) ? { available: true, tasks } : { available: false, tasks: [] }
}

/** 官方工具板以 caller === rootOf(caller) 判定 Lead；无法确认一律按非 Lead。 */
export const isTeamLead = (ctx: unknown, caller: unknown): boolean => {
  const root = invoke(invoke(ctx, 'get', 'subagents'), 'rootOf', caller)
  return root !== undefined && root === caller
}

const normalizedScope = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && !value.includes('\\') && !value.includes('\0')
  && !value.startsWith('/') && !/^[a-z]:/iu.test(value)
  && value.split('/').every(segment => segment.length > 0 && segment !== '.' && segment !== '..')

/** 有效授权只来自 active 编排下、ownerId 为调用者且 in_progress 的官方任务；其余一律只读。 */
export const writableScopesOf = (ctx: unknown, state: { readonly active: boolean }, caller: unknown): string[] => {
  const board = teamBoardOf(ctx, caller), id = read(caller, 'id')
  return state.active && typeof id === 'string' && id !== '' && board.available
    ? [...new Set(board.tasks.flatMap(task => {
      const scopes = read(task, 'writeScopes')
      return read(task, 'ownerId') === id && read(task, 'status') === 'in_progress' && Array.isArray(scopes) ? scopes.filter(normalizedScope) : []
    }))]
    : []
}

export const inProgressTaskIds = (tasks: readonly unknown[]): string[] =>
  tasks.filter(task => read(task, 'status') === 'in_progress').map(task => String(read(task, 'id')))
