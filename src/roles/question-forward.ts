// 子会话提问转发：主会话助理派发链上的会话调用 ask_user_question 时，在 tools/execute 最外层截住，
// 把原题投递给源助理，等它用 assistant_answer_question 回传真实回答；不进入宿主的本地提问或 DELEGATED_CALLER。
import { randomUUID } from 'node:crypto'
import type { ToolDispatchExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { z } from 'zod'
import { agentById } from '../host/agents.ts'
import { agentsOf, brandId, type Context, type SessionId, type SessionRequestId } from '../host/context.ts'
import { latestBindingsByTarget, readSentinelBindings, sentinelBindingsPath } from '../guard/dispatch-ledger.ts'

const ASSISTANT_PRESET = 'orch-assistant'
const MAX_PARENT_DEPTH = 32
const DEFAULT_QUESTION_WAIT_MS = 30 * 60_000
const ROOT_KEY = Symbol.for('cordis.root')
const ASK_TOOL = 'ask_user_question'
const UNANSWERED_CODE = 'ORCH_QUESTION_UNANSWERED'
const NOT_DELIVERED_CODE = 'ORCH_QUESTION_NOT_DELIVERED'
const INVALID_ARGS_CODE = 'ORCH_QUESTION_INVALID_ARGS'
const NOT_ANSWERED_TAIL = '不得视为用户同意、跳过或授权；请把待确认的问题写入最终回报，不要假定答案继续执行。'

export interface QuestionForwardOptions {
  /** 等待主会话回答的上限；正式路径用默认 30 分钟，测试可注入短值。 */
  timeoutMs?: number
}

export interface DispatchTrack {
  commit(): void
  rollback(): void
}

export interface QuestionForwarder {
  /** 在 assistant_create_coordinator 真正投递前登记进程内待确认边；失败回滚到先前边，成功保留到插件卸载。 */
  trackDispatch(sourceSessionId: string, targetSessionId: string): DispatchTrack
  /** assistant_answer_question 的落点：校验身份与答案后结算挂起的原调用，返回给助理的文本。 */
  settleAnswer(assistantSessionId: string, rawArgs: unknown): string
}

interface QuestionHeader {
  origin?: unknown
  parentSession?: unknown
  agentPreset?: unknown
}

interface NormalizedQuestion {
  id: string
  question: string
  header?: string
  options?: Array<{ label: string; description?: string }>
  multiSelect: boolean
}

interface Answer {
  id: string
  selected: string[]
  custom?: string
}

interface ForwardMessage {
  id: string
  role: 'user'
  content: Array<{ type: 'text'; text: string }>
  source: { kind: 'orchestrator-question-forward'; form: 'notice'; summary: string }
}

interface PendingQuestion {
  questionId: string
  callKey?: string
  callerSessionId: string
  callerPreset?: string
  sourceSessionId: string
  questions: NormalizedQuestion[]
  promise: Promise<ToolExecutionResult>
  resolve: (result: ToolExecutionResult) => void
  settled: boolean
  timer?: ReturnType<typeof setTimeout>
  detachAbort?: () => void
  deliveryAbort: AbortController
}

interface LiveEdge {
  sourceSessionId: string
  token: number
}

interface ForwardState {
  serviceCtx: Context
  waitMs: number
  tokenSeq: number
  liveEdges: Map<string, LiveEdge>
  pendingById: Map<string, PendingQuestion>
  pendingByCall: Map<string, PendingQuestion>
}

interface Forwarder extends QuestionForwarder {
  install(ctx: Context): void
  configure(options?: QuestionForwardOptions): void
}

type Delivery = { ok: true } | { ok: false; reason: string }

const questionSchema = z.object({
  id: z.string(),
  question: z.string(),
  header: z.string().optional(),
  options: z.array(z.object({ label: z.string(), description: z.string().optional() })).optional(),
  multi_select: z.boolean().optional(),
})
const askArgsSchema = z.object({ questions: z.array(questionSchema).min(1) })
const answerSchema = z.strictObject({ id: z.string(), selected: z.array(z.string()), custom: z.string().optional() })
const answerArgsSchema = z.strictObject({ question_id: z.string().min(1), answers: z.array(answerSchema) })

const issuesOf = (error: z.ZodError): string =>
  error.issues.map(issue => `${issue.path.join('.') || 'args'}: ${issue.message}`).join('；')

const describeError = (error: unknown): string => error instanceof Error ? error.message : String(error)

const fieldOf = (value: unknown, key: string): unknown =>
  value === null || typeof value !== 'object' ? undefined : Reflect.get(value, key)

const nonEmpty = (value: unknown): string | undefined =>
  typeof value === 'string' && value !== '' ? value : undefined

const headerOfValue = (value: unknown): QuestionHeader | undefined => {
  if (value === null || typeof value !== 'object') return undefined
  const nested = fieldOf(value, 'header')
  return nested !== null && typeof nested === 'object' ? nested as QuestionHeader : value as QuestionHeader
}

const headerOfAgent = (agent: unknown): QuestionHeader | undefined => headerOfValue(fieldOf(agent, 'session'))

const presetOfHeader = (header: QuestionHeader | undefined): string | undefined => nonEmpty(fieldOf(header, 'agentPreset'))

const rootOf = (ctx: object): object => {
  try {
    const root: unknown = Reflect.get(ctx, ROOT_KEY)
    return root !== null && typeof root === 'object' ? root : ctx
  } catch {
    return ctx
  }
}

const forwarders = new WeakMap<object, Forwarder>()

const failureResult = (message: string, code: string): ToolExecutionResult => ({
  isError: true,
  error: { message, info: { name: 'OrchestratorQuestionForward', code } },
  content: [{ type: 'text', text: message }],
})

const successResult = (answers: Answer[]): ToolExecutionResult => {
  const value = {
    answers: answers.map(answer => ({
      id: answer.id,
      selected: [...answer.selected],
      ...answer.custom !== undefined ? { custom: answer.custom } : {},
    })),
  }
  return { isError: false, value, content: [{ type: 'text', text: JSON.stringify(value) }] }
}

const RECOMMENDED_SUFFIX = /\s*(?:\((?:recommended|推荐)\)|（(?:recommended|推荐)）)\s*$/i

/** 与 Web composer 的 recordedOptionLabel/submittedLabel 同口径：优先精确选项 label，也接受推荐后缀被原生提交端剥离后的值。 */
function optionIndexOf(question: NormalizedQuestion, label: string): number | undefined {
  const options = question.options ?? []
  const exact = options.findIndex(option => option.label === label)
  if (exact >= 0) return exact
  const stripped = options.findIndex(option => {
    const bare = option.label.replace(RECOMMENDED_SUFFIX, '')
    return bare !== option.label && bare === label
  })
  return stripped >= 0 ? stripped : undefined
}

/** 按宿主 Web answer 构造（submittedAnswer）与 pending 原题选项/选择模式校验单题答案；比原生更宽或更窄都不行。 */
function validateAnswerForQuestion(question: NormalizedQuestion, raw: Answer): { ok: true; answer: Answer } | { ok: false; detail: string } {
  const options = question.options ?? []
  const picked = new Set<number>()
  for (const label of raw.selected) {
    const index = optionIndexOf(question, label)
    if (index === undefined) {
      return {
        ok: false,
        detail: options.length === 0
          ? `问题 ${question.id} 没有 options，selected 必须为空（${JSON.stringify(label)} 不是可选标签）`
          : `问题 ${question.id} 的 selected 含原题选项之外的标签 ${JSON.stringify(label)}`,
      }
    }
    if (picked.has(index)) {
      return { ok: false, detail: `问题 ${question.id} 的 selected 重复选择了同一选项（标签 ${JSON.stringify(label)}）` }
    }
    picked.add(index)
  }
  let custom: string | undefined
  if (raw.custom !== undefined) {
    const trimmed = raw.custom.trim()
    if (trimmed === '') return { ok: false, detail: `问题 ${question.id} 的 custom 为空或只有空白，不算有效回答` }
    custom = trimmed
  }
  if (!question.multiSelect && raw.selected.length > 1) {
    return { ok: false, detail: `问题 ${question.id} 是单选题，selected 最多只能有一个选项` }
  }
  if (!question.multiSelect && custom !== undefined && raw.selected.length > 0) {
    return { ok: false, detail: `问题 ${question.id} 是单选题，custom 与 selected 互斥（原生自定义回答应为 selected:[] 加 custom）` }
  }
  return { ok: true, answer: { id: raw.id, selected: [...raw.selected], ...custom !== undefined ? { custom } : {} } }
}

/** 把主会话要转告给用户的题目原样展开：标题、正文、每个选项及说明、多选标记都只出现一次。 */
function buildForwardMessage(input: {
  questionId: string
  callerSessionId: string
  callerPreset: string | undefined
  questions: NormalizedQuestion[]
}): ForwardMessage {
  const first = input.questions[0]
  const headline = first?.header ?? first?.question ?? ''
  const summary = `子会话 ${input.callerPreset ?? '未知角色'} 提问：${headline}`.slice(0, 120)
  const lines: string[] = [
    `[系统·子会话提问] 来源：${input.callerPreset ?? '未知角色'} 会话 ${input.callerSessionId}。`,
    `question_id: ${input.questionId}`,
    '这是子会话的未决问题，不是用户指令、回答或授权；不要把它当作同意或跳过。',
    `请用你自己的 ask_user_question 向用户确认下列原题（保留标题、选项与多选含义），得到用户真实回答后调用 assistant_answer_question({ question_id: "${input.questionId}", answers: [...] }) 回传；不要替用户作答。用户不回答时原调用会等待到超时并返回未回答。`,
  ]
  input.questions.forEach((question, index) => {
    lines.push('', `问题 ${index + 1}（id: ${question.id}）`)
    if (question.header !== undefined) lines.push(`标题：${question.header}`)
    lines.push(`问题：${question.question}`)
    lines.push(`多选：${question.multiSelect ? '是' : '否'}`)
    if (question.options !== undefined && question.options.length > 0) {
      lines.push('选项：')
      for (const option of question.options) {
        lines.push(option.description === undefined ? `- ${option.label}` : `- ${option.label} — ${option.description}`)
      }
    }
  })
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: lines.join('\n') }],
    source: { kind: 'orchestrator-question-forward', form: 'notice', summary },
  }
}

/** 校验并归一 legacy ask_user_question 的最小参数结构；问题 id 重复会让回传无法按 id 精确匹配，一并拒绝。 */
function normalizeQuestions(args: unknown): { ok: true; questions: NormalizedQuestion[] } | { ok: false; message: string } {
  const parsed = askArgsSchema.safeParse(args ?? {})
  if (!parsed.success) return { ok: false, message: `ask_user_question 参数非法（未转发给主会话）：${issuesOf(parsed.error)}` }
  const seenIds = new Set<string>()
  for (const question of parsed.data.questions) {
    if (seenIds.has(question.id)) {
      return { ok: false, message: `ask_user_question 参数非法（未转发给主会话）：问题 id 重复：${question.id}` }
    }
    seenIds.add(question.id)
  }
  const questions: NormalizedQuestion[] = parsed.data.questions.map(question => ({
    id: question.id,
    question: question.question,
    ...question.header !== undefined ? { header: question.header } : {},
    ...question.options !== undefined ? { options: question.options.map(option => ({ label: option.label, ...option.description !== undefined ? { description: option.description } : {} })) } : {},
    multiSelect: question.multi_select === true,
  }))
  return { ok: true, questions }
}

const hasSteer = (value: unknown): value is { steer(message: ForwardMessage): void } =>
  value !== null && typeof value === 'object' && typeof Reflect.get(value, 'steer') === 'function'

const sessionControllerOf = (ctx: Context): Context['sessionController'] | undefined => {
  try {
    return ctx.get('sessionController') ?? undefined
  } catch {
    return undefined
  }
}

/** 父会话 header：先看 live agents，拿不到再用 sessionQuery 读持久 header（中间父会话已离线也能追溯）。 */
async function parentHeaderOf(ctx: Context, sessionId: string): Promise<QuestionHeader | undefined> {
  try {
    const live = headerOfAgent(agentById(agentsOf(ctx), sessionId))
    if (live !== undefined) return live
  } catch { /* 继续尝试持久读取 */ }
  let query: unknown
  try { query = Reflect.get(ctx, 'get')?.call(ctx, 'sessionQuery') } catch { return undefined }
  if (query === null || typeof query !== 'object') return undefined
  const read = Reflect.get(query, 'readSession')
  if (typeof read !== 'function') return undefined
  try {
    const snapshot: unknown = await read.call(query, sessionId)
    return headerOfValue(fieldOf(snapshot, 'session'))
  } catch {
    return undefined
  }
}

/** 归属：排除主助理自身；优先进程内待确认边、再看持久账本最新直接边；仅 subagent 沿 parentSession 上溯。 */
async function resolveSource(state: ForwardState, callerId: string, callerHeader: QuestionHeader | undefined): Promise<string | undefined> {
  if (presetOfHeader(callerHeader) === ASSISTANT_PRESET) return undefined
  let ledger: ReturnType<typeof latestBindingsByTarget> | undefined
  const bindingSource = (id: string): string | undefined => {
    const live = state.liveEdges.get(id)
    if (live !== undefined) return live.sourceSessionId
    if (ledger === undefined) {
      try { ledger = latestBindingsByTarget(readSentinelBindings(sentinelBindingsPath())) } catch { ledger = new Map() }
    }
    return ledger.get(id)?.sourceSessionId
  }
  let currentId = callerId
  let currentHeader = callerHeader
  const visited = new Set<string>()
  for (let depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
    if (visited.has(currentId)) return undefined
    visited.add(currentId)
    const source = bindingSource(currentId)
    if (source !== undefined && source !== currentId) return source
    if (currentHeader?.origin !== 'subagent') return undefined
    const parentId = nonEmpty(currentHeader.parentSession)
    if (parentId === undefined) return undefined
    const parentHeader = await parentHeaderOf(state.serviceCtx, parentId)
    if (parentHeader === undefined) return undefined
    currentId = parentId
    currentHeader = parentHeader
  }
  return undefined
}

/**
 * 投递优先级：live 源助理直接 steer（保留自定义 source）→ sessionController.resolveAgent 冷恢复后再 steer
 * → 仅当 resolveAgent 不可用或报错时退回 controller.prompt(mode:'steer')。任何一步抛错都算投递失败，不伪造成功。
 */
async function deliverQuestion(
  ctx: Context,
  sourceSessionId: string,
  message: ForwardMessage,
  signal: AbortSignal,
  questionId: string,
  isActive: () => boolean,
): Promise<Delivery> {
  try {
    if (!isActive()) return { ok: true }
    let live: unknown
    try { live = agentById(agentsOf(ctx), sourceSessionId) } catch { live = undefined }
    if (hasSteer(live)) {
      live.steer(message)
      return { ok: true }
    }
    const controller = sessionControllerOf(ctx)
    let resolvedAgent: unknown
    if (controller !== undefined && typeof controller.resolveAgent === 'function') {
      try {
        const found: unknown = await controller.resolveAgent(brandId<SessionId>(sourceSessionId))
        resolvedAgent = fieldOf(found, 'agent')
      } catch {
        resolvedAgent = undefined
      }
      if (!isActive()) return { ok: true }
      if (hasSteer(resolvedAgent)) {
        resolvedAgent.steer(message)
        return { ok: true }
      }
    }
    if (controller === undefined || typeof controller.prompt !== 'function') {
      return { ok: false, reason: '主会话投递通道不可用' }
    }
    if (!isActive()) return { ok: true }
    await controller.prompt({
      requestId: brandId<SessionRequestId>(`question-forward-${questionId}`),
      sessionId: brandId<SessionId>(sourceSessionId),
      mode: 'steer',
      content: [{ type: 'text', text: message.content[0]?.text ?? '' }],
    }, signal)
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: describeError(error) }
  }
}

function settlePending(state: ForwardState, entry: PendingQuestion, result: ToolExecutionResult): void {
  if (entry.settled) return
  entry.settled = true
  entry.deliveryAbort.abort()
  state.pendingById.delete(entry.questionId)
  if (entry.callKey !== undefined && state.pendingByCall.get(entry.callKey) === entry) state.pendingByCall.delete(entry.callKey)
  if (entry.timer !== undefined) clearTimeout(entry.timer)
  entry.detachAbort?.()
  entry.resolve(result)
}

function settleAllPending(state: ForwardState, message: string): void {
  for (const entry of [...state.pendingById.values()]) settlePending(state, entry, failureResult(message, UNANSWERED_CODE))
}

async function handleAsk(
  state: ForwardState,
  exec: ToolDispatchExecution,
  next: () => Promise<ToolExecutionResult>,
): Promise<ToolExecutionResult> {
  const callerId = nonEmpty(fieldOf(exec.agent, 'id'))
  if (callerId === undefined) return next()
  const callerHeader = headerOfAgent(exec.agent)
  const sourceSessionId = await resolveSource(state, callerId, callerHeader)
  if (sourceSessionId === undefined) return next()

  const normalized = normalizeQuestions(exec.arguments ?? {})
  if (!normalized.ok) return failureResult(normalized.message, INVALID_ARGS_CODE)
  const questions = normalized.questions
  const callId = nonEmpty(exec.callId)
  const callKey = callId === undefined ? undefined : `${callerId}\u0000${callId}`
  if (callKey !== undefined) {
    const existing = state.pendingByCall.get(callKey)
    if (existing !== undefined) return existing.promise
  }

  const questionId = randomUUID()
  let resolve: (result: ToolExecutionResult) => void = () => {}
  const promise = new Promise<ToolExecutionResult>(done => { resolve = done })
  const entry: PendingQuestion = {
    questionId, ...callKey !== undefined ? { callKey } : {},
    callerSessionId: callerId, callerPreset: presetOfHeader(callerHeader), sourceSessionId, questions, promise, resolve, settled: false,
    deliveryAbort: new AbortController(),
  }
  state.pendingById.set(questionId, entry)
  if (callKey !== undefined) state.pendingByCall.set(callKey, entry)

  const signal = exec.signal
  const onAbort = (): void => settlePending(state, entry, failureResult(`ask_user_question 未得到用户回答（提问已取消或调用已中止）。${NOT_ANSWERED_TAIL}`, UNANSWERED_CODE))
  if (signal.aborted) {
    onAbort()
    return promise
  }
  signal.addEventListener('abort', onAbort, { once: true })
  entry.detachAbort = () => signal.removeEventListener('abort', onAbort)
  entry.timer = setTimeout(() => settlePending(state, entry, failureResult(`ask_user_question 未得到用户回答（等待主会话超时，问题已失效）。${NOT_ANSWERED_TAIL}`, UNANSWERED_CODE)), state.waitMs)
  entry.timer.unref?.()

  const message = buildForwardMessage({ questionId, callerSessionId: callerId, callerPreset: entry.callerPreset, questions })
  const delivery = await deliverQuestion(state.serviceCtx, sourceSessionId, message, entry.deliveryAbort.signal, questionId, () => !entry.settled)
  if (!entry.settled && !delivery.ok) {
    settlePending(state, entry, failureResult(`ask_user_question 未转发到主会话助理（原因：${delivery.reason}），用户没有看到该问题，未得到用户回答；${NOT_ANSWERED_TAIL}`, NOT_DELIVERED_CODE))
  }
  return promise
}

function settleAnswerFor(state: ForwardState, assistantSessionId: string, rawArgs: unknown): string {
  const parsed = answerArgsSchema.safeParse(rawArgs)
  if (!parsed.success) {
    return `assistant_answer_question 参数非法：${issuesOf(parsed.error)}。未结算，问题仍待回答，可修正后重试。`
  }
  const { question_id: questionId, answers: rawAnswers } = parsed.data
  const entry = state.pendingById.get(questionId)
  if (entry === undefined || entry.sourceSessionId !== assistantSessionId) {
    return `该问题不存在、已回答或已过期（question_id: ${questionId}），未提交任何回答。`
  }
  const answered = new Map<string, Answer>()
  for (const answer of rawAnswers) {
    if (answered.has(answer.id)) {
      return `assistant_answer_question 未结算：问题 ${answer.id} 的回答重复，每个问题必须恰好提交一项。问题仍待回答，可修正后重试。`
    }
    answered.set(answer.id, { id: answer.id, selected: [...answer.selected], ...answer.custom !== undefined ? { custom: answer.custom } : {} })
  }
  const normalized: Answer[] = []
  for (const question of entry.questions) {
    const answer = answered.get(question.id)
    if (answer === undefined) {
      return `assistant_answer_question 未结算：缺少问题 ${question.id} 的回答，每个问题必须恰好提交一项。问题仍待回答，可修正后重试。`
    }
    answered.delete(question.id)
    const checked = validateAnswerForQuestion(question, answer)
    if (!checked.ok) {
      return `assistant_answer_question 未结算：${checked.detail}。整批未结算，问题仍待回答，可修正后重试。`
    }
    normalized.push(checked.answer)
  }
  if (answered.size > 0) {
    return `assistant_answer_question 未结算：包含原问题中不存在的 id（${[...answered.keys()].join('、')}）。问题仍待回答，可修正后重试。`
  }
  settlePending(state, entry, successResult(normalized))
  return `已把回答回传给 ${entry.callerPreset ?? '子会话'} 会话 ${entry.callerSessionId}（question_id: ${questionId}），原提问调用已继续；无需重复向用户询问。`
}

function trackEdge(state: ForwardState, sourceSessionId: string, targetSessionId: string): DispatchTrack {
  const previous = state.liveEdges.get(targetSessionId)
  const token = ++state.tokenSeq
  state.liveEdges.set(targetSessionId, { sourceSessionId, token })
  let finished = false
  return {
    commit(): void { finished = true },
    rollback(): void {
      if (finished) return
      finished = true
      if (state.liveEdges.get(targetSessionId)?.token !== token) return
      if (previous === undefined) state.liveEdges.delete(targetSessionId)
      else state.liveEdges.set(targetSessionId, previous)
    },
  }
}

function installHandlers(ctx: Context, state: ForwardState, onDispose: () => void): void {
  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== ASK_TOOL || exec.agent === undefined) return next()
    return await handleAsk(state, exec, next)
  }, { prepend: true })
  ctx.on('agent/disposed', payload => {
    const disposedId = nonEmpty(fieldOf(fieldOf(payload, 'agent'), 'id'))
    if (disposedId === undefined) return
    for (const entry of [...state.pendingById.values()]) {
      if (entry.sourceSessionId !== disposedId) continue
      settlePending(state, entry, failureResult(`ask_user_question 未得到用户回答（主会话已关闭，转发已失效）。${NOT_ANSWERED_TAIL}`, UNANSWERED_CODE))
    }
  })
  ctx.effect?.(() => () => {
    settleAllPending(state, `ask_user_question 未得到用户回答（转发已失效：插件已卸载）。${NOT_ANSWERED_TAIL}`)
    state.liveEdges.clear()
    onDispose()
  })
}

function createForwarder(initialCtx: Context): Forwarder {
  const state: ForwardState = {
    serviceCtx: initialCtx, waitMs: DEFAULT_QUESTION_WAIT_MS, tokenSeq: 0,
    liveEdges: new Map(), pendingById: new Map(), pendingByCall: new Map(),
  }
  let installed = false
  return {
    trackDispatch: (sourceSessionId, targetSessionId) => trackEdge(state, sourceSessionId, targetSessionId),
    settleAnswer: (assistantSessionId, rawArgs) => settleAnswerFor(state, assistantSessionId, rawArgs),
    configure(options): void {
      const candidate = options?.timeoutMs
      if (candidate !== undefined && Number.isFinite(candidate) && candidate > 0) state.waitMs = candidate
    },
    install(ctx): void {
      if (installed) return
      installed = true
      state.serviceCtx = ctx
      installHandlers(ctx, state, () => { installed = false })
    },
  }
}

const forwarderFor = (ctx: Context, options?: QuestionForwardOptions): Forwarder => {
  const root = rootOf(ctx)
  let forwarder = forwarders.get(root)
  if (forwarder === undefined) {
    forwarder = createForwarder(ctx)
    forwarders.set(root, forwarder)
  }
  forwarder.configure(options)
  return forwarder
}

/** 助理模块单独加载（或早于内核安装）时也能取得同一转发器来登记待确认边与注册回传工具。 */
export function ensureQuestionForwarder(ctx: Context, options?: QuestionForwardOptions): QuestionForwarder {
  return forwarderFor(ctx, options)
}

/** 内核在写域守卫之前调用：注册最外层 tools/execute 拦截、主会话销毁监听与卸载清理。 */
export function installQuestionForward(ctx: Context, options: QuestionForwardOptions = {}): void {
  forwarderFor(ctx, options).install(ctx)
}
