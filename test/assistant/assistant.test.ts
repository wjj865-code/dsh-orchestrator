import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../../src/assistant.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'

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

const workspaceRows = [
  { id: 'ws-orch', title: 'dsh-orchestrator', path: 'C:\\work\\dsh-orchestrator' },
  { id: 'ws-web', title: 'web', path: 'C:\\work\\web' },
]

interface SetupOptions {
  promptError?: Error
  promptFailures?: number
  permissionError?: Error
  withoutPermissionService?: boolean
  onCreate?: (request: { workspaceId?: string; agentPreset?: string }, index: number) => Promise<void> | void
}

function setup(rows = workspaceRows, options: SetupOptions = {}) {
  const tools = new Map<string, AssistantTool>()
  const created: Array<{ workspaceId?: string; cwd?: string; agentPreset?: string }> = []
  const renamed: Array<{ sessionId: string; title: string }> = []
  const prompts: PromptCall[] = []
  const permissionCalls: Array<{ sessionId: string; preset: string }> = []
  const serviceReads: string[] = []
  const order: string[] = []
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
      },
    },
    workspaceRegistry: { list: () => rows },
    get: (name: string) => {
      serviceReads.push(name)
      if (name === 'agents' || name === 'worktrees') throw new Error(`不应读取宿主 ${name} 服务`)
      return name === 'permissionPresets' && options.withoutPermissionService !== true ? permissionPresets : undefined
    },
  } as unknown as AssistantCtx
  apply(ctx)
  const exec = { agent: { id: 'assistant-1' }, signal: new AbortController().signal }
  const call = async (name: string, args: unknown = {}, override = exec): Promise<string> => {
    const tool = tools.get(name)
    assert.ok(tool, `missing tool: ${name}`)
    // 单测只造宿主调用入参里用到的字段，其余执行身份由平台提供。
    return String(await tool.execute(args, override as unknown as ToolRunContext))
  }
  return { tools, created, renamed, prompts, permissionCalls, serviceReads, order, call, exec }
}

const promptText = (prompts: readonly PromptCall[], index = 0): string =>
  prompts[index]?.request.content[0]?.text ?? ''

test('assistant_list_workspaces 返回 id/标题/路径，不猜测工作区', async () => {
  const { call } = setup()
  const rows = JSON.parse(await call('assistant_list_workspaces')) as unknown
  assert.deepEqual(rows, workspaceRows)
})

test('assistant_create_coordinator 按 workspace_id 新建协调者并投递汇报要求', async () => {
  const { call, created, renamed, prompts, permissionCalls, order } = setup()
  const raw = await call('assistant_create_coordinator', {
    task: '修复构建失败',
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
  assert.ok(text.startsWith('【先进入 worktree（必须最先执行）】'))
  assert.ok(text.indexOf('修复构建失败') > text.indexOf('【先进入 worktree'))
  assert.ok(text.indexOf('修复构建失败') < text.indexOf('【汇报要求】'))
  assert.match(text, /session_send_message/)
  assert.match(text, /"assistant-1"/)
  assert.ok(prompts[0]?.signal instanceof AbortSignal)
  assert.equal(result.sessionId, 'coordinator-1')
  assert.equal(result.reused, false)
  assert.equal(result.cwd, 'C:\\work\\dsh-orchestrator')
  assert.equal(result.permission, 'danger-full-access')
  assert.equal('worktree' in result, false)
})

test('新建协调者未传 isolation：任务消息最前给通用进入兜底，正文随后、汇报最后', async () => {
  const { call, prompts } = setup()
  await call('assistant_create_coordinator', { task: '修复构建失败', workspace_id: 'ws-orch' })
  const text = promptText(prompts)
  assert.ok(text.startsWith('【先进入 worktree（必须最先执行）】'))
  assert.match(text, /workspace_active_branches/)
  assert.ok(text.includes('enter_worktree({ name: "<type>/<slug>", from: "<base>" })'))
  assert.match(text, /不猜/)
  assert.ok(text.indexOf('【先进入 worktree') < text.indexOf('orch_mode({ action: "start" })'))
  assert.ok(text.indexOf('orch_mode({ action: "start" })') < text.indexOf('修复构建失败'))
  assert.ok(text.indexOf('修复构建失败') < text.indexOf('【汇报要求】'))
  assert.match(text, /向主会话汇报。$/)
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

test('assistant_create_coordinator 用 reuse_session_id 复用已有会话，不改其权限也不追加隔离块', async () => {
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
  assert.match(text, /"assistant-1"/)
  assert.doesNotMatch(text, /隔离要求|enter_worktree|workspace_active_branches/)
  assert.deepEqual(result, { sessionId: 'coordinator-old', reused: true })
})

test('agent_preset 指定 explorer / executor 时按该 preset 创建会话（保留直派执行者入口）', async () => {
  const { call, created } = setup()
  await call('assistant_create_coordinator', { task: '查 package.json 版本', workspace_id: 'ws-orch', agent_preset: 'orch-explorer' })
  await call('assistant_create_coordinator', { task: '改一个函数名', workspace_id: 'ws-orch', agent_preset: 'orch-executor' })
  assert.deepEqual(created, [
    { workspaceId: 'ws-orch', agentPreset: 'orch-explorer' },
    { workspaceId: 'ws-orch', agentPreset: 'orch-executor' },
  ])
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

test('isolation 结构严格校验：缺 name 或多字段都被拒绝', async () => {
  const { call, created, prompts } = setup()
  const missingName = await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-orch', agent_preset: 'orch-coordinator', isolation: { from: 'main' },
  })
  assert.match(missingName, /参数非法/)
  assert.match(missingName, /isolation\.name|name/)
  const extra = await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-orch', agent_preset: 'orch-coordinator', isolation: { name: 'fix/x', branch: 'main' },
  })
  assert.match(extra, /参数非法/)
  assert.match(extra, /branch/)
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

test('新建协调者带 isolation.from：任务消息最前是准确的 enter_worktree 调用，正文随后、汇报最后', async () => {
  const { call, prompts, created } = setup()
  const raw = await call('assistant_create_coordinator', {
    task: '改一下',
    workspace_id: 'ws-orch',
    isolation: { name: 'fix/login-retry', from: 'feat/base' },
  })
  const result = JSON.parse(raw) as Record<string, unknown>
  assert.equal('worktree' in result, false)
  assert.deepEqual(created, [{ workspaceId: 'ws-orch', agentPreset: 'orch-coordinator' }])
  const text = promptText(prompts)
  assert.ok(text.startsWith('【先进入 worktree（必须最先执行）】'))
  assert.ok(text.includes('enter_worktree({ name: "fix/login-retry", from: "feat/base" })'))
  assert.ok(text.indexOf('enter_worktree({ name: "fix/login-retry", from: "feat/base" })') < text.indexOf('orch_mode({ action: "start" })'))
  assert.ok(text.indexOf('orch_mode({ action: "start" })') < text.indexOf('改一下'))
  assert.ok(text.indexOf('改一下') < text.indexOf('【汇报要求】'))
  assert.match(text, /不要再次 enter\/create/)
  assert.match(text, /向主会话汇报。$/)
})

test('新建协调者 isolation 无 from：前置块只传 name 复用已有同名 worktree，不带 from 参数', async () => {
  const { call, prompts } = setup()
  await call('assistant_create_coordinator', {
    task: '继续改',
    workspace_id: 'ws-orch',
    agent_preset: 'orch-coordinator',
    isolation: { name: 'fix/login-retry' },
  })
  const text = promptText(prompts)
  assert.ok(text.includes('enter_worktree({ name: "fix/login-retry" })'))
  assert.doesNotMatch(text, /from:/)
  assert.match(text, /复用已有同名 worktree/)
})

test('新建协调者未传 isolation：任务消息最前给通用进入兜底，先查 workspace_active_branches，base 不猜', async () => {
  const { call, prompts } = setup()
  await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-orch',
  })
  const text = promptText(prompts)
  assert.ok(text.startsWith('【先进入 worktree（必须最先执行）】'))
  assert.match(text, /workspace_active_branches/)
  assert.match(text, /任务正文或用户指定优先/)
  assert.match(text, /不猜/)
  assert.ok(text.includes('enter_worktree({ name: "<type>/<slug>", from: "<base>" })'))
  assert.ok(text.indexOf('【先进入 worktree') < text.indexOf('改一下'))
  assert.ok(text.indexOf('改一下') < text.indexOf('【汇报要求】'))
})

test('isolation 参数描述说明可用于新建协调者/执行者、enter_worktree 与唯一 worktree 规则', () => {
  const { tools } = setup()
  const tool = tools.get('assistant_create_coordinator')
  assert.ok(tool)
  const params = tool.parameters as { properties?: { isolation?: { description?: string } } }
  const description = params.properties?.isolation?.description ?? ''
  assert.match(description, /仅新建 orch-coordinator/)
  assert.match(description, / orch-executor 可用/)
  assert.match(description, /enter_worktree\(\{ name, from\? \}\)/)
  assert.match(description, /唯一/)
  assert.match(description, /不猜/)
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

test('直派 executor 带 isolation.from：正文开头、隔离要求居中（准确调用）、汇报最后', async () => {
  const { call, prompts, created } = setup()
  await call('assistant_create_coordinator', {
    task: '改一下',
    workspace_id: 'ws-orch',
    agent_preset: 'orch-executor',
    isolation: { name: 'fix/login-retry', from: 'feat/base' },
  })
  assert.deepEqual(created, [{ workspaceId: 'ws-orch', agentPreset: 'orch-executor' }])
  const text = promptText(prompts)
  assert.ok(text.startsWith('改一下'))
  assert.match(text, /【隔离要求】/)
  assert.ok(text.includes('enter_worktree({ name: "fix/login-retry", from: "feat/base" })'))
  assert.match(text, /并行写任务 name 必须唯一/)
  assert.match(text, /同一 worktree 不得并发写/)
  assert.ok(text.indexOf('【隔离要求】') < text.indexOf('【汇报要求】'))
  assert.ok(text.indexOf('改一下') < text.indexOf('【隔离要求】'))
  assert.match(text, /向主会话汇报。$/)
})

test('直派 executor isolation 无 from：只传 name 表示复用已有同名 worktree，不带 from 参数', async () => {
  const { call, prompts } = setup()
  await call('assistant_create_coordinator', {
    task: '继续改',
    workspace_id: 'ws-orch',
    agent_preset: 'orch-executor',
    isolation: { name: 'fix/login-retry' },
  })
  const text = promptText(prompts)
  assert.ok(text.startsWith('继续改'))
  assert.ok(text.includes('enter_worktree({ name: "fix/login-retry" })'))
  assert.doesNotMatch(text, /from:/)
  assert.match(text, /复用已有同名 worktree/)
})

test('直派 executor 未传 isolation：追加兜底隔离要求，先查 workspace_active_branches，base 不猜', async () => {
  const { call, prompts } = setup()
  await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-orch', agent_preset: 'orch-executor',
  })
  const text = promptText(prompts)
  assert.ok(text.startsWith('改一下'))
  assert.match(text, /【隔离要求】/)
  assert.match(text, /workspace_active_branches/)
  assert.match(text, /base 以任务正文或用户确认为准/)
  assert.match(text, /不猜/)
  assert.match(text, /enter_worktree/)
  assert.ok(text.indexOf('【隔离要求】') < text.indexOf('【汇报要求】'))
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
  await call('assistant_create_coordinator', { task: '查版本', workspace_id: 'ws-orch', agent_preset: 'orch-explorer' })
  const text = promptText(prompts)
  assert.ok(text.startsWith('查版本'))
  assert.doesNotMatch(text, /隔离要求|enter_worktree|workspace_active_branches/)
  assert.match(text, /session_send_message/)
})

test('并发派发不串行：第一个 create 未返回时第二个已投递；不读取 worktrees/agents', async () => {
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
  assert.equal(serviceReads.includes('agents'), false)
})
