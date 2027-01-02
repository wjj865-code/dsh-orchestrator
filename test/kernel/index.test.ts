import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { apply, Config, inject, name, kernelConfigSchema } from '../../src/index.ts'
import type { HostTool } from '../../src/host/context.ts'
import type { GuardExecution } from '../../src/guard/guards.ts'
import { defaultState, readStateAt, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import type { OrchState } from '../../src/guard/state.ts'
import { asContext, tempDir, withIsolatedGitEnv } from '../helpers.ts'
import { fakeTeam, teamTask } from '../team-fixtures.ts'
import type { FakeTeamTask } from '../team-fixtures.ts'

const setup = (presets = new Map<string, unknown>()) => {
  const root = tempDir('orch-kernel-entry-')
  const main = join(root, 'repo')
  mkdirSync(join(main, '.git', 'worktrees', 'wt-1'), { recursive: true })
  const repo = join(root, 'wt-1')
  mkdirSync(repo, { recursive: true })
  writeFileSync(join(repo, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'wt-1')}\n`, 'utf8')
  const tools: HostTool[] = []
  const prompts: string[] = []
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const warnings: string[] = []
  const cleanups: Array<() => void> = []
  const team = fakeTeam()
  const ctx = {
    tools: {
      register(tool: HostTool) { tools.push(tool); return () => {} },
    },
    systemPrompt: { context: (entry: { name: string }) => { prompts.push(entry.name); return () => {} } },
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); return () => {} },
    effect(register: () => () => void) { cleanups.push(register()) },
    logger: { warn: (message: string) => { warnings.push(message) } },
    get: (name: string) => name === 'agentPresets'
      ? { presetForSession: (session: { id?: string } | undefined) => presets.get(session?.id ?? '') }
      : team.services.get(name),
  }
  return { repo, main, tools, prompts, handlers, warnings, cleanups, ctx, team, presets }
}

const agentOf = (repo: string, preset = 'orch-coordinator', id = `${preset}-1`): GuardExecution['agent'] => ({
  id, session: { id, header: { agentPreset: preset, cwd: repo } },
})

const rawCall = async (tool: HostTool, repo: string, args: Record<string, unknown>, preset = 'orch-coordinator'): Promise<string> =>
  String(await tool.execute(args, { agent: agentOf(repo, preset) } as unknown as Parameters<HostTool['execute']>[1]))
const call = async (tool: HostTool, repo: string, args: Record<string, unknown>, preset = 'orch-coordinator'): Promise<string> =>
  await withIsolatedGitEnv(async () => await rawCall(tool, repo, args, preset))
const callAgent = async (tool: HostTool, agent: unknown, args: Record<string, unknown>): Promise<string> =>
  await withIsolatedGitEnv(async () => String(await tool.execute(args, { agent } as unknown as Parameters<HostTool['execute']>[1])))
const gateOf = async (f: ReturnType<typeof setup>, agent: unknown, tool = 'write'): Promise<{ kind: string; reason?: string }> => {
  const pre = f.handlers.get('tools/pre-execute') as unknown as (exec: unknown, next: () => Promise<{ kind: 'allow' }>) => Promise<{ kind: string; reason?: string }>
  return await pre({ name: tool, arguments: {}, agent, signal: new AbortController().signal }, async () => ({ kind: 'allow' }))
}

const violations: OrchState['violations'] = [{ time: 1, agent: 'orch-executor（e-1）', paths: ['src/a.ts'], reason: 'outside-scope' }]

interface PromptContextEntry {
  name: string
  text?: (input: { agent?: unknown }) => string
}

class MinimalSystemPrompt extends Service {
  readonly contexts: PromptContextEntry[] = []
  constructor(ctx: Context) { super(ctx, 'systemPrompt') }
  tools(_provider: unknown): () => void { return () => {} }
  section(_definition: unknown): () => void { return () => {} }
  context(definition: PromptContextEntry): () => void { this.contexts.push(definition); return () => {} }
}

class SubagentsStub extends Service {
  fixture: ReturnType<typeof fakeTeam>
  constructor(ctx: Context, fixture: ReturnType<typeof fakeTeam>) {
    super(ctx, 'subagents')
    this.fixture = fixture
  }
  rootOf(caller: object): object { return this.fixture.subagents.rootOf(caller) }
}

class SessionProjectionsStub extends Service {
  fixture: ReturnType<typeof fakeTeam>
  constructor(ctx: Context, fixture: ReturnType<typeof fakeTeam>) {
    super(ctx, 'sessionProjections')
    this.fixture = fixture
  }
  getProjections(subject: unknown, keys?: unknown): unknown { return this.fixture.sessionProjections.getProjections(subject, keys) }
}

const INDEX_ENTRY = pathToFileURL(fileURLToPath(new URL('../../src/index.ts', import.meta.url))).href
const PACKAGE_URL = new URL('../../package.json', import.meta.url).href

const makeMainRepo = (): { root: string; repo: string } => {
  const root = tempDir('orch-kernel-loader-')
  const repo = join(root, 'repo')
  mkdirSync(join(repo, 'src'), { recursive: true })
  const git = (args: readonly string[]): string => {
    const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`)
    return result.stdout
  }
  git(['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, '.gitignore'), '.dsh-orch/\n', 'utf8')
  writeFileSync(join(repo, 'README.md'), '# repo\n', 'utf8')
  git(['add', '.gitignore', 'README.md'])
  git(['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'init'])
  return { root, repo }
}

const resultTextOf = (result: ToolExecutionResult): string =>
  result.content.map(block => block.type === 'text' ? block.text : '').join('\n')

/** 真实 Cordis + ToolsService + Loader：Loader 的 create/update 是唯一配置入口，守卫通过真实工具派发观察。 */
const loadKernel = async (repo: string, config: Record<string, unknown>) => {
  const app = new Context()
  const promptService = new MinimalSystemPrompt(app)
  const team = fakeTeam({ tasks: [teamTask('executor-1', ['src'], 'in_progress', 'task-1')] })
  new SubagentsStub(app, team)
  new SessionProjectionsStub(app, team)
  const tools = new ToolsService(app)
  const loaderFiber = app.plugin(Loader, { baseUrl: PACKAGE_URL })
  await loaderFiber
  tools.setRoot(new NativeToolRegistry())
  const id = await app.loader.create({ name: INDEX_ENTRY, config })
  await app.loader.await()
  const entry = app.loader.resolve(id)
  const fiber = entry.fiber
  assert.ok(fiber !== undefined, 'orchestrator entry 必须激活出 Fiber')
  tools.register({
    name: 'write',
    description: '向临时仓库写入文件的测试工具',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
      additionalProperties: false,
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value === undefined ? '' : String(value) }] },
    async execute(rawArgs) {
      const args = rawArgs as { path: string; content: string }
      writeFileSync(join(repo, args.path), args.content, 'utf8')
      return 'wrote'
    },
  })
  const warnings = (): string[] => app.logger.buffer
    .filter(message => message.type === 'warn')
    .flatMap(message => message.args)
    .filter((arg): arg is string => typeof arg === 'string')
  const executeWrite = async (path: string, content: string): Promise<ToolExecutionResult> => {
    const batch = await tools.execute({
      calls: [{
        type: 'tool-call', id: 'write-call', name: 'write', arguments: JSON.stringify({ path, content }),
      }] as unknown as Parameters<ToolsService['execute']>[0]['calls'],
      signal: new AbortController().signal,
      agent: {
        id: 'executor-1', session: { id: 'executor-1', header: { agentPreset: 'orch-executor', cwd: repo } },
      } as unknown as Agent,
    })
    const [callResult] = batch.results
    assert.ok(callResult !== undefined)
    return callResult.result
  }
  const close = async (): Promise<void> => {
    await fiber.dispose()
    await loaderFiber.dispose()
    await app.fiber.dispose()
  }
  return { app, tools, id, entry, fiber, warnings, executeWrite, close, prompts: promptService }
}

test('入口契约：根只注册 orch_mode、workspace_active_branches、状态卡、写任务门禁/写后守卫三个 Hook 与看门狗，不再持有哨兵/心跳运行时', () => {
  assert.equal(name, 'dsh-orchestrator')
  assert.deepEqual(inject, ['tools', 'systemPrompt'])
  const f = setup()
  apply(asContext(f.ctx))
  assert.deepEqual(f.tools.map(tool => tool.name), ['orch_mode', 'workspace_active_branches'])
  assert.deepEqual(f.prompts, ['orchestrator:v1-status'])
  assert.equal(f.handlers.has('tools/execute'), true)
  assert.equal(f.handlers.has('tools/post-execute'), true)
  assert.equal(f.handlers.has('tools/pre-execute'), true)
  assert.equal(f.handlers.has('tools/result'), false)
  assert.equal(f.handlers.has('subagent/start'), true)
  assert.equal(f.handlers.has('subagent/end'), true)
  assert.equal(f.handlers.has('loader/volatile-update'), false, '根不再为哨兵监听热更新')
  assert.equal(f.cleanups.length, 3, '派发并发绑定 + 提问转发清理 + 看门狗清理')
  assert.deepEqual(f.warnings, [])
})

test('内核配置 schema：默认六键与 volatile 元数据不变；旧哨兵键忽略且不建运行时，idleWatchdog=false 仍接线，非法值回落并 warn', () => {
  const defaults = kernelConfigSchema.parse({})
  assert.deepEqual(defaults, { protectDefaultBranch: true, idleWatchdog: true, idleWatchdogMinutes: 15, idleWatchdogIntervalMinutes: 5, maxActiveTaskSessions: 4, presetModels: {} })
  assert.deepEqual(kernelConfigSchema.parse({ protectDefaultBranch: false, idleWatchdog: false, maxActiveTaskSessions: 7 }), { ...defaults, protectDefaultBranch: false, idleWatchdog: false, maxActiveTaskSessions: 7 })
  for (const bad of [0, -1, 1.5, '4', Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(kernelConfigSchema.safeParse({ maxActiveTaskSessions: bad }).success, false, `应拒绝 ${String(bad)}`)
  }
  const dict = Config.dict as Record<string, { meta?: { default?: unknown; volatile?: boolean } }>
  assert.deepEqual(Object.keys(dict).sort(), Object.keys(defaults).sort())
  assert.equal(dict.maxActiveTaskSessions?.meta?.default, 4)
  assert.equal(dict.maxActiveTaskSessions?.meta?.volatile, true)
  assert.equal(dict.presetModels?.meta?.volatile, true)
  assert.deepEqual(dict.presetModels?.meta?.default, {})
  const legacy = setup()
  apply(asContext(legacy.ctx), { idleWatchdog: false, protectDefaultBranch: true, sentinel: true, sentinelIntervalMinutes: -1, progressHeartbeat: true, progressHeartbeatMinutes: 0 })
  assert.equal(legacy.cleanups.length, 3)
  assert.deepEqual(legacy.warnings, [])
  assert.equal(legacy.handlers.has('loader/volatile-update'), false)
  assert.equal(legacy.handlers.has('subagent/start'), true)
  for (const raw of [{ protectDefaultBranch: 'yes' }, { maxActiveTaskSessions: 0 }]) {
    const f = setup()
    apply(asContext(f.ctx), raw)
    assert.match(f.warnings[0] ?? '', /内核配置非法/)
  }
})

test('真实 Loader：默认保护 main，presetModels 与 protectDefaultBranch 热更新同 Fiber 生效，正小数与未知键合法', async () => {
  const { root, repo } = makeMainRepo()
  try {
    writeStateAt(stateFileForRoot(repo), {
      ...defaultState(1), active: true, phase: 'execute', taskBoundary: { teamRoot: 'executor-1', watermark: 0 },
    })
    const base = { idleWatchdogMinutes: 0.25, idleWatchdogIntervalMinutes: 0.25, unknownSetting: 'kept' }
    const host = await loadKernel(repo, { ...base, presetModels: { 'orch-executor': { provider: 'prov-old', model: 'model-old', reasoningEffort: 'high' } } })
    try {
      assert.equal(host.fiber.state, host.app.fiber.state, '默认配置下内核 Fiber 保持 ACTIVE')
      assert.deepEqual(host.warnings().filter(message => message.includes('内核配置非法')), [], '正小数与未知键不得触发非法配置回落')
      const protectedWrite = await host.executeWrite('src/default.ts', 'default')
      assert.equal(protectedWrite.isError ? protectedWrite.error.info?.code : undefined, 'ORCH_WRITE_VIOLATION', '默认 protectDefaultBranch=true 拦截 main 写入')
      assert.match(resultTextOf(protectedWrite), /protected-branch/)
      const promptEntry = host.prompts.contexts.find(item => item.name === 'orchestrator:v1-status')
      assert.ok(promptEntry?.text !== undefined)
      const coordinator = { id: 'c-1', session: { id: 'c-1', header: { agentPreset: 'orch-coordinator', cwd: repo } } }
      const firstPrompt = promptEntry.text({ agent: coordinator })
      for (const value of ['orch-executor', 'prov-old', 'model-old', 'high']) assert.ok(firstPrompt.includes(value), `初始路由指引缺少 ${value}`)
      const activeFiber = host.entry.fiber
      assert.ok(activeFiber !== undefined)
      const activeState = activeFiber.state
      const plannerRoute = { 'orch-planner': { provider: 'prov-new', model: 'model-new' } }
      await host.app.loader.update(host.id, { config: { ...base, protectDefaultBranch: false, idleWatchdog: false, presetModels: plannerRoute } })
      assert.equal(host.app.loader.resolve(host.id).fiber, activeFiber, '热更新不得重挂 Fiber')
      assert.equal(activeFiber.state, activeState, '热更新后同一 Fiber 仍为原 ACTIVE 状态')
      assert.equal(host.app.loader.locate(activeFiber), host.id)
      const secondPrompt = promptEntry.text({ agent: coordinator })
      for (const value of ['orch-planner', 'prov-new', 'model-new']) assert.ok(secondPrompt.includes(value), `热更新后路由指引缺少 ${value}`)
      assert.equal(secondPrompt.includes('prov-old'), false, '旧路由配置不得残留')
      const before = await host.executeWrite('src/a.ts', 'before')
      assert.equal(before.isError, false, '关闭保护后写域内 main 写入被接受')
      assert.equal(readFileSync(join(repo, 'src', 'a.ts'), 'utf8'), 'before')
      await host.app.loader.update(host.id, { config: { ...base, protectDefaultBranch: true, idleWatchdog: false, presetModels: plannerRoute } })
      assert.equal(host.app.loader.resolve(host.id).fiber, activeFiber, '热更新不得重挂 Fiber')
      assert.equal(activeFiber.state, activeState, '热更新后同一 Fiber 仍为原 ACTIVE 状态')
      const after = await host.executeWrite('src/b.ts', 'after')
      assert.equal(after.isError ? after.error.info?.code : undefined, 'ORCH_WRITE_VIOLATION', '热开启保护后同一工具立即拦截')
      assert.match(resultTextOf(after), /protected-branch/)
      assert.equal(readFileSync(join(repo, 'src', 'b.ts'), 'utf8'), 'after', '后检失败不回滚已落盘改动')
      const state = readStateAt(stateFileForRoot(repo))
      assert.equal(state.violations.at(-1)?.reason, 'protected-branch')
      assert.deepEqual(state.violations.at(-1)?.paths, ['src/b.ts'])
      assert.equal(host.warnings().some(message => message.includes('内核配置非法')), false)
    } finally {
      await host.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('废弃字段 requireWorktreeOnParallel：start 保留旧值、cancel 回落默认占位，均不按 config 同步', async () => {
  const f = setup()
  apply(asContext(f.ctx), { protectDefaultBranch: true, requireWorktreeOnParallel: true })
  writeStateAt(stateFileForRoot(f.repo), { ...defaultState(1), requireWorktreeOnParallel: false })
  await call(f.tools[0], f.repo, { action: 'start' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).requireWorktreeOnParallel, false)
  await call(f.tools[0], f.repo, { action: 'cancel' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).requireWorktreeOnParallel, true)
})

test('orch_mode：start → phase → 受管 status 只读阶段/身份/违规摘要 → 未验证结单拒绝 → 验证后结单通过；违规历史保留并提示', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  const tool = f.tools[0]
  await call(tool, f.repo, { action: 'start' })
  let state = readStateAt(stateFileForRoot(f.repo))
  assert.equal(state.active, true)
  assert.equal(state.phase, 'plan')
  await call(tool, f.repo, { action: 'phase', phase: 'execute' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).phase, 'execute')
  f.team.control.tasks = [teamTask('orch-executor-1', ['src']), teamTask('orch-verifier-1', [])]
  const executor = JSON.parse(await call(tool, f.repo, { action: 'status' }, 'orch-executor')) as Record<string, unknown>
  assert.deepEqual([executor.active, executor.preset, executor.agentId], [true, 'orch-executor', 'orch-executor-1'])
  assert.deepEqual(Object.keys(executor).sort(), ['active', 'agentId', 'phase', 'preset', 'violations'])
  assert.match(await call(tool, f.repo, { action: 'complete' }), /拒绝结单/)
  writeStateAt(stateFileForRoot(f.repo), { ...readStateAt(stateFileForRoot(f.repo)), evidence: [{ command: 'pnpm test', at: Date.now(), exitCode: 0, stale: false }], violations })
  const done = await call(tool, f.repo, { action: 'complete' })
  assert.match(done, /结单通过/)
  assert.match(done, /历史违规记录 1 条/)
  state = readStateAt(stateFileForRoot(f.repo))
  assert.equal(state.active, false)
  assert.equal(state.phase, 'deliver')
  assert.equal(state.violations.length, 1)
  assert.match(await call(tool, f.repo, { action: 'cancel' }), /已取消/)
  state = readStateAt(stateFileForRoot(f.repo))
  assert.deepEqual(state.evidence, [])
  assert.deepEqual(state.violations, violations)
  assert.match(await call(tool, f.repo, { action: 'status' }), /"violations": 1/)
  assert.match(await call(tool, f.repo, { action: 'nope' }), /参数非法/)
})

test('任务边界水位：start/complete/cancel 推进到 Team 最大数字 task id 且单调不减，start 放行水位后新任务', async () => {
  const rows = [
    { action: 'start', first: ['task-5', 'task-6'], watermark: 6, remaining: [] },
    { action: 'complete', first: ['task-3'], watermark: 3, remaining: ['task-1'] },
    { action: 'cancel', first: ['task-4'], watermark: 4, remaining: [] },
  ] as const
  for (const row of rows) {
    const f = setup()
    apply(asContext(f.ctx))
    const tool = f.tools[0]!, coordinator = agentOf(f.repo, 'orch-coordinator', 'coord-1')!, executor = agentOf(f.repo, 'orch-executor', 'exec-1')!
    f.team.setRoot(executor, coordinator)
    const passEvidence = () => writeStateAt(stateFileForRoot(f.repo), { ...readStateAt(stateFileForRoot(f.repo)), active: true, evidence: [{ command: 'pnpm test', at: Date.now(), exitCode: 0, stale: false }] })
    const step = async (ids: readonly string[], label: string) => {
      f.team.control.tasks = ids.map(id => teamTask('x', [], 'completed', id))
      if (row.action === 'complete') passEvidence()
      await callAgent(tool, coordinator, { action: row.action })
      const state = readStateAt(stateFileForRoot(f.repo))
      assert.equal(state.active, row.action === 'start', label)
      assert.deepEqual(state.taskBoundary, { teamRoot: 'coord-1', watermark: row.watermark }, `${label} 水位`)
    }
    if (row.action !== 'start') await callAgent(tool, coordinator, { action: 'start' })
    await step(row.first, `${row.action} 首次`)
    if (row.action === 'start') {
      for (const [id, kind] of [['task-6', 'deny'], ['task-7', 'allow']] as const) {
        f.team.control.tasks = [teamTask('exec-1', ['src'], 'in_progress', id)]
        assert.equal((await gateOf(f, executor)).kind, kind, id)
      }
    }
    await step(row.remaining, `${row.action} 删除最高任务后`)
  }
})

test('任务边界水位：start 缺 Team 根会话身份时拒绝且不写状态', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  const tool = f.tools[0]!, coordinator = agentOf(f.repo, 'orch-coordinator', 'coord-1')!
  f.team.setRoot(coordinator, { session: {} })
  await callAgent(tool, coordinator, { action: 'start' })
  assert.equal(existsSync(stateFileForRoot(f.repo)), false, '缺 Team 根身份不得写状态')
})

test('任务边界水位：complete/cancel 遇投影不可用清除旧边界，水位之上的旧任务也不能授权', async () => {
  for (const action of ['complete', 'cancel'] as const) {
    const f = setup()
    apply(asContext(f.ctx))
    const tool = f.tools[0]!, coordinator = agentOf(f.repo, 'orch-coordinator', 'coord-1')!, executor = agentOf(f.repo, 'orch-executor', 'exec-1')!
    f.team.setRoot(executor, coordinator)
    f.team.control.tasks = [teamTask('x', [], 'completed', 'task-4')]
    await callAgent(tool, coordinator, { action: 'start' })
    writeStateAt(stateFileForRoot(f.repo), { ...readStateAt(stateFileForRoot(f.repo)), evidence: [{ command: 'pnpm test', at: Date.now(), exitCode: 0, stale: false }] })
    f.team.control.failure = 'corrupt team record'
    assert.match(await callAgent(tool, coordinator, { action }), /已清除任务边界/, action)
    const state = readStateAt(stateFileForRoot(f.repo))
    assert.deepEqual([state.active, state.taskBoundary], [false, undefined], action)
    f.team.control.failure = undefined
    f.team.control.tasks = [teamTask('exec-1', ['src'], 'in_progress', 'task-5')]
    assert.equal((await gateOf(f, executor)).kind, 'deny', action)
  }
})

test('Team 根不一致：active 边界不可被其他 Team 的 start/complete/cancel 接管，占用 Team 结束后当前 Team 可重建', async () => {
  for (const action of ['cancel', 'start', 'complete'] as const) {
    const f = setup()
    apply(asContext(f.ctx))
    const tool = f.tools[0]!, coordinatorA = agentOf(f.repo, 'orch-coordinator', 'root-a')!, coordinatorB = agentOf(f.repo, 'orch-coordinator', 'root-b')!
    const executorB = agentOf(f.repo, 'orch-executor', 'exec-b')!
    f.team.setRoot(executorB, coordinatorB)
    f.team.control.tasks = []
    await callAgent(tool, coordinatorA, { action: 'start' })
    writeStateAt(stateFileForRoot(f.repo), {
      ...readStateAt(stateFileForRoot(f.repo)),
      evidence: [{ command: 'pnpm test', at: Date.now(), exitCode: 0, stale: false }],
    })
    f.team.control.tasks = [teamTask('exec-b', ['src'], 'in_progress', 'task-1')]
    const mismatch = await gateOf(f, executorB)
    assert.equal(mismatch.kind, 'deny', action)
    f.team.control.tasks = [teamTask('exec-b', ['src'], 'completed', 'task-1')]
    const takeover = await callAgent(tool, coordinatorB, { action })
    assert.match(takeover, /其他 Team/)
    const occupied = readStateAt(stateFileForRoot(f.repo))
    assert.equal(occupied.active, true)
    assert.deepEqual(occupied.taskBoundary, { teamRoot: 'root-a', watermark: 0 })
    await callAgent(tool, coordinatorA, { action: 'cancel' })
    assert.equal(readStateAt(stateFileForRoot(f.repo)).active, false)
    if (action !== 'complete') {
      await callAgent(tool, coordinatorB, { action })
      assert.deepEqual(readStateAt(stateFileForRoot(f.repo)).taskBoundary, { teamRoot: 'root-b', watermark: 1 }, `${action} 当前 Team root 重建边界`)
      f.team.control.tasks = [teamTask('exec-b', ['src'], 'in_progress', 'task-2')]
      assert.equal((await gateOf(f, executorB)).kind, 'allow', `${action} root-B 重建后 root-B 新任务可写`)
    }
  }
})

test('orch_mode：start 要求官方 Team 投影可用且 enabled=true；代表投影失败 fail-closed 拒绝且不写状态', async () => {
  const patches = {
    disabled: { enabled: false }, 'root-throws': { throwRootOf: true },
    failure: { failure: 'corrupt team record' }, 'missing-projections': { missingProjections: true },
  }
  for (const [mode, patch] of Object.entries(patches)) {
    const f = setup()
    Object.assign(f.team.control, patch)
    apply(asContext(f.ctx))
    const message = await call(f.tools[0], f.repo, { action: 'start' })
    assert.match(message, mode === 'disabled' ? /官方 Team 未启用/ : /官方 Team 不可用/, mode)
    assert.match(message, /未开启编排/, mode)
    assert.equal(existsSync(stateFileForRoot(f.repo)), false, `${mode} 不写状态`)
  }
})

test('orch_mode：本 Team 有遗留 in_progress 任务时拒绝 start 且保留原状态；仅 completed/pending 时允许开启', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  const tool = f.tools[0]
  const seeded: OrchState = { ...defaultState(1), active: false, phase: 'idle', evidence: [{ command: 'pnpm test', at: 5, exitCode: 0, stale: false }], violations }
  writeStateAt(stateFileForRoot(f.repo), seeded)
  f.team.control.tasks = [teamTask('orch-executor-1', ['src'], 'in_progress', 'task-old'), teamTask('other', ['docs'], 'in_progress', 'task-other')]
  const blocked = await call(tool, f.repo, { action: 'start' })
  assert.match(blocked, /拒绝 orch_mode start/)
  assert.match(blocked, /in_progress/)
  assert.match(blocked, /task-old/)
  assert.match(blocked, /task-other/)
  assert.deepEqual(readStateAt(stateFileForRoot(f.repo)), seeded)
  f.team.control.tasks = [teamTask('orch-executor-1', ['src'], 'completed', 'task-old'), teamTask('orch-executor-1', ['docs'], 'pending', 'task-pending')]
  const teamBefore = JSON.stringify(f.team.control.tasks)
  const opened = await call(tool, f.repo, { action: 'start' })
  assert.match(opened, /编排模式已开启/)
  assert.match(opened, /历史违规保留 1 条/)
  const state = readStateAt(stateFileForRoot(f.repo))
  assert.equal(state.active, true)
  assert.deepEqual(state.evidence, [])
  assert.deepEqual(state.violations, violations)
  await call(tool, f.repo, { action: 'status' }, 'orch-executor')
  assert.equal(JSON.stringify(f.team.control.tasks), teamBefore, 'start/status 不改写官方任务板')
})

test('orch_mode：公开 schema 删除 scope 与 writeScopes；旧 scope 调用被拒且不创建状态', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  const tool = f.tools[0]
  const parameters = tool.parameters as { properties: Record<string, { enum?: string[] }> }
  assert.equal(parameters.properties.action?.enum?.includes('scope'), false)
  assert.equal('writeScopes' in parameters.properties, false)
  assert.match(await call(tool, f.repo, { action: 'scope', writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] }), /参数非法/)
  assert.match(await call(tool, f.repo, { action: 'start', writeScopes: [] }), /参数非法/)
  assert.equal(existsSync(stateFileForRoot(f.repo)), false)
})

test('orch_mode：非协调者的写动作与 cancel 被拒且状态不变；受管子代理只能 status 看阶段、身份与近期违规', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  const tool = f.tools[0]
  const before: OrchState = {
    ...defaultState(1), active: true, phase: 'execute',
    violations,
  }
  writeStateAt(stateFileForRoot(f.repo), before)
  f.team.control.tasks = [teamTask('orch-executor-1', ['src']), teamTask('orch-verifier-1', ['docs']), teamTask('other', ['secret'])]
  const teamBefore = JSON.stringify(f.team.control.tasks)
  const writes = [
    { action: 'start' },
    { action: 'phase', phase: 'verify' },
    { action: 'complete' },
    { action: 'cancel' },
  ]
  for (const preset of ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier', 'orch-assistant', 'standard']) {
    for (const args of writes) {
      assert.match(await call(tool, f.repo, args, preset), /仅 orch-coordinator 可执行/, `${preset} ${args.action}`)
    }
    assert.deepEqual(readStateAt(stateFileForRoot(f.repo)), before, `${preset} 不能改状态`)
  }
  for (const preset of ['orch-executor', 'orch-verifier', 'orch-explorer']) {
    const status = JSON.parse(await call(tool, f.repo, { action: 'status' }, preset)) as Record<string, unknown>
    assert.equal(status.preset, preset)
    assert.equal((status.violations as { total: number }).total, 1)
  }
  assert.equal(JSON.stringify(f.team.control.tasks), teamBefore, 'status 不写、不缓存、不重排官方任务')
})

test('orch_mode：standard↔协调者身份随有效 preset 双向切换，拒绝时不改状态与违规历史且不改创建头', async () => {
  const scenarios = [
    { header: 'standard', active: false, steps: [['orch-coordinator', true], ['standard', false]] },
    { header: 'orch-coordinator', active: true, steps: [['orch-executor', false], ['standard', false]] },
  ] as const
  for (const { header, active, steps } of scenarios) {
    const f = setup()
    apply(asContext(f.ctx))
    writeStateAt(stateFileForRoot(f.repo), { ...defaultState(1), active, phase: 'execute', violations })
    const tool = f.tools[0]!, agent = agentOf(f.repo, header, 'switch-1')
    const callAs = async (args: Record<string, unknown>): Promise<string> =>
      await withIsolatedGitEnv(async () => String(await tool.execute(args, { agent } as unknown as Parameters<HostTool['execute']>[1])))
    for (const [preset, allowed] of steps) {
      f.presets.set('switch-1', preset)
      const before = readStateAt(stateFileForRoot(f.repo))
      if (allowed) {
        assert.equal((JSON.parse(await callAs({ action: 'status' })) as { active: boolean }).active, false)
        assert.match(await callAs({ action: 'start' }), /编排模式已开启/)
      } else {
        assert.match(await callAs({ action: 'cancel' }), /仅 orch-coordinator 可执行/, `${header}->${preset}`)
        assert.deepEqual(readStateAt(stateFileForRoot(f.repo)), before, `${header}->${preset} 不改状态`)
      }
      assert.equal(agent?.session?.header?.agentPreset, header, '插件不得改写创建头')
    }
  }
})

test('orch_mode：投影空值或读取抛错时代表性强回退旧 header，不向调用者抛错', async () => {
  for (const mode of ['empty', 'throws', 'get-throws'] as const) {
    const f = setup()
    const original = f.ctx.get
    if (mode === 'empty') f.ctx.get = (name: string) => name === 'agentPresets' ? { presetForSession: () => '' } : original(name)
    if (mode === 'throws') f.ctx.get = (name: string) => name === 'agentPresets' ? { presetForSession: () => { throw new Error('registry offline') } } : original(name)
    if (mode === 'get-throws') f.ctx.get = () => { throw new Error('services offline') }
    apply(asContext(f.ctx))
    const tool = f.tools[0]!
    assert.match(await call(tool, f.repo, { action: 'status' }, 'orch-coordinator'), /"phase": "idle"/, `${mode} 旧 coordinator 仍可 status`)
    assert.match(await call(tool, f.repo, { action: 'start' }, 'standard'), /仅 orch-coordinator 可执行/, `${mode} standard 仍被拒`)
  }
})

test('orch_mode：主检出与普通目录的写动作被拒且不写状态；status 只读可用、cancel 可清理主仓旧 active', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  const tool = f.tools[0]
  const legacyMain: OrchState = {
    ...defaultState(1), active: true, phase: 'execute', evidence: [{ command: 'pnpm test', at: 5, exitCode: 0, stale: false }],
    violations,
  }
  writeStateAt(stateFileForRoot(f.main), legacyMain)
  const writes: Array<Record<string, unknown>> = [
    { action: 'start' },
    { action: 'phase', phase: 'verify' },
    { action: 'complete' },
  ]
  for (const args of writes) {
    const message = await call(tool, f.main, args)
    assert.match(message, /拒绝 orch_mode/)
    assert.match(message, /linked worktree/)
    assert.match(message, /workspace_active_branches/)
    assert.match(message, /enter_worktree/)
    assert.deepEqual(readStateAt(stateFileForRoot(f.main)), legacyMain, `主仓拒绝 ${String(args.action)} 不得写状态`)
  }
  const plain = join(tempDir('orch-plain-'), 'plain')
  mkdirSync(plain, { recursive: true })
  for (const args of writes) {
    assert.match(await call(tool, plain, args), /拒绝 orch_mode/)
    assert.equal(existsSync(stateFileForRoot(plain)), false, '普通目录拒绝不得创建状态')
  }
  const status = JSON.parse(await call(tool, f.main, { action: 'status' })) as Record<string, unknown>
  assert.equal(status.active, true)
  assert.equal(status.phase, 'execute')
  assert.deepEqual(readStateAt(stateFileForRoot(f.main)), legacyMain, 'status 只读不改状态')
  const plainStatus = JSON.parse(await call(tool, plain, { action: 'status' })) as Record<string, unknown>
  assert.equal(plainStatus.active, false)
  assert.equal(existsSync(stateFileForRoot(plain)), false, 'status 不创建状态')
  assert.match(await call(tool, f.main, { action: 'cancel' }), /已取消/)
  const cancelled = readStateAt(stateFileForRoot(f.main))
  assert.equal(cancelled.active, false)
  assert.equal(cancelled.phase, 'idle')
  assert.deepEqual(cancelled.violations, violations)
})

test('orch_mode：linked worktree 写动作幂等确保全局 ignore（相对 core.excludesfile 按 worktree 根解析），只写本 worktree 状态', async () => {
  await withIsolatedGitEnv(async env => {
    const f = setup()
    apply(asContext(f.ctx))
    const tool = f.tools[0]
    assert.equal(existsSync(env.ignoreFile), false)
    assert.match(await rawCall(tool, f.repo, { action: 'start' }), /编排模式已开启/)
    const rules = () => readFileSync(env.ignoreFile, 'utf8').split(/\r?\n/).filter(Boolean)
    assert.deepEqual(rules(), ['.agents/', '.dsh-orch/'])
    assert.equal(readStateAt(stateFileForRoot(f.repo)).active, true)
    assert.equal(existsSync(stateFileForRoot(f.main)), false, '主仓不得出现共享状态')
    assert.equal(existsSync(join(f.main, '.dsh-orch')), false)
    assert.match(await rawCall(tool, f.repo, { action: 'phase', phase: 'execute' }), /阶段已切换/)
    assert.deepEqual(rules(), ['.agents/', '.dsh-orch/'], '重复 ensure 保持幂等')
    writeFileSync(env.gitConfigGlobal, '[core]\n\texcludesfile = relignore\n')
    const hostCwd = join(env.root, 'host-cwd')
    mkdirSync(hostCwd, { recursive: true })
    const oldCwd = process.cwd()
    process.chdir(hostCwd)
    try {
      assert.match(await rawCall(tool, f.repo, { action: 'start' }), /编排模式已开启/)
      assert.equal(readFileSync(join(f.repo, 'relignore'), 'utf8'), '.agents/\n.dsh-orch/\n')
      assert.equal(existsSync(join(hostCwd, 'relignore')), false, '不得写到宿主进程 cwd')
    } finally {
      process.chdir(oldCwd)
    }
  })
})

test('orch_mode：全局 ignore 不可写时写动作拒绝且不写状态；status/cancel 不依赖 ensure', async () => {
  await withIsolatedGitEnv(async env => {
    mkdirSync(env.ignoreFile, { recursive: true })
    const f = setup()
    apply(asContext(f.ctx))
    const tool = f.tools[0]
    const start = await rawCall(tool, f.repo, { action: 'start' })
    assert.match(start, /拒绝 orch_mode start/)
    assert.match(start, /全局 git ignore/)
    assert.equal(existsSync(stateFileForRoot(f.repo)), false, 'ensure 失败不得写状态')
    const seeded: OrchState = {
      ...defaultState(1), active: true, phase: 'execute', evidence: [{ command: 'pnpm test', at: 9, exitCode: 0, stale: false }],
    }
    writeStateAt(stateFileForRoot(f.repo), seeded)
    for (const args of [
      { action: 'phase', phase: 'verify' },
      { action: 'complete' },
    ]) {
      assert.match(await rawCall(tool, f.repo, args), /全局 git ignore/, String(args.action))
      assert.deepEqual(readStateAt(stateFileForRoot(f.repo)), seeded, `${String(args.action)} 拒绝后状态不变`)
    }
    const status = JSON.parse(await rawCall(tool, f.repo, { action: 'status' })) as Record<string, unknown>
    assert.equal(status.active, true)
    assert.match(await rawCall(tool, f.repo, { action: 'cancel' }), /已取消/)
    assert.equal(readStateAt(stateFileForRoot(f.repo)).active, false)
  })
})

test('缺少事件服务时降级：仍注册工具并 warn 写任务门禁/写后守卫与看门狗未注册', () => {
  const f = setup()
  const { on: _on, ...rest } = f.ctx
  apply(asContext({ ...rest, tools: { register: f.ctx.tools.register } }))
  assert.equal(f.tools.length, 2)
  assert.ok(f.warnings.some(message => /写任务门禁与写后守卫未注册/.test(message)))
  assert.ok(f.warnings.some(message => /空闲看门狗未注册/.test(message)))
})
