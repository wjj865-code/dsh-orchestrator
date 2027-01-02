// 助理预设的服务端工具：列出工作区、创建（或复用）会话并投递首条任务。
// 隔离只靠任务消息里的确定性指令：服务端不查 git、不预建 worktree、不维护在途写者或串行队列；并发准入只读官方运行态。
import { randomUUID } from 'node:crypto'
import { TextDecoder } from 'node:util'
import { z } from 'zod'
import { livePresetOf } from '../host/agents.ts'
import {
  brandId, workspaceDirectoryOf,
  type Context, type HostToolOutput, type HostWorkspace, type SessionId, type SessionRequestId,
} from '../host/context.ts'
import type { GuardExecution } from '../guard/guards.ts'
import { renderReportInstruction } from './communication.ts'
import { admitDispatch } from './dispatch-limit.ts'
import { recordDispatchBinding } from '../guard/dispatch-ledger.ts'
import { ensureQuestionForwarder } from './question-forward.ts'

export const name = 'dsh-orchestrator-assistant'
export const inject = ['tools', 'sessionController', 'workspaceRegistry']

const ASSISTANT_COORDINATOR_PRESET = 'orch-coordinator'
const ASSISTANT_EXECUTOR_PRESET = 'orch-executor'
const ASSISTANT_AGENT_PRESETS = ['orch-coordinator', 'orch-explorer', 'orch-executor'] as const
const FULL_ACCESS_PRESET = 'danger-full-access'
const MAX_WORKSPACES = 100

const WORKTREE_RULES = '并行写任务 name 必须唯一，同一 worktree 不得并发写，复用已有 worktree 先等前一任务结束；失败时换唯一 name 或停下报告，不清理半成品。'

interface IsolationChoice {
  name: string
  from?: string
}

const worktreeCall = (isolation: IsolationChoice): string =>
  isolation.from === undefined
    ? `enter_worktree({ name: "${isolation.name}" })`
    : `enter_worktree({ name: "${isolation.name}", from: "${isolation.from}" })`

const coordinatorEnterBlock = (isolation: IsolationChoice | undefined): string => {
  const tail = '进入后按协调者常驻四档表判级：直接做档不调用 orch_mode start/complete，直接派一个 orch-executor（任务单必写验收命令，执行者自建/claim 本人 in_progress 官方任务；写任务门禁、主分支/写后守卫与验证仍生效，只跳过 complete 证据门禁）；其余计划态任务先调用 orch_mode({ action: "start" })，再在官方 Team 创建/分配任务并确保执行者持有本人 in_progress 任务后才开始任何写工作（write_scopes 仅作 advisory，不按路径拦截）。不要再次 enter/create，常规子代理继承同一 worktree 无需再 enter/exit（直派 executor 仍可用自己的 worktree 工具切换）。'
  if (isolation !== undefined) {
    const reuse = isolation.from === undefined ? '省略 from 表示复用已有同名 worktree；' : ''
    return `【先进入 worktree（必须最先执行）】回复或调用任何其它工具之前，先调用 ${worktreeCall(isolation)} 进入独立 worktree（0.2.x 名为 create_worktree，参数相同）；${reuse}核对实际分支与 worktree 路径符合要求，不符就停下向主会话报告。${tail}`
  }
  return `【先进入 worktree（必须最先执行）】开工第一步先用 workspace_active_branches 查看该工作区近 7 日活跃分支并选定 base（任务正文或用户指定优先；多候选或不确定先问用户，不猜），再调用 enter_worktree({ name: "<type>/<slug>", from: "<base>" }) 进入独立 worktree（0.2.x 为 create_worktree；复用已有同名 worktree 时省略 from、只传 name）；核对实际分支与 worktree 路径符合要求，不符就停下向主会话报告。${tail}`
}

const EXECUTOR_FALLBACK_ISOLATION = `【隔离要求】动手修改任何文件前，先在你自己的会话用官方 worktree 工具进入独立 worktree（0.3.0+ enter_worktree；0.2.x create_worktree，参数 { name, from } 相同）。先用 workspace_active_branches 查看该工作区近 7 日活跃分支，base 以任务正文或用户确认为准，不猜：按选定 base 新建时调 enter_worktree({ name: "<type>/<slug>", from: "<base>" })（name 同时是分支名与检出目录）；复用已有同名 worktree 时省略 from、只传 name。进入后核实实际分支与 worktree 路径，与任务要求不符就停下报告。${WORKTREE_RULES}`

const executorIsolation = (isolation: IsolationChoice): string =>
  isolation.from === undefined
    ? `【隔离要求】复用已有同名 worktree：动手修改任何文件前，先在你自己的会话调用 ${worktreeCall(isolation)}（省略 from，只传 name；0.2.x 为 create_worktree，参数相同）。进入后先核实实际分支与 worktree 路径是否符合任务要求，与预期不符就停下报告。${WORKTREE_RULES}`
    : `【隔离要求】动手修改任何文件前，先在你自己的会话调用 ${worktreeCall(isolation)} 新建独立 worktree（0.2.x 为 create_worktree，参数相同）。进入后核实实际分支与 worktree 路径符合任务要求再改。${WORKTREE_RULES}`

const retrySuffix = (agentPreset: string, isolation: IsolationChoice | undefined): string => {
  if (agentPreset !== ASSISTANT_COORDINATOR_PRESET && agentPreset !== ASSISTANT_EXECUTOR_PRESET) return '。可带 reuse_session_id 重试。'
  const marker = encodeRetryEnvelope(agentPreset, isolation)
  return `。可带 reuse_session_id 重试补投（仍不能传 isolation 或 agent_preset）：请把下面整行标记逐字放在 task 第一行，换行后原样接上原任务正文，工具会按原创建角色还原与新建同源的隔离块与回报模板；本次不会自动重试，仍需你显式再次调用：\n${marker}`
}

const isolationInstruction = (agentPreset: string, isolation: IsolationChoice | undefined): string | undefined => {
  if (agentPreset === ASSISTANT_COORDINATOR_PRESET) return coordinatorEnterBlock(isolation)
  if (agentPreset === ASSISTANT_EXECUTOR_PRESET) return isolation === undefined ? EXECUTOR_FALLBACK_ISOLATION : executorIsolation(isolation)
  return undefined
}

const taskMessage = (task: string, isolationBlock: string | undefined, assistantSessionId: string, position: 'before' | 'after', preset: string | undefined): string => {
  const report = renderReportInstruction(assistantSessionId, { preset }), guidance = preset === 'orch-explorer' && '\n\n【探索者回传通道】session_send_message 是你当前可直接调用的原生工具。完成查证后直接调用它回传上方要求的回报，不要用 cua_run_code、run_code 或 globalThis.tools 探测、查找或代发，也不要仅以最终回答结束而漏掉回传。' || ''
  if (isolationBlock === undefined) return `${task}\n\n${report}${guidance}`
  return position === 'before' ? `${isolationBlock}\n\n${task}\n\n${report}${guidance}` : `${task}\n\n${isolationBlock}\n\n${report}${guidance}`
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
    task: { type: 'string', description: '交给目标会话的任务描述；下发用〈任务单〉模板：目标写可观测结果，范围写任务范围或交付物（只读写只读；write_scopes 仅 advisory），验收写通过标准与必跑命令/输出摘要（直接做档必写验收命令），边界写隔离要求、禁止事项、依赖与已知风险；可指定其他回报模板（id 或中文名），未指定时工具按目标 preset 动态追加。上下文按 Guard the Context Window 原则（principle-guard-the-context-window）：只给 file:line 或相对路径指针与命令，不粘贴大段源码、日志或历史台账；要求对方先定位再切片读取、只回结论摘要与关键输出。正文尽量≤200字，超长细节由有写权限的角色落当前 W 下 .dsh-orch/reports/ 并引用相对路径' },
    workspace_id: { type: 'string', description: '从 assistant_list_workspaces 结果里选中的工作区 id；新建会话必填。先列工作区按标题/路径判断，判断不了就用 ask_user_question 问用户，不猜' },
    title: { type: 'string', description: '会话标题（可选）' },
    reuse_session_id: { type: 'string', description: '已有会话 id；延续同一目标时传入，不再新建。与 agent_preset、isolation 互斥；普通复用沿用当前权限、不注入隔离块，尾部按目标 live 当前有效 preset 动态追加回报模板（查不到或未知回退〈通用回报〉），任务显式指定以任务为准。新建 coordinator/executor 首投失败后，可把失败文案给出的整行补投标记逐字放在 task 第一行、换行接原任务正文并传同一 reuse_session_id 显式补投：工具按原创建角色还原同源隔离块与回报模板（仍不能传 isolation/agent_preset；标记畸形或缺正文报参数错误）；普通复用不要带此标记' },
    agent_preset: {
      type: 'string',
      description: '目标会话 preset（可选）：默认 orch-coordinator。按协调者常驻四档表只做派发投影：纯只读查证传 orch-explorer；直接做档传 orch-executor 并优先传 isolation（执行者自行进入 worktree、自建/claim 本人 in_progress 官方任务后施工自测，不调用 orch_mode start/complete；未传 isolation 时按 workspace_active_branches 兜底；写任务门禁、主分支/写后守卫与验证仍生效）；其余写任务（先确认/先计划）省略本参数交协调者。与 reuse_session_id 互斥；仅 orch-coordinator 或 orch-executor 可配 isolation，其他 preset 或复用传 isolation 报参数错误',
    },
    isolation: {
      type: 'object',
      description: '仅新建 orch-coordinator（显式或默认）或 orch-executor 可用（transport-only：服务端不查 git、不预建 worktree、不自动重试）。带 from 新建，省略 from 复用已有同名 worktree（复用前先等前一任务结束）。派写会话前用 workspace_active_branches 看该工作区近 7 日活跃分支，唯一候选可直接采用，多候选或不确定用 ask_user_question 让用户选，用户指定优先。工具把 enter_worktree 前置块放到新建协调者任务消息最前（其余按四档表，计划态再 orch_mode start），新建执行者则把隔离要求放到正文后、汇报前。每个独立顶层写任务用唯一 name/worktree，并行写任务 name 必须唯一且同一 worktree 不得并发；官方工具报错就换唯一 name 或停下报告，不自动清理半成品。探索者、planner、verifier 或复用传 isolation 报参数错误',
      properties: {
        name: { type: 'string', description: 'worktree 名称，同时是分支名与检出目录，格式 <type>/<slug>：type 取 feat/fix/docs/refactor/chore/test/perf/build/ci/style/revert，slug 用小写 ASCII 连字符（如 fix/login-retry）；并行写任务 name 必须唯一' },
        from: { type: 'string', description: '新建 worktree 的基准本地分支（选定 base，用户指定优先）；省略表示复用已有同名 worktree（只传 name）' },
      },
      required: ['name'],
      additionalProperties: false,
    },
  },
  required: ['task'],
  additionalProperties: false,
}

const answerParameters: Record<string, unknown> = {
  type: 'object',
  properties: {
    question_id: { type: 'string', description: '主会话收到的子会话提问通知里的 question_id（原调用挂起的那个问题）' },
    answers: {
      type: 'array',
      description: '用户对原题的真实回答：每个原问题 id 恰好一项，selected 是用户选中的选项 label（可多选），custom 是用户的自定义输入；用户跳过某题时 selected 为 [] 且不带 custom，不要替用户编造答案',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: '原问题 id' },
          selected: { type: 'array', items: { type: 'string' }, description: '用户选中的选项 label 列表' },
          custom: { type: 'string', description: '用户的自定义回答（可选）' },
        },
        required: ['id', 'selected'],
        additionalProperties: false,
      },
    },
  },
  required: ['question_id', 'answers'],
  additionalProperties: false,
}

const stringOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

const workspaceOf = (registry: Context['workspaceRegistry'], row: HostWorkspace): AssistantWorkspace | undefined => {
  const id = stringOf(row.id)
  const path = workspaceDirectoryOf(registry, row)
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
        const workspace = workspaceOf(registry, row)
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

type ReuseOutcome = { readonly ok: true; readonly text: string } | { readonly ok: false; readonly text: string }

const reuseSession = async (
  controller: NonNullable<Context['sessionController']>,
  sessionId: string,
  content: string,
  signal: AbortSignal,
): Promise<ReuseOutcome> => {
  try {
    const error = await prompted(controller, brandId<SessionId>(sessionId), content, signal)
    if (error !== undefined) return { ok: false, text: error }
    return { ok: true, text: JSON.stringify({ sessionId, reused: true }) }
  } catch (error) {
    return { ok: false, text: `向会话投递任务失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

const recordDispatchSafely = async (ctx: Context, sourceSessionId: string, targetSessionId: string): Promise<void> => {
  try {
    await recordDispatchBinding(ctx, { sourceSessionId, targetSessionId })
  } catch (error) {
    try {
      ctx.logger?.warn?.(`orchestrator: 派发关联账本追加失败（不影响派发结果）：${error instanceof Error ? error.message : String(error)}`)
    } catch { /* 日志不可用不影响派发 */ }
  }
}

const taskField = z.string().trim().min(1)
const titleField = z.string().trim().min(1).optional()
const agentPresetField = z.enum(ASSISTANT_AGENT_PRESETS).optional()
const isolationSchema = z.strictObject({
  name: z.string().trim().min(1),
  from: z.string().trim().min(1).optional(),
})
const isolationField = isolationSchema.optional()

type WritePreset = typeof ASSISTANT_COORDINATOR_PRESET | typeof ASSISTANT_EXECUTOR_PRESET
const RETRY_ENVELOPE_PREFIX = '[dsh-orch-retry:v1:'
const RETRY_ENVELOPE_LINE = /^\[dsh-orch-retry:v1:([A-Za-z0-9_-]+)\](?:\r\n|\n)/
const RETRY_ENVELOPE_INVALID = 'assistant_create_coordinator 参数非法：task 首行的 dsh-orch-retry 补投标记无效。请原样复制上次投递失败文案给出的整行标记放在 task 第一行，换行后原样接上原任务正文；普通复用不要带此标记。'
const retryEnvelopePayload = z.strictObject({
  v: z.literal(1),
  preset: z.enum([ASSISTANT_COORDINATOR_PRESET, ASSISTANT_EXECUTOR_PRESET]),
  isolation: isolationSchema.optional(),
})

// 补投信封只回放本次创建已解析的写角色与 worktree 意图；它不存服务端状态，也不构成鉴权或一次性凭据。
const encodeRetryEnvelope = (preset: WritePreset, isolation: IsolationChoice | undefined): string => {
  const encodedIsolation = isolation === undefined
    ? undefined
    : isolation.from === undefined ? { name: isolation.name } : { name: isolation.name, from: isolation.from }
  const payload = { v: 1, preset, ...(encodedIsolation === undefined ? {} : { isolation: encodedIsolation }) }
  return `${RETRY_ENVELOPE_PREFIX}${Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')}]`
}

type DecodedRetryEnvelope =
  | { readonly ok: true; readonly preset: WritePreset; readonly isolation: IsolationChoice | undefined; readonly task: string }
  | { readonly ok: false; readonly message: string }

const decodeRetryEnvelope = (task: string): DecodedRetryEnvelope | undefined => {
  if (!task.startsWith(RETRY_ENVELOPE_PREFIX)) return undefined
  const match = RETRY_ENVELOPE_LINE.exec(task)
  if (match === null) return { ok: false, message: RETRY_ENVELOPE_INVALID }
  const remaining = task.slice(match[0].length)
  if (remaining.trim() === '') return { ok: false, message: RETRY_ENVELOPE_INVALID }
  try {
    const bytes = Buffer.from(match[1] ?? '', 'base64url')
    if (bytes.toString('base64url') !== match[1]) return { ok: false, message: RETRY_ENVELOPE_INVALID }
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    const parsed = retryEnvelopePayload.safeParse(raw)
    if (!parsed.success) return { ok: false, message: RETRY_ENVELOPE_INVALID }
    return { ok: true, preset: parsed.data.preset, isolation: parsed.data.isolation, task: remaining }
  } catch {
    return { ok: false, message: RETRY_ENVELOPE_INVALID }
  }
}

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
      return 'assistant_create_coordinator 参数非法：isolation 仅可用于新建 orch-coordinator 或 orch-executor 会话，复用已有会话不能传 isolation（续派请在 task 里写清隔离要求）。'
    }
    const retryIntent = decodeRetryEnvelope(args.task)
    if (retryIntent !== undefined && !retryIntent.ok) return retryIntent.message
    const admission = admitDispatch(ctx, assistantSessionId, args.reuse_session_id)
    if (!admission.ok) return admission.message
    const track = ensureQuestionForwarder(ctx).trackDispatch(assistantSessionId, args.reuse_session_id)
    let outcome: ReuseOutcome
    try {
      const content = retryIntent === undefined
        ? taskMessage(args.task, undefined, assistantSessionId, 'after', livePresetOf(ctx, args.reuse_session_id))
        : taskMessage(
          retryIntent.task,
          isolationInstruction(retryIntent.preset, retryIntent.isolation),
          assistantSessionId,
          retryIntent.preset === ASSISTANT_COORDINATOR_PRESET ? 'before' : 'after',
          retryIntent.preset,
        )
      outcome = await reuseSession(controller, args.reuse_session_id, content, signal)
    } catch (error) {
      track.rollback()
      throw error
    } finally {
      admission.release()
    }
    if (!outcome.ok) {
      track.rollback()
      return retryIntent === undefined ? outcome.text : `${outcome.text}${retrySuffix(retryIntent.preset, retryIntent.isolation)}`
    }
    track.commit()
    await recordDispatchSafely(ctx, assistantSessionId, args.reuse_session_id)
    return outcome.text
  }

  const selected = resolveWorkspace(ctx, args)
  if (typeof selected === 'string') return selected
  const agentPreset = args.agent_preset ?? ASSISTANT_COORDINATOR_PRESET
  const isolation = args.mode === 'new-write' ? args.isolation : undefined
  if (args.isolation !== undefined && agentPreset !== ASSISTANT_COORDINATOR_PRESET && agentPreset !== ASSISTANT_EXECUTOR_PRESET) {
    return `assistant_create_coordinator 参数非法：isolation 仅可用于新建 orch-coordinator 或 orch-executor 会话（当前 agent_preset 为 ${agentPreset}）；探索者不需要隔离。`
  }

  const admission = admitDispatch(ctx, assistantSessionId)
  if (!admission.ok) return admission.message
  let sessionId: SessionId
  let result: string
  let track: { commit(): void; rollback(): void } | undefined
  let committed = false
  try {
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
    track = ensureQuestionForwarder(ctx).trackDispatch(assistantSessionId, sessionId)
    const permissionError = await grantFullAccess(ctx, sessionId)
    if (args.title !== undefined && typeof controller.rename === 'function') {
      try {
        await controller.rename({ sessionId, title: args.title })
      } catch {
        // 标题只是展示信息，改名失败不影响派发。
      }
    }
    const content = taskMessage(args.task, isolationInstruction(agentPreset, isolation), assistantSessionId, agentPreset === ASSISTANT_COORDINATOR_PRESET ? 'before' : 'after', agentPreset)
    const retry = retrySuffix(agentPreset, isolation)
    try {
      const error = await prompted(controller, sessionId, content, signal)
      if (error !== undefined) return `会话 ${sessionId} 已创建，但${error}${retry}`
    } catch (error) {
      return `会话 ${sessionId} 已创建，但投递任务失败：${error instanceof Error ? error.message : String(error)}${retry}`
    }
    result = JSON.stringify({
      sessionId,
      cwd: selected.path,
      permission: permissionError === undefined ? FULL_ACCESS_PRESET : 'default',
      ...(permissionError === undefined ? {} : { permissionWarning: `会话保持默认权限：${permissionError}` }),
      ...(args.title === undefined ? {} : { title: args.title }),
      reused: false,
    })
    track.commit()
    committed = true
  } finally {
    if (!committed) track?.rollback()
    admission.release()
  }
  await recordDispatchSafely(ctx, assistantSessionId, sessionId)
  return result
}

export function apply(ctx: Context): void {
  const forwarder = ensureQuestionForwarder(ctx)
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
    description: '创建会话并投递首条任务，或向已有会话投递任务。先按协调者常驻四档表判级并只做派发投影（纯只读查证传 orch-explorer；直接做档传 orch-executor 并优先传 isolation；其余交协调者；直答不派会话）。派会话前用 assistant_list_workspaces 按标题/路径判断工作区，判断不了用 ask_user_question 问，不猜。新任务传 task+workspace_id；延续传 task+reuse_session_id（与 agent_preset/isolation 互斥）。隔离仅用于新建 coordinator/executor，name/from 语义见 parameters。派发只给〈任务单〉目标/范围/验收/边界与 file:line 或相对路径指针，不粘贴大段原文（Guard the Context Window 原则）；要求对方切片读取、只回结论摘要与关键输出。隔离块、汇报模板与失败补投标记由工具按上述参数动态拼装；成功返回 {sessionId, reused}，新建另带 cwd、permission 与可选 title。',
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

  ctx.tools.register({
    name: 'assistant_answer_question',
    description: '把用户对子会话提问的真实回答回传并结算原 ask_user_question 调用。仅当你已用 ask_user_question 向用户确认了通知里的原题后才能调用；answers 必须覆盖每个原问题且每问恰一项，selected/custom 原样保留用户真实选择（selected:[] 且无 custom 表示用户跳过）。未知/过期/非本会话的问题不会结算；参数畸形不会部分结算，可修正后重试。',
    parameters: answerParameters,
    output: textOutput,
    async execute(rawArgs, exec): Promise<string> {
      const assistantSessionId = stringOf(exec?.agent?.id)
      if (assistantSessionId === undefined) return '无法定位当前助理会话，未提交任何回答。'
      return forwarder.settleAnswer(assistantSessionId, rawArgs)
    },
  })
}
