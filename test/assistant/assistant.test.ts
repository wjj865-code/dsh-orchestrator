import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../../src/roles/assistant.ts'
import { apply as applyKernel } from '../../src/index.ts'
import { renderReportInstruction, selectMessageTemplate } from '../../src/roles/communication.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { readSentinelBindings, sentinelBindingsPath } from '../../src/guard/dispatch-ledger.ts'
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
  /** 宿主当前有效 preset 投影（presetForSession 的返回值）。 */
  readonly preset?: unknown
  /** 仅为测试「不读创建值」而放在 session.header 里的旧值。 */
  readonly headerPreset?: string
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
  agentPresets?: unknown
  config?: Record<string, unknown>
  onCreate?: (request: { workspaceId?: string; agentPreset?: string }, index: number) => Promise<void> | void
  onPrompt?: (sessionId: string) => Promise<void> | void
}

function setup(rows = workspaceRows, options: SetupOptions = {}) {
  const tools = new Map<string, AssistantTool>()
  const workspacePaths = new Map(rows.map(row => [`env-${row.id}`, row.path]))
  const registryRows = rows.map(({ id, title }) => ({ id, title, defaultEnvironmentId: `env-${id}` }))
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
    session: {
      id: state.id,
      header: {
        ...(state.origin === undefined ? {} : { origin: state.origin }),
        ...(state.headerPreset === undefined ? {} : { agentPreset: state.headerPreset }),
      },
    },
  })
  const defaultAgents = {
    list: () => [...live.values()].map(liveSnapshot),
    get: (id: string) => {
      const state = live.get(id)
      return state === undefined ? undefined : liveSnapshot(state)
    },
  }
  const defaultAgentPresets = {
    presetForSession: (session: { id?: string } | undefined) => live.get(session?.id ?? '')?.preset,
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
    workspaceRegistry: {
      list: () => registryRows,
      environments: { mainDirectory: (id: string) => workspacePaths.get(id) },
    },
    effect: (register: () => () => void) => register(),
    get: (name: string) => {
      serviceReads.push(name)
      if (name === 'worktrees') throw new Error(`不应读取宿主 ${name} 服务`)
      if (name === 'agents') return 'agents' in options ? options.agents : defaultAgents
      if (name === 'agentPresets') return 'agentPresets' in options ? options.agentPresets : defaultAgentPresets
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

const oneToolCall = (text: string, name: string, label = ''): ToolCall => {
  const calls = toolCalls(text, name)
  assert.equal(calls.length, 1, `${label === '' ? '' : `${label}：`}expected one ${name} call`)
  const call = calls[0]
  assert.ok(call)
  return call
}

const REPORTING_PRESETS = new Set(['orch-coordinator', 'orch-explorer', 'orch-executor'])

const assertReport = (text: string, preset: string | undefined, label = ''): { index: number } => {
  const selection = preset === undefined ? {} : { preset }
  const instruction = renderReportInstruction('assistant-1', selection)
  assert.ok(text.includes(instruction), label)
  if (preset !== undefined && REPORTING_PRESETS.has(preset)) {
    assert.match(instruction, /^【回报要求】完成后必须调用 session_send_message\(/, `${label}: 挂载工具的预设应收到必须调用句`)
    const report = oneToolCall(text, 'session_send_message', label)
    assert.equal(report.args.session_id, 'assistant-1', label)
    return report
  }
  assert.equal(toolCalls(text, 'session_send_message').length, 0, `${label}: 未挂载工具的预设不得收到 session_send_message 调用要求`)
  assert.equal(instruction.includes('session_send_message'), false, `${label}: 未挂载工具的预设不得收到 session_send_message 要求`)
  const template = selectMessageTemplate(selection)
  const fields = template.fields.map(field => `${field}：…`).join('；')
  assert.ok(instruction.includes(`按〈${template.name}〉模板给出结论：${fields}。`), `${label}: 未挂载工具时应只给${template.name}模板字段说明`)
  return { index: text.indexOf(instruction) }
}

const RETRY_MARKER_PREFIX = '[dsh-orch-retry:v1:'
const retryMarkerOf = (text: string): string => {
  const line = text.split(/\r?\n/).find(candidate => /^\[dsh-orch-retry:v1:[A-Za-z0-9_-]+\]$/.test(candidate))
  assert.ok(line !== undefined, `失败文案缺少完整补投标记：${text}`)
  return line
}
const markerWithToken = (token: string): string => `${RETRY_MARKER_PREFIX}${token}]`
const markerOf = (payload: unknown): string => markerWithToken(Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url'))
const markerPayloadOf = (marker: string): unknown =>
  JSON.parse(Buffer.from(marker.slice(RETRY_MARKER_PREFIX.length, -1), 'base64url').toString('utf8')) as unknown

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
  const report = assertReport(text, 'orch-coordinator')
  assert.ok(text.indexOf(task) < report.index)
  assert.ok(prompts[0]?.signal instanceof AbortSignal)
  assert.equal(result.sessionId, 'coordinator-1')
  assert.equal(result.reused, false)
  assert.equal(result.cwd, 'C:\\work\\dsh-orchestrator')
  assert.equal(result.permission, 'danger-full-access')
  assert.equal('worktree' in result, false)
})

type IsolationRow = {
  label: string
  task: string
  preset?: 'orch-coordinator' | 'orch-executor'
  isolation?: { name: string; from?: string }
  expectEnterArgs: Record<string, unknown>
  expectStart?: boolean
  taskFirst?: boolean
  safetyRules?: boolean
  assistantId?: string
}

const isolationMatrix: IsolationRow[] = [
  { label: '协调者默认：先查分支占位进入，再启动编排、投递正文、向调用方汇报', task: '修复构建失败', assistantId: 'assistant-7', expectEnterArgs: { name: '<type>/<slug>', from: '<base>' }, expectStart: true },
  { label: '协调者带 isolation.from：准确的 enter_worktree 先于 orch_mode start 与正文，最后汇报', task: '改一下', preset: 'orch-coordinator', isolation: { name: 'fix/login-retry', from: 'feat/base' }, expectEnterArgs: { name: 'fix/login-retry', from: 'feat/base' }, expectStart: true },
  { label: '协调者 isolation 无 from：enter_worktree 只传 name，不带 from 字段', task: '继续改', preset: 'orch-coordinator', isolation: { name: 'fix/login-retry' }, expectEnterArgs: { name: 'fix/login-retry' } },
  { label: '直派 executor 带 isolation.from：正文开头，随后隔离与安全规则，汇报最后', task: '改一下', preset: 'orch-executor', isolation: { name: 'fix/login-retry', from: 'feat/base' }, expectEnterArgs: { name: 'fix/login-retry', from: 'feat/base' }, taskFirst: true, safetyRules: true },
  { label: '直派 executor isolation 无 from：正文开头，enter_worktree 只带 name', task: '继续改', preset: 'orch-executor', isolation: { name: 'fix/login-retry' }, expectEnterArgs: { name: 'fix/login-retry' }, taskFirst: true, safetyRules: true },
  { label: '直派 executor 未传 isolation：正文开头，查分支占位进入，安全规则居中，汇报最后', task: '改一下', preset: 'orch-executor', expectEnterArgs: { name: '<type>/<slug>', from: '<base>' }, taskFirst: true, safetyRules: true },
]

test('新建协调者/直派 executor 的 isolation 进入方式、消息顺序与安全规则矩阵', async () => {
  for (const row of isolationMatrix) {
    const { call, created, prompts } = setup()
    const args: Record<string, unknown> = { task: row.task, workspace_id: 'ws-orch' }
    if (row.preset !== undefined) args.agent_preset = row.preset
    if (row.isolation !== undefined) args.isolation = row.isolation
    const assistantId = row.assistantId ?? 'assistant-1'
    const raw = await call('assistant_create_coordinator', args, { agent: { id: assistantId }, signal: new AbortController().signal })
    assert.equal('worktree' in (JSON.parse(raw) as Record<string, unknown>), false, row.label)
    assert.deepEqual(created, [{ workspaceId: 'ws-orch', agentPreset: row.preset ?? 'orch-coordinator' }], row.label)
    const text = promptText(prompts)
    const branchesAt = text.indexOf('workspace_active_branches')
    const taskAt = text.indexOf(row.task)
    assert.ok(taskAt >= 0, `${row.label}：消息缺少任务正文`)
    const enter = oneToolCall(text, 'enter_worktree', row.label)
    const report = oneToolCall(text, 'session_send_message', row.label)
    assert.deepEqual(enter.args, row.expectEnterArgs, row.label)
    if (row.isolation !== undefined && row.isolation.from === undefined) assert.equal('from' in enter.args, false, row.label)
    assert.equal(report.args.session_id, assistantId, row.label)
    if (row.isolation === undefined) {
      assert.ok(branchesAt >= 0, `${row.label}：缺少 workspace_active_branches 指引`)
      assert.ok(branchesAt < enter.index, `${row.label}：先查分支再进入`)
      if (row.taskFirst) assert.ok(taskAt < branchesAt, `${row.label}：正文先于查分支`)
    }
    if (row.taskFirst) assert.ok(text.startsWith(row.task), `${row.label}：正文必须在最前`)
    if (row.expectStart === true) {
      const start = oneToolCall(text, 'orch_mode', row.label)
      assert.deepEqual(start.args, { action: 'start' }, row.label)
      assert.ok(enter.index < start.index, `${row.label}：先进入再启动编排`)
      assert.ok(start.index < taskAt, `${row.label}：启动编排先于正文`)
    }
    if (row.taskFirst) assert.ok(taskAt < enter.index, `${row.label}：正文先于隔离块`)
    else assert.ok(enter.index < taskAt, `${row.label}：隔离块先于正文`)
    assert.ok(taskAt < report.index, `${row.label}：正文先于汇报`)
    assert.ok(enter.index < report.index, `${row.label}：进入要求先于汇报`)
    if (row.safetyRules === true) {
      const beforeReport = text.slice(0, report.index)
      assert.match(beforeReport, /name[^。\n]*唯一/, `${row.label}：缺少 worktree name 唯一规则`)
      assert.match(beforeReport, /同一 worktree[^。\n]*(?:不得|不能|禁止)[^。\n]*并发/, `${row.label}：缺少同一 worktree 不得并发规则`)
    }
  }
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
  assert.ok(text.includes('按〈通用回报〉模板给出结论：'))
  const report = assertReport(text, undefined)
  assert.ok(text.indexOf('继续修') < report.index)
  assert.equal(toolCalls(text, 'enter_worktree').length, 0)
  assert.equal(toolCalls(text, 'orch_mode').length, 0)
  assert.equal(text.includes('workspace_active_branches'), false)
  assert.deepEqual(result, { sessionId: 'coordinator-old', reused: true })
})

test('agent_preset 指定 explorer / executor 时按目标 preset 创建并追加对应回报模板，explorer 不注入任何隔离块', async () => {
  const rows = [
    { preset: 'orch-explorer', task: '查 package.json 版本', template: '探索回报' },
    { preset: 'orch-executor', task: '改一个函数名', template: '执行回报' },
  ] as const
  for (const row of rows) {
    const { call, created, prompts } = setup()
    await call('assistant_create_coordinator', { task: row.task, workspace_id: 'ws-orch', agent_preset: row.preset })
    assert.deepEqual(created, [{ workspaceId: 'ws-orch', agentPreset: row.preset }], row.preset)
    assert.equal(prompts.length, 1, row.preset)
    const text = promptText(prompts)
    assert.ok(text.includes(row.task), row.preset)
    assert.ok(text.includes(`【${row.template}】`), row.preset)
    const report = assertReport(text, row.preset, row.preset)
    assert.ok(text.indexOf(row.task) < report.index, row.preset)
    if (row.preset === 'orch-explorer') {
      assert.ok(text.startsWith(row.task), 'explorer 正文在最前')
      assert.equal(toolCalls(text, 'enter_worktree').length, 0)
      assert.equal(toolCalls(text, 'orch_mode').length, 0)
      assert.equal(text.includes('workspace_active_branches'), false)
    }
  }
})

test('参数非法在创建或投递前拒绝：枚举、isolation 边界、互斥、strict 多余键与缺 task 均零 created/prompts', async () => {
  const invalid: Array<{ label: string; args: Record<string, unknown>; pattern: RegExp }> = [
    { label: '非法 agent_preset', args: { task: 'x', workspace_id: 'ws-orch', agent_preset: 'orch-sentinel' }, pattern: /agent_preset/ },
    { label: 'reuse 传 isolation', args: { task: '续修', reuse_session_id: 'old-1', isolation: { name: 'fix/x' } }, pattern: /isolation/ },
    { label: 'explorer 传 isolation', args: { task: '查版本', workspace_id: 'ws-orch', agent_preset: 'orch-explorer', isolation: { name: 'fix/x' } }, pattern: /isolation/ },
    { label: 'isolation 缺 name', args: { task: '改', workspace_id: 'ws-orch', isolation: { from: 'main' } }, pattern: /isolation\.name/ },
    { label: 'isolation name 空白', args: { task: '改', workspace_id: 'ws-orch', isolation: { name: '   ' } }, pattern: /isolation\.name/ },
    { label: 'isolation from 非字符串', args: { task: '改', workspace_id: 'ws-orch', isolation: { name: 'fix/x', from: 42 } }, pattern: /isolation\.from/ },
    { label: 'isolation from 空白', args: { task: '改', workspace_id: 'ws-orch', isolation: { name: 'fix/x', from: '   ' } }, pattern: /isolation\.from/ },
    { label: 'isolation 多余字段', args: { task: '改', workspace_id: 'ws-orch', isolation: { name: 'fix/x', branch: 'main' } }, pattern: /branch/ },
    { label: 'reuse 与 agent_preset 互斥', args: { task: '续修', reuse_session_id: 'old-1', agent_preset: 'orch-executor' }, pattern: /agent_preset/ },
    { label: '新建拒旧 worktree_branch', args: { task: '改', workspace_id: 'ws-orch', worktree_branch: 'fix/x' }, pattern: /worktree_branch/ },
    { label: 'reuse 拒旧 base_branch', args: { task: '续修', reuse_session_id: 'old-1', base_branch: 'main' }, pattern: /base_branch/ },
    { label: 'cwd 不能替代 workspace_id', args: { task: 'x', cwd: 'C:\\work\\dsh-orchestrator' }, pattern: /cwd/ },
    { label: '缺 task', args: { workspace_id: 'ws-orch' }, pattern: /task/ },
  ]
  for (const { label, args, pattern } of invalid) {
    const { call, created, prompts } = setup()
    const message = await call('assistant_create_coordinator', args)
    assert.match(message, /^assistant_create_coordinator 参数非法：/, label)
    assert.match(message, pattern, label)
    assert.deepEqual(created, [], label)
    assert.deepEqual(prompts, [], label)
  }
})

test('非法 workspace_id 返回可选路径且不创建会话', async () => {
  const { call, created } = setup()
  const message = await call('assistant_create_coordinator', { task: '改一下那个项目', workspace_id: 'ws-nope' })
  assert.match(message, /工作区不在已登记列表中/)
  assert.match(message, /C:\\work\\web/)
  assert.deepEqual(created, [])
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

test('isolation 入参 schema 仅声明字符串 name/from，name 必填、from 可选且不允许额外字段', () => {
  const tool = setup().tools.get('assistant_create_coordinator')
  assert.ok(tool)
  const { isolation } = (tool.parameters as { properties: Record<string, unknown> }).properties as {
    isolation: { type?: string; properties?: Record<string, { type?: string }>; required?: string[]; additionalProperties?: boolean }
  }
  assert.equal(isolation.type, 'object')
  assert.deepEqual(Object.keys(isolation.properties ?? {}).sort(), ['from', 'name'])
  assert.equal(isolation.properties?.name?.type, 'string')
  assert.equal(isolation.properties?.from?.type, 'string')
  assert.deepEqual(isolation.required, ['name'])
  assert.equal(isolation.additionalProperties, false)
})

test('新建 explorer 与 live 普通复用 explorer 在回报要求后追加【探索者回传通道】，其他角色及非 live 复用不追加', async () => {
  const cases: Array<{ label: string; args: Record<string, unknown>; preset: string | undefined; livePreset?: string }> = [
    { label: 'explorer', args: { task: '查版本', workspace_id: 'ws-orch', agent_preset: 'orch-explorer' }, preset: 'orch-explorer' },
    { label: 'reuse-explorer', args: { task: '继续查', reuse_session_id: 'explorer-old' }, preset: 'orch-explorer', livePreset: 'orch-explorer' },
    { label: 'executor', args: { task: '改一下', workspace_id: 'ws-orch', agent_preset: 'orch-executor' }, preset: 'orch-executor' },
    { label: 'coordinator', args: { task: '修复构建失败', workspace_id: 'ws-orch' }, preset: 'orch-coordinator' },
    { label: 'reuse', args: { task: '继续修', reuse_session_id: 'coordinator-old' }, preset: undefined },
    { label: 'reuse-explorer-nonlive', args: { task: '继续查', reuse_session_id: 'explorer-old' }, preset: undefined },
  ]
  for (const { label, args, preset, livePreset } of cases) {
    const { call, prompts, live } = setup()
    if (livePreset !== undefined) live.set('explorer-old', { id: 'explorer-old', status: 'idle', preset: livePreset, headerPreset: 'orch-coordinator' })
    await call('assistant_create_coordinator', args)
    const text = promptText(prompts)
    assertReport(text, preset, label)
    const report = renderReportInstruction('assistant-1', preset === undefined ? {} : { preset })
    const suffix = text.slice(text.lastIndexOf(report) + report.length).trim()
    if (preset === 'orch-explorer') assert.ok(suffix.startsWith('【探索者回传通道】'), label)
    else assert.equal(suffix, '', label)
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

const retryScenarios: Array<{
  label: string
  preset: 'orch-coordinator' | 'orch-executor'
  isolation?: { name: string; from?: string }
}> = [
  { label: 'coordinator 无 isolation', preset: 'orch-coordinator' },
  { label: 'coordinator 仅 name', preset: 'orch-coordinator', isolation: { name: 'fix/reuse-only' } },
  { label: 'coordinator name+from', preset: 'orch-coordinator', isolation: { name: 'feat/retry', from: 'main' } },
  { label: 'executor 无 isolation', preset: 'orch-executor' },
  { label: 'executor 仅 name', preset: 'orch-executor', isolation: { name: 'fix/exec-only' } },
  { label: 'executor name+from', preset: 'orch-executor', isolation: { name: 'feat/exec', from: 'feat/base' } },
]

test('新建 coordinator/executor 首投失败：失败文案携带确定性信封且不自动补投；显式复用回放与新建同源的隔离块和回报模板', async () => {
  const task = '修复 "构建" 与 C:\\work\\a 路径\n第二行保留 [dsh-orch-retry:v1:fake]\n  第三行缩进'
  for (const scenario of retryScenarios) {
    const ledger = sentinelBindingsPath(process.env)
    const ledgerBefore = readSentinelBindings(ledger).length
    const s = setup(workspaceRows, { promptFailures: 1, promptError: new Error('inbox closed') })
    const isolation = scenario.isolation
    const createArgs: Record<string, unknown> = {
      task,
      workspace_id: 'ws-orch',
      ...(scenario.preset === 'orch-executor' ? { agent_preset: scenario.preset } : {}),
      ...(isolation === undefined ? {} : { isolation }),
    }
    const failed = await s.call('assistant_create_coordinator', createArgs)
    assert.equal(s.created.length, 1, scenario.label)
    assert.deepEqual(s.created[0], { workspaceId: 'ws-orch', agentPreset: scenario.preset }, scenario.label)
    assert.equal(s.prompts.length, 1, `${scenario.label}: 首投失败不得自动补投`)
    assert.equal(s.prompts[0]?.request.sessionId, 'coordinator-1', scenario.label)
    assert.match(failed, /^会话 coordinator-1 已创建，但投递任务失败：inbox closed/, scenario.label)
    assert.match(failed, /reuse_session_id/, scenario.label)
    assert.equal(readSentinelBindings(ledger).length, ledgerBefore, `${scenario.label}: 首投失败不写账本`)
    const marker = retryMarkerOf(failed)
    const expectedPayload = { v: 1, preset: scenario.preset, ...(isolation === undefined ? {} : { isolation }) }
    assert.deepEqual(markerPayloadOf(marker), expectedPayload, `${scenario.label}: 信封载荷`)
    if (isolation === undefined) assert.equal('isolation' in (markerPayloadOf(marker) as object), false, scenario.label)
    if (isolation?.from === undefined) {
      const payload = markerPayloadOf(marker) as { isolation?: Record<string, unknown> }
      assert.equal('from' in (payload.isolation ?? {}), false, `${scenario.label}: 省略 from 不得被补成空串或默认值`)
    }

    const fresh = setup()
    await fresh.call('assistant_create_coordinator', createArgs)
    assert.equal(fresh.prompts.length, 1, scenario.label)
    const expectedText = promptText(fresh.prompts)
    const ledgerAfterFresh = readSentinelBindings(ledger).length
    assert.equal(ledgerAfterFresh, ledgerBefore + 1, `${scenario.label}: 新建成功写一次账本`)

    s.live.set('coordinator-1', {
      id: 'coordinator-1',
      status: 'idle',
      preset: scenario.preset === 'orch-executor' ? 'orch-planner' : 'orch-explorer',
      headerPreset: 'orch-verifier',
    })
    const presetReadsBefore = s.serviceReads.filter(name => name === 'agentPresets').length
    const raw = await s.call('assistant_create_coordinator', {
      task: `${marker}\n${task}`,
      reuse_session_id: 'coordinator-1',
    })
    assert.deepEqual(JSON.parse(raw), { sessionId: 'coordinator-1', reused: true }, scenario.label)
    assert.equal(s.prompts.length, 2, `${scenario.label}: 显式补投仅新增一次 prompt`)
    const retried = s.prompts[1]
    assert.equal(retried?.request.sessionId, 'coordinator-1', scenario.label)
    assert.equal(retried?.request.mode, 'queue', scenario.label)
    assert.equal(retried?.request.content.length, 1, scenario.label)
    assert.equal(retried?.request.content[0]?.type, 'text', scenario.label)
    const retryText = promptText(s.prompts, 1)
    assert.equal(retryText, expectedText, `${scenario.label}: 补投消息必须与同参新建逐字一致`)
    assert.equal(retryText.includes(marker), false, `${scenario.label}: 外层信封不进入最终消息`)
    assert.equal(retryText.split(task).length - 1, 1, `${scenario.label}: 原正文逐字保留一次`)
    assert.equal(s.serviceReads.filter(name => name === 'agentPresets').length, presetReadsBefore, `${scenario.label}: 显式补投不读目标当前 preset`)
    assert.deepEqual(s.created, [{ workspaceId: 'ws-orch', agentPreset: scenario.preset }], scenario.label)
    assert.equal(s.permissionCalls.length, 1, scenario.label)
    assert.equal(s.renamed.length, 0, scenario.label)
    assert.equal(readSentinelBindings(ledger).length, ledgerAfterFresh + 1, `${scenario.label}: 仅成功补投后追加一次账本`)
    assert.ok(retryText.includes(scenario.preset === 'orch-coordinator' ? '【交付汇报】' : '【执行回报】'), scenario.label)
    assertReport(retryText, scenario.preset, scenario.label)
    if (isolation === undefined) {
      assert.equal(toolCalls(retryText, 'enter_worktree').length, 1, scenario.label)
      assert.match(retryText, /workspace_active_branches/, `${scenario.label}: 无 isolation 仍给通用兜底`)
    } else {
      const enter = oneToolCall(retryText, 'enter_worktree')
      assert.deepEqual(enter.args, isolation, scenario.label)
      assert.equal('from' in enter.args, scenario.isolation?.from !== undefined, scenario.label)
    }
  }
})

test('显式补投仍失败：本次只尝试一次且返回仍可复用的同一信封，下一次显式调用才再次投递', async () => {
  const s = setup(workspaceRows, { promptFailures: 2, promptError: new Error('inbox closed') })
  const task = '修复问题'
  const failed = await s.call('assistant_create_coordinator', {
    task, workspace_id: 'ws-orch', agent_preset: 'orch-executor',
    isolation: { name: 'fix/retry', from: 'main' },
  })
  const marker = retryMarkerOf(failed)
  assert.equal(s.prompts.length, 1)
  const failedAgain = await s.call('assistant_create_coordinator', {
    task: `${marker}\n${task}`, reuse_session_id: 'coordinator-1',
  })
  assert.equal(s.prompts.length, 2, '显式补投失败后不得自动再试')
  assert.equal(s.created.length, 1)
  assert.match(failedAgain, /^向会话投递任务失败：inbox closed/)
  assert.match(failedAgain, /reuse_session_id/)
  assert.equal(retryMarkerOf(failedAgain), marker)
  const raw = await s.call('assistant_create_coordinator', {
    task: `${retryMarkerOf(failedAgain)}\n${task}`, reuse_session_id: 'coordinator-1',
  })
  assert.deepEqual(JSON.parse(raw), { sessionId: 'coordinator-1', reused: true })
  assert.equal(s.prompts.length, 3)
  assert.equal(s.created.length, 1)
  assert.equal(s.permissionCalls.length, 1)
  const retriedText = promptText(s.prompts, 2)
  assert.ok(retriedText.startsWith(task))
  assert.ok(retriedText.includes('【执行回报】'))
  assertReport(retriedText, 'orch-executor')
  assert.equal(toolCalls(retriedText, 'enter_worktree').length, 1)
})

test('普通复用按 live 当前有效 preset 选回报模板：挂载三预设保留必须调用句，planner/verifier/assistant/未知/异常值只给模板字段说明，旧 header 不参与且永不注入隔离', async () => {
  const task = '继续处理 "既有" 任务\n保留反斜杠 C:\\work\\x'
  const rows: Array<{ label: string; preset: unknown; template: string; reporting: boolean }> = [
    { label: 'coordinator', preset: 'orch-coordinator', template: '交付汇报', reporting: true },
    { label: 'explorer', preset: 'orch-explorer', template: '探索回报', reporting: true },
    { label: 'executor', preset: 'orch-executor', template: '执行回报', reporting: true },
    { label: 'planner', preset: 'orch-planner', template: '计划摘要', reporting: false },
    { label: 'verifier', preset: 'orch-verifier', template: '验收回报', reporting: false },
    { label: 'assistant', preset: 'orch-assistant', template: '交付汇报', reporting: false },
    { label: 'unknown', preset: 'orch-alien', template: '通用回报', reporting: false },
    { label: 'prototype key', preset: '__proto__', template: '通用回报', reporting: false },
    { label: 'empty', preset: '', template: '通用回报', reporting: false },
    { label: 'non-string', preset: 42, template: '通用回报', reporting: false },
  ]
  for (const row of rows) {
    const s = setup()
    s.live.set('target-1', { id: 'target-1', status: 'running', preset: row.preset, headerPreset: 'orch-coordinator' })
    const presetReadsBefore = s.serviceReads.filter(name => name === 'agentPresets').length
    const raw = await s.call('assistant_create_coordinator', { task, reuse_session_id: 'target-1' })
    assert.deepEqual(JSON.parse(raw), { sessionId: 'target-1', reused: true }, row.label)
    assert.equal(s.prompts.length, 1, row.label)
    const text = promptText(s.prompts)
    assert.ok(text.startsWith(task), row.label)
    assert.ok(text.includes(row.reporting ? `【${row.template}】` : `按〈${row.template}〉模板给出结论：`), row.label)
    assert.equal(text.includes('【交付汇报】'), row.reporting && row.template === '交付汇报', `${row.label}: 旧 header 不参与`)
    assertReport(text, row.preset as string | undefined, row.label)
    assert.equal(text.includes('【隔离要求】'), false, `${row.label}: 普通复用不注入隔离块`)
    assert.equal(toolCalls(text, 'enter_worktree').length, 0, row.label)
    assert.equal(toolCalls(text, 'orch_mode').length, 0, row.label)
    assert.equal(text.includes('workspace_active_branches'), false, row.label)
    assert.equal(text.includes('【探索者回传通道】'), row.template === '探索回报', row.label)
    assert.deepEqual(s.created, [], row.label)
    assert.deepEqual(s.permissionCalls, [], row.label)
    assert.deepEqual(s.renamed, [], row.label)
    assert.equal(s.serviceReads.filter(name => name === 'agentPresets').length, presetReadsBefore + 1, `${row.label}: 只读一次当前 preset 投影`)
    if (row.preset === 'orch-explorer') {
      const fresh = setup()
      await fresh.call('assistant_create_coordinator', { task, workspace_id: 'ws-orch', agent_preset: 'orch-explorer' })
      assert.equal(text, promptText(fresh.prompts), 'live explorer 普通复用与新建 explorer 共用同一段回传指引')
    }
  }
})

test('普通复用降级：agentPresets 或渲染前 agents.get 缺失/抛错/异常值时投递一次并回退〈通用回报〉且不注入隔离', async () => {
  const task = '继续既有任务'
  const scenarios: Array<{ label: string; agentPresets?: unknown; renderGet?: 'undefined' | 'throw'; leak?: string }> = [
    { label: 'agentPresets 服务缺失', agentPresets: undefined },
    { label: '缺 presetForSession 或方法非函数', agentPresets: {} },
    { label: 'presetForSession 抛错', agentPresets: { presetForSession: () => { throw new Error('presets down') } }, leak: 'presets down' },
    { label: 'presetForSession 返回非字符串/空值', agentPresets: { presetForSession: () => 42 } },
    { label: '渲染前目标非 live（get 返回 undefined）', renderGet: 'undefined' },
    { label: '渲染前 agents.get 抛错', renderGet: 'throw', leak: 'transient get failure' },
  ]
  for (const row of scenarios) {
    const snapshot = { id: 'target-1', status: 'running', session: { id: 'target-1', header: { agentPreset: 'orch-executor' } } }
    let gets = 0
    const agents = row.renderGet === undefined ? undefined : {
      list: () => [snapshot],
      get: () => {
        gets += 1
        if (gets === 1) return snapshot
        if (row.renderGet === 'throw') throw new Error('transient get failure')
        return undefined
      },
    }
    const options: SetupOptions = {}
    if ('agentPresets' in row) options.agentPresets = row.agentPresets
    if (agents !== undefined) options.agents = agents
    const s = setup(workspaceRows, options)
    if (agents === undefined) s.live.set('target-1', { id: 'target-1', status: 'running', preset: 'orch-executor', headerPreset: 'orch-executor' })
    const raw = await s.call('assistant_create_coordinator', { task, reuse_session_id: 'target-1' })
    assert.deepEqual(JSON.parse(raw), { sessionId: 'target-1', reused: true }, row.label)
    assert.equal(s.prompts.length, 1, row.label)
    assert.equal(s.created.length, 0, row.label)
    assert.deepEqual(s.permissionCalls, [], row.label)
    if (row.leak !== undefined) assert.equal(raw.includes(row.leak), false, `${row.label}: 异常不外泄`)
    if (row.renderGet !== undefined) assert.equal(gets, 2, `${row.label}: 准入读一次、渲染前只读一次`)
    const text = promptText(s.prompts)
    assert.ok(text.startsWith(task), row.label)
    assert.ok(text.includes('按〈通用回报〉模板给出结论：'), row.label)
    assertReport(text, undefined, row.label)
    assert.equal(text.includes('【隔离要求】'), false, row.label)
    assert.equal(toolCalls(text, 'enter_worktree').length, 0, row.label)
    assert.equal(text.includes('workspace_active_branches'), false, row.label)
    assert.equal(text.includes('【探索者回传通道】'), false, row.label)
  }
})

test('合法信封只剥外层一次：CRLF 可用，正文自带的首行标记原样保留为正文，与同参新建逐字一致', async () => {
  const innerMarker = markerOf({ v: 1, preset: 'orch-coordinator' })
  const originalTask = `${innerMarker}\n内层正文含 "引号" 与 C:\\work\\inner\n  缩进保留`
  const s = setup(workspaceRows, { promptFailures: 1, promptError: new Error('inbox closed') })
  const createArgs = { task: originalTask, workspace_id: 'ws-orch', agent_preset: 'orch-executor', isolation: { name: 'fix/inner' } }
  const failed = await s.call('assistant_create_coordinator', createArgs)
  const outerMarker = retryMarkerOf(failed)
  assert.notEqual(outerMarker, innerMarker)
  const fresh = setup()
  await fresh.call('assistant_create_coordinator', createArgs)
  const expectedText = promptText(fresh.prompts)
  const raw = await s.call('assistant_create_coordinator', {
    task: `${outerMarker}\r\n${originalTask}`,
    reuse_session_id: 'coordinator-1',
  })
  assert.deepEqual(JSON.parse(raw), { sessionId: 'coordinator-1', reused: true })
  assert.equal(s.prompts.length, 2)
  const text = promptText(s.prompts, 1)
  assert.equal(text, expectedText)
  assert.ok(text.startsWith(originalTask), '外层只剥一次，内层合法样式的标记仍是正文')
  assert.equal(text.split(innerMarker).length - 1, 1)
  assert.equal(text.includes(outerMarker), false)
})

test('保留前缀但信封畸形或缺正文：参数非法，零准入读取、零 prompt、零账本，不降级为普通投递', async () => {
  const validPayload = { v: 1, preset: 'orch-coordinator' }
  const invalid: Array<{ label: string; task: string }> = [
    { label: '非法 base64url 字符', task: `${markerWithToken('!!!')}\n正文` },
    { label: '非规范 base64url 尾部位', task: `${markerWithToken('Zh')}\n正文` },
    { label: '非 JSON 文本', task: `${markerWithToken('bm9wZQ')}\n正文` },
    { label: 'JSON null', task: `${markerOf(null)}\n正文` },
    { label: 'v 非 1', task: `${markerOf({ v: 2, preset: 'orch-coordinator' })}\n正文` },
    { label: 'preset 为 explorer', task: `${markerOf({ v: 1, preset: 'orch-explorer' })}\n正文` },
    { label: 'extra key', task: `${markerOf({ ...validPayload, task: 'x' })}\n正文` },
    { label: 'isolation null', task: `${markerOf({ ...validPayload, isolation: null })}\n正文` },
    { label: 'isolation name 空白', task: `${markerOf({ ...validPayload, isolation: { name: '   ' } })}\n正文` },
    { label: 'isolation extra key', task: `${markerOf({ ...validPayload, isolation: { name: 'fix/x', branch: 'main' } })}\n正文` },
    { label: '缺换行', task: `${markerOf(validPayload)}正文` },
    { label: '正文仅空白', task: `${markerOf(validPayload)}\n   \n\t` },
  ]
  const ledger = sentinelBindingsPath(process.env)
  for (const { label, task } of invalid) {
    const s = setup()
    s.live.set('target-1', { id: 'target-1', status: 'running', preset: 'orch-coordinator' })
    const ledgerBefore = readSentinelBindings(ledger).length
    const readsBefore = s.serviceReads.length
    const message = await s.call('assistant_create_coordinator', { task, reuse_session_id: 'target-1' })
    assert.match(message, /^assistant_create_coordinator 参数非法：/, label)
    assert.match(message, /dsh-orch-retry|补投标记/, label)
    assert.deepEqual(s.prompts, [], label)
    assert.deepEqual(s.created, [], label)
    assert.equal(s.permissionCalls.length, 0, label)
    assert.equal(s.renamed.length, 0, label)
    assert.equal(s.serviceReads.length, readsBefore, `${label}: 畸形信封在准入与任何宿主服务读取前拒绝`)
    assert.equal(readSentinelBindings(ledger).length, ledgerBefore, label)
  }
})
