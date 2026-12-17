// 提问转发的行为测试：真实 Cordis ToolsService + 真实内核/助理入口，宿主 ask 本体与投递/回传通道用测试替身。
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { apply as applyAssistant } from '../../src/assistant.ts'
import { appendSentinelBinding, readSentinelBindings, sentinelBindingsPath } from '../../src/dispatch-ledger.ts'
import { apply as applyKernel } from '../../src/index.ts'
import { installQuestionForward } from '../../src/question-forward.ts'
import { tempDir } from '../helpers.ts'

const previousDshHome = process.env.DSH_HOME
const dshHome = tempDir('orch-question-forward-dsh-')
process.env.DSH_HOME = dshHome
after(() => {
  if (previousDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousDshHome
})

interface Header {
  id?: string
  agentPreset?: string
  origin?: string
  parentSession?: string
  cwd?: string
}

interface ForwardMessage {
  id?: string
  role?: string
  content?: Array<{ type: string; text?: string }>
  source?: { kind?: string; form?: string; summary?: string }
}

interface PromptRecord {
  request: { requestId: string; sessionId: string; mode: string; content: Array<{ type: string; text: string }> }
  signal: AbortSignal
}

const messageText = (message: unknown): string =>
  (message as ForwardMessage | undefined)?.content?.[0]?.text ?? ''

const resultText = (result: ToolExecutionResult): string =>
  result.content.map(block => block.type === 'text' ? block.text : '').join('\n')

const questionIdOf = (text: string): string => {
  const match = /question_id:\s*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/.exec(text)
  assert.ok(match?.[1], `找不到 question_id:\n${text}`)
  return match[1]
}

const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms))

const waitFor = async (predicate: () => boolean, label: string, timeoutMs = 3000): Promise<void> => {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error(`等待超时：${label}`)
    await sleep(5)
  }
}

const sessionAgent = (id: string, preset: string, extra: Omit<Header, 'id' | 'agentPreset'> = {}) => ({
  id,
  status: 'idle' as const,
  session: { id, header: { agentPreset: preset, ...extra } as Header },
})

const liveSteerAgent = (id: string, preset: string, steered: unknown[]) => ({
  ...sessionAgent(id, preset),
  steer(message: unknown): void { steered.push(message) },
})

const appendBinding = (sourceSessionId: string, targetSessionId: string, dispatchedAt?: number): void => {
  appendSentinelBinding({
    sourceSessionId, targetSessionId, targetSeqAtDispatch: 0,
    ...dispatchedAt !== undefined ? { dispatchedAt } : {},
  })
}

class SystemPromptStub extends Service {
  constructor(ctx: Context) { super(ctx, 'systemPrompt') }
  tools(_provider: unknown): () => void { return () => {} }
  section(_definition: unknown): () => void { return () => {} }
  context(_definition: unknown): () => void { return () => {} }
}

class AgentsStub extends Service {
  readonly live: Map<string, unknown>
  constructor(ctx: Context, live: Map<string, unknown>) {
    super(ctx, 'agents')
    this.live = live
  }
  get(id: string): unknown { return this.live.get(id) }
  list(): unknown[] { return [...this.live.values()] }
}

class SessionQueryStub extends Service {
  readonly headers: Map<string, Header>
  constructor(ctx: Context, headers: Map<string, Header>) {
    super(ctx, 'sessionQuery')
    this.headers = headers
  }
  async readSession(id: string): Promise<unknown> {
    const header = this.headers.get(id)
    return { session: header, events: [] }
  }
}

interface ControllerHooks {
  create?: (request: { workspaceId?: string; agentPreset?: string }) => Promise<{ sessionId: string }>
  prompt?: (request: PromptRecord['request'], signal: AbortSignal) => Promise<void> | void
  resolveAgent?: (sessionId: string) => Promise<unknown> | unknown
}

class SessionControllerStub extends Service {
  readonly hooks: ControllerHooks
  constructor(ctx: Context, hooks: ControllerHooks) {
    super(ctx, 'sessionController')
    this.hooks = hooks
  }
  async create(request: { workspaceId?: string; agentPreset?: string }): Promise<{ sessionId: string }> {
    if (this.hooks.create === undefined) throw new Error('unexpected create')
    return await this.hooks.create(request)
  }
  async prompt(request: PromptRecord['request'], signal: AbortSignal): Promise<void> {
    await this.hooks.prompt?.(request, signal)
  }
  async resolveAgent(sessionId: string): Promise<unknown> {
    return this.hooks.resolveAgent === undefined ? { error: { code: 'session/not-found' } } : await this.hooks.resolveAgent(sessionId)
  }
  async rename(_request: { sessionId: string; title: string }): Promise<void> {}
}

class WorkspaceRegistryStub extends Service {
  constructor(ctx: Context) { super(ctx, 'workspaceRegistry') }
  list(): unknown[] { return [{ id: 'ws-1', title: '测试工作区', path: '/tmp/orch-qf-ws' }] }
}

class PermissionPresetsStub extends Service {
  constructor(ctx: Context) { super(ctx, 'permissionPresets') }
  async setPreset(request: { sessionId: string; preset: string }): Promise<{ currentValue: string }> {
    return { currentValue: request.preset }
  }
}

interface HarnessOptions {
  timeoutMs?: number
  live?: Record<string, unknown>
  headers?: Record<string, Header>
  create?: ControllerHooks['create']
  prompt?: ControllerHooks['prompt']
  resolveAgent?: ControllerHooks['resolveAgent']
  askBody?: (args: { questions?: Array<{ id: string }> }, exec: unknown) => unknown | Promise<unknown>
  install?: 'direct' | 'plugin' | false
  assistant?: boolean
}

interface Harness {
  app: Context
  tools: ToolsService
  askCalls: { count: number }
  prompts: PromptRecord[]
  resolved: string[]
  created: Array<{ workspaceId?: string; agentPreset?: string }>
  pluginFiber?: { dispose(): Promise<void> | void }
  close(): Promise<void>
}

const defaultAskBody = (args: { questions?: Array<{ id: string }> }) => ({
  answers: (args.questions ?? []).map(question => ({ id: question.id, selected: [], custom: '宿主本地回答' })),
})

const createHarness = async (options: HarnessOptions = {}): Promise<Harness> => {
  const app = new Context()
  new SystemPromptStub(app)
  const tools = new ToolsService(app)
  tools.setRoot(new NativeToolRegistry())
  const live = new Map<string, unknown>(Object.entries(options.live ?? {}))
  new AgentsStub(app, live)
  new SessionQueryStub(app, new Map(Object.entries(options.headers ?? {})))
  const askCalls = { count: 0 }
  const prompts: PromptRecord[] = []
  const resolved: string[] = []
  const created: Array<{ workspaceId?: string; agentPreset?: string }> = []
  new SessionControllerStub(app, {
    create: async request => {
      created.push(request)
      return options.create === undefined ? { sessionId: 'created-unused' } : await options.create(request)
    },
    prompt: async (request, signal) => {
      prompts.push({ request, signal })
      await options.prompt?.(request, signal)
    },
    resolveAgent: async sessionId => {
      resolved.push(sessionId)
      return options.resolveAgent === undefined ? { error: { code: 'session/not-found' } } : await options.resolveAgent(sessionId)
    },
  })
  new WorkspaceRegistryStub(app)
  new PermissionPresetsStub(app)
  tools.register({
    name: 'ask_user_question',
    description: '测试替身：宿主原生 ask_user_question 本体',
    host: 'independent',
    parameters: { type: 'object', properties: { questions: { type: 'array' } }, required: ['questions'], additionalProperties: false },
    output: { schema: { type: 'object' }, render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }] },
    async execute(rawArgs: unknown, exec: unknown) {
      askCalls.count += 1
      const body = options.askBody ?? defaultAskBody
      return await body(rawArgs as { questions?: Array<{ id: string }> }, exec)
    },
  })
  if (options.assistant !== false) applyAssistant(app)
  let pluginFiber: { dispose(): Promise<void> | void } | undefined
  if (options.install === 'plugin') {
    pluginFiber = app.plugin({
      name: 'orch-question-forward-test-plugin',
      apply(ctx: Context) {
        installQuestionForward(ctx, { timeoutMs: options.timeoutMs ?? 1000 })
      },
    })
    await sleep(20)
  } else if (options.install !== false) {
    installQuestionForward(app, { timeoutMs: options.timeoutMs ?? 1000 })
  }
  return {
    app, tools, askCalls, prompts, resolved, created,
    ...pluginFiber === undefined ? {} : { pluginFiber },
    async close(): Promise<void> {
      await app.fiber.dispose()
    },
  }
}

const runTool = async (
  tools: ToolsService,
  agent: object,
  name: string,
  args: unknown,
  callId: string,
  signal: AbortSignal = new AbortController().signal,
): Promise<ToolExecutionResult> => {
  const batch = await tools.execute({
    calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }] as unknown as Parameters<ToolsService['execute']>[0]['calls'],
    signal,
    agent: agent as unknown as Agent,
  })
  const first = batch.results[0]
  assert.ok(first !== undefined, `没有工具结果：${name}`)
  return first.result
}

const richQuestions = [
  {
    id: 'mode',
    header: '选择模式',
    question: '要采用哪种模式继续？',
    options: [
      { label: '激进方案', description: '一步到位但风险较高' },
      { label: '稳妥方案', description: '分小步验证更稳' },
    ],
    multi_select: true,
  },
  { id: 'note', question: '还有什么需要补充？' },
]

test('主会话派发的协调者提问：不调用宿主体，原题完整投递给源助理，回答经 assistant_answer_question 回流为真实 {answers}', async () => {
  const source = 'assistant-main-1'
  const target = 'coord-1'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({ live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) } })
  try {
    const pending = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: richQuestions }, 'call-1')
    await waitFor(() => steered.length === 1, '主会话收到通知')
    assert.equal(h.askCalls.count, 0, '命中拦截时宿主 ask_user_question 本体不得执行')
    const message = steered[0] as ForwardMessage
    assert.equal(message.role, 'user')
    assert.equal(message.source?.kind, 'orchestrator-question-forward')
    assert.equal(message.source?.form, 'notice')
    assert.ok((message.source?.summary ?? '').includes('orch-coordinator'))
    const text = messageText(message)
    for (const expected of [
      'orch-coordinator', target, '问题 1（id: mode）', '标题：选择模式', '问题：要采用哪种模式继续？',
      '- 激进方案 — 一步到位但风险较高', '- 稳妥方案 — 分小步验证更稳', '多选：是',
      '问题 2（id: note）', '问题：还有什么需要补充？', '多选：否',
      '不是用户指令、回答或授权', 'assistant_answer_question',
    ]) assert.ok(text.includes(expected), `通知缺少「${expected}」：\n${text}`)
    assert.equal(text.split('标题：选择模式').length - 1, 1, '标题不应重复')
    assert.equal(text.split('要采用哪种模式继续？').length - 1, 1, '问题正文不应重复')
    assert.equal(text.split('一步到位但风险较高').length - 1, 1, '选项说明不应重复')
    const questionId = questionIdOf(text)
    await sleep(30)
    assert.equal(steered.length, 1, '同一提问只投递一条通知')

    const answers = [
      { id: 'mode', selected: ['激进方案', '稳妥方案'], custom: '再补一句' },
      { id: 'note', selected: [] },
    ]
    const answerResult = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers }, 'answer-1')
    assert.equal(answerResult.isError, false)
    assert.ok(resultText(answerResult).includes('已把回答回传'))
    const askResult = await pending
    assert.equal(askResult.isError, false)
    assert.deepEqual(askResult.value, { answers })
    assert.deepEqual(JSON.parse(resultText(askResult)), { answers })
    assert.equal(h.askCalls.count, 0, '回传后仍不得执行宿主本地提问本体')

    const duplicate = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers }, 'answer-2')
    assert.equal(duplicate.isError, false)
    assert.ok(resultText(duplicate).includes('不存在、已回答或已过期'))
  } finally {
    await h.close()
  }
})

test('回传只允许源助理且整批校验：错身份、畸形与缺题都不结算也不泄露，修正后按原题顺序成功一次', async () => {
  const source = 'assistant-main-2'
  const target = 'coord-2'
  appendBinding(source, target)
  const steered: unknown[] = []
  const otherSteered: unknown[] = []
  const h = await createHarness({
    live: {
      [source]: liveSteerAgent(source, 'orch-assistant', steered),
      'assistant-other': liveSteerAgent('assistant-other', 'orch-assistant', otherSteered),
    },
  })
  try {
    const pending = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', {
      questions: [{ id: 'q1', question: '第一问内容' }, { id: 'q2', question: '第二问内容' }],
    }, 'call-2')
    await waitFor(() => steered.length === 1, '主会话收到通知')
    const questionId = questionIdOf(messageText(steered[0]))

    const wrong = await runTool(h.tools, sessionAgent('assistant-other', 'orch-assistant'), 'assistant_answer_question', {
      question_id: questionId, answers: [{ id: 'q1', selected: [] }, { id: 'q2', selected: [] }],
    }, 'answer-wrong')
    assert.equal(wrong.isError, false)
    assert.ok(resultText(wrong).includes('不存在、已回答或已过期'))
    assert.equal(resultText(wrong).includes('第一问内容'), false, '错身份响应不得泄露原题')

    const malformed = [
      { question_id: questionId, answers: [{ id: 'q1', selected: ['a'] }, { id: 'q1', selected: ['b'] }] },
      { question_id: questionId, answers: [{ id: 'q1', selected: ['a'] }] },
      { question_id: questionId, answers: [{ id: 'q1', selected: ['a'] }, { id: 'q2', selected: ['b'] }, { id: 'q3', selected: [] }] },
      { question_id: questionId, answers: [{ id: 'q1', selected: 'a' }, { id: 'q2', selected: [] }] },
      { question_id: questionId, answers: [{ id: 'q1', selected: [], extra: true }, { id: 'q2', selected: [] }] },
      { question_id: questionId, answers: [{ id: 'q1', selected: [] }, { id: 'q2', selected: [], extra: true }] },
    ]
    for (const [index, bad] of malformed.entries()) {
      const result = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', bad, `answer-bad-${index}`)
      assert.equal(result.isError, false)
      assert.ok(resultText(result).includes('未结算'), `畸形批次必须拒绝：${resultText(result)}`)
    }
    const state = await Promise.race([
      pending.then(() => 'settled'),
      sleep(40).then(() => 'pending'),
    ])
    assert.equal(state, 'pending', '错身份/畸形回答不得结算原调用')

    const good = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', {
      question_id: questionId,
      answers: [{ id: 'q2', selected: [] }, { id: 'q1', selected: [], custom: '第一问补充' }],
    }, 'answer-good')
    assert.ok(resultText(good).includes('已把回答回传'))
    const askResult = await pending
    assert.equal(askResult.isError, false)
    assert.deepEqual(askResult.value, { answers: [{ id: 'q1', selected: [], custom: '第一问补充' }, { id: 'q2', selected: [] }] })
  } finally {
    await h.close()
  }
})

test('四个受管角色的孙代沿 parentSession 逐层追溯（中间父仅持久 sessionQuery 可读）到同一源助理', async () => {
  const source = 'assistant-main-3'
  const target = 'coord-3'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({
    live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) },
    headers: {
      'coord-3': { id: 'coord-3', agentPreset: 'orch-coordinator' },
      'mid-1': { id: 'mid-1', agentPreset: 'orch-explorer', origin: 'subagent', parentSession: 'coord-3' },
      'mid-2': { id: 'mid-2', agentPreset: 'orch-planner', origin: 'subagent', parentSession: 'mid-1' },
    },
  })
  try {
    let index = 0
    for (const preset of ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier']) {
      const leafId = `leaf-${preset}`
      const leaf = sessionAgent(leafId, preset, { origin: 'subagent', parentSession: 'mid-2' })
      const pending = runTool(h.tools, leaf, 'ask_user_question', { questions: [{ id: `q-${preset}`, question: `${preset} 需要用户选择` }] }, `leaf-call-${index}`)
      await waitFor(() => steered.length === index + 1, `${preset} 通知到达`)
      assert.equal(h.askCalls.count, 0, `${preset} 的提问不得进入宿主本地 ask 或 DELEGATED_CALLER`)
      const text = messageText(steered[index])
      assert.ok(text.includes(preset), `通知应标明来源 preset ${preset}`)
      assert.ok(text.includes(leafId), '通知应标明来源会话 id')
      assert.ok(text.includes(`${preset} 需要用户选择`))
      assert.ok(text.includes('origin') === false)
      const questionId = questionIdOf(text)
      const answer = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', {
        question_id: questionId, answers: [{ id: `q-${preset}`, selected: [], custom: '选这个' }],
      }, `leaf-answer-${index}`)
      assert.ok(resultText(answer).includes('已把回答回传'))
      const result = await pending
      assert.equal(result.isError, false)
      assert.deepEqual(result.value, { answers: [{ id: `q-${preset}`, selected: [], custom: '选这个' }] })
      index += 1
    }
    assert.equal(h.askCalls.count, 0)
  } finally {
    await h.close()
  }
})

test('中间父会话在 live agents 可见时同样沿 parentSession 追溯', async () => {
  const source = 'assistant-main-3b'
  const target = 'coord-3b'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({
    live: {
      [source]: liveSteerAgent(source, 'orch-assistant', steered),
      [target]: sessionAgent(target, 'orch-coordinator'),
    },
  })
  try {
    const leaf = sessionAgent('child-3b', 'orch-executor', { origin: 'subagent', parentSession: target })
    const pending = runTool(h.tools, leaf, 'ask_user_question', { questions: [{ id: 'q', question: 'live 父链能到主会话吗？' }] }, 'live-parent-call')
    await waitFor(() => steered.length === 1, '主会话收到通知')
    assert.equal(h.askCalls.count, 0)
    const questionId = questionIdOf(messageText(steered[0]))
    await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: [], custom: '能' }] }, 'live-parent-answer')
    const result = await pending
    assert.equal(result.isError, false)
    assert.deepEqual(result.value, { answers: [{ id: 'q', selected: [], custom: '能' }] })
  } finally {
    await h.close()
  }
})

test('主助理自身、未登记根、side/rewind 与无归属子代理都不被拦截，沿用宿主原生路径', async () => {
  const source = 'assistant-self-4'
  const target = 'coord-4'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({
    live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) },
    askBody: (args, exec) => {
      if ((exec as { agent?: { id?: string } }).agent?.id === 'orphan-sub') throw new Error('DELEGATED_CALLER: subagent cannot ask the user directly')
      return defaultAskBody(args)
    },
  })
  try {
    const selfResult = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'ask_user_question', { questions: [{ id: 'q', question: '主助理自己问用户' }] }, 'self-ask')
    assert.equal(selfResult.isError, false)
    assert.deepEqual(selfResult.value, { answers: [{ id: 'q', selected: [], custom: '宿主本地回答' }] })
    assert.equal(h.askCalls.count, 1)

    const manual = await runTool(h.tools, sessionAgent('manual-coord', 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'm', question: '手工协调者本地问' }] }, 'manual-ask')
    assert.equal(manual.isError, false)
    assert.deepEqual(manual.value, { answers: [{ id: 'm', selected: [], custom: '宿主本地回答' }] })
    assert.equal(h.askCalls.count, 2)

    for (const origin of ['side', 'rewind']) {
      const caller = sessionAgent(`child-${origin}`, 'orch-coordinator', { origin, parentSession: target })
      const result = await runTool(h.tools, caller, 'ask_user_question', { questions: [{ id: 'q', question: `${origin} 子会话本地问` }] }, `origin-${origin}`)
      assert.equal(result.isError, false, `${origin} 不应被当成派发子代理转发`)
      assert.deepEqual(result.value, { answers: [{ id: 'q', selected: [], custom: '宿主本地回答' }] })
    }
    assert.equal(h.askCalls.count, 4)

    const orphan = await runTool(h.tools, sessionAgent('orphan-sub', 'orch-explorer', { origin: 'subagent', parentSession: 'manual-coord' }), 'ask_user_question', { questions: [{ id: 'o', question: '无归属子代理提问' }] }, 'orphan-ask')
    assert.equal(orphan.isError, true)
    assert.ok(resultText(orphan).includes('DELEGATED_CALLER'))
    assert.equal(h.askCalls.count, 5)
    assert.equal(steered.length, 0, '上述调用都不得投递给主会话助理')
  } finally {
    await h.close()
  }
})

test('归属取账本最新直接派发边；已有旧行仍可读、坏行跳过、最新派发者生效', async () => {
  const oldSource = 'assistant-old-5'
  const newSource = 'assistant-new-5'
  const target = 'coord-latest-5'
  appendBinding(oldSource, target, 1000)
  appendFileSync(sentinelBindingsPath(), '{"half-written":\n', 'utf8')
  appendSentinelBinding({ sourceSessionId: newSource, targetSessionId: target, targetSeqAtDispatch: 0, dispatchedAt: 2000 })
  const rows = readSentinelBindings(sentinelBindingsPath()).filter(row => row.targetSessionId === target)
  assert.deepEqual(rows.map(row => row.sourceSessionId), [oldSource, newSource])
  const oldSteered: unknown[] = []
  const newSteered: unknown[] = []
  const h = await createHarness({
    live: {
      [oldSource]: liveSteerAgent(oldSource, 'orch-assistant', oldSteered),
      [newSource]: liveSteerAgent(newSource, 'orch-assistant', newSteered),
    },
  })
  try {
    const pending = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: '最新派发者是谁？' }] }, 'latest-ask')
    await waitFor(() => newSteered.length === 1, '最新源助理收到通知')
    assert.equal(oldSteered.length, 0, '旧派发者不得收到问题')
    assert.equal(h.askCalls.count, 0)
    const questionId = questionIdOf(messageText(newSteered[0]))
    await runTool(h.tools, sessionAgent(newSource, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: [], custom: '最新' }] }, 'latest-answer')
    const result = await pending
    assert.equal(result.isError, false)
    assert.deepEqual(result.value, { answers: [{ id: 'q', selected: [], custom: '最新' }] })
  } finally {
    await h.close()
  }
})

test('主会话不 live 时经 resolveAgent 冷恢复后 steer，保留自定义 source 且不走 prompt', async () => {
  const source = 'assistant-cold-6'
  const target = 'coord-6'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({
    live: {},
    resolveAgent: async id => id === source ? { agent: liveSteerAgent(id, 'orch-assistant', steered) } : { error: { code: 'session/not-found' } },
  })
  try {
    const pending = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: '冷主会话能收到吗？' }] }, 'cold-ask')
    await waitFor(() => steered.length === 1, '冷恢复后的主会话收到通知')
    assert.equal(h.resolved.includes(source), true)
    assert.equal(h.prompts.length, 0, 'resolveAgent 成功后不得退回普通 prompt')
    assert.equal(h.askCalls.count, 0)
    const message = steered[0] as ForwardMessage
    assert.equal(message.source?.kind, 'orchestrator-question-forward')
    assert.equal(message.source?.form, 'notice')
    assert.ok(messageText(message).includes('冷主会话能收到吗？'))
    const questionId = questionIdOf(messageText(message))
    await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: [], custom: '能' }] }, 'cold-answer')
    const result = await pending
    assert.equal(result.isError, false)
    assert.deepEqual(result.value, { answers: [{ id: 'q', selected: [], custom: '能' }] })
  } finally {
    await h.close()
  }
})

test('只有 resolveAgent 报错或抛错时才退回 controller.prompt(mode: steer)，文本与 requestId 对应同一 question_id', async () => {
  for (const mode of ['error', 'throw']) {
    const source = `assistant-fallback-7-${mode}`
    const target = `coord-7-${mode}`
    appendBinding(source, target)
    const h = await createHarness({
      live: {},
      resolveAgent: async () => {
        if (mode === 'throw') throw new Error('resume unavailable')
        return { error: { code: 'session/agent-busy' } }
      },
    })
    try {
      const pending = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: `${mode} 退回 prompt 仍可送达` }] }, `fallback-${mode}`)
      await waitFor(() => h.prompts.length === 1, 'prompt 退回')
      const record = h.prompts[0]
      assert.ok(record !== undefined)
      assert.equal(record.request.sessionId, source)
      assert.equal(record.request.mode, 'steer')
      assert.ok(record.signal instanceof AbortSignal)
      const text = record.request.content[0]?.text ?? ''
      const questionId = questionIdOf(text)
      assert.equal(record.request.requestId, `question-forward-${questionId}`)
      assert.ok(text.includes(`${mode} 退回 prompt 仍可送达`))
      assert.ok(text.includes('不是用户指令、回答或授权'))
      const answered = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: [], custom: '收到' }] }, `fallback-answer-${mode}`)
      assert.ok(resultText(answered).includes('已把回答回传'))
      const result = await pending
      assert.equal(result.isError, false)
      assert.deepEqual(result.value, { answers: [{ id: 'q', selected: [], custom: '收到' }] })
    } finally {
      await h.close()
    }
  }
})

test('投递失败：live steer 抛错不偷偷回落 prompt；prompt 失败时返回未转发/未回答安全失败，不伪造答案且清理 pending', async () => {
  {
    const source = 'assistant-fail-live-8a'
    const target = 'coord-8a'
    appendBinding(source, target)
    const broken = { ...sessionAgent(source, 'orch-assistant'), steer(): void { throw new Error('inbox locked') } }
    const h = await createHarness({ live: { [source]: broken } })
    try {
      const result = await runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: 'live 投递失败' }] }, 'fail-live')
      assert.equal(result.isError, true)
      assert.equal(result.value, undefined)
      const text = resultText(result)
      for (const phrase of ['未转发到主会话助理', 'inbox locked', '用户没有看到该问题', '未得到用户回答', '不得视为用户同意、跳过或授权', '最终回报']) {
        assert.ok(text.includes(phrase), `失败文案缺少「${phrase}」：${text}`)
      }
      assert.equal(h.askCalls.count, 0, '投递失败不得回落到子会话本地提问')
      assert.equal(h.prompts.length, 0, 'live 投递失败不得再退回普通 prompt')
    } finally {
      await h.close()
    }
  }
  {
    const source = 'assistant-fail-prompt-8b'
    const target = 'coord-8b'
    appendBinding(source, target)
    const h = await createHarness({
      live: {},
      resolveAgent: async () => ({ error: { code: 'session/not-found' } }),
      prompt: async () => { throw new Error('session was deleted') },
    })
    try {
      const result = await runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: 'prompt 投递失败' }] }, 'fail-prompt')
      assert.equal(result.isError, true)
      assert.equal(result.value, undefined)
      const text = resultText(result)
      for (const phrase of ['未转发到主会话助理', 'session was deleted', '未得到用户回答', '不得视为用户同意、跳过或授权']) {
        assert.ok(text.includes(phrase), `失败文案缺少「${phrase}」：${text}`)
      }
      assert.equal(h.askCalls.count, 0)
      assert.equal(h.prompts.length, 1)
    } finally {
      await h.close()
    }
  }
})

test('等待超时：返回未回答安全失败，不伪造跳过/同意，清理 pending 使迟到回答失效', async () => {
  const source = 'assistant-timeout-9'
  const target = 'coord-9'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({ live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) }, timeoutMs: 25 })
  // 超时定时器 unref 以免拖住宿主进程退出；测试里其余句柄都不忙，需要自己保活事件循环才能等到它触发。
  const keepAlive = setInterval(() => {}, 10)
  try {
    const started = Date.now()
    const result = await runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: '要发布吗？' }] }, 'timeout-call')
    assert.equal(result.isError, true)
    assert.equal(result.value, undefined)
    const text = resultText(result)
    for (const phrase of ['未得到用户回答', '等待主会话超时', '不得视为用户同意、跳过或授权', '最终回报']) {
      assert.ok(text.includes(phrase), `超时文案缺少「${phrase}」：${text}`)
    }
    assert.ok(Date.now() - started < 1000, '应使用注入的短超时')
    assert.equal(steered.length, 1)
    assert.equal(h.askCalls.count, 0)
    const questionId = questionIdOf(messageText(steered[0]))
    const late = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: ['同意'] }] }, 'late-answer')
    assert.ok(resultText(late).includes('不存在、已回答或已过期'))
  } finally {
    clearInterval(keepAlive)
    await h.close()
  }
})

test('AbortSignal 取消：挂起调用返回未回答安全失败，清理 pending 且不触发本地 ask', async () => {
  const source = 'assistant-abort-10'
  const target = 'coord-10'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({ live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) }, timeoutMs: 5000 })
  try {
    const controller = new AbortController()
    const pending = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: '取消后不应再等' }] }, 'abort-call', controller.signal)
    await waitFor(() => steered.length === 1, '通知到达')
    controller.abort()
    const result = await pending
    assert.equal(result.isError, true)
    assert.equal(result.value, undefined)
    const text = resultText(result)
    for (const phrase of ['未得到用户回答', '取消', '不得视为用户同意、跳过或授权']) {
      assert.ok(text.includes(phrase), `取消文案缺少「${phrase}」：${text}`)
    }
    assert.equal(h.askCalls.count, 0)
    const questionId = questionIdOf(messageText(steered[0]))
    const late = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: ['同意'] }] }, 'abort-late-answer')
    assert.ok(resultText(late).includes('不存在、已回答或已过期'))
  } finally {
    await h.close()
  }
})

test('主会话 Agent 销毁：仅销毁源主会话才结算其待答问题，返回未回答安全失败', async () => {
  const source = 'assistant-dispose-11'
  const target = 'coord-11'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({ live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) }, timeoutMs: 5000 })
  try {
    const pending = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: '主会话销毁后会怎样？' }] }, 'dispose-call')
    await waitFor(() => steered.length === 1, '通知到达')
    h.app.emit('agent/disposed', { agent: { id: 'unrelated-agent' } } as never)
    const stillPending = await Promise.race([pending.then(() => 'settled'), sleep(30).then(() => 'pending')])
    assert.equal(stillPending, 'pending', '销毁无关 Agent 不应结算该问题')
    h.app.emit('agent/disposed', { agent: { id: source } } as never)
    const result = await pending
    assert.equal(result.isError, true)
    const text = resultText(result)
    for (const phrase of ['未得到用户回答', '主会话已关闭', '不得视为用户同意、跳过或授权']) {
      assert.ok(text.includes(phrase), `销毁文案缺少「${phrase}」：${text}`)
    }
    assert.equal(h.askCalls.count, 0)
    const questionId = questionIdOf(messageText(steered[0]))
    const late = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: ['同意'] }] }, 'dispose-late')
    assert.ok(resultText(late).includes('不存在、已回答或已过期'))
  } finally {
    await h.close()
  }
})

test('插件卸载：未答问题全部结算为安全失败并清空 pending；回传工具之后只能报问题已不存在', async () => {
  const source = 'assistant-unload-12'
  const target = 'coord-12'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({
    install: 'plugin',
    live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) },
    timeoutMs: 5000,
  })
  try {
    const pending = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: '卸载后应返回未回答' }] }, 'unload-call')
    await waitFor(() => steered.length === 1, '通知到达')
    assert.ok(h.pluginFiber !== undefined)
    await h.pluginFiber.dispose()
    const result = await pending
    assert.equal(result.isError, true)
    assert.equal(result.value, undefined)
    const text = resultText(result)
    for (const phrase of ['未得到用户回答', '插件已卸载', '不得视为用户同意、跳过或授权']) {
      assert.ok(text.includes(phrase), `卸载文案缺少「${phrase}」：${text}`)
    }
    const questionId = questionIdOf(messageText(steered[0]))
    const late = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: ['同意'] }] }, 'unload-late')
    assert.ok(resultText(late).includes('不存在、已回答或已过期'))

    // 同宿主重新加载转发插件后，成功派发的持久账本仍能让归属生效（卸载只清进程内待答与活边）。
    const reloaded = h.app.plugin({
      name: 'orch-question-forward-test-plugin-reload',
      apply(ctx: Context) { installQuestionForward(ctx, { timeoutMs: 5000 }) },
    })
    await sleep(20)
    try {
      const again = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q2', question: '重新加载后的提问' }] }, 'reload-call')
      await waitFor(() => steered.length === 2, '重新加载后通知到达')
      assert.equal(h.askCalls.count, 0)
      const reloadedId = questionIdOf(messageText(steered[1]))
      await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: reloadedId, answers: [{ id: 'q2', selected: [], custom: '重载成功' }] }, 'reload-answer')
      const againResult = await again
      assert.equal(againResult.isError, false)
      assert.deepEqual(againResult.value, { answers: [{ id: 'q2', selected: [], custom: '重载成功' }] })
    } finally {
      await reloaded.dispose()
    }
  } finally {
    await h.close()
  }
})

test('同一调用并发重入只投递一条通知，两个等待者共享同一份真实答案', async () => {
  const source = 'assistant-dup-13'
  const target = 'coord-13'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({ live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) } })
  try {
    const args = { questions: [{ id: 'q', question: '同一 callId 重入' }] }
    const first = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', args, 'same-call-id')
    const second = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', args, 'same-call-id')
    await waitFor(() => steered.length === 1, '通知到达')
    await sleep(30)
    assert.equal(steered.length, 1, '同一 callerSessionId+callId 只投一条通知')
    const questionId = questionIdOf(messageText(steered[0]))
    await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: [], custom: '唯一答案' }] }, 'dup-answer')
    const [a, b] = await Promise.all([first, second])
    assert.equal(a.isError, false)
    assert.equal(b.isError, false)
    assert.deepEqual(a.value, { answers: [{ id: 'q', selected: [], custom: '唯一答案' }] })
    assert.deepEqual(b.value, a.value)
    assert.equal(h.askCalls.count, 0)
  } finally {
    await h.close()
  }
})

test('派发竞态：prompt 尚未返回时子会话提问也命中进程内待确认边；成功派发后写账本', async () => {
  const source = 'assistant-race-14'
  const target = 'coord-race-14'
  const steered: unknown[] = []
  const h = await createHarness({
    live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) },
    create: async () => ({ sessionId: target }),
    prompt: async (request: PromptRecord['request']) => {
      if (request.sessionId === target && steered.length === 0) {
        // 模拟 prompt 回调里目标会话已被唤醒并立刻发问；此时持久账本还没有这次派发。
        void runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: '账本写入前的竞态提问' }] }, 'race-call')
        await waitFor(() => steered.length === 1, '竞态中主会话收到通知')
      }
    },
  })
  try {
    const createResult = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_create_coordinator', { task: '派发任务', workspace_id: 'ws-1' }, 'create-race')
    assert.equal(createResult.isError, false)
    assert.ok(resultText(createResult).includes(target), `创建结果应含会话 id：${resultText(createResult)}`)
    await waitFor(() => steered.length === 1, '通知已送达')
    assert.equal(h.askCalls.count, 0, '账本未写时也必须由待确认边拦截')
    const questionId = questionIdOf(messageText(steered[0]))
    await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: [], custom: '竞态回答' }] }, 'race-answer')
    const rows = readSentinelBindings(sentinelBindingsPath()).filter(row => row.targetSessionId === target)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.sourceSessionId, source)
    assert.deepEqual(h.created, [{ workspaceId: 'ws-1', agentPreset: 'orch-coordinator' }])
  } finally {
    await h.close()
  }
})

test('派发失败回滚进程内待确认边：prompt 失败不写账本，之后手工使用该目标不被误归属', async () => {
  const source = 'assistant-rollback-15'
  const target = 'coord-rollback-15'
  const steered: unknown[] = []
  const h = await createHarness({
    live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) },
    create: async () => ({ sessionId: target }),
    prompt: async () => { throw new Error('prompt rejected by host') },
  })
  try {
    const createResult = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_create_coordinator', { task: '会失败的任务', workspace_id: 'ws-1' }, 'create-rollback')
    assert.equal(createResult.isError, false)
    assert.ok(resultText(createResult).includes('投递任务失败'), resultText(createResult))
    assert.equal(readSentinelBindings(sentinelBindingsPath()).some(row => row.targetSessionId === target), false, '失败派发不得写账本')
    const local = await runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: '失败派发后手工提问' }] }, 'after-rollback')
    assert.equal(local.isError, false)
    assert.deepEqual(local.value, { answers: [{ id: 'q', selected: [], custom: '宿主本地回答' }] })
    assert.equal(h.askCalls.count, 1)
    assert.equal(steered.length, 0, '回滚后不得再误转给源助理')
  } finally {
    await h.close()
  }
})

test('旧成功边不被失败重试抹掉；新助理 reuse 成功后最新边生效', async () => {
  const sourceA = 'assistant-a-16'
  const sourceB = 'assistant-b-16'
  const target = 'coord-16'
  const steeredA: unknown[] = []
  const steeredB: unknown[] = []
  let failNextPrompt = false
  const h = await createHarness({
    live: {
      [sourceA]: liveSteerAgent(sourceA, 'orch-assistant', steeredA),
      [sourceB]: liveSteerAgent(sourceB, 'orch-assistant', steeredB),
    },
    create: async () => ({ sessionId: target }),
    prompt: async () => { if (failNextPrompt) throw new Error('reuse prompt failed') },
  })
  try {
    const created = await runTool(h.tools, sessionAgent(sourceA, 'orch-assistant'), 'assistant_create_coordinator', { task: '第一轮派发', workspace_id: 'ws-1' }, 'create-16')
    assert.equal(created.isError, false)
    const askOnce = async (label: string): Promise<string> => {
      const beforeA = steeredA.length
      const beforeB = steeredB.length
      const pending = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: `${label} 提问` }] }, `ask-16-${label}`)
      await waitFor(() => steeredA.length > beforeA || steeredB.length > beforeB, `${label} 通知到达`)
      const message = steeredA.length > beforeA ? steeredA[steeredA.length - 1] : steeredB[steeredB.length - 1]
      const questionId = questionIdOf(messageText(message))
      const answerer = steeredA.length > beforeA ? sourceA : sourceB
      await runTool(h.tools, sessionAgent(answerer, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: [], custom: label }] }, `answer-16-${label}`)
      const result = await pending
      assert.equal(result.isError, false)
      assert.deepEqual(result.value, { answers: [{ id: 'q', selected: [], custom: label }] })
      return answerer
    }
    assert.equal(await askOnce('首次'), sourceA)

    failNextPrompt = true
    const failedReuse = await runTool(h.tools, sessionAgent(sourceB, 'orch-assistant'), 'assistant_create_coordinator', { task: '失败的复用重试', reuse_session_id: target }, 'reuse-fail-16')
    assert.equal(failedReuse.isError, false)
    assert.ok(resultText(failedReuse).includes('投递任务失败'), resultText(failedReuse))
    assert.equal(await askOnce('失败重试后'), sourceA, '失败重试回滚后旧成功边仍归属原助理')

    failNextPrompt = false
    const reuseOk = await runTool(h.tools, sessionAgent(sourceB, 'orch-assistant'), 'assistant_create_coordinator', { task: '成功的复用续派', reuse_session_id: target }, 'reuse-ok-16')
    assert.equal(reuseOk.isError, false)
    assert.ok(resultText(reuseOk).includes('reused'), resultText(reuseOk))
    assert.equal(await askOnce('成功复用后'), sourceB, '成功复用后最新派发者生效')
    assert.equal(h.askCalls.count, 0)
  } finally {
    await h.close()
  }
})

test('内核把转发装在写任务门禁与受管守卫外层：受管执行者在非 Git 目录提问不被后检拒绝，且 pending 期间同根其它受管工具照常完成', async () => {
  {
    const source = 'assistant-kernel-17a'
    const target = 'executor-kernel-17a'
    appendBinding(source, target)
    const steered: unknown[] = []
    const h = await createHarness({ install: false, live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) } })
    applyKernel(h.app)
    try {
      const nonGit = tempDir('orch-qf-nongit-')
      const pending = runTool(h.tools, sessionAgent(target, 'orch-executor', { cwd: nonGit }), 'ask_user_question', { questions: [{ id: 'q', question: '非 Git 目录的执行者要确认' }] }, 'kernel-ask-nongit')
      await waitFor(() => steered.length === 1, '非 Git 目录下仍被外层拦截并投递')
      assert.equal(h.askCalls.count, 0, '命中转发后不得进入写域后检，也不得进入宿主 ask 本体')
      const questionId = questionIdOf(messageText(steered[0]))
      await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: [], custom: '确认' }] }, 'kernel-answer-nongit')
      const result = await pending
      assert.equal(result.isError, false, `外层拦截不应被 ORCH_POSTCHECK_UNAVAILABLE 拒绝：${resultText(result)}`)
      assert.deepEqual(result.value, { answers: [{ id: 'q', selected: [], custom: '确认' }] })
    } finally {
      await h.close()
    }
  }
  {
    const root = tempDir('orch-qf-repo-')
    const repo = join(root, 'repo')
    mkdirSync(repo, { recursive: true })
    const git = (args: readonly string[]): void => {
      const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
      assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
    }
    git(['init', '-q', '-b', 'main'])
    writeFileSync(join(repo, '.gitignore'), '.dsh-orch/\n', 'utf8')
    writeFileSync(join(repo, 'README.md'), '# repo\n', 'utf8')
    git(['add', '.gitignore', 'README.md'])
    git(['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'])

    const source = 'assistant-kernel-17b'
    const target = 'executor-kernel-17b'
    appendBinding(source, target)
    const steered: unknown[] = []
    const h = await createHarness({ install: false, live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) } })
    applyKernel(h.app)
    try {
      let probeCalls = 0
      h.tools.register({
        name: 'probe_managed_work',
        description: '受管角色可取锁执行的测试工具',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: { schema: { type: 'string' }, render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }] },
        async execute(): Promise<string> { probeCalls += 1; return 'probe-ok' },
      })
      const executor = sessionAgent(target, 'orch-executor', { cwd: repo })
      const observer = sessionAgent('explorer-kernel-17b', 'orch-explorer', { cwd: repo })
      const pending = runTool(h.tools, executor, 'ask_user_question', { questions: [{ id: 'q', question: '受管执行者挂起时不应占根锁' }] }, 'kernel-ask-lock')
      await waitFor(() => steered.length === 1, '主会话收到通知')
      assert.equal(h.askCalls.count, 0)
      const probe = await Promise.race([
        runTool(h.tools, observer, 'probe_managed_work', {}, 'probe-work-1'),
        sleep(1500).then(() => { throw new Error('另一受管工具被挂起中的提问阻塞：转发等待仍占着根锁') }),
      ])
      assert.equal(probe.isError, false, resultText(probe))
      assert.ok(resultText(probe).includes('probe-ok'))
      assert.equal(probeCalls, 1)
      const questionId = questionIdOf(messageText(steered[0]))
      await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: [], custom: '不占锁' }] }, 'kernel-answer-lock')
      const result = await pending
      assert.equal(result.isError, false)
      assert.deepEqual(result.value, { answers: [{ id: 'q', selected: [], custom: '不占锁' }] })
    } finally {
      await h.close()
    }
  }
})

test('无账本且未登记的问题不拦截：原始 next() 正常执行并返回宿主回答', async () => {
  const saved = process.env.DSH_HOME
  process.env.DSH_HOME = join(tempDir('orch-qf-empty-home-'), 'home')
  const h = await createHarness({ live: {} })
  try {
    const result = await runTool(h.tools, sessionAgent('unregistered-coord', 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: '没有账本时本地问' }] }, 'empty-ledger-ask')
    assert.equal(result.isError, false)
    assert.deepEqual(result.value, { answers: [{ id: 'q', selected: [], custom: '宿主本地回答' }] })
    assert.equal(h.askCalls.count, 1)
    assert.equal(h.prompts.length, 0)
  } finally {
    await h.close()
    if (saved === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = saved
  }
})

test('助手回答工具在畸形入参下不崩溃：缺 question_id 或 answers 非数组时返回可读错误，不结算任何问题', async () => {
  const source = 'assistant-malformed-19'
  const target = 'coord-19'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({ live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) } })
  try {
    const pending = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: '畸形入参不能结算' }] }, 'malformed-ask')
    await waitFor(() => steered.length === 1, '通知到达')
    const questionId = questionIdOf(messageText(steered[0]))
    for (const bad of [{ answers: [] }, { question_id: questionId, answers: 'not-an-array' }, { question_id: questionId, answers: 'oops' }]) {
      const result = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', bad, `malformed-${Math.random()}`)
      assert.equal(result.isError, false)
      assert.ok(resultText(result).includes('参数非法'), `畸形入参应返回可读错误：${resultText(result)}`)
    }
    const state = await Promise.race([pending.then(() => 'settled'), sleep(30).then(() => 'pending')])
    assert.equal(state, 'pending')
    const good = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers: [{ id: 'q', selected: [] }] }, 'malformed-good')
    assert.ok(resultText(good).includes('已把回答回传'))
    const result = await pending
    assert.deepEqual(result.value, { answers: [{ id: 'q', selected: [] }] }, '用户真实跳过（selected:[]）原样保留')
  } finally {
    await h.close()
  }
})

test('回传答案按 pending 原题 options/multiSelect/custom 语义整批校验：非法批次全部拒绝并保留 pending，合法单选/多选/custom 按原生回流', async () => {
  const source = 'assistant-b1-21'
  const target = 'coord-b1-21'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({ live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) } })
  try {
    const questions = [
      { id: 'single', question: '单选：选一个方案', options: [{ label: '方案甲' }, { label: '方案乙' }] },
      { id: 'multi', question: '多选：可多选', options: [{ label: '选项一' }, { label: '选项二' }, { label: '选项三' }], multi_select: true },
      { id: 'free', question: '没有选项的自由题' },
    ]
    const pending = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions }, 'b1-call')
    await waitFor(() => steered.length === 1, '通知到达')
    const questionId = questionIdOf(messageText(steered[0]))
    const answer = (answers: unknown[], callId: string) =>
      runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', { question_id: questionId, answers }, callId)

    const invalid: Array<[string, unknown[], string]> = [
      ['单选给两个标签', [{ id: 'single', selected: ['方案甲', '方案乙'] }, { id: 'multi', selected: ['选项一'] }, { id: 'free', selected: [] }], '单选题'],
      ['单选 custom 与 selected 并存', [{ id: 'single', selected: ['方案甲'], custom: '其他' }, { id: 'multi', selected: ['选项一'] }, { id: 'free', selected: [] }], '互斥'],
      ['多选重复标签', [{ id: 'single', selected: ['方案甲'] }, { id: 'multi', selected: ['选项一', '选项一'] }, { id: 'free', selected: [] }], '重复'],
      ['选项外标签', [{ id: 'single', selected: ['方案甲'] }, { id: 'multi', selected: ['选项一', '不存在'] }, { id: 'free', selected: [] }], '选项之外'],
      ['无选项题带 selected', [{ id: 'single', selected: ['方案甲'] }, { id: 'multi', selected: ['选项一'] }, { id: 'free', selected: ['自由回答'] }], '没有 options'],
      ['空 custom', [{ id: 'single', selected: ['方案甲'] }, { id: 'multi', selected: ['选项一'] }, { id: 'free', selected: [], custom: '' }], 'custom 为空'],
      ['纯空白 custom', [{ id: 'single', selected: ['方案甲'] }, { id: 'multi', selected: ['选项一'] }, { id: 'free', selected: [], custom: '   ' }], 'custom 为空'],
    ]
    for (const [index, [label, answers, expected]] of invalid.entries()) {
      const result = await answer(answers, `b1-bad-${index}`)
      assert.equal(result.isError, false)
      const text = resultText(result)
      assert.ok(text.includes('未结算'), `${label} 必须整批拒绝：${text}`)
      assert.ok(text.includes(expected), `${label} 的错误应说明规则「${expected}」：${text}`)
      assert.equal(text.includes('已把回答回传'), false, `${label} 不得部分结算`)
    }
    const state = await Promise.race([pending.then(() => 'settled'), sleep(40).then(() => 'pending')])
    assert.equal(state, 'pending', '所有非法批次都不得结算原调用')
    assert.equal(steered.length, 1, '拒绝回传不得重复通知主会话')

    const good = await answer([
      { id: 'single', selected: ['方案甲'] },
      { id: 'multi', selected: ['选项一', '选项三'] },
      { id: 'free', selected: [], custom: '自由回答' },
    ], 'b1-good')
    assert.ok(resultText(good).includes('已把回答回传'), resultText(good))
    const result = await pending
    assert.equal(result.isError, false)
    assert.deepEqual(result.value, { answers: [
      { id: 'single', selected: ['方案甲'] },
      { id: 'multi', selected: ['选项一', '选项三'] },
      { id: 'free', selected: [], custom: '自由回答' },
    ] })

    const pending2 = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions }, 'b1-call-2')
    await waitFor(() => steered.length === 2, '第二个通知到达')
    const questionId2 = questionIdOf(messageText(steered[1]))
    const good2 = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', {
      question_id: questionId2,
      answers: [
        { id: 'free', selected: [] },
        { id: 'multi', selected: ['选项二'], custom: '  多选补充  ' },
        { id: 'single', selected: [], custom: '  自定义单选  ' },
      ],
    }, 'b1-good-2')
    assert.ok(resultText(good2).includes('已把回答回传'), resultText(good2))
    const result2 = await pending2
    assert.equal(result2.isError, false)
    assert.deepEqual(result2.value, { answers: [
      { id: 'single', selected: [], custom: '自定义单选' },
      { id: 'multi', selected: ['选项二'], custom: '多选补充' },
      { id: 'free', selected: [] },
    ] }, 'custom 按原生 trim；单选自定义覆盖选项、多选 custom 可与已选并存、无选项只能 custom 或跳过')
  } finally {
    await h.close()
  }
})

test('推荐选项后缀按宿主 Web 提交语义校验：剥离后的标签与原标签都接受，不误伤原生答案', async () => {
  const source = 'assistant-b1-rec-22'
  const target = 'coord-b1-rec-22'
  appendBinding(source, target)
  const steered: unknown[] = []
  const h = await createHarness({ live: { [source]: liveSteerAgent(source, 'orch-assistant', steered) } })
  try {
    const questions = [
      { id: 'rec', question: '采用推荐方案吗？', options: [{ label: '方案甲 (Recommended)' }, { label: '方案乙' }] },
      { id: 'free', question: '补充说明' },
    ]
    const first = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions }, 'rec-call-1')
    await waitFor(() => steered.length === 1, '首个通知到达')
    const firstId = questionIdOf(messageText(steered[0]))
    const stripped = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', {
      question_id: firstId,
      answers: [{ id: 'rec', selected: ['方案甲'] }, { id: 'free', selected: [] }],
    }, 'rec-answer-stripped')
    assert.ok(resultText(stripped).includes('已把回答回传'), resultText(stripped))
    const firstResult = await first
    assert.equal(firstResult.isError, false)
    assert.deepEqual(firstResult.value, { answers: [{ id: 'rec', selected: ['方案甲'] }, { id: 'free', selected: [] }] })

    const second = runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions }, 'rec-call-2')
    await waitFor(() => steered.length === 2, '第二个通知到达')
    const secondId = questionIdOf(messageText(steered[1]))
    const exact = await runTool(h.tools, sessionAgent(source, 'orch-assistant'), 'assistant_answer_question', {
      question_id: secondId,
      answers: [{ id: 'rec', selected: ['方案甲 (Recommended)'] }, { id: 'free', selected: [], custom: '说明' }],
    }, 'rec-answer-exact')
    assert.ok(resultText(exact).includes('已把回答回传'), resultText(exact))
    const secondResult = await second
    assert.equal(secondResult.isError, false)
    assert.deepEqual(secondResult.value, { answers: [{ id: 'rec', selected: ['方案甲 (Recommended)'] }, { id: 'free', selected: [], custom: '说明' }] })
  } finally {
    await h.close()
  }
})

test('超时后迟到投递不产生幽灵通知：resolveAgent 晚到不再 steer，controller.prompt 的投递信号随超时中止', async () => {
  {
    const source = 'assistant-ghost-resolve-23'
    const target = 'coord-ghost-resolve-23'
    appendBinding(source, target)
    const steered: unknown[] = []
    const h = await createHarness({
      live: {},
      timeoutMs: 25,
      resolveAgent: async id => {
        await sleep(80)
        return { agent: liveSteerAgent(id, 'orch-assistant', steered) }
      },
    })
    const keepAlive = setInterval(() => {}, 10)
    try {
      const result = await runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: '迟到的冷恢复不应通知' }] }, 'ghost-resolve')
      assert.equal(result.isError, true)
      assert.ok(resultText(result).includes('等待主会话超时'))
      await sleep(100)
      assert.equal(steered.length, 0, '超时后 resolveAgent 才返回的 Agent 不得再收到通知')
      assert.equal(h.prompts.length, 0, 'resolveAgent 成功路径不应退回 prompt')
    } finally {
      clearInterval(keepAlive)
      await h.close()
    }
  }
  {
    const source = 'assistant-ghost-prompt-23'
    const target = 'coord-ghost-prompt-23'
    appendBinding(source, target)
    let abortedBeforeAdmission = false
    const h = await createHarness({
      live: {},
      timeoutMs: 25,
      resolveAgent: async () => ({ error: { code: 'session/not-found' } }),
      prompt: async (_request, signal) => {
        // 模拟宿主尚未入箱的准入阶段：撤回依赖投递信号被中止；一旦超时，本次调用主动放弃入箱。
        try {
          await new Promise<void>((resolve, reject) => {
            const timer = setTimeout(resolve, 120)
            signal.addEventListener('abort', () => {
              clearTimeout(timer)
              reject(new Error('delivery aborted'))
            }, { once: true })
          })
        } catch (error) {
          abortedBeforeAdmission = signal.aborted
          throw error
        }
      },
    })
    const keepAlive = setInterval(() => {}, 10)
    try {
      const result = await runTool(h.tools, sessionAgent(target, 'orch-coordinator'), 'ask_user_question', { questions: [{ id: 'q', question: '迟到的 prompt 不应产生通知' }] }, 'ghost-prompt')
      assert.equal(result.isError, true)
      assert.ok(resultText(result).includes('等待主会话超时'))
      await sleep(40)
      assert.equal(h.prompts.length, 1, '应恰好尝试一次 prompt 投递')
      assert.equal(abortedBeforeAdmission, true, '超时后投递信号应已中止，宿主准入阶段可据此放弃入箱')
    } finally {
      clearInterval(keepAlive)
      await h.close()
    }
  }
})
