import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PostToolDecision, ToolDispatchExecution, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createWriteGuard } from '../../src/guard/guards.ts'
import { defaultState, readStateAt, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import { asContext, tempDir, withIsolatedGitEnv } from '../helpers.ts'

const ok = (text = 'ok'): ToolExecutionResult => ({ isError: false, value: {}, content: [{ type: 'text', text }] })
const agentOf = (cwd: string, preset: string, id = `${preset}-1`) => ({ id, session: { id, header: { agentPreset: preset, cwd } } })
const callOf = (name: string, args: unknown, agent: unknown): ToolDispatchExecution =>
  ({ name, arguments: args, agent, signal: new AbortController().signal } as unknown as ToolDispatchExecution)
const makeGuard = (workingDirs?: Map<object, string>, presets?: Map<string, unknown>) => {
  const handlers = new Map<string, (...args: never[]) => unknown>()
  createWriteGuard(asContext({
    on(event: string, handler: (...args: never[]) => unknown) { handlers.set(event, handler); return () => {} },
    get: (name: string) => name === 'workingDirectory' ? { get: (session: object) => workingDirs?.get(session) }
      : name === 'agentPresets' && presets !== undefined ? { presetForSession: (session: { id?: string } | undefined) => presets.get(session?.id ?? '') } : undefined,
    logger: { warn: () => {} },
  }))
  const execute = handlers.get('tools/execute') as unknown as (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>
  const post = handlers.get('tools/post-execute') as unknown as (exec: ToolExecution, result: ToolExecutionResult, next: () => Promise<PostToolDecision>) => Promise<PostToolDecision>
  return async (exec: ToolDispatchExecution, body: () => ToolExecutionResult) => {
    let executed = false
    const raw = await execute(exec, async () => { executed = true; return body() })
    const decision = await post(exec, raw, async () => ({ kind: 'accept' }))
    const result: ToolExecutionResult = decision.kind === 'block'
      ? { isError: true, content: decision.feedback, error: { message: decision.feedback.map(b => b.type === 'text' ? b.text : '').join('\n'), ...decision.info === undefined ? {} : { info: decision.info } } }
      : raw
    return { executed, result, text: result.content.map(b => b.type === 'text' ? b.text : '').join('\n'), code: result.isError ? result.error.info?.code : undefined }
  }
}
const makeTree = () => {
  const root = tempDir('orch-nav-'), main = join(root, 'repo'); mkdirSync(main, { recursive: true })
  const git = (...args: string[]) => { const r = spawnSync('git', ['-C', main, ...args], { encoding: 'utf8', windowsHide: true }); assert.equal(r.status, 0, `${args.join(' ')}: ${r.stderr}`) }
  git('init', '-q', '-b', 'main'); git('config', 'user.email', 'test@example.com'); git('config', 'user.name', 'test')
  writeFileSync(join(main, 'README.md'), '# repo\n', 'utf8'); git('add', 'README.md'); git('commit', '-q', '-m', 'init')
  const wt = join(main, '.agents', 'worktrees', 'wt-1'); mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true }); git('worktree', 'add', '-q', '-b', 'feat/wt', wt)
  return { root, main, wt }
}

test('四受管角色与协调者 enter/create 透传并确保全局 ignore、exit 不 ensure；协调者 ensure 失败在 next() 前拒绝', async () => {
  for (const preset of ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier', 'orch-coordinator']) {
    for (const tool of ['enter_worktree', 'create_worktree']) {
      await withIsolatedGitEnv(async env => {
        const { main } = makeTree()
        const r = await makeGuard()(callOf(tool, { name: 'x', from: 'main' }, agentOf(main, preset, 'm-1')), () => ok('ran'))
        assert.deepEqual([r.executed, r.result.isError, r.text], [true, false, 'ran'], `${preset} ${tool}`)
        assert.deepEqual(readFileSync(env.ignoreFile, 'utf8').split(/\r?\n/).filter(Boolean), ['.agents/', '.dsh-orch/'], `${preset} ${tool}`)
      })
    }
    await withIsolatedGitEnv(async env => {
      const { main, wt } = makeTree()
      const r = await makeGuard()(callOf('exit_worktree', {}, agentOf(wt, preset, 'm-1')), () => ok('exited'))
      assert.deepEqual([r.executed, r.result.isError, existsSync(env.ignoreFile), existsSync(stateFileForRoot(wt)), existsSync(stateFileForRoot(main))], [true, false, false, false, false], preset)
    })
  }
  await withIsolatedGitEnv(async env => {
    const { main } = makeTree()
    mkdirSync(env.ignoreFile, { recursive: true })
    const r = await makeGuard()(callOf('enter_worktree', { name: 'feat/a', from: 'main' }, agentOf(main, 'orch-coordinator', 'c-1')), () => ok('must not run'))
    assert.deepEqual([r.executed, r.result.isError, r.code, existsSync(stateFileForRoot(main))], [false, true, 'ORCH_GITIGNORE_UNAVAILABLE', false])
    assert.match(r.text, /全局 git ignore 兜底失败/)
    assert.match(r.text, /不退回本地 \.gitignore/)
  })
})

test('导航按有效 preset 与状态：协调者在 linked worktree 拒绝 enter/create，活动期拒绝 exit，关闭后 exit 不依赖 ignore；有效 executor 放行', async () => {
  await withIsolatedGitEnv(async env => {
    const { main, wt } = makeTree()
    writeStateAt(stateFileForRoot(wt), { ...defaultState(1), active: true, phase: 'execute' })
    const workingDirs = new Map<object, string>()
    const coordinator = agentOf(main, 'standard', 'switch-nav'), executor = agentOf(main, 'orch-coordinator', 'switch-exec')
    workingDirs.set(coordinator.session, wt)
    const coordinatorPresets = new Map<string, unknown>([['switch-nav', 'orch-coordinator']])
    for (const tool of ['enter_worktree', 'create_worktree', 'exit_worktree']) {
      const r = await makeGuard(workingDirs, coordinatorPresets)(callOf(tool, { name: 'second' }, coordinator), () => ok('must not run'))
      assert.deepEqual([r.executed, r.code], [false, 'ORCH_WORKTREE_NAV_DENIED'], tool)
      assert.match(r.text, tool === 'exit_worktree' ? /编排活动期间不得 exit_worktree/ : /已在 linked worktree/)
      if (tool !== 'exit_worktree') assert.match(r.text, /不得再次 enter\/create/)
    }
    assert.equal(readStateAt(stateFileForRoot(wt)).active, true, '拒绝退出不改状态')
    workingDirs.delete(coordinator.session); workingDirs.set(executor.session, wt)
    const executorPresets = new Map<string, unknown>([['switch-exec', 'orch-executor']])
    const exited = await makeGuard(workingDirs, executorPresets)(callOf('exit_worktree', {}, executor), () => ok('exited'))
    assert.deepEqual([exited.executed, exited.result.isError], [true, false])
    workingDirs.delete(executor.session)
    const entered = await makeGuard(workingDirs, executorPresets)(callOf('enter_worktree', { name: 'direct-next', from: 'main' }, executor), () => ok('entered'))
    assert.deepEqual([entered.executed, entered.result.isError], [true, false])
    workingDirs.set(coordinator.session, wt)
    writeStateAt(stateFileForRoot(wt), { ...defaultState(1), active: false, phase: 'deliver' })
    rmSync(env.ignoreFile, { force: true }); mkdirSync(env.ignoreFile, { recursive: true })
    const inactive = await makeGuard(workingDirs, coordinatorPresets)(callOf('exit_worktree', {}, coordinator), () => ok('exited'))
    assert.deepEqual([inactive.executed, inactive.result.isError, inactive.text], [true, false, 'exited'])
  })
})

test('相对 core.excludesfile：宿主进程 cwd≠检出根时，enter_worktree ensure 写到目标根（主仓与 linked worktree）且目标 git check-ignore 生效', async () => {
  await withIsolatedGitEnv(async env => {
    const { root, main, wt } = makeTree()
    writeFileSync(env.gitConfigGlobal, '[core]\n\texcludesfile = relignore\n')
    const oldCwd = process.cwd()
    const enterFromHost = async (hostName: string, target: string, agent: unknown, workingDirs?: Map<object, string>) => {
      const host = join(root, hostName); mkdirSync(host, { recursive: true }); process.chdir(host)
      try {
        const r = await makeGuard(workingDirs)(callOf('enter_worktree', { name: `rel-${hostName}`, from: 'main' }, agent), () => ok('entered'))
        assert.deepEqual([r.executed, r.result.isError, existsSync(join(target, 'relignore')), existsSync(join(host, 'relignore'))], [true, false, true, false], hostName)
        assert.equal(spawnSync('git', ['-C', target, 'check-ignore', '--no-index', '-q', '.agents/probe'], { env: process.env, windowsHide: true }).status, 0, hostName)
      } finally { process.chdir(oldCwd) }
    }
    const workingDirs = new Map<object, string>(); const executor = agentOf(main, 'orch-executor', 'e-rel'); workingDirs.set(executor.session, wt)
    await enterFromHost('host-main', main, agentOf(main, 'orch-coordinator', 'c-rel'))
    await enterFromHost('host-wt', wt, executor, workingDirs)
  })
})
