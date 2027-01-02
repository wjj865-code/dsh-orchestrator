import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PostToolDecision, ToolDispatchExecution, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createWriteGuard } from '../../src/guard/guards.ts'
import { defaultState, readStateAt, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import { asContext, tempDir, withIsolatedGitEnv } from '../helpers.ts'

const ok = (text = 'ok'): ToolExecutionResult => ({ isError: false, value: {}, content: [{ type: 'text', text }] })
const agentOf = (cwd: string, preset: string, id = `${preset}-1`) => ({
  id, session: { id, header: { agentPreset: preset, cwd } },
})
const callOf = (name: string, args: unknown, agent: unknown): ToolDispatchExecution =>
  ({ name, arguments: args, agent, signal: new AbortController().signal } as unknown as ToolDispatchExecution)
type ExecuteHook = (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>
type PostHook = (exec: ToolExecution, result: ToolExecutionResult, next: () => Promise<PostToolDecision>) => Promise<PostToolDecision>

const makeGuard = (workingDirs?: Map<object, string>, presets?: Map<string, unknown>) => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const warnings: string[] = []
  const ctx = {
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); return () => {} },
    get: (name: string) => name === 'workingDirectory'
      ? { get: (session: object) => workingDirs?.get(session) }
      : name === 'agentPresets' && presets !== undefined
        ? { presetForSession: (session: { id?: string } | undefined) => presets.get(session?.id ?? '') }
        : undefined,
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  createWriteGuard(asContext(ctx))
  const execute = handlers.get('tools/execute') as ExecuteHook
  const post = handlers.get('tools/post-execute') as PostHook
  const run = async (exec: ToolDispatchExecution, body: () => Promise<ToolExecutionResult> | ToolExecutionResult) => {
    let executed = false
    const raw = await execute(exec, async () => { executed = true; return await body() })
    const decision = await post(exec, raw, async () => ({ kind: 'accept' }))
    const result: ToolExecutionResult = decision.kind === 'block'
      ? {
        isError: true, content: decision.feedback,
        error: {
          message: decision.feedback.map(block => block.type === 'text' ? block.text : '').join('\n'),
          ...decision.info === undefined ? {} : { info: decision.info },
        },
      }
      : raw
    return {
      executed, result,
      text: result.content.map(block => block.type === 'text' ? block.text : '').join('\n'),
      code: result.isError ? result.error.info?.code : undefined,
    }
  }
  return { run, warnings }
}

const makeTree = () => {
  const root = tempDir('orch-nav-')
  const main = join(root, 'repo')
  mkdirSync(main, { recursive: true })
  const git = (args: string[]) => {
    const result = spawnSync('git', ['-C', main, ...args], { encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
  }
  git(['init', '-q', '-b', 'main'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'test'])
  writeFileSync(join(main, 'README.md'), '# repo\n', 'utf8')
  git(['add', 'README.md'])
  git(['commit', '-q', '-m', 'init'])
  const wt = join(main, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true })
  git(['worktree', 'add', '-q', '-b', 'feat/wt', wt])
  return { root, main, wt }
}

test('直派/受管子代理保留 worktree 工具：四角色 enter/create/exit 均透传，enter/create 前 ensure 全局 ignore', async () => {
  for (const preset of ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier']) {
    for (const tool of ['enter_worktree', 'create_worktree']) {
      await withIsolatedGitEnv(async env => {
        const { main } = makeTree()
        const g = makeGuard()
        const r = await g.run(callOf(tool, { name: 'x', from: 'main' }, agentOf(main, preset, 'm-1')), () => ok('ran'))
        assert.equal(r.executed, true, `${preset} ${tool}`)
        assert.equal(r.result.isError, false, `${preset} ${tool}`)
        assert.equal(r.text, 'ran')
        assert.deepEqual(readFileSync(env.ignoreFile, 'utf8').split(/\r?\n/).filter(Boolean), ['.agents/', '.dsh-orch/'], `${preset} ${tool}`)
      })
    }
    await withIsolatedGitEnv(async env => {
      const { main, wt } = makeTree()
      const g = makeGuard()
      const r = await g.run(callOf('exit_worktree', {}, agentOf(wt, preset, 'm-1')), () => ok('exited'))
      assert.equal(r.executed, true, `${preset} exit`)
      assert.equal(r.result.isError, false, `${preset} exit`)
      assert.equal(existsSync(env.ignoreFile), false, `${preset} exit 不 ensure`)
      assert.equal(existsSync(stateFileForRoot(wt)), false)
      assert.equal(existsSync(stateFileForRoot(main)), false)
    })
  }
})

test('直接派发的 executor 在活动编排状态存在时仍可 exit/enter（协调者侧守卫不误伤）', async () => {
  await withIsolatedGitEnv(async env => {
    const { main, wt } = makeTree()
    writeStateAt(stateFileForRoot(wt), { ...defaultState(1), active: true, phase: 'execute' })
    const workingDirs = new Map<object, string>()
    const agent = agentOf(main, 'orch-executor', 'e-direct')
    workingDirs.set(agent.session, wt)
    const g = makeGuard(workingDirs)
    const exited = await g.run(callOf('exit_worktree', {}, agent), () => ok('exited'))
    assert.equal(exited.executed, true)
    assert.equal(exited.result.isError, false)
    workingDirs.delete(agent.session)
    const entered = await g.run(callOf('enter_worktree', { name: 'direct-next', from: 'main' }, agent), () => ok('entered'))
    assert.equal(entered.executed, true)
    assert.equal(entered.result.isError, false)
    assert.deepEqual(readFileSync(env.ignoreFile, 'utf8').split(/\r?\n/).filter(Boolean), ['.agents/', '.dsh-orch/'])
  })
})

test('导航守卫按当前有效 preset：协调者二次 enter/活动 exit 被拒，反向 executor 放行', async () => {
  await withIsolatedGitEnv(async () => {
    const { main, wt } = makeTree()
    writeStateAt(stateFileForRoot(wt), { ...defaultState(1), active: true, phase: 'execute' })
    const workingDirs = new Map<object, string>()
    const coordinator = agentOf(main, 'standard', 'switch-nav')
    const executor = agentOf(main, 'orch-coordinator', 'switch-exec')
    workingDirs.set(coordinator.session, wt)
    const coordinatorPresets = new Map<string, unknown>([['switch-nav', 'orch-coordinator']])
    for (const tool of ['enter_worktree', 'exit_worktree']) {
      const r = await makeGuard(workingDirs, coordinatorPresets).run(callOf(tool, { name: 'second' }, coordinator), () => ok('must not run'))
      assert.equal(r.executed, false, tool)
      assert.equal(r.code, 'ORCH_WORKTREE_NAV_DENIED', tool)
    }
    assert.equal(readStateAt(stateFileForRoot(wt)).active, true)
    workingDirs.delete(coordinator.session)
    workingDirs.set(executor.session, wt)
    const executorPresets = new Map<string, unknown>([['switch-exec', 'orch-executor']])
    const exited = await makeGuard(workingDirs, executorPresets).run(callOf('exit_worktree', {}, executor), () => ok('exited'))
    assert.equal(exited.executed, true)
    assert.equal(exited.result.isError, false)
    workingDirs.delete(executor.session)
    const entered = await makeGuard(workingDirs, executorPresets).run(callOf('enter_worktree', { name: 'direct-next', from: 'main' }, executor), () => ok('entered'))
    assert.equal(entered.executed, true)
    assert.equal(entered.result.isError, false)
  })
})

test('协调者已在 linked worktree 时拒绝二次 enter/create，不执行 next()', async () => {
  await withIsolatedGitEnv(async () => {
    const { main, wt } = makeTree()
    const workingDirs = new Map<object, string>()
    const agent = agentOf(main, 'orch-coordinator', 'c-1')
    workingDirs.set(agent.session, wt)
    for (const tool of ['enter_worktree', 'create_worktree']) {
      const g = makeGuard(workingDirs)
      const r = await g.run(callOf(tool, { name: 'second' }, agent), () => ok('must not run'))
      assert.equal(r.executed, false, tool)
      assert.equal(r.code, 'ORCH_WORKTREE_NAV_DENIED', tool)
      assert.match(r.text, /已在 linked worktree/)
      assert.match(r.text, /不得再次 enter\/create/)
    }
  })
})

test('协调者活动编排期间拒绝 exit；complete/cancel 使 active=false 后可退出，且 exit 不依赖 ignore ensure', async () => {
  await withIsolatedGitEnv(async env => {
    const { main, wt } = makeTree()
    writeStateAt(stateFileForRoot(wt), { ...defaultState(1), active: true, phase: 'execute' })
    const workingDirs = new Map<object, string>()
    const agent = agentOf(main, 'orch-coordinator', 'c-1')
    workingDirs.set(agent.session, wt)
    const activeGuard = makeGuard(workingDirs)
    const denied = await activeGuard.run(callOf('exit_worktree', {}, agent), () => ok('must not run'))
    assert.equal(denied.executed, false)
    assert.equal(denied.code, 'ORCH_WORKTREE_NAV_DENIED')
    assert.match(denied.text, /编排活动期间不得 exit_worktree/)
    assert.equal(readStateAt(stateFileForRoot(wt)).active, true, '拒绝退出不改状态')

    writeStateAt(stateFileForRoot(wt), { ...defaultState(1), active: false, phase: 'deliver' })
    mkdirSync(env.ignoreFile, { recursive: true })
    const inactiveGuard = makeGuard(workingDirs)
    const allowed = await inactiveGuard.run(callOf('exit_worktree', {}, agent), () => ok('exited'))
    assert.equal(allowed.executed, true)
    assert.equal(allowed.result.isError, false)
    assert.equal(allowed.text, 'exited')
  })
})

test('协调者在主检出首次 enter/create 可通过并先确保全局 ignore；ensure 失败则在 next() 前拒绝', async () => {
  for (const tool of ['enter_worktree', 'create_worktree']) {
    await withIsolatedGitEnv(async env => {
      const { main } = makeTree()
      const g = makeGuard()
      assert.equal(existsSync(env.ignoreFile), false)
      const r = await g.run(callOf(tool, { name: 'feat/a', from: 'main' }, agentOf(main, 'orch-coordinator', 'c-1')), () => ok('entered'))
      assert.equal(r.executed, true, tool)
      assert.equal(r.result.isError, false, tool)
      assert.equal(r.text, 'entered')
      assert.deepEqual(readFileSync(env.ignoreFile, 'utf8').split(/\r?\n/).filter(Boolean), ['.agents/', '.dsh-orch/'], tool)
    })
  }
  await withIsolatedGitEnv(async env => {
    const { main } = makeTree()
    // 夹具先完成 git init/add/commit，再把默认全局 ignore 路径变成目录模拟不可写：
    // Linux Git 在读写仓库时就会校验已存在的 exclude 路径，提前创建目录会让 makeTree 自身失败。
    mkdirSync(env.ignoreFile, { recursive: true })
    const g = makeGuard()
    const r = await g.run(callOf('enter_worktree', { name: 'feat/a', from: 'main' }, agentOf(main, 'orch-coordinator', 'c-1')), () => ok('must not run'))
    assert.equal(r.executed, false)
    assert.equal(r.result.isError, true)
    assert.equal(r.code, 'ORCH_GITIGNORE_UNAVAILABLE')
    assert.match(r.text, /全局 git ignore 兜底失败/)
    assert.match(r.text, /不退回本地 \.gitignore/)
    assert.equal(existsSync(stateFileForRoot(main)), false)
  })
})

test('相对 core.excludesfile：宿主进程 cwd≠检出根时，enter_worktree ensure 写到目标根（主仓与 linked worktree）且目标 git check-ignore 生效', async () => {
  await withIsolatedGitEnv(async env => {
    const { root, main, wt } = makeTree()
    writeFileSync(env.gitConfigGlobal, '[core]\n\texcludesfile = relignore\n')
    const oldCwd = process.cwd()

    const mainHost = join(root, 'host-main')
    mkdirSync(mainHost, { recursive: true })
    process.chdir(mainHost)
    try {
      const g = makeGuard()
      const r = await g.run(callOf('enter_worktree', { name: 'rel-main', from: 'main' }, agentOf(main, 'orch-coordinator', 'c-rel')), () => ok('entered'))
      assert.equal(r.executed, true)
      assert.equal(r.result.isError, false)
      assert.equal(existsSync(join(main, 'relignore')), true, '相对 excludesfile 应写到目标主仓根')
      assert.equal(existsSync(join(mainHost, 'relignore')), false, '不得写到宿主进程 cwd')
      const checked = spawnSync('git', ['-C', main, 'check-ignore', '--no-index', '-q', '.agents/probe'], { env: process.env, windowsHide: true })
      assert.equal(checked.status, 0, '目标主仓 check-ignore 应生效')
    } finally {
      process.chdir(oldCwd)
    }

    const wtHost = join(root, 'host-wt')
    mkdirSync(wtHost, { recursive: true })
    process.chdir(wtHost)
    try {
      const workingDirs = new Map<object, string>()
      const agent = agentOf(main, 'orch-executor', 'e-rel')
      workingDirs.set(agent.session, wt)
      const g = makeGuard(workingDirs)
      const r = await g.run(callOf('enter_worktree', { name: 'rel-wt', from: 'main' }, agent), () => ok('entered'))
      assert.equal(r.executed, true)
      assert.equal(r.result.isError, false)
      assert.equal(existsSync(join(wt, 'relignore')), true, '相对 excludesfile 应写到目标 linked worktree 根')
      assert.equal(existsSync(join(wtHost, 'relignore')), false, 'linked worktree 也不得写到宿主进程 cwd')
      const checked = spawnSync('git', ['-C', wt, 'check-ignore', '--no-index', '-q', '.agents/probe'], { env: process.env, windowsHide: true })
      assert.equal(checked.status, 0, 'linked worktree check-ignore 应生效')
    } finally {
      process.chdir(oldCwd)
    }
  })
})
