// 官方 Agent Teams 任务投影的只读适配：写任务门禁与 orch_mode start 只看公开投影，不写、不缓存、不复制 overlap 告警。
import type { TaskBoundary } from './state.ts'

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
  | { readonly ok: true; readonly enabled: boolean | undefined; readonly tasks: readonly unknown[]; readonly rootSessionId: string | undefined }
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
    const rootId = read(session, 'id')
    return { ok: true, enabled: typeof enabled === 'boolean' ? enabled : undefined, tasks, rootSessionId: typeof rootId === 'string' && rootId !== '' ? rootId : undefined }
  } catch (error) {
    return { ok: false, reason: `官方 Agent Teams 投影读取抛错：${describeError(error)}` }
  }
}

/** 宿主任务 id 形如 task-N（N 为无前导零的正安全整数）；非法或畸形返回 undefined。 */
const numericTaskIdOf = (value: unknown): number | undefined => {
  if (typeof value !== 'string') return undefined
  const match = /^task-([1-9]\d*)$/.exec(value)
  if (match === null) return undefined
  const id = Number(match[1])
  return Number.isSafeInteger(id) ? id : undefined
}

/** 任务水位：当前 Team 投影中最大的数字 task id；没有任何数字任务时为 0。 */
const maxNumericTaskId = (tasks: readonly unknown[]): number => {
  let max = 0
  for (const task of tasks) {
    const id = numericTaskIdOf(read(task, 'id'))
    if (id !== undefined && id > max) max = id
  }
  return max
}

/** 同一 Team root 在同一检出根推进边界时水位单调不减；换 Team root 时按当前投影重新起算。 */
export const advanceTaskBoundary = (previous: TaskBoundary | undefined, teamRoot: string, tasks: readonly unknown[]): TaskBoundary => {
  const carried = previous !== undefined && previous.teamRoot === teamRoot ? previous.watermark : 0
  return { teamRoot, watermark: Math.max(carried, maxNumericTaskId(tasks)) }
}

export type WritableTaskCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly hint: string }

/**
 * 写任务门禁的唯一合格谓词：官方投影里存在本人名下 in_progress 的官方团队任务，且至少一个合法数字 task id
 * 高于任务边界水位、边界 Team root 与调用者所在 Team root 一致。历史非数字 id 不否决同批合法新任务；
 * writeScopes 只作 advisory、不参与判断；不要求编排 active 或 Team enabled；缺边界、无合法新任务、
 * Team root 不匹配或投影不可用一律 fail-closed，并按原因返回可操作恢复指引。
 */
export const writableTaskOf = (ctx: unknown, caller: unknown, boundary: TaskBoundary | undefined): WritableTaskCheck => {
  const id = read(caller, 'id')
  if (typeof id !== 'string' || id === '') return { ok: false, reason: '无法确认调用者会话身份', hint: '请确认当前会话身份后重试；若仍无法确认，请联系协调者检查宿主会话服务。' }
  const projection = teamProjectionOf(ctx, caller)
  if (!projection.ok) return { ok: false, reason: `官方 Team 任务投影不可用（${projection.reason}）`, hint: '请先修复官方 Agent Teams 投影/服务后重试；投影不可用期间无法建立或校验任务边界，由协调者处理，不要反复自建/claim 任务。' }
  const own = projection.tasks.filter(task => read(task, 'status') === 'in_progress' && read(task, 'ownerId') === id)
  if (own.length === 0) return { ok: false, reason: '没有本人名下 status=in_progress 的官方团队任务', hint: '请先通过官方 team_task_create / team_task_update 自建、claim 或 reassign 获得本人名下 in_progress 任务后再重试。' }
  if (boundary === undefined) return {
    ok: false,
    reason: '缺少任务边界（本 Team 根尚未建立任务水位）',
    hint: '请联系当前执行者所属 Team（当前 Team 根）的 orch-coordinator 在目标 worktree 调用 enter_worktree/create_worktree，或 orch_mode({ action: "start" }) / orch_mode({ action: "cancel" }) 建立任务边界后再新建/claim 水位之后的任务；直接派发且当前 Team 没有协调者时，由执行者自己在目标 worktree 重新调用 enter_worktree/create_worktree 建立边界；仅反复 team_task_create/claim 不会补边界。',
  }
  if (projection.rootSessionId === undefined) return { ok: false, reason: '无法确认调用者所在 Team 根会话身份', hint: '请修复宿主 Team 根会话身份后由协调者重新建立边界。' }
  if (boundary.teamRoot !== projection.rootSessionId) return {
    ok: false,
    reason: '任务边界的 Team 根与调用者所在 Team 根不一致',
    hint: '该 worktree 的边界属于其他 Team 根；请由当前执行者所属 Team（当前 Team 根）的 orch-coordinator 在目标 worktree 调用 orch_mode({ action: "start" }) 或 orch_mode({ action: "cancel" }) 以本 Team root 重建边界，旧边界所属 Team 的协调者重建无法匹配当前 Team。直接派发且当前 Team 没有协调者时，由执行者在目标 worktree 重新调用 enter_worktree/create_worktree 重建本 Team 边界；若目标 worktree 仍被他 Team active 占用，不能覆盖 active 他 Team 边界，需先让占用 Team 结束；执行者新建/claim 任务无效。',
  }
  const numericIds: number[] = [], numericRaw: string[] = [], invalidRaw: string[] = []
  for (const task of own) {
    const raw = read(task, 'id'), numeric = numericTaskIdOf(raw)
    if (numeric === undefined) invalidRaw.push(String(raw))
    else { numericIds.push(numeric); numericRaw.push(String(raw)) }
  }
  if (numericIds.some(numeric => numeric > boundary.watermark)) return { ok: true }
  if (numericIds.length > 0) {
    const extra = invalidRaw.length > 0 ? `；另有非数字 task id 的 in_progress 任务（${invalidRaw.join('、')}）不参与水位比较` : ''
    return {
      ok: false,
      reason: `本人 in_progress 任务（${numericRaw.join('、')}）的 id 不高于任务水位（task-${boundary.watermark}），旧任务不能授权新任务写入${extra}`,
      hint: '请在当前任务边界之后新建或 claim 一个数字 id 更大的 in_progress 任务（官方 team_task_create 生成 task-N）后再重试，旧任务重试不会放行；若无法产生更大 id，请当前执行者所属 Team 的协调者重新推进任务边界。',
    }
  }
  return {
    ok: false,
    reason: `本人 in_progress 任务的 id 不是数字 task id（${invalidRaw.join('、')}），无法比较任务水位`,
    hint: '请由 Team Lead 处理旧的非数字任务，并确保本人持有任务边界之后创建的数字 task-N 新任务；若同时缺少任务边界，需当前执行者所属 Team（当前 Team 根）的 orch-coordinator 调用 enter_worktree/create_worktree 或 orch_mode({ action: "start" }) / orch_mode({ action: "cancel" }) 建立边界，直接派发且当前 Team 没有协调者时由执行者在目标 worktree 重新调用 enter_worktree/create_worktree 建立边界；反复 team_task_create/claim 不能替代边界。',
  }
}

export const inProgressTaskIds = (tasks: readonly unknown[]): string[] =>
  tasks.filter(task => read(task, 'status') === 'in_progress').map(task => String(read(task, 'id')))
