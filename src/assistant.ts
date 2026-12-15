// 助理预设的服务端工具：列出工作区、创建（或复用）会话并投递首条任务。
// worktree 隔离与写冲突判断集中在 worktree.ts；这里只做参数校验、派发串行化、权限与会话投递。
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  brandId,
  type Context, type HostToolOutput, type HostWorkspace, type SessionId, type SessionRequestId,
} from './context.ts'
import type { GuardExecution } from './guards.ts'
import {
  gitRootOf, isWriteCapablePreset, planIsolation, placeSessionWorktree, worktreeFields,
  type ActiveWriteSession, type Placement,
} from './worktree.ts'

export const name = 'dsh-orchestrator-assistant'
export const inject = ['tools', 'sessionController', 'workspaceRegistry']

const ASSISTANT_COORDINATOR_PRESET = 'orch-coordinator'
const ASSISTANT_AGENT_PRESETS = ['orch-coordinator', 'orch-explorer', 'orch-executor'] as const
const FULL_ACCESS_PRESET = 'danger-full-access'
const MAX_WORKSPACES = 100

// 派发期状态按插件上下文隔离：测试与多实例不会互相污染，进程退出即释放。
interface DispatchState {
  // 已创建、尚未确认投递成功的写会话：status 要等 prompt 之后才可能变成 running，
  // 单靠 agents.list() 会让并发派发同时通过冲突检查，所以按工作区在此登记「在途写者」。
  inFlightWriters: Map<string, { workspaceKey: string; at: number }>
  // 同工作区的「检查冲突 + 创建会话/建 worktree」串行化。
  workspaceTails: Map<string, Promise<unknown>>
}

const IN_FLIGHT_TTL_MS = 10 * 60_000
const dispatchStates = new WeakMap<Context, DispatchState>()

const stateOf = (ctx: Context): DispatchState => {
  const existing = dispatchStates.get(ctx)
  if (existing !== undefined) return existing
  const created: DispatchState = { inFlightWriters: new Map(), workspaceTails: new Map() }
  dispatchStates.set(ctx, created)
  return created
}

const inFlightIn = (state: DispatchState, workspaceKey: string): ActiveWriteSession[] => {
  const now = Date.now()
  const active: ActiveWriteSession[] = []
  for (const [id, claim] of state.inFlightWriters) {
    if (now - claim.at > IN_FLIGHT_TTL_MS) state.inFlightWriters.delete(id)
    else if (claim.workspaceKey === workspaceKey) active.push({ id, preset: undefined })
  }
  return active
}

const claimWriter = (state: DispatchState, workspaceKey: string, sessionId: string): void => {
  state.inFlightWriters.set(sessionId, { workspaceKey, at: Date.now() })
}

const releaseWriter = (state: DispatchState, sessionId: string): void => {
  state.inFlightWriters.delete(sessionId)
}

const serialized = <T>(state: DispatchState, key: string, run: () => Promise<T>): Promise<T> => {
  const tail = state.workspaceTails.get(key) ?? Promise.resolve()
  const next = tail.then(run, run)
  state.workspaceTails.set(key, next.catch(() => undefined))
  return next
}

const REPORT_INSTRUCTION = (assistantSessionId: string): string =>
  `【汇报要求】完成后必须调用 session_send_message({ session_id: "${assistantSessionId}", message: "结论、改动、验证结果、风险" }) 向主会话汇报。`

export interface AssistantWorkspace {
  id: HostWorkspace['id']
  title: string
  path: string
}

const textOutput: HostToolOutput = {
  schema: { type: 'string' },
  render: (_args, value) =>
    [{ type: 'text', text: value === undefined ? '' : String(value) }],
}

const listParameters: Record<string, unknown> = {
  type: 'object',
  properties: {},
  additionalProperties: false,
}

const createParameters: Record<string, unknown> = {
  type: 'object',
  properties: {
    task: { type: 'string', description: '交给目标会话的完整任务描述' },
    workspace_id: { type: 'string', description: '从 assistant_list_workspaces 结果里选中的工作区 id；新建会话必填' },
    title: { type: 'string', description: '会话标题（可选）' },
    reuse_session_id: { type: 'string', description: '已有会话 id；延续同一目标时传入，不再新建' },
    agent_preset: {
      type: 'string',
      description: '目标会话 preset（可选）：默认 orch-coordinator。仅纯只读任务可传 orch-explorer；任何可能写文件、生成源码/测试/配置/脚本的任务（不确定时也按写任务）省略本参数交给协调者，由协调者 start/scope 授权后派执行者。与 reuse_session_id 互斥',
    },
    ...worktreeFields.properties,
  },
  required: ['task'],
  additionalProperties: false,
}

const stringOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

const workspaceOf = (row: HostWorkspace): AssistantWorkspace | undefined => {
  const id = stringOf(row.id)
  const path = stringOf(row.path)
  if (id === undefined || path === undefined) return undefined
  return { id: row.id, title: stringOf(row.title) ?? path, path }
}

const listWorkspaces = (ctx: Context): AssistantWorkspace[] | string => {
  const registry = ctx.workspaceRegistry
  if (registry === undefined || typeof registry.list !== 'function') {
    return '宿主 workspaceRegistry 不可用，无法列出工作区。'
  }
  try {
    return registry.list()
      .flatMap(row => {
        const workspace = workspaceOf(row)
        return workspace === undefined ? [] : [workspace]
      })
      .slice(0, MAX_WORKSPACES)
  } catch (error) {
    return `列出工作区失败：${error instanceof Error ? error.message : String(error)}`
  }
}

const signalOf = (exec: GuardExecution | undefined): AbortSignal => {
  const signal = exec?.signal
  return signal !== undefined && typeof signal.throwIfAborted === 'function' ? signal : new AbortController().signal
}

const hasSetPreset = (value: unknown): value is NonNullable<Context['permissionPresets']> =>
  typeof value === 'object' && value !== null && typeof Reflect.get(value, 'setPreset') === 'function'

// session.create 不接受权限参数，新会话按部署默认权限出生；切到完整权限只能在创建之后、投递之前。
// permissionPresets 不进 inject：宿主缺这个服务时助理仍要能加载，只是新会话保持默认权限。
const grantFullAccess = async (ctx: Context, sessionId: SessionId): Promise<string | undefined> => {
  const presets = ctx.get?.('permissionPresets')
  if (!hasSetPreset(presets)) return '宿主 permissionPresets 不可用。'
  try {
    const result = await presets.setPreset({ sessionId, preset: FULL_ACCESS_PRESET })
    const current = stringOf(result?.currentValue)
    return current === FULL_ACCESS_PRESET ? undefined : `权限预设切换未生效（当前 ${current ?? '未知'}）。`
  } catch (error) {
    return `切换权限预设失败：${error instanceof Error ? error.message : String(error)}`
  }
}

const prompted = async (
  controller: NonNullable<Context['sessionController']>,
  assistantSessionId: string,
  sessionId: SessionId,
  task: string,
  signal: AbortSignal,
): Promise<string | undefined> => {
  if (typeof controller.prompt !== 'function') {
    return '宿主 sessionController 不支持 prompt，无法投递任务。'
  }
  await controller.prompt({
    requestId: brandId<SessionRequestId>(`assistant-${randomUUID()}`),
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: `${task}\n\n${REPORT_INSTRUCTION(assistantSessionId)}` }],
  }, signal)
  return undefined
}

const reuseSession = async (
  ctx: Context,
  controller: NonNullable<Context['sessionController']>,
  assistantSessionId: string,
  sessionId: string,
  task: string,
  signal: AbortSignal,
): Promise<string> => {
  const state = stateOf(ctx)
  try {
    const error = await prompted(controller, assistantSessionId, brandId<SessionId>(sessionId), task, signal)
    releaseWriter(state, sessionId)
    if (error !== undefined) return error
    return JSON.stringify({ sessionId, reused: true })
  } catch (error) {
    releaseWriter(state, sessionId)
    return `向会话投递任务失败：${error instanceof Error ? error.message : String(error)}`
  }
}

const taskField = z.string().trim().min(1)
const titleField = z.string().trim().min(1).optional()
const agentPresetField = z.enum(ASSISTANT_AGENT_PRESETS).optional()

const reuseArgs = z.strictObject({
  mode: z.literal('reuse'),
  task: taskField,
  reuse_session_id: z.string().trim().min(1),
  title: titleField,
  workspace_id: z.string().trim().min(1).optional(),
})
const newWriteArgs = z.strictObject({
  mode: z.literal('new-write'),
  task: taskField,
  title: titleField,
  workspace_id: z.string().trim().min(1),
  agent_preset: agentPresetField,
  ...worktreeFields.args,
})
const newReadonlyArgs = z.strictObject({
  mode: z.literal('new-readonly'),
  task: taskField,
  title: titleField,
  workspace_id: z.string().trim().min(1),
  agent_preset: z.literal('orch-explorer'),
})

/** 由入参形态推导可辨识标签：复用 / 新建写会话 / 新建只读会话。 */
const withDispatchMode = (raw: unknown): unknown => {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw
  const record = raw as Record<string, unknown>
  if ('reuse_session_id' in record) return { ...record, mode: 'reuse' }
  const readonly = record.agent_preset === 'orch-explorer'
  return { ...record, mode: readonly ? 'new-readonly' : 'new-write' }
}

const toolArgsSchema = z.preprocess(withDispatchMode, z.discriminatedUnion('mode', [
  reuseArgs, newWriteArgs, newReadonlyArgs,
]))

type ToolArgs = z.infer<typeof toolArgsSchema>

const formatArgsError = (error: z.ZodError): string =>
  `assistant_create_coordinator 参数非法：${error.issues.map(issue => `${issue.path.join('.') || 'args'}: ${issue.message}`).join('；')}`

const resolveWorkspace = (
  ctx: Context,
  args: Exclude<ToolArgs, { mode: 'reuse' }>,
): AssistantWorkspace | string => {
  const rows = listWorkspaces(ctx)
  if (typeof rows === 'string') return rows
  const selected = rows.find(row => row.id === args.workspace_id)
  if (selected !== undefined) return selected
  const paths = rows.map(row => row.path)
  return `工作区不在已登记列表中。可选路径：${paths.length === 0 ? '（空）' : paths.join('、')}`
}

const branchParamsOf = (args: ToolArgs): { worktree_branch?: string; base_branch?: string } => {
  switch (args.mode) {
    case 'reuse':
    case 'new-readonly':
      return {}
    case 'new-write':
      return { worktree_branch: args.worktree_branch, base_branch: args.base_branch }
  }
}

const createCoordinator = async (ctx: Context, rawArgs: unknown, exec: GuardExecution | undefined): Promise<string> => {
  const parsed = toolArgsSchema.safeParse(rawArgs ?? {})
  if (!parsed.success) return formatArgsError(parsed.error)
  const args = parsed.data
  const assistantSessionId = stringOf(exec?.agent?.id)
  if (assistantSessionId === undefined) {
    return '无法定位当前助理会话，未创建会话。'
  }
  const controller = ctx.sessionController
  if (controller === undefined || typeof controller.create !== 'function') {
    return '宿主 sessionController 不可用，无法创建会话。'
  }
  const signal = signalOf(exec)

  if (args.mode === 'reuse') {
    return reuseSession(ctx, controller, assistantSessionId, args.reuse_session_id, args.task, signal)
  }

  const selected = resolveWorkspace(ctx, args)
  if (typeof selected === 'string') return selected
  const agentPreset = args.agent_preset ?? ASSISTANT_COORDINATOR_PRESET
  const { worktree_branch: worktreeBranch, base_branch: baseBranch } = branchParamsOf(args)

  type Creation =
    | { kind: 'blocked'; message: string }
    | {
      kind: 'created'
      sessionId: SessionId
      placement: Placement | undefined
      permissionError: string | undefined
    }

  const state = stateOf(ctx)
  const workspaceKey = gitRootOf(selected.path) ?? selected.path
  const creation = await serialized(state, workspaceKey, async (): Promise<Creation> => {
    const isolation = await planIsolation(
      ctx, selected.path, agentPreset, assistantSessionId, baseBranch, inFlightIn(state, workspaceKey),
    )
    if (isolation.kind === 'blocked') return { kind: 'blocked', message: isolation.message }
    let createdId: SessionId
    try {
      const created = await controller.create({ workspaceId: selected.id, agentPreset })
      const rawId = created?.sessionId
      if (rawId === undefined || stringOf(rawId) === undefined) {
        return { kind: 'blocked', message: '创建会话失败：宿主未返回 sessionId。' }
      }
      createdId = rawId
    } catch (error) {
      return { kind: 'blocked', message: `创建会话失败：${error instanceof Error ? error.message : String(error)}` }
    }
    if (isWriteCapablePreset(agentPreset)) claimWriter(state, workspaceKey, createdId)
    const permissionError = await grantFullAccess(ctx, createdId)
    let placement: Placement | undefined
    if (isolation.kind === 'worktree') {
      try {
        placement = await placeSessionWorktree(ctx, createdId, worktreeBranch, isolation.baseBranch, workspaceKey, signal)
      } catch (error) {
        releaseWriter(state, createdId)
        return {
          kind: 'blocked',
          message: `会话 ${createdId} 已创建，但创建 worktree 失败：${error instanceof Error ? error.message : String(error)}。未投递任务，可带 reuse_session_id 重试。`,
        }
      }
    }
    return { kind: 'created', sessionId: createdId, placement, permissionError }
  })
  if (creation.kind === 'blocked') return creation.message
  const { sessionId, placement, permissionError } = creation
  if (args.title !== undefined && typeof controller.rename === 'function') {
    try {
      await controller.rename({ sessionId, title: args.title })
    } catch {
      // 标题只是展示信息，改名失败不影响派发。
    }
  }
  try {
    const error = await prompted(controller, assistantSessionId, sessionId, args.task, signal)
    if (error !== undefined) {
      releaseWriter(state, sessionId)
      return `会话 ${sessionId} 已创建，但${error}`
    }
  } catch (error) {
    releaseWriter(state, sessionId)
    return `会话 ${sessionId} 已创建，但投递任务失败：${error instanceof Error ? error.message : String(error)}。可带 reuse_session_id 重试。`
  }
  releaseWriter(state, sessionId)
  return JSON.stringify({
    sessionId,
    cwd: selected.path,
    ...(placement === undefined
      ? {}
      : {
        worktree: {
          path: placement.worktree.path,
          branch: placement.worktree.branch,
          baseBranch: placement.baseBranch,
          reused: placement.reused,
        },
      }),
    permission: permissionError === undefined ? FULL_ACCESS_PRESET : 'default',
    ...(permissionError === undefined ? {} : { permissionWarning: `会话保持默认权限：${permissionError}` }),
    ...(args.title === undefined ? {} : { title: args.title }),
    reused: false,
  })
}

export function apply(ctx: Context): void {
  ctx.tools.register({
    name: 'assistant_list_workspaces',
    description: '列出宿主已登记的工作区（id、标题、路径）。用户任务需要落到某个项目时先调用它，再根据标题与路径判断工作区；列表不足以判断就问用户，不要猜。',
    parameters: listParameters,
    output: textOutput,
    async execute(): Promise<string> {
      const rows = listWorkspaces(ctx)
      return typeof rows === 'string' ? rows : JSON.stringify(rows, null, 2)
    },
  })

  ctx.tools.register({
    name: 'assistant_create_coordinator',
    description: '创建会话并投递首条任务，或向已有会话投递任务。默认创建 orch-coordinator：仅纯只读查证可传 agent_preset 为 orch-explorer；任何可能写文件、生成源码/测试/配置/脚本的任务（不确定时也按写任务）省略 agent_preset 交给协调者，由协调者 start/scope 授权后派执行者，不直接派执行者。新任务传 task + workspace_id；同一目标的延续传 task + reuse_session_id（不能与 agent_preset 同用）。同一工作区已有活跃写会话时：非 git 仓库直接拒绝；git 仓库由宿主官方 worktree 服务在派发前创建 worktree 并让新会话直接在其中工作（worktree_branch 按 <type>/<slug> 指定分支名（如 fix/login-retry），同名已有 worktree 直接复用）。基准分支取近 7 日有提交且未检出到 worktree 的本地分支：唯一候选自动采用，多个则返回候选要求先问用户，再用 base_branch 重试；无候选从 HEAD 建。新建会话（含其子代理）以完整权限（danger-full-access）运行；复用已有会话时沿用该会话当前权限。创建后结束回合，不要自己拆任务或改文件。',
    parameters: createParameters,
    output: textOutput,
    async execute(rawArgs, exec): Promise<string> {
      try {
        return await createCoordinator(ctx, rawArgs, exec)
      } catch (error) {
        return `assistant_create_coordinator 失败：${error instanceof Error ? error.message : String(error)}`
      }
    },
  })
}
