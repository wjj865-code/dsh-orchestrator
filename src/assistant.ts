// 助理预设的服务端工具：列出工作区、创建（或复用）会话并投递首条任务。
// 隔离只靠任务消息里的确定性指令：服务端不查 git、不预建 worktree、不维护在途写者或串行队列。
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  brandId,
  type Context, type HostToolOutput, type HostWorkspace, type SessionId, type SessionRequestId,
} from './context.ts'
import type { GuardExecution } from './guards.ts'

export const name = 'dsh-orchestrator-assistant'
export const inject = ['tools', 'sessionController', 'workspaceRegistry']

const ASSISTANT_COORDINATOR_PRESET = 'orch-coordinator'
const ASSISTANT_AGENT_PRESETS = ['orch-coordinator', 'orch-explorer', 'orch-executor'] as const
const FULL_ACCESS_PRESET = 'danger-full-access'
const MAX_WORKSPACES = 100

const REPORT_INSTRUCTION = (assistantSessionId: string): string =>
  `【汇报要求】完成后必须调用 session_send_message({ session_id: "${assistantSessionId}", message: "结论、改动、验证结果、风险" }) 向主会话汇报。`

const WORKTREE_RULES = '并行写任务 name 必须唯一，同一 worktree 不得并发写，复用已有 worktree 先等前一任务结束；失败时换唯一 name 或停下报告，不清理半成品。'

interface IsolationChoice {
  name: string
  from?: string
}

const worktreeCall = (isolation: IsolationChoice): string =>
  isolation.from === undefined
    ? `enter_worktree({ name: "${isolation.name}" })`
    : `enter_worktree({ name: "${isolation.name}", from: "${isolation.from}" })`

const EXECUTOR_FALLBACK_ISOLATION = `【隔离要求】动手修改任何文件前，先在你自己的会话用官方 worktree 工具进入独立 worktree（0.3.0+ enter_worktree；0.2.x create_worktree，参数 { name, from } 相同）。先用 workspace_active_branches 查看该工作区近 7 日活跃分支，base 以任务正文或用户确认为准，不猜：按选定 base 新建时调 enter_worktree({ name: "<type>/<slug>", from: "<base>" })（name 同时是分支名与检出目录）；复用已有同名 worktree 时省略 from、只传 name。进入后核实实际分支与 worktree 路径，与任务要求不符就停下报告。${WORKTREE_RULES}`

const COORDINATOR_ISOLATION = '【隔离要求】协调者自己不调用 worktree 工具、不进入 worktree。给每个写任务（orch-executor）派发时，在任务消息里写清隔离指令：先用 workspace_active_branches 选 base（唯一候选可直接用，多个候选或不确定先问用户，用户指定优先，不猜）；新建用 enter_worktree({ name: "<type>/<slug>", from: "<选定 base>" })，复用已有同名 worktree 省略 from、只传 name。并行写任务的 name 必须唯一，同一 worktree 不得并发写，复用先等前一任务结束再续派；执行者回报时核对实际分支与 worktree 路径。'

const executorIsolation = (isolation: IsolationChoice): string =>
  isolation.from === undefined
    ? `【隔离要求】复用已有同名 worktree：动手修改任何文件前，先在你自己的会话调用 ${worktreeCall(isolation)}（省略 from，只传 name；0.2.x 为 create_worktree，参数相同）。进入后先核实实际分支与 worktree 路径是否符合任务要求，与预期不符就停下报告。${WORKTREE_RULES}`
    : `【隔离要求】动手修改任何文件前，先在你自己的会话调用 ${worktreeCall(isolation)} 新建独立 worktree（0.2.x 为 create_worktree，参数相同）。进入后核实实际分支与 worktree 路径符合任务要求再改。${WORKTREE_RULES}`

const retrySuffix = (agentPreset: string, isolation: IsolationChoice | undefined): string => {
  if (isolation !== undefined) {
    return `。可带 reuse_session_id 重试；reuse 不能传 isolation，重试时请把同样的隔离指令写进 task 正文：${worktreeCall(isolation)}（保持 worktree name/base 不变）。`
  }
  if (agentPreset === 'orch-executor') {
    return '。可带 reuse_session_id 重试；reuse 不会追加隔离块，重试时请在 task 正文写明 worktree 隔离要求（先查 workspace_active_branches 选 base、不猜，先调用 enter_worktree/create_worktree 进入独立 worktree 再改）。'
  }
  return '。可带 reuse_session_id 重试。'
}

const isolationInstruction = (agentPreset: string, isolation: IsolationChoice | undefined): string | undefined => {
  if (isolation !== undefined) return executorIsolation(isolation)
  if (agentPreset === 'orch-executor') return EXECUTOR_FALLBACK_ISOLATION
  if (agentPreset === ASSISTANT_COORDINATOR_PRESET) return COORDINATOR_ISOLATION
  return undefined
}

const taskMessage = (task: string, isolationBlock: string | undefined, assistantSessionId: string): string => {
  const report = REPORT_INSTRUCTION(assistantSessionId)
  return isolationBlock === undefined ? `${task}\n\n${report}` : `${task}\n\n${isolationBlock}\n\n${report}`
}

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
    isolation: {
      type: 'object',
      description: '仅新建 orch-executor 可用：你已选定的 worktree 名称与基准分支（transport-only，服务端不查 git、不校验分支）；先调 workspace_active_branches 选 base，多候选或不确定先问用户，不猜。带 from 表示新建，省略 from 表示复用已有同名 worktree。并行写任务 name 必须唯一，同一 worktree 不得并发写，复用已有 worktree 先等前一任务结束；官方工具报错时换唯一 name 或处理。不能用于协调者、探索者或复用会话',
      properties: {
        name: { type: 'string', description: 'worktree 名称，同时是分支名与检出目录，格式 <type>/<slug>（如 fix/login-retry）' },
        from: { type: 'string', description: '新建 worktree 的基准本地分支；省略表示复用已有同名 worktree（只传 name）' },
      },
      required: ['name'],
      additionalProperties: false,
    },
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
  sessionId: SessionId,
  content: string,
  signal: AbortSignal,
): Promise<string | undefined> => {
  if (typeof controller.prompt !== 'function') {
    return '宿主 sessionController 不支持 prompt，无法投递任务。'
  }
  await controller.prompt({
    requestId: brandId<SessionRequestId>(`assistant-${randomUUID()}`),
    sessionId,
    mode: 'queue',
    content: [{ type: 'text', text: content }],
  }, signal)
  return undefined
}

const reuseSession = async (
  controller: NonNullable<Context['sessionController']>,
  assistantSessionId: string,
  sessionId: string,
  task: string,
  signal: AbortSignal,
): Promise<string> => {
  try {
    const error = await prompted(controller, brandId<SessionId>(sessionId), taskMessage(task, undefined, assistantSessionId), signal)
    if (error !== undefined) return error
    return JSON.stringify({ sessionId, reused: true })
  } catch (error) {
    return `向会话投递任务失败：${error instanceof Error ? error.message : String(error)}`
  }
}

const taskField = z.string().trim().min(1)
const titleField = z.string().trim().min(1).optional()
const agentPresetField = z.enum(ASSISTANT_AGENT_PRESETS).optional()
const isolationField = z.strictObject({
  name: z.string().trim().min(1),
  from: z.string().trim().min(1).optional(),
}).optional()

const reuseArgs = z.strictObject({
  mode: z.literal('reuse'),
  task: taskField,
  reuse_session_id: z.string().trim().min(1),
  title: titleField,
  workspace_id: z.string().trim().min(1).optional(),
  isolation: isolationField,
})
const newWriteArgs = z.strictObject({
  mode: z.literal('new-write'),
  task: taskField,
  title: titleField,
  workspace_id: z.string().trim().min(1),
  agent_preset: agentPresetField,
  isolation: isolationField,
})
const newReadonlyArgs = z.strictObject({
  mode: z.literal('new-readonly'),
  task: taskField,
  title: titleField,
  workspace_id: z.string().trim().min(1),
  agent_preset: z.literal('orch-explorer'),
  isolation: isolationField,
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
    if (args.isolation !== undefined) {
      return 'assistant_create_coordinator 参数非法：isolation 仅可用于新建 orch-executor 会话，复用已有会话不能传 isolation（续派请在 task 里写清隔离要求）。'
    }
    return reuseSession(controller, assistantSessionId, args.reuse_session_id, args.task, signal)
  }

  const selected = resolveWorkspace(ctx, args)
  if (typeof selected === 'string') return selected
  const agentPreset = args.agent_preset ?? ASSISTANT_COORDINATOR_PRESET
  if (args.isolation !== undefined && agentPreset !== 'orch-executor') {
    return `assistant_create_coordinator 参数非法：isolation 仅可用于新建 orch-executor 会话（当前 agent_preset 为 ${agentPreset}）；给协调者的任务请在 task 里写明隔离要求，探索者不需要隔离。`
  }

  let sessionId: SessionId
  try {
    const created = await controller.create({ workspaceId: selected.id, agentPreset })
    const rawId = created?.sessionId
    if (rawId === undefined || stringOf(rawId) === undefined) {
      return '创建会话失败：宿主未返回 sessionId。'
    }
    sessionId = rawId
  } catch (error) {
    return `创建会话失败：${error instanceof Error ? error.message : String(error)}`
  }
  const permissionError = await grantFullAccess(ctx, sessionId)
  if (args.title !== undefined && typeof controller.rename === 'function') {
    try {
      await controller.rename({ sessionId, title: args.title })
    } catch {
      // 标题只是展示信息，改名失败不影响派发。
    }
  }
  const content = taskMessage(args.task, isolationInstruction(agentPreset, args.isolation), assistantSessionId)
  const retry = retrySuffix(agentPreset, args.isolation)
  try {
    const error = await prompted(controller, sessionId, content, signal)
    if (error !== undefined) return `会话 ${sessionId} 已创建，但${error}${retry}`
  } catch (error) {
    return `会话 ${sessionId} 已创建，但投递任务失败：${error instanceof Error ? error.message : String(error)}${retry}`
  }
  return JSON.stringify({
    sessionId,
    cwd: selected.path,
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
    description: '创建会话并投递首条任务，或向已有会话投递任务。默认创建 orch-coordinator：仅纯只读查证可传 agent_preset 为 orch-explorer；任何可能写文件、生成源码/测试/配置/脚本的任务（不确定时也按写任务）省略 agent_preset 交给协调者，由协调者 start/scope 授权后派执行者，不直接派 orch-executor。新任务传 task + workspace_id；同一目标的延续传 task + reuse_session_id（不能与 agent_preset 同用）。隔离由模型选定、任务消息传达：给新建 orch-executor 传 isolation 对象（name 为 <type>/<slug>，from 为选定的 base 分支；有 from 时任务消息要求执行者调用 enter_worktree({ name, from }) 新建，省略 from 时只传 name 复用已有同名 worktree）；未传 isolation 时执行者收到兜底隔离要求（先查 workspace_active_branches，base 以任务正文或用户确认为准，不猜）。新建 coordinator 的任务消息会附带协调者隔离要求；isolation 不能用于 coordinator、explorer 或复用。隔离指令同时提醒：并行写任务 name 必须唯一，同一 worktree 不得并发写，复用先等前一任务结束，失败换唯一 name 或回报。服务端不查 git、不预建 worktree、不校验分支存在性。新建会话（含其子代理）以完整权限（danger-full-access）运行；复用已有会话时沿用该会话当前权限。创建后结束回合，不要自己拆任务或改文件。',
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
