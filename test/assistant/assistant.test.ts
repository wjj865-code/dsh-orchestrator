import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../../src/assistant.ts'
import { apply as applyKernel } from '../../src/index.ts'
import { renderReportInstruction, selectMessageTemplate } from '../../src/communication.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { readSentinelBindings, sentinelBindingsPath } from '../../src/dispatch-ledger.ts'
import { tempDir } from '../helpers.ts'

const previousAssistantDshHome = process.env.DSH_HOME
const assistantDshHome = tempDir('orch-assistant-dsh-')
process.env.DSH_HOME = assistantDshHome
after(() => {
  if (previousAssistantDshHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousAssistantDshHome
})

type AssistantCtx = Parameters<typeof apply>[0]
type AssistantTool = Parameters<AssistantCtx['tools']['register']>[0]

interface PromptCall {
  request: {
    sessionId: string
    mode: 'queue' | 'steer'
    content: Array<{ type: 'text'; text: string }>
  }
  signal: AbortSignal
}

interface LiveAgentState {
  readonly id: string
  readonly status: 'idle' | 'running'
  readonly origin?: 'subagent' | 'side' | 'rewind'
}

const workspaceRows = [
  { id: 'ws-orch', title: 'dsh-orchestrator', path: 'C:\\work\\dsh-orchestrator' },
  { id: 'ws-web', title: 'web', path: 'C:\\work\\web' },
]

interface SetupOptions {
  promptError?: Error
  promptFailures?: number
  permissionError?: Error
  withoutPermissionService?: boolean
  sessionQuery?: unknown
  agents?: unknown
  config?: Record<string, unknown>
  onCreate?: (request: { workspaceId?: string; agentPreset?: string }, index: number) => Promise<void> | void
  onPrompt?: (sessionId: string) => Promise<void> | void
}

function setup(rows = workspaceRows, options: SetupOptions = {}) {
  const tools = new Map<string, AssistantTool>()
  const created: Array<{ workspaceId?: string; cwd?: string; agentPreset?: string }> = []
  const renamed: Array<{ sessionId: string; title: string }> = []
  const prompts: PromptCall[] = []
  const permissionCalls: Array<{ sessionId: string; preset: string }> = []
  const serviceReads: string[] = []
  const order: string[] = []
  const live = new Map<string, LiveAgentState>()
  const liveSnapshot = (state: LiveAgentState) => ({
    id: state.id,
    status: state.status,
    session: { id: state.id, header: state.origin === undefined ? {} : { origin: state.origin } },
  })
  const defaultAgents = {
    list: () => [...live.values()].map(liveSnapshot),
    get: (id: string) => {
      const state = live.get(id)
      return state === undefined ? undefined : liveSnapshot(state)
    },
  }
  let promptFailuresLeft = options.promptFailures ?? Number.POSITIVE_INFINITY
  let createCount = 0
  const permissionPresets = {
    async setPreset(request: { sessionId: string; preset: string }) {
      order.push('setPreset')
      if (options.permissionError !== undefined) throw options.permissionError
      permissionCalls.push(request)
      return { currentValue: request.preset }
    },
  }
  const ctx = {
    tools: {
      register(tool: AssistantTool) {
        tools.set(tool.name, tool)
        return () => {}
      },
    },
    sessionController: {
      async create(request: { workspaceId?: string; cwd?: string; agentPreset?: string }) {
        created.push(request)
        createCount += 1
        const sessionId = `coordinator-${createCount}`
        await options.onCreate?.(request, createCount)
        return { sessionId }
      },
      async rename(request: { sessionId: string; title: string }) {
        renamed.push(request)
      },
      async prompt(request: PromptCall['request'], signal: AbortSignal) {
        // 模拟真实宿主远程门面：第二参必须是 AbortSignal，且第一行做取消检查。
        signal.throwIfAborted()
        order.push('prompt')
        prompts.push({ request, signal })
        if (options.promptError !== undefined && promptFailuresLeft > 0) {
          promptFailuresLeft -= 1
          throw options.promptError
        }
        await options.onPrompt?.(request.sessionId)
      },
    },
    workspaceRegistry: { list: () => rows },
    effect: (register: () => () => void) => register(),
    get: (name: string) => {
      serviceReads.push(name)
      if (name === 'worktrees') throw new Error(`不应读取宿主 ${name} 服务`)
      if (name === 'agents') return 'agents' in options ? options.agents : defaultAgents
      if (name === 'sessionQuery') return options.sessionQuery
      return name === 'permissionPresets' && options.withoutPermissionService !== true ? permissionPresets : undefined
    },
  } as unknown as AssistantCtx
  if (options.config !== undefined) applyKernel(ctx, options.config)
  apply(ctx)
  const exec = { agent: { id: 'assistant-1' }, signal: new AbortController().signal }
  const call = async (name: string, args: unknown = {}, override = exec): Promise<string> => {
    const tool = tools.get(name)
    assert.ok(tool, `missing tool: ${name}`)
    // 单测只造宿主调用入参里用到的字段，其余执行身份由平台提供。
    return String(await tool.execute(args, override as unknown as ToolRunContext))
  }
  return { tools, created, renamed, prompts, permissionCalls, serviceReads, order, live, call, exec }
}

const promptText = (prompts: readonly PromptCall[], index = 0): string =>
  prompts[index]?.request.content[0]?.text ?? ''

interface ToolCall {
  readonly args: Record<string, unknown>
  readonly index: number
}

const toolCalls = (text: string, name: string): ToolCall[] => {
  const pattern = new RegExp(`${name}\\(\\s*(\\{[^{}]*\\})\\s*\\)`, 'g')
  return [...text.matchAll(pattern)].map(match => {
    const literal = (match[1] ?? '').replace(/([{,]\s*)([A-Za-z_$][\w$]*)\s*:/g, '$1"$2":')
    return {
      args: JSON.parse(literal) as Record<string, unknown>,
      index: match.index ?? -1,
    }
  })
}

const oneToolCall = (text: string, name: string): ToolCall => {
  const calls = toolCalls(text, name)
  assert.equal(calls.length, 1, `expected one ${name} call`)
  const call = calls[0]
  assert.ok(call)
  return call
}

const assertReportTemplate = (text: string, preset: string | undefined): { args: Record<string, unknown>; index: number } => {
  const template = selectMessageTemplate(preset === undefined ? {} : { preset })
  const report = oneToolCall(text, 'session_send_message')
  const message = String(report.args.message)
  assert.ok(message.includes(template.name), `缺少回报模板名 ${template.name}`)
  assert.ok(message.startsWith(`【${template.name}】任务：…；`), `动态回报首字段必须是可选任务：${message}`)
  assert.match(message, /可选项（任务/, '可选任务项须在可省略提示中')
  let last = -1
  for (const field of template.fields) {
    const at = message.indexOf(`${field}：`, last + 1)
    assert.ok(at > last, `模板 ${template.name} 字段 ${field} 缺失或顺序错误：${message}`)
    last = at
  }
  return report
}

test('assistant_list_workspaces 返回 id/标题/路径，不猜测工作区', async () => {
  const { call } = setup()
  const rows = JSON.parse(await call('assistant_list_workspaces')) as unknown
  assert.deepEqual(rows, workspaceRows)
})

test('assistant_create_coordinator 按 workspace_id 新建协调者并动态追加〈交付汇报〉要求', async () => {
  const { call, created, renamed, prompts, permissionCalls, order } = setup()
  const task = '修复构建失败'
  const raw = await call('assistant_create_coordinator', {
    task,
    workspace_id: 'ws-orch',
    title: '修复构建',
  })
  const result = JSON.parse(raw) as { sessionId: string; cwd: string; title: string; reused: boolean; permission: string; worktree?: unknown }
  assert.deepEqual(created, [{ workspaceId: 'ws-orch', agentPreset: 'orch-coordinator' }])
  assert.deepEqual(renamed, [{ sessionId: 'coordinator-1', title: '修复构建' }])
  assert.deepEqual(permissionCalls, [{ sessionId: 'coordinator-1', preset: 'danger-full-access' }])
  assert.deepEqual(order, ['setPreset', 'prompt'])
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]?.request.sessionId, 'coordinator-1')
  assert.equal(prompts[0]?.request.mode, 'queue')
  const text = promptText(prompts)
  assert.ok(text.includes(task))
  const report = assertReportTemplate(text, 'orch-coordinator')
  assert.equal(report.args.session_id, 'assistant-1')
  assert.ok(text.indexOf(task) < report.index)
  assert.ok(prompts[0]?.signal instanceof AbortSignal)
  assert.equal(result.sessionId, 'coordinator-1')
  assert.equal(result.reused, false)
  assert.equal(result.cwd, 'C:\\work\\dsh-orchestrator')
  assert.equal(result.permission, 'danger-full-access')
  assert.equal('worktree' in result, false)
})

test('新建协调者未传 isolation：先查分支，按占位模板进入并启动编排，再投递正文，最后向调用方汇报', async () => {
  const { call, prompts } = setup()
  const task = '修复构建失败'
  await call('assistant_create_coordinator', { task, workspace_id: 'ws-orch' }, {
    agent: { id: 'assistant-7' },
    signal: new AbortController().signal,
  })
  const text = promptText(prompts)
  const branchesAt = text.indexOf('workspace_active_branches')
  const enter = oneToolCall(text, 'enter_worktree')
  const start = oneToolCall(text, 'orch_mode')
  const report = oneToolCall(text, 'session_send_message')
  assert.ok(branchesAt >= 0)
  assert.deepEqual(enter.args, { name: '<type>/<slug>', from: '<base>' })
  assert.deepEqual(start.args, { action: 'start' })
  assert.equal(report.args.session_id, 'assistant-7')
  assert.ok(branchesAt < enter.index)
  assert.ok(enter.index < start.index)
  assert.ok(start.index < text.indexOf(task))
  assert.ok(text.indexOf(task) < report.index)
})

test('权限切换失败时仍投递任务，并回报保持默认权限', async () => {
  const { call, prompts } = setup(workspaceRows, { permissionError: new Error('preset unknown') })
  const result = JSON.parse(await call('assistant_create_coordinator', { task: '修复构建失败', workspace_id: 'ws-orch' })) as {
    permission: string
    permissionWarning?: string
  }
  assert.equal(prompts.length, 1)
  assert.equal(result.permission, 'default')
  assert.match(result.permissionWarning ?? '', /preset unknown/)
})

test('宿主没有 permissionPresets 时仍投递任务', async () => {
  const { call, prompts } = setup(workspaceRows, { withoutPermissionService: true })
  const result = JSON.parse(await call('assistant_create_coordinator', { task: '修复构建失败', workspace_id: 'ws-orch' })) as {
    permission: string
    permissionWarning?: string
  }
  assert.equal(prompts.length, 1)
  assert.equal(result.permission, 'default')
  assert.match(result.permissionWarning ?? '', /permissionPresets 不可用/)
})

test('assistant_create_coordinator 用 reuse_session_id 复用已有会话，不改其权限、不追加隔离块并回退〈通用回报〉', async () => {
  const { call, created, prompts, permissionCalls } = setup()
  const result = JSON.parse(await call('assistant_create_coordinator', {
    task: '继续修',
    reuse_session_id: 'coordinator-old',
  })) as { sessionId: string; reused: boolean }
  assert.deepEqual(created, [])
  assert.deepEqual(permissionCalls, [])
  assert.equal(prompts[0]?.request.sessionId, 'coordinator-old')
  const text = promptText(prompts)
  assert.ok(text.startsWith('继续修'))
  const report = assertReportTemplate(text, undefined)
  assert.equal(report.args.session_id, 'assistant-1')
  assert.ok(text.indexOf('继续修') < report.index)
  assert.equal(toolCalls(text, 'enter_worktree').length, 0)
  assert.equal(toolCalls(text, 'orch_mode').length, 0)
  assert.equal(text.includes('workspace_active_branches'), false)
  assert.deepEqual(result, { sessionId: 'coordinator-old', reused: true })
})

test('agent_preset 指定 explorer / executor 时按该 preset 创建会话并按目标模板追加〈探索回报〉/〈执行回报〉', async () => {
  const { call, created, prompts } = setup()
  await call('assistant_create_coordinator', { task: '查 package.json 版本', workspace_id: 'ws-orch', agent_preset: 'orch-explorer' })
  await call('assistant_create_coordinator', { task: '改一个函数名', workspace_id: 'ws-orch', agent_preset: 'orch-executor' })
  assert.deepEqual(created, [
    { workspaceId: 'ws-orch', agentPreset: 'orch-explorer' },
    { workspaceId: 'ws-orch', agentPreset: 'orch-executor' },
  ])
  assert.equal(prompts.length, 2)
  assertReportTemplate(promptText(prompts, 0), 'orch-explorer')
  assertReportTemplate(promptText(prompts, 1), 'orch-executor')
})

test('非法 agent_preset 在创建会话前报错并列出允许值', async () => {
  const { call, created, prompts } = setup()
  const message = await call('assistant_create_coordinator', { task: 'x', workspace_id: 'ws-orch', agent_preset: 'orch-assistant' })
  assert.match(message, /参数非法/)
  assert.match(message, /agent_preset/)
  for (const allowed of ['orch-coordinator', 'orch-explorer', 'orch-executor']) assert.match(message, new RegExp(allowed))
  assert.deepEqual(created, [])
  assert.deepEqual(prompts, [])
})

test('isolation 仅用于新建 orch-coordinator / orch-executor：reuse 与 explorer 传 isolation 报参数错误且不建会话', async () => {
  const { call, created, prompts } = setup()
  const cases: Array<{ args: Record<string, unknown>; label: string; pattern: RegExp }> = [
    { args: { task: '继续修', reuse_session_id: 'coordinator-old', isolation: { name: 'fix/x' } }, label: 'reuse', pattern: /isolation/ },
    { args: { task: '查版本', workspace_id: 'ws-orch', agent_preset: 'orch-explorer', isolation: { name: 'fix/x' } }, label: 'explorer', pattern: /isolation/ },
  ]
  for (const { args, label, pattern } of cases) {
    const message = await call('assistant_create_coordinator', args)
    assert.match(message, /参数非法/, label)
    assert.match(message, pattern, label)
    assert.match(message, /orch-coordinator|orch-executor|isolation/, label)
  }
  assert.deepEqual(created, [])
  assert.deepEqual(prompts, [])
})

test('isolation 严格校验：缺 name、空或非字符串 name/from、额外字段都被拒绝且不建会话', async () => {
  const { call, created, prompts } = setup()
  const invalid: Array<{ isolation: Record<string, unknown>; field: RegExp }> = [
    { isolation: { from: 'main' }, field: /isolation\.name/ },
    { isolation: { name: '   ' }, field: /isolation\.name/ },
    { isolation: { name: 'fix/x', branch: 'main' }, field: /branch/ },
    { isolation: { name: 'fix/x', from: 42 }, field: /isolation\.from/ },
    { isolation: { name: 'fix/x', from: '   ' }, field: /isolation\.from/ },
  ]
  for (const { isolation, field } of invalid) {
    const message = await call('assistant_create_coordinator', {
      task: '改一下', workspace_id: 'ws-orch', agent_preset: 'orch-coordinator', isolation,
    })
    assert.match(message, /参数非法/)
    assert.match(message, field)
  }
  assert.deepEqual(created, [])
  assert.deepEqual(prompts, [])
})

test('互斥参数由可辨识联合拒绝：reuse 与 agent_preset 不能并存', async () => {
  const { call, created, prompts } = setup()
  const presetWithReuse = await call('assistant_create_coordinator', {
    task: '继续修', reuse_session_id: 'coordinator-old', agent_preset: 'orch-executor',
  })
  assert.match(presetWithReuse, /参数非法/)
  assert.match(presetWithReuse, /agent_preset/)
  assert.deepEqual(created, [])
  assert.deepEqual(prompts, [])
})

test('旧 worktree_branch / base_branch 参数被 strict schema 拒绝且不建会话', async () => {
  const { call, created, prompts } = setup()
  const oldWorktree = await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-orch', agent_preset: 'orch-coordinator', worktree_branch: 'fix/login-retry',
  })
  assert.match(oldWorktree, /参数非法/)
  assert.match(oldWorktree, /worktree_branch/)
  const oldBase = await call('assistant_create_coordinator', {
    task: '继续修', reuse_session_id: 'coordinator-old', base_branch: 'main',
  })
  assert.match(oldBase, /参数非法/)
  assert.match(oldBase, /base_branch/)
  assert.deepEqual(created, [])
  assert.deepEqual(prompts, [])
})

test('非法 workspace_id 返回可选路径且不创建会话', async () => {
  const { call, created } = setup()
  const message = await call('assistant_create_coordinator', { task: '改一下那个项目', workspace_id: 'ws-nope' })
  assert.match(message, /工作区不在已登记列表中/)
  assert.match(message, /C:\\work\\web/)
  assert.deepEqual(created, [])
})

test('只接受 workspace_id：cwd 参数被可辨识联合拒绝', async () => {
  const { call, created, prompts } = setup()
  const message = await call('assistant_create_coordinator', {
    task: 'x', cwd: 'C:\\work\\dsh-orchestrator',
  })
  assert.match(message, /参数非法/)
  assert.match(message, /cwd/)
  const both = await call('assistant_create_coordinator', {
    task: 'x', workspace_id: 'ws-orch', cwd: 'C:\\work\\dsh-orchestrator',
  })
  assert.match(both, /参数非法/)
  assert.match(both, /cwd/)
  assert.deepEqual(created, [])
  assert.deepEqual(prompts, [])
})

test('复用优先：带 reuse_session_id 时忽略工作区参数，不新建会话', async () => {
  const { call, created, prompts } = setup()
  const result = JSON.parse(await call('assistant_create_coordinator', {
    task: '继续修',
    workspace_id: 'ws-orch',
    reuse_session_id: 'coordinator-old',
  })) as { sessionId: string; reused: boolean }
  assert.deepEqual(created, [])
  assert.equal(prompts[0]?.request.sessionId, 'coordinator-old')
  assert.deepEqual(result, { sessionId: 'coordinator-old', reused: true })
})

test('缺少 task 返回参数错误', async () => {
  const { call } = setup()
  assert.match(await call('assistant_create_coordinator', { workspace_id: 'ws-orch' }), /参数非法/)
})

test('工作区列表最多返回 100 条', async () => {
  const rows = Array.from({ length: 101 }, (_, index) => ({
    id: `ws-${index}`,
    title: `项目 ${index}`,
    path: `C:\\work\\${index}`,
  }))
  const { call } = setup(rows)
  const listed = JSON.parse(await call('assistant_list_workspaces')) as unknown[]
  assert.equal(listed.length, 100)
})

test('prompt 使用调用方的 AbortSignal', async () => {
  const { call, prompts } = setup()
  const signal = new AbortController().signal
  await call('assistant_create_coordinator', { task: '继续修', reuse_session_id: 'coordinator-old' }, {
    agent: { id: 'assistant-1' },
    signal,
  })
  assert.equal(prompts[0]?.signal, signal)
})

test('create 成功后投递失败返回 sessionId 与重试提示', async () => {
  const { call, created } = setup(workspaceRows, { promptError: new Error('inbox closed') })
  const message = await call('assistant_create_coordinator', { task: '修复构建失败', workspace_id: 'ws-orch' })
  assert.equal(created.length, 1)
  assert.match(message, /coordinator-1/)
  assert.match(message, /reuse_session_id/)
  assert.match(message, /inbox closed/)
})

test('新建协调者带 isolation.from：任务消息先给准确的 enter_worktree 调用并启动编排，再给正文，最后汇报', async () => {
  const { call, prompts, created } = setup()
  const task = '改一下'
  const raw = await call('assistant_create_coordinator', {
    task,
    workspace_id: 'ws-orch',
    isolation: { name: 'fix/login-retry', from: 'feat/base' },
  })
  const result = JSON.parse(raw) as Record<string, unknown>
  assert.equal('worktree' in result, false)
  assert.deepEqual(created, [{ workspaceId: 'ws-orch', agentPreset: 'orch-coordinator' }])
  const text = promptText(prompts)
  const enter = oneToolCall(text, 'enter_worktree')
  const start = oneToolCall(text, 'orch_mode')
  const report = oneToolCall(text, 'session_send_message')
  assert.deepEqual(enter.args, { name: 'fix/login-retry', from: 'feat/base' })
  assert.deepEqual(start.args, { action: 'start' })
  assert.equal(report.args.session_id, 'assistant-1')
  assert.ok(enter.index < start.index)
  assert.ok(start.index < text.indexOf(task))
  assert.ok(text.indexOf(task) < report.index)
})

test('新建协调者 isolation 无 from：实际 enter_worktree 只传 name，不带 from 字段', async () => {
  const { call, prompts } = setup()
  await call('assistant_create_coordinator', {
    task: '继续改',
    workspace_id: 'ws-orch',
    agent_preset: 'orch-coordinator',
    isolation: { name: 'fix/login-retry' },
  })
  const text = promptText(prompts)
  const enter = oneToolCall(text, 'enter_worktree')
  assert.deepEqual(enter.args, { name: 'fix/login-retry' })
  assert.equal('from' in enter.args, false)
})

test('任务正文按原样投递：多行、引号、反斜杠与缩进不被转义或改写', async () => {
  const { call, prompts } = setup()
  const task = '第一行：修复 "构建" 与 C:\\work\\a 路径\n第二行保留\n  第三行缩进'
  await call('assistant_create_coordinator', {
    task, workspace_id: 'ws-orch',
  })
  const text = promptText(prompts)
  assert.ok(text.includes(task))
  const report = oneToolCall(text, 'session_send_message')
  assert.equal(report.args.session_id, 'assistant-1')
  assert.ok(text.indexOf(task) < report.index)
})

test('isolation 入参 schema 仅声明字符串 name/from，name 必填、from 可选且不允许额外字段', () => {
  const { tools } = setup()
  const tool = tools.get('assistant_create_coordinator')
  assert.ok(tool)
  const params = tool.parameters as {
    properties?: {
      isolation?: {
        type?: string
        properties?: Record<string, { type?: string } | undefined>
        required?: string[]
        additionalProperties?: boolean
      }
    }
  }
  const isolation = params.properties?.isolation
  assert.ok(isolation)
  assert.equal(isolation.type, 'object')
  assert.deepEqual(Object.keys(isolation.properties ?? {}).sort(), ['from', 'name'])
  assert.equal(isolation.properties?.name?.type, 'string')
  assert.equal(isolation.properties?.from?.type, 'string')
  assert.deepEqual(isolation.required, ['name'])
  assert.equal(isolation.additionalProperties, false)
})

test('新建协调者带 isolation 投递失败：重试文案不承诺自动带隔离，指引把准确调用写进 task 正文最前', async () => {
  const { call } = setup(workspaceRows, { promptError: new Error('inbox closed') })
  const failed = await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-orch',
    isolation: { name: 'fix/login-retry', from: 'feat/base' },
  })
  assert.match(failed, /reuse 不能传 isolation/)
  assert.match(failed, /不会自动追加隔离指令/)
  assert.match(failed, /task 正文最前/)
  assert.ok(failed.includes('enter_worktree({ name: "fix/login-retry", from: "feat/base" })'))
})

test('新建协调者未传 isolation 投递失败：提示 reuse 不会追加隔离块，重试需在 task 正文最前写进入要求', async () => {
  const { call } = setup(workspaceRows, { promptError: new Error('inbox closed') })
  const failed = await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-orch',
  })
  assert.match(failed, /reuse 不会追加隔离块/)
  assert.match(failed, /也不会自动带隔离/)
  assert.match(failed, /task 正文最前/)
  assert.match(failed, /workspace_active_branches/)
  assert.match(failed, /enter_worktree\(\{ name, from \}\)/)
})

test('直派 executor 带 isolation.from：正文开头，随后准确的 enter_worktree 与写隔离安全规则，汇报最后', async () => {
  const { call, prompts, created } = setup()
  const task = '改一下'
  await call('assistant_create_coordinator', {
    task,
    workspace_id: 'ws-orch',
    agent_preset: 'orch-executor',
    isolation: { name: 'fix/login-retry', from: 'feat/base' },
  })
  assert.deepEqual(created, [{ workspaceId: 'ws-orch', agentPreset: 'orch-executor' }])
  const text = promptText(prompts)
  const enter = oneToolCall(text, 'enter_worktree')
  const report = oneToolCall(text, 'session_send_message')
  assert.ok(text.startsWith(task))
  assert.deepEqual(enter.args, { name: 'fix/login-retry', from: 'feat/base' })
  assert.equal(report.args.session_id, 'assistant-1')
  assert.ok(text.indexOf(task) < enter.index)
  assert.ok(enter.index < report.index)
  assert.match(text, /name[^。\n]*唯一/)
  assert.match(text, /同一 worktree[^。\n]*(?:不得|不能|禁止)[^。\n]*并发/)
})

test('直派 executor isolation 无 from：实际 enter_worktree 只带 name，不带 from 字段', async () => {
  const { call, prompts } = setup()
  const task = '继续改'
  await call('assistant_create_coordinator', {
    task,
    workspace_id: 'ws-orch',
    agent_preset: 'orch-executor',
    isolation: { name: 'fix/login-retry' },
  })
  const text = promptText(prompts)
  assert.ok(text.startsWith(task))
  const enter = oneToolCall(text, 'enter_worktree')
  assert.deepEqual(enter.args, { name: 'fix/login-retry' })
  assert.equal('from' in enter.args, false)
})

test('直派 executor 未传 isolation：正文开头，随后查分支并按占位模板进入，再给安全规则，汇报最后', async () => {
  const { call, prompts } = setup()
  const task = '改一下'
  await call('assistant_create_coordinator', {
    task, workspace_id: 'ws-orch', agent_preset: 'orch-executor',
  })
  const text = promptText(prompts)
  const branchesAt = text.indexOf('workspace_active_branches')
  const enter = oneToolCall(text, 'enter_worktree')
  const report = oneToolCall(text, 'session_send_message')
  assert.ok(text.startsWith(task))
  assert.ok(branchesAt >= 0)
  assert.deepEqual(enter.args, { name: '<type>/<slug>', from: '<base>' })
  assert.equal(report.args.session_id, 'assistant-1')
  assert.ok(text.indexOf(task) < branchesAt)
  assert.ok(branchesAt < enter.index)
  assert.ok(enter.index < report.index)
})

test('直派 executor 带 isolation 投递失败：指引 reuse 时把准确隔离调用写进 task 正文', async () => {
  const { call } = setup(workspaceRows, { promptError: new Error('inbox closed') })
  const failed = await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-orch', agent_preset: 'orch-executor',
    isolation: { name: 'fix/login-retry', from: 'feat/base' },
  })
  assert.match(failed, /reuse 不能传 isolation/)
  assert.match(failed, /task 正文/)
  assert.ok(failed.includes('enter_worktree({ name: "fix/login-retry", from: "feat/base" })'))
})

test('直派 executor 未传 isolation 投递失败：提示 reuse 重试时把 worktree 隔离要求写进 task 正文', async () => {
  const { call } = setup(workspaceRows, { promptError: new Error('inbox closed') })
  const failed = await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-orch', agent_preset: 'orch-executor',
  })
  assert.match(failed, /reuse 不会追加隔离块/)
  assert.match(failed, /task 正文写明 worktree 隔离要求/)
  assert.match(failed, /workspace_active_branches/)
  assert.match(failed, /enter_worktree\/create_worktree/)
})

test('explorer 不追加任何隔离块', async () => {
  const { call, prompts } = setup()
  const task = '查版本'
  await call('assistant_create_coordinator', { task, workspace_id: 'ws-orch', agent_preset: 'orch-explorer' })
  const text = promptText(prompts)
  assert.ok(text.startsWith(task))
  assert.equal(toolCalls(text, 'enter_worktree').length, 0)
  assert.equal(text.includes('workspace_active_branches'), false)
  const report = oneToolCall(text, 'session_send_message')
  assert.equal(report.args.session_id, 'assistant-1')
  assert.ok(text.indexOf(task) < report.index)
})

test('仅新建 explorer 的直派消息在通用回报要求后追加原生回传通道指引，其他路径不追加', async () => {
  const cases: Array<{ label: string; args: Record<string, unknown>; preset: string | undefined }> = [
    { label: 'explorer', args: { task: '查版本', workspace_id: 'ws-orch', agent_preset: 'orch-explorer' }, preset: 'orch-explorer' },
    { label: 'executor', args: { task: '改一下', workspace_id: 'ws-orch', agent_preset: 'orch-executor' }, preset: 'orch-executor' },
    { label: 'coordinator', args: { task: '修复构建失败', workspace_id: 'ws-orch' }, preset: 'orch-coordinator' },
    { label: 'reuse', args: { task: '继续修', reuse_session_id: 'coordinator-old' }, preset: undefined },
    { label: 'reuse-explorer', args: { task: '继续查', reuse_session_id: 'explorer-old' }, preset: undefined },
  ]
  for (const { label, args, preset } of cases) {
    const { call, prompts } = setup()
    await call('assistant_create_coordinator', args)
    const text = promptText(prompts)
    const reportCall = oneToolCall(text, 'session_send_message')
    assert.equal(reportCall.args.session_id, 'assistant-1', label)
    assert.equal(typeof reportCall.args.message, 'string', label)
    const report = renderReportInstruction('assistant-1', preset === undefined ? {} : { preset })
    assert.ok(text.includes(report), `${label} 应保留通用回报要求`)
    const suffix = text.slice(text.lastIndexOf(report) + report.length).trim()
    if (label === 'explorer') {
      assert.ok(suffix.length > 0, '新建 explorer 应追加专属回传通道指引')
      for (const toolName of ['session_send_message', 'cua_run_code', 'run_code', 'globalThis.tools']) {
        assert.ok(suffix.includes(toolName), `explorer 专属回传指引缺少工具标识 ${toolName}`)
      }
      assert.match(suffix, /(?:直接|原生)[^。\n]{0,80}session_send_message|session_send_message[^。\n]{0,80}(?:直接|原生)/, 'explorer 专属指引应把 session_send_message 描述为可直接调用的工具')
      assert.match(suffix, /(?:不要|不用|无需|不需要|不得|不能|禁止|别)[^。\n]{0,100}(?:cua_run_code|run_code|globalThis\.tools)/, 'explorer 专属指引应明确不要用程序化入口探测或代发')
    } else {
      assert.equal(suffix, '', `${label} 不应追加 explorer 专属回传通道指引`)
    }
  }
})

test('并发派发不串行：未满时第一个 create 未返回第二个已投递；只读 agents、不读取 worktrees', async () => {
  let releaseFirst!: () => void
  const gate = new Promise<void>(resolve => { releaseFirst = resolve })
  let markStarted!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve })
  const { call, created, prompts, serviceReads } = setup(workspaceRows, {
    onCreate: async (_request, index) => {
      if (index === 1) {
        markStarted()
        await gate
      }
    },
  })
  const first = call('assistant_create_coordinator', { task: '任务一', workspace_id: 'ws-orch', agent_preset: 'orch-executor' })
  await started
  const secondRaw = await call('assistant_create_coordinator', { task: '任务二', workspace_id: 'ws-orch', agent_preset: 'orch-executor' })
  const second = JSON.parse(secondRaw) as { sessionId: string; worktree?: unknown }
  assert.equal(second.sessionId, 'coordinator-2')
  assert.equal(created.length, 2)
  assert.equal(prompts.length, 1, '第一个 create 还卡着时第二个任务已投递，说明没有按工作区串行')
  assert.ok(promptText(prompts).includes('任务二'))
  assert.equal(promptText(prompts).includes('任务一'), false)
  releaseFirst()
  const firstRaw = await first
  const firstResult = JSON.parse(firstRaw) as { sessionId: string }
  assert.equal(firstResult.sessionId, 'coordinator-1')
  assert.equal(prompts.length, 2)
  assert.ok(promptText(prompts, 1).includes('任务一'))
  assert.equal(serviceReads.includes('worktrees'), false)
  assert.equal(serviceReads.includes('agents'), true)
})

test('哨兵关联：新建协调者投递成功后追加账本，边界取派发 inbox splice 的下一序号', async () => {
  const ledger = sentinelBindingsPath(process.env)
  const before = readSentinelBindings(ledger).length
  const { call } = setup(workspaceRows, {
    sessionQuery: {
      async readSession() {
        return { events: [
          { seq: 0, type: 'user/message', time: 1, data: {} },
          { seq: 1, type: 'agent/inbox/spliced', time: 2, data: {} },
        ] }
      },
    },
  })
  const raw = await call('assistant_create_coordinator', { task: '新任务', workspace_id: 'ws-orch' })
  assert.equal((JSON.parse(raw) as { sessionId: string }).sessionId, 'coordinator-1')
  const bindings = readSentinelBindings(ledger)
  assert.equal(bindings.length, before + 1)
  const binding = bindings[bindings.length - 1]
  assert.ok(binding)
  assert.equal(binding.sourceSessionId, 'assistant-1')
  assert.equal(binding.targetSessionId, 'coordinator-1')
  assert.equal(binding.targetSeqAtDispatch, 2)
  assert.ok(binding.bindingId.length > 0)
  assert.ok(binding.dispatchedAt > 0)
})

test('哨兵关联：reuse 成功也记录新关联；投递失败不记录', async () => {
  const ledger = sentinelBindingsPath(process.env)
  const before = readSentinelBindings(ledger).length
  const ok = setup()
  await ok.call('assistant_create_coordinator', { task: '续派', reuse_session_id: 'coordinator-existing' })
  const afterReuse = readSentinelBindings(ledger)
  assert.equal(afterReuse.length, before + 1)
  assert.equal(afterReuse[afterReuse.length - 1]?.targetSessionId, 'coordinator-existing')
  assert.equal(afterReuse[afterReuse.length - 1]?.sourceSessionId, 'assistant-1')
  const failed = setup(workspaceRows, { promptError: new Error('boom') })
  const result = await failed.call('assistant_create_coordinator', { task: '失败', workspace_id: 'ws-orch' })
  assert.match(result, /投递任务失败/)
  assert.equal(readSentinelBindings(ledger).length, before + 1)
})

test('哨兵关联：账本写入失败不影响成功派发的返回值', async () => {
  const saved = process.env.DSH_HOME
  const blocker = tempDir('orch-assistant-blocker-')
  const { writeFileSync } = await import('node:fs')
  const { join } = await import('node:path')
  writeFileSync(join(blocker, 'state'), 'not a directory', 'utf8')
  process.env.DSH_HOME = blocker
  try {
    const { call } = setup()
    const raw = await call('assistant_create_coordinator', { task: '仍应成功', workspace_id: 'ws-orch' })
    const result = JSON.parse(raw) as { sessionId: string; reused: boolean }
    assert.equal(result.sessionId, 'coordinator-1')
    assert.equal(result.reused, false)
  } finally {
    process.env.DSH_HOME = saved
  }
})

test('并发上限默认 4：四个 running 顶层普通会话占满后拒绝第五个新建，置 idle 后恢复', async () => {
  const { call, created, renamed, prompts, permissionCalls, live } = setup()
  for (let index = 1; index <= 4; index += 1) {
    live.set(`worker-${index}`, { id: `worker-${index}`, status: 'running' })
  }
  const ledger = sentinelBindingsPath(process.env)
  const before = readSentinelBindings(ledger).length
  const denied = await call('assistant_create_coordinator', { task: '第五个', workspace_id: 'ws-orch' })
  assert.match(denied, /^已达并行任务会话上限（已占用 4\/4）。/)
  for (const part of ['未创建新会话、未投递任务', '不会自动排队', '向正在运行的任务续派不受限', '设置 → 智能编排 → 派发并发', '并行任务会话上限']) {
    assert.ok(denied.includes(part), `满额提示缺少：${part}`)
  }
  assert.equal(denied.includes('"sessionId"'), false)
  assert.deepEqual(created, [])
  assert.deepEqual(renamed, [])
  assert.deepEqual(permissionCalls, [])
  assert.deepEqual(prompts, [])
  assert.equal(readSentinelBindings(ledger).length, before)
  assert.deepEqual([...live.values()].map(agent => agent.status), ['running', 'running', 'running', 'running'])

  live.set('worker-1', { id: 'worker-1', status: 'idle' })
  const raw = await call('assistant_create_coordinator', { task: '第六个', workspace_id: 'ws-orch' })
  const result = JSON.parse(raw) as { sessionId: string; reused: boolean }
  assert.equal(result.sessionId, 'coordinator-1')
  assert.equal(result.reused, false)
  assert.deepEqual(created, [{ workspaceId: 'ws-orch', agentPreset: 'orch-coordinator' }])
  assert.deepEqual(permissionCalls, [{ sessionId: 'coordinator-1', preset: 'danger-full-access' }])
  assert.equal(prompts.length, 1)
  assert.equal(readSentinelBindings(ledger).length, before + 1)
})

test('满额拒绝唤醒空闲或冷会话复用，释放名额后成功且不泄漏 token', async () => {
  const config = { maxActiveTaskSessions: 2 }
  const { call, created, prompts, permissionCalls, live } = setup(workspaceRows, { config })
  live.set('busy-1', { id: 'busy-1', status: 'running' })
  live.set('busy-2', { id: 'busy-2', status: 'running' })
  live.set('idle-1', { id: 'idle-1', status: 'idle' })
  const ledger = sentinelBindingsPath(process.env)
  const before = readSentinelBindings(ledger).length
  for (const target of ['idle-1', 'cold-1']) {
    const denied = await call('assistant_create_coordinator', { task: '续派', reuse_session_id: target })
    assert.match(denied, /^已达并行任务会话上限（已占用 2\/2）。/, target)
    assert.match(denied, /不会自动排队/, target)
  }
  assert.deepEqual(created, [])
  assert.equal(prompts.length, 0)
  assert.deepEqual(permissionCalls, [])
  assert.equal(readSentinelBindings(ledger).length, before)

  live.set('busy-1', { id: 'busy-1', status: 'idle' })
  const raw = await call('assistant_create_coordinator', { task: '唤醒', reuse_session_id: 'idle-1' })
  assert.deepEqual(JSON.parse(raw), { sessionId: 'idle-1', reused: true })
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]?.request.sessionId, 'idle-1')
  assert.equal(prompts[0]?.request.mode, 'queue')
  assert.deepEqual(created, [])
  assert.deepEqual(permissionCalls, [])
  assert.equal(readSentinelBindings(ledger).length, before + 1)

  live.set('busy-1', { id: 'busy-1', status: 'running' })
  const fullAgain = await call('assistant_create_coordinator', { task: '新任务', workspace_id: 'ws-orch' })
  assert.match(fullAgain, /^已达并行任务会话上限（已占用 2\/2）。/)
})

test('已 running 目标续派不受上限限制：满额或超限仍只投递一条 queue prompt，不改权限、不新建', async () => {
  const { call, created, renamed, prompts, permissionCalls, live } = setup(workspaceRows, { config: { maxActiveTaskSessions: 1 } })
  live.set('busy-1', { id: 'busy-1', status: 'running' })
  live.set('running-target', { id: 'running-target', status: 'running' })
  const ledger = sentinelBindingsPath(process.env)
  const before = readSentinelBindings(ledger).length
  const raw = await call('assistant_create_coordinator', { task: '续做', reuse_session_id: 'running-target' })
  assert.deepEqual(JSON.parse(raw), { sessionId: 'running-target', reused: true })
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]?.request.sessionId, 'running-target')
  assert.equal(prompts[0]?.request.mode, 'queue')
  assert.deepEqual(created, [])
  assert.deepEqual(renamed, [])
  assert.deepEqual(permissionCalls, [])
  assert.equal(readSentinelBindings(ledger).length, before + 1)

  const denied = await call('assistant_create_coordinator', { task: '新任务', workspace_id: 'ws-orch' })
  assert.match(denied, /^已达并行任务会话上限（已占用 2\/1）。/)
  assert.equal(prompts.length, 1)
})

test('名额只计其他 running 顶层普通会话：排除 caller、idle 与子代理，side/rewind 计入', async () => {
  const { call, created, prompts, live } = setup(workspaceRows, {
    config: { maxActiveTaskSessions: 2 },
    onPrompt: (sessionId) => { live.set(sessionId, { id: sessionId, status: 'running' }) },
  })
  live.set('assistant-1', { id: 'assistant-1', status: 'running' })
  live.set('idle-peer', { id: 'idle-peer', status: 'idle' })
  live.set('sub-1', { id: 'sub-1', status: 'running', origin: 'subagent' })
  live.set('sub-2', { id: 'sub-2', status: 'running', origin: 'subagent' })
  live.set('peer-task', { id: 'peer-task', status: 'running' })
  const first = JSON.parse(await call('assistant_create_coordinator', {
    task: '查一件事', workspace_id: 'ws-orch', agent_preset: 'orch-explorer',
  })) as { sessionId: string }
  assert.equal(first.sessionId, 'coordinator-1')
  assert.equal(prompts.length, 1)
  const denied = await call('assistant_create_coordinator', { task: '再建一个', workspace_id: 'ws-orch' })
  assert.match(denied, /^已达并行任务会话上限（已占用 2\/2）。/)
  assert.equal(created.length, 1)

  const side = setup(workspaceRows, { config: { maxActiveTaskSessions: 1 } })
  side.live.set('assistant-1', { id: 'assistant-1', status: 'running' })
  side.live.set('side-1', { id: 'side-1', status: 'running', origin: 'side' })
  assert.match(await side.call('assistant_create_coordinator', { task: '新任务', workspace_id: 'ws-orch' }), /已占用 1\/1/)
  side.live.set('side-1', { id: 'side-1', status: 'idle' })
  side.live.set('rewind-1', { id: 'rewind-1', status: 'running', origin: 'rewind' })
  assert.match(await side.call('assistant_create_coordinator', { task: '新任务', workspace_id: 'ws-orch' }), /已占用 1\/1/)
})

test('并发不超卖：上限 1 时启动中的新建占名额，第二个立即被拒且零副作用；放行后仅第一次投递', async () => {
  let releaseFirst!: () => void
  const gate = new Promise<void>(resolve => { releaseFirst = resolve })
  let markStarted!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve })
  const { call, created, prompts } = setup(workspaceRows, {
    config: { maxActiveTaskSessions: 1 },
    onCreate: async (_request, index) => {
      if (index === 1) {
        markStarted()
        await gate
      }
    },
  })
  const ledger = sentinelBindingsPath(process.env)
  const before = readSentinelBindings(ledger).length
  const first = call('assistant_create_coordinator', { task: '任务一', workspace_id: 'ws-orch' })
  await started
  const denied = await call('assistant_create_coordinator', { task: '任务二', workspace_id: 'ws-orch' })
  assert.match(denied, /^已达并行任务会话上限（已占用 1\/1）。/)
  assert.equal(created.length, 1)
  assert.equal(prompts.length, 0)
  assert.equal(readSentinelBindings(ledger).length, before)
  releaseFirst()
  const raw = await first
  assert.equal((JSON.parse(raw) as { sessionId: string }).sessionId, 'coordinator-1')
  assert.equal(created.length, 1)
  assert.equal(prompts.length, 1)
  assert.equal(readSentinelBindings(ledger).length, before + 1)
})

test('未达上限的新建可同时启动：上限 2 放行前两个、第三个被拒', async () => {
  const releases: Array<() => void> = []
  const gates = [0, 1].map(() => new Promise<void>(resolve => { releases.push(resolve) }))
  const started: Array<() => void> = []
  const marks = [0, 1].map(() => new Promise<void>(resolve => { started.push(resolve) }))
  const { call, created, prompts } = setup(workspaceRows, {
    config: { maxActiveTaskSessions: 2 },
    onCreate: async (_request, index) => {
      if (index <= 2) {
        started[index - 1]?.()
        await gates[index - 1]
      }
    },
  })
  const first = call('assistant_create_coordinator', { task: '任务一', workspace_id: 'ws-orch' })
  await marks[0]
  const second = call('assistant_create_coordinator', { task: '任务二', workspace_id: 'ws-orch' })
  await marks[1]
  const denied = await call('assistant_create_coordinator', { task: '任务三', workspace_id: 'ws-orch' })
  assert.match(denied, /^已达并行任务会话上限（已占用 2\/2）。/)
  assert.equal(created.length, 2)
  assert.equal(prompts.length, 0)
  for (const release of releases) release()
  const results = await Promise.all([first, second])
  assert.deepEqual(results.map(raw => (JSON.parse(raw) as { sessionId: string }).sessionId), ['coordinator-1', 'coordinator-2'])
  assert.equal(created.length, 2)
  assert.equal(prompts.length, 2)
})

test('并发唤醒空闲复用同样只放行一个：上限 1 时第二个立即被拒，放行后目标转 running 接管名额', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let markStarted!: () => void
  const started = new Promise<void>(resolve => { markStarted = resolve })
  const { call, created, prompts, live } = setup(workspaceRows, {
    config: { maxActiveTaskSessions: 1 },
    onPrompt: async (sessionId) => {
      if (sessionId === 'wake-1') {
        markStarted()
        await gate
        live.set('wake-1', { id: 'wake-1', status: 'running' })
      }
    },
  })
  live.set('wake-1', { id: 'wake-1', status: 'idle' })
  const first = call('assistant_create_coordinator', { task: '唤醒', reuse_session_id: 'wake-1' })
  await started
  const denied = await call('assistant_create_coordinator', { task: '再唤醒', reuse_session_id: 'wake-1' })
  assert.match(denied, /^已达并行任务会话上限（已占用 1\/1）。/)
  assert.equal(prompts.length, 1)
  assert.equal(created.length, 0)
  release()
  const raw = await first
  assert.deepEqual(JSON.parse(raw), { sessionId: 'wake-1', reused: true })
  assert.equal(prompts.length, 1)
  assert.equal(live.get('wake-1')?.status, 'running')

  const again = await call('assistant_create_coordinator', { task: '续派', reuse_session_id: 'wake-1' })
  assert.deepEqual(JSON.parse(again), { sessionId: 'wake-1', reused: true })
  assert.equal(prompts.length, 2)
})

test('失败释放名额：create 抛错或 prompt 失败后下一次同调用可成功；成功由 running 接管不双占', async () => {
  const createFails = setup(workspaceRows, {
    config: { maxActiveTaskSessions: 1 },
    onCreate: async (_request, index) => { if (index === 1) throw new Error('create boom') },
  })
  assert.match(await createFails.call('assistant_create_coordinator', { task: '一', workspace_id: 'ws-orch' }), /创建会话失败：create boom/)
  const afterCreateError = JSON.parse(await createFails.call('assistant_create_coordinator', { task: '二', workspace_id: 'ws-orch' })) as { sessionId: string }
  assert.equal(afterCreateError.sessionId, 'coordinator-2')
  assert.equal(createFails.prompts.length, 1)

  const promptFails = setup(workspaceRows, {
    config: { maxActiveTaskSessions: 1 },
    promptFailures: 1,
    promptError: new Error('inbox closed'),
  })
  const failed = await promptFails.call('assistant_create_coordinator', { task: '一', workspace_id: 'ws-orch' })
  assert.match(failed, /已创建，但投递任务失败/)
  assert.match(failed, /inbox closed/)
  const afterPromptError = JSON.parse(await promptFails.call('assistant_create_coordinator', { task: '二', workspace_id: 'ws-orch' })) as { sessionId: string }
  assert.equal(afterPromptError.sessionId, 'coordinator-2')
  assert.equal(promptFails.prompts.length, 2)

  const healthy = setup(workspaceRows, { config: { maxActiveTaskSessions: 1 } })
  const ok = JSON.parse(await healthy.call('assistant_create_coordinator', { task: '一', workspace_id: 'ws-orch' })) as { sessionId: string }
  assert.equal(ok.sessionId, 'coordinator-1')
  healthy.live.set('coordinator-1', { id: 'coordinator-1', status: 'running' })
  const denied = await healthy.call('assistant_create_coordinator', { task: '二', workspace_id: 'ws-orch' })
  assert.match(denied, /^已达并行任务会话上限（已占用 1\/1）。/)
})

test('agents 运行态不可用 fail-closed：缺服务、缺方法、抛错或返回畸形都拒绝新建与复用且零副作用', async () => {
  const unavailable: Array<{ label: string; agents: unknown }> = [
    { label: '缺 agents', agents: undefined },
    { label: '缺 list', agents: { get: () => undefined } },
    { label: '缺 get', agents: { list: () => [] } },
    { label: 'list 非函数', agents: { list: 'nope', get: () => undefined } },
    { label: 'get 非函数', agents: { list: () => [], get: 'nope' } },
    { label: 'list 抛错', agents: { list: () => { throw new Error('list down') }, get: () => undefined } },
    { label: 'get 抛错', agents: { list: () => [], get: () => { throw new Error('get down') } } },
    { label: 'list 非数组', agents: { list: () => 'nope', get: () => undefined } },
    { label: '条目畸形', agents: { list: () => [null], get: () => undefined } },
    { label: '状态畸形', agents: { list: () => [{ id: 'x', status: 'busy', session: { header: {} } }], get: () => undefined } },
    { label: 'get 返回畸形', agents: { list: () => [], get: () => ({ id: 'x', status: 'idle' }) } },
  ]
  const ledger = sentinelBindingsPath(process.env)
  const before = readSentinelBindings(ledger).length
  for (const { label, agents } of unavailable) {
    const { call, created, prompts, permissionCalls, renamed } = setup(workspaceRows, { agents, config: { maxActiveTaskSessions: 4 } })
    for (const args of [
      { task: '新建', workspace_id: 'ws-orch' },
      { task: '续派', reuse_session_id: 'target-1' },
    ]) {
      const message = await call('assistant_create_coordinator', args)
      assert.match(message, /^宿主运行态不可用，无法校验并行任务会话上限，本次未创建会话、未投递任务。/, label)
      assert.match(message, /请确认宿主 agents 服务可用后重试。/, label)
    }
    assert.deepEqual(created, [], label)
    assert.deepEqual(prompts, [], label)
    assert.deepEqual(permissionCalls, [], label)
    assert.deepEqual(renamed, [], label)
  }
  assert.equal(readSentinelBindings(ledger).length, before)
})

test('热更新上限立即生效：降低不取消已有任务，阻止新增与唤醒但放行 running 续派；恢复默认后放行', async () => {
  const config: Record<string, unknown> = { maxActiveTaskSessions: 2 }
  const { call, created, prompts, live } = setup(workspaceRows, { config })
  live.set('task-a', { id: 'task-a', status: 'running' })
  live.set('task-b', { id: 'task-b', status: 'running' })
  live.set('idle-c', { id: 'idle-c', status: 'idle' })
  assert.match(await call('assistant_create_coordinator', { task: '新任务', workspace_id: 'ws-orch' }), /^已达并行任务会话上限（已占用 2\/2）。/)

  config.maxActiveTaskSessions = 1
  assert.equal(live.get('task-a')?.status, 'running')
  assert.equal(live.get('task-b')?.status, 'running')
  const reused = JSON.parse(await call('assistant_create_coordinator', { task: '续做', reuse_session_id: 'task-a' })) as { sessionId: string; reused: boolean }
  assert.deepEqual(reused, { sessionId: 'task-a', reused: true })
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]?.request.mode, 'queue')
  assert.match(await call('assistant_create_coordinator', { task: '新任务', workspace_id: 'ws-orch' }), /^已达并行任务会话上限（已占用 2\/1）。/)
  assert.match(await call('assistant_create_coordinator', { task: '唤醒', reuse_session_id: 'idle-c' }), /^已达并行任务会话上限（已占用 2\/1）。/)
  assert.equal(prompts.length, 1)
  assert.equal(created.length, 0)
  assert.deepEqual([...live.values()].filter(agent => agent.status === 'running').map(agent => agent.id).sort(), ['task-a', 'task-b'])

  delete config.maxActiveTaskSessions
  const raw = await call('assistant_create_coordinator', { task: '恢复后再试', workspace_id: 'ws-orch' })
  assert.equal((JSON.parse(raw) as { sessionId: string }).sessionId, 'coordinator-1')
  assert.equal(created.length, 1)
  assert.equal(prompts.length, 2)
})
