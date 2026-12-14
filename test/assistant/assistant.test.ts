import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../../src/assistant.ts'
import type { AgentLike } from '../../src/worktree.ts'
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

interface WorktreeCall {
  agentId: string | undefined
  via: 'create' | 'enter'
  request: { name?: string; from?: string }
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
  withoutWorktreeService?: boolean
  worktreesError?: Error
  agents?: AgentLike[]
  agentsError?: Error
}

function setup(rows = workspaceRows, options: SetupOptions = {}) {
  const tools = new Map<string, AssistantTool>()
  const created: Array<{ workspaceId?: string; cwd?: string; agentPreset?: string }> = []
  const renamed: Array<{ sessionId: string; title: string }> = []
  const prompts: PromptCall[] = []
  const permissionCalls: Array<{ sessionId: string; preset: string }> = []
  const worktreeCalls: WorktreeCall[] = []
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
  const worktrees = {
    async create(agent: { id?: string }, request: { name?: string; from?: string }) {
      order.push('worktree.create')
      if (options.worktreesError !== undefined) throw options.worktreesError
      worktreeCalls.push({ agentId: agent.id, via: 'create', request })
      const name = request.name ?? 'orch-1'
      return { path: `C:/worktrees/${name}`, branch: name, baseCommit: 'deadbeef', repositoryRoot: 'C:/repo' }
    },
    async enter(agent: { id?: string }, request: { name: string }) {
      if (options.worktreesError !== undefined) throw options.worktreesError
      order.push('worktree.enter')
      worktreeCalls.push({ agentId: agent.id, via: 'enter', request })
      return { path: `C:/worktrees/${request.name}`, branch: request.name, repositoryRoot: 'C:/repo' }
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
        return { sessionId: `coordinator-${createCount}` }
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
      if (name === 'agents') {
        if (options.agentsError !== undefined) return { list: () => { throw options.agentsError } }
        if (options.agents === undefined) return undefined
        const listed = options.agents
        return { list: () => listed, get: (id: string) => ({ id }) }
      }
      if (name === 'worktrees') return options.withoutWorktreeService === true ? undefined : worktrees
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
  return { tools, created, renamed, prompts, permissionCalls, worktreeCalls, order, call, exec }
}

test('assistant_list_workspaces 返回 id/标题/路径，不猜测工作区', async () => {
  const { call } = setup()
  const rows = JSON.parse(await call('assistant_list_workspaces')) as unknown
  assert.deepEqual(rows, workspaceRows)
})

test('assistant_create_coordinator 按 workspace_id 新建协调者并投递汇报要求', async () => {
  const { call, created, renamed, prompts, permissionCalls, order } = setup()
  const result = JSON.parse(await call('assistant_create_coordinator', {
    task: '修复构建失败',
    workspace_id: 'ws-orch',
    title: '修复构建',
  })) as { sessionId: string; cwd: string; title: string; reused: boolean; permission: string }
  assert.deepEqual(created, [{ workspaceId: 'ws-orch', agentPreset: 'orch-coordinator' }])
  assert.deepEqual(renamed, [{ sessionId: 'coordinator-1', title: '修复构建' }])
  assert.deepEqual(permissionCalls, [{ sessionId: 'coordinator-1', preset: 'danger-full-access' }])
  assert.deepEqual(order, ['setPreset', 'prompt'])
  assert.equal(prompts.length, 1)
  assert.equal(prompts[0]?.request.sessionId, 'coordinator-1')
  assert.equal(prompts[0]?.request.mode, 'queue')
  const text = prompts[0]?.request.content[0]?.text ?? ''
  assert.ok(text.startsWith('修复构建失败'))
  assert.match(text, /session_send_message/)
  assert.match(text, /"assistant-1"/)
  assert.ok(prompts[0]?.signal instanceof AbortSignal)
  assert.equal(result.sessionId, 'coordinator-1')
  assert.equal(result.reused, false)
  assert.equal(result.cwd, 'C:\\work\\dsh-orchestrator')
  assert.equal(result.permission, 'danger-full-access')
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

test('assistant_create_coordinator 用 reuse_session_id 复用已有会话，不改其权限', async () => {
  const { call, created, prompts, permissionCalls } = setup()
  const result = JSON.parse(await call('assistant_create_coordinator', {
    task: '继续修',
    reuse_session_id: 'coordinator-old',
  })) as { sessionId: string; reused: boolean }
  assert.deepEqual(created, [])
  assert.deepEqual(permissionCalls, [])
  assert.equal(prompts[0]?.request.sessionId, 'coordinator-old')
  assert.match(prompts[0]?.request.content[0]?.text ?? '', /"assistant-1"/)
  assert.deepEqual(result, { sessionId: 'coordinator-old', reused: true })
})

test('agent_preset 指定 explorer / executor 时按该 preset 创建会话', async () => {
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

test('互斥参数由可辨识联合拒绝：reuse 与新建/只读专属参数不能并存', async () => {
  const { call, created, prompts } = setup()
  const presetWithReuse = await call('assistant_create_coordinator', {
    task: '继续修', reuse_session_id: 'coordinator-old', agent_preset: 'orch-executor',
  })
  assert.match(presetWithReuse, /参数非法/)
  assert.match(presetWithReuse, /agent_preset/)
  const worktreeWithExplorer = await call('assistant_create_coordinator', {
    task: '查版本', workspace_id: 'ws-orch', agent_preset: 'orch-explorer', worktree_branch: 'fix-x',
  })
  assert.match(worktreeWithExplorer, /参数非法/)
  assert.match(worktreeWithExplorer, /worktree_branch/)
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

const tempDir = (t: { after(fn: () => void): void }): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-assistant-'))
  // Windows 上 git 子进程退出后可能短暂持有临时目录句柄：清理按退避重试，仍失败也不影响测试结论。
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // 临时目录残留由系统清理，不作为测试失败。
    }
  })
  return dir
}

const gitRun = (repo: string, args: readonly string[], daysAgo = 0): void => {
  const date = new Date(Date.now() - daysAgo * 86_400_000).toISOString()
  execFileSync('git', ['-C', repo, ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date,
    },
    stdio: 'ignore',
  })
}

const commitFile = (repo: string, name: string, daysAgo: number): void => {
  writeFileSync(join(repo, name), `${name}\n`)
  gitRun(repo, ['add', name])
  gitRun(repo, ['commit', '-m', `add ${name}`], daysAgo)
}

function makeRepo(
  t: { after(fn: () => void): void },
  branches: ReadonlyArray<{ name: string; daysAgo: number }> = [],
  baseDaysAgo = 6,
): string {
  const repo = tempDir(t)
  gitRun(repo, ['init', '-b', 'main'])
  commitFile(repo, 'base.txt', baseDaysAgo)
  for (const branch of branches) {
    gitRun(repo, ['checkout', '-b', branch.name])
    commitFile(repo, `${branch.name}.txt`, branch.daysAgo)
    gitRun(repo, ['checkout', 'main'])
  }
  return repo
}

const runningWriter = (cwd: string, preset = 'orch-executor', id = 'writer-1'): AgentLike =>
  ({ id, status: 'running', session: { header: { cwd, agentPreset: preset } } })

test('非 git 工作区有活跃写会话时拒绝并行写派发', async t => {
  const plain = tempDir(t)
  const { call, created, prompts } = setup([{ id: 'ws-plain', title: 'plain', path: plain }], {
    agents: [runningWriter(plain)],
  })
  const message = await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-plain', agent_preset: 'orch-executor',
  })
  assert.match(message, /不是 git 仓库/)
  assert.match(message, /writer-1/)
  assert.match(message, /未创建会话/)
  assert.deepEqual(created, [])
  assert.deepEqual(prompts, [])
})

test('git 工作区冲突：服务端按唯一近 7 日分支建 worktree，新会话直接在 worktree 中执行', async t => {
  const repo = makeRepo(t)
  const { call, created, prompts, worktreeCalls, order } = setup([{ id: 'ws-repo', title: 'repo', path: repo }], {
    agents: [runningWriter(repo)],
  })
  const result = JSON.parse(await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-repo', agent_preset: 'orch-executor', worktree_branch: 'fix/login-retry',
  })) as { worktree?: { path: string; branch: string; baseBranch?: string; reused: boolean } }
  assert.equal(created.length, 1)
  assert.deepEqual(worktreeCalls, [{
    agentId: 'coordinator-1',
    via: 'create',
    request: { name: 'fix/login-retry', from: 'main' },
  }])
  assert.deepEqual(order, ['setPreset', 'worktree.create', 'prompt'])
  assert.deepEqual(result.worktree, {
    path: 'C:/worktrees/fix/login-retry',
    branch: 'fix/login-retry',
    baseBranch: 'main',
    reused: false,
  })
  const text = prompts[0]?.request.content[0]?.text ?? ''
  assert.ok(text.startsWith('改一下'))
  assert.doesNotMatch(text, /工作区隔离/)
})

test('多个近 7 日分支：按提交时间列出未检出到 worktree 的候选并先问用户，带 base_branch 重试后建 worktree', async t => {
  const repo = makeRepo(t, [{ name: 'older', daysAgo: 3 }, { name: 'newer', daysAgo: 1 }])
  const linked = join(repo, '.agents', 'worktrees', 'feat-live')
  mkdirSync(join(repo, '.agents', 'worktrees'), { recursive: true })
  gitRun(repo, ['worktree', 'add', '-b', 'feat/live', linked])
  commitFile(linked, 'live.txt', 0)
  const { call, created, prompts, worktreeCalls } = setup([{ id: 'ws-repo', title: 'repo', path: repo }], {
    agents: [runningWriter(repo)],
  })
  const message = await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-repo', agent_preset: 'orch-executor', worktree_branch: 'fix/my-fix',
  })
  assert.match(message, /ask_user_question/)
  assert.match(message, /base_branch/)
  assert.ok(message.indexOf('newer') < message.indexOf('older'), message)
  assert.ok(message.indexOf('older') < message.indexOf('main'), message)
  assert.doesNotMatch(message, /feat\/live/)
  assert.deepEqual(created, [])
  assert.deepEqual(prompts, [])
  assert.deepEqual(worktreeCalls, [])

  await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-repo', agent_preset: 'orch-executor',
    worktree_branch: 'fix/my-fix', base_branch: 'older',
  })
  assert.equal(created.length, 1)
  assert.deepEqual(worktreeCalls, [{
    agentId: 'coordinator-1',
    via: 'create',
    request: { name: 'fix/my-fix', from: 'older' },
  }])
})

test('同名 worktree 已存在时直接复用，不再新建', async t => {
  const repo = makeRepo(t)
  mkdirSync(join(repo, '.agents', 'worktrees', 'fix', 'login-retry'), { recursive: true })
  const { call, created, worktreeCalls } = setup([{ id: 'ws-repo', title: 'repo', path: repo }], {
    agents: [runningWriter(repo)],
  })
  const result = JSON.parse(await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-repo', agent_preset: 'orch-executor', worktree_branch: 'fix/login-retry',
  })) as { worktree?: { path: string; branch: string; baseBranch?: string; reused: boolean } }
  assert.equal(created.length, 1)
  assert.deepEqual(worktreeCalls, [{
    agentId: 'coordinator-1',
    via: 'enter',
    request: { name: 'fix/login-retry' },
  }])
  assert.deepEqual(result.worktree, {
    path: 'C:/worktrees/fix/login-retry',
    branch: 'fix/login-retry',
    reused: true,
  })
})

test('近 7 日没有基准分支时从 HEAD 建 worktree', async t => {
  const repo = makeRepo(t, [], 10)
  const { call, worktreeCalls } = setup([{ id: 'ws-repo', title: 'repo', path: repo }], {
    agents: [runningWriter(repo)],
  })
  const result = JSON.parse(await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-repo', agent_preset: 'orch-executor',
  })) as { worktree?: { baseBranch?: string } }
  assert.deepEqual(worktreeCalls, [{ agentId: 'coordinator-1', via: 'create', request: {} }])
  assert.equal(result.worktree?.baseBranch, 'HEAD')
})

test('主 agent 空闲但子代理在跑时也算同工作区冲突', async t => {
  const repo = makeRepo(t)
  const { call, worktreeCalls } = setup([{ id: 'ws-repo', title: 'repo', path: repo }], {
    agents: [
      { id: 'coord-idle', status: 'idle', session: { header: { cwd: repo, agentPreset: 'orch-coordinator' } } },
      { id: 'child-1', status: 'running', session: { header: { cwd: repo, parentSession: 'coord-idle', origin: 'subagent', agentPreset: 'orch-executor' } } },
    ],
  })
  await call('assistant_create_coordinator', { task: '改一下', workspace_id: 'ws-repo', agent_preset: 'orch-executor' })
  assert.equal(worktreeCalls.length, 1)
  assert.equal(worktreeCalls[0]?.request.from, 'main')
})

test('只读 explorer 不受同工作区写冲突影响，不建 worktree', async t => {
  const plain = tempDir(t)
  const { call, created, worktreeCalls } = setup([{ id: 'ws-plain', title: 'plain', path: plain }], {
    agents: [runningWriter(plain)],
  })
  await call('assistant_create_coordinator', { task: '查版本', workspace_id: 'ws-plain', agent_preset: 'orch-explorer' })
  assert.equal(created.length, 1)
  assert.deepEqual(worktreeCalls, [])
})

test('worktree 创建失败时不投递任务并返回错误', async t => {
  const repo = makeRepo(t)
  const { call, prompts } = setup([{ id: 'ws-repo', title: 'repo', path: repo }], {
    agents: [runningWriter(repo)],
    worktreesError: new Error('checkout failed'),
  })
  const message = await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-repo', agent_preset: 'orch-executor',
  })
  assert.match(message, /coordinator-1/)
  assert.match(message, /创建 worktree 失败/)
  assert.match(message, /checkout failed/)
  assert.deepEqual(prompts, [])
})

test('宿主没有官方 worktree 服务时拒绝冲突派发', async t => {
  const repo = makeRepo(t)
  const { call, created } = setup([{ id: 'ws-repo', title: 'repo', path: repo }], {
    agents: [runningWriter(repo)],
    withoutWorktreeService: true,
  })
  const message = await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-repo', agent_preset: 'orch-executor',
  })
  assert.match(message, /worktree 服务不可用/)
  assert.deepEqual(created, [])
})

test('agents.list 抛错时拒绝派发而不是静默放行', async t => {
  const repo = makeRepo(t)
  const { call, created } = setup([{ id: 'ws-repo', title: 'repo', path: repo }], {
    agentsError: new Error('registry broken'),
  })
  const message = await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-repo', agent_preset: 'orch-executor',
  })
  assert.match(message, /无法读取活跃会话列表/)
  assert.match(message, /registry broken/)
  assert.deepEqual(created, [])
})

test('宿主没有 agents 服务时跳过冲突检查，保持原派发行为', async t => {
  const plain = tempDir(t)
  const { call, created, worktreeCalls } = setup([{ id: 'ws-plain', title: 'plain', path: plain }])
  const result = JSON.parse(await call('assistant_create_coordinator', {
    task: '改一下', workspace_id: 'ws-plain', agent_preset: 'orch-executor',
  })) as { worktree?: unknown }
  assert.equal(created.length, 1)
  assert.equal('worktree' in result, false)
  assert.deepEqual(worktreeCalls, [])
})

test('并发派发同一工作区：第二次把已创建未投递的会话算作冲突并建 worktree', async t => {
  const repo = makeRepo(t)
  const { call, prompts, worktreeCalls } = setup([{ id: 'ws-repo', title: 'repo', path: repo }], { agents: [] })
  await Promise.all([
    call('assistant_create_coordinator', { task: '任务一', workspace_id: 'ws-repo', agent_preset: 'orch-executor' }),
    call('assistant_create_coordinator', { task: '任务二', workspace_id: 'ws-repo', agent_preset: 'orch-executor' }),
  ])
  assert.equal(prompts.length, 2)
  assert.equal(worktreeCalls.length, 1)
  assert.equal(worktreeCalls[0]?.agentId, 'coordinator-2')
})

test('base_branch / worktree_branch 与 reuse_session_id 互斥', async () => {
  const { call, created } = setup()
  const withBase = await call('assistant_create_coordinator', {
    task: '继续修', reuse_session_id: 'coordinator-old', base_branch: 'main',
  })
  assert.match(withBase, /参数非法/)
  assert.match(withBase, /base_branch/)
  const withWorktree = await call('assistant_create_coordinator', {
    task: '继续修', reuse_session_id: 'coordinator-old', worktree_branch: 'fix-x',
  })
  assert.match(withWorktree, /参数非法/)
  assert.match(withWorktree, /worktree_branch/)
  assert.deepEqual(created, [])
})
