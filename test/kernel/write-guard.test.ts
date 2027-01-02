// 执行后写域守卫的行为测试：真实临时 Git 仓 + 最少 fake hook ctx，只走 createWriteGuard 的公开 Hook 入口。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PostToolDecision, PreToolDecision, ToolDispatchExecution, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createWriteGuard, evidenceGate } from '../../src/guard/guards.ts'
import { defaultState, readStateAt, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import type { OrchState } from '../../src/guard/state.ts'
import { asContext, tempDir, withIsolatedGitEnv } from '../helpers.ts'
import { fakeTeam, teamTask } from '../team-fixtures.ts'
import type { FakeTeamTask } from '../team-fixtures.ts'

const git = (repo: string, args: readonly string[]): string => {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
  return result.stdout
}
const gitCommit = (repo: string, message: string, extra: readonly string[] = []): void => {
  git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', ...extra, '-m', message])
}
const makeRepo = (branch = 'feat/x'): string => {
  const repo = join(tempDir('orch-write-guard-'), 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', branch])
  writeFileSync(join(repo, '.gitignore'), '.dsh-orch/\ndist/\nlib/\n', 'utf8')
  writeFileSync(join(repo, 'README.md'), '# repo\n', 'utf8')
  git(repo, ['add', '.gitignore', 'README.md'])
  gitCommit(repo, 'init')
  return repo
}
const OLD_EVIDENCE: OrchState['evidence'] = [{ command: 'pnpm test', at: 5, exitCode: 0, stale: false }]
const seedState = (repo: string, patch: Partial<OrchState> = {}): void => {
  writeStateAt(stateFileForRoot(repo), { ...defaultState(1), active: true, phase: 'execute', evidence: OLD_EVIDENCE, ...patch })
}
const boundaryOf = (teamRoot: string, watermark = 0): OrchState['taskBoundary'] => ({ teamRoot, watermark })
const stateOf = (repo: string): OrchState => readStateAt(stateFileForRoot(repo))
type Json = NonNullable<ToolExecutionResult['value']>
const ok = (text = 'ok', value: Json = {}): ToolExecutionResult => ({ isError: false, value, content: [{ type: 'text', text }] })
const failed = (text: string): ToolExecutionResult => ({ isError: true, error: { message: text }, content: [{ type: 'text', text: `Error: ${text}` }] })
const textOf = (result: ToolExecutionResult): string => result.content.map(block => block.type === 'text' ? block.text : '').join('\n')
const agentOf = (repo: string, preset: string, id = `${preset}-1`) => ({ id, session: { id, header: { agentPreset: preset, cwd: repo } } })
const callOf = (name: string, args: unknown, agent: unknown): ToolDispatchExecution =>
  ({ name, arguments: args, agent, signal: new AbortController().signal } as unknown as ToolDispatchExecution)
type ExecuteHook = (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>
type PostHook = (exec: ToolExecution, result: ToolExecutionResult, next: () => Promise<PostToolDecision>) => Promise<PostToolDecision>
type PreHook = (exec: ToolDispatchExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>
const makeGuard = (workingDirs?: Map<object, string>, protectDefaultBranch = true, team: ReturnType<typeof fakeTeam> | null = null, presets?: Map<string, unknown>) => {
  const handlers = new Map<string, (...args: never[]) => unknown>(), warnings: string[] = []
  createWriteGuard(asContext({
    on(event: string, handler: (...args: never[]) => unknown) { handlers.set(event, handler); return () => {} },
    get: (name: string) => name === 'workingDirectory' ? { get: (session: object) => workingDirs?.get(session) }
      : name === 'agentPresets' && presets !== undefined ? { presetForSession: (session: { id?: string } | undefined) => presets.get(session?.id ?? '') }
        : team?.services.get(name),
    logger: { warn: (message: string) => { warnings.push(message) } },
  }), { protectDefaultBranch: () => protectDefaultBranch })
  const execute = handlers.get('tools/execute') as unknown as ExecuteHook, post = handlers.get('tools/post-execute') as unknown as PostHook, pre = handlers.get('tools/pre-execute') as unknown as PreHook
  const run = async (exec: ToolDispatchExecution, body: () => Promise<ToolExecutionResult> | ToolExecutionResult) => {
    const gate = await pre(exec, async () => ({ kind: 'allow' }))
    if (gate.kind === 'deny') {
      const result: ToolExecutionResult = { isError: true, error: { message: gate.reason, ...gate.info === undefined ? {} : { info: gate.info } }, content: [{ type: 'text', text: `Error: ${gate.reason}` }] }
      return { executed: false, result, decision: gate, text: textOf(result), code: gate.info?.code }
    }
    assert.equal(gate.kind, 'allow')
    let executed = false
    const raw = await execute(exec, async () => { executed = true; return await body() })
    const decision = await post(exec, raw, async () => ({ kind: 'accept' }))
    const result: ToolExecutionResult = decision.kind === 'block'
      ? { isError: true, content: decision.feedback, error: { message: decision.feedback.map(block => block.type === 'text' ? block.text : '').join('\n'), ...decision.info === undefined ? {} : { info: decision.info } } }
      : raw
    return { executed, result, decision, text: textOf(result), code: result.isError ? result.error.info?.code : undefined }
  }
  return { run, team, warnings }
}
let ownTaskSeq = 0
const ownTask = (id: string, ...paths: string[]): FakeTeamTask => teamTask(id, paths, 'in_progress', `task-${++ownTaskSeq}`)

test('协调者、助理与未知角色直通：写工具照常执行，不抓状态也不判定', async () => {
  for (const preset of ['orch-coordinator', 'orch-assistant', 'standard']) {
    const repo = makeRepo(), g = makeGuard()
    const r = await g.run(callOf('write', { path: 'README.md' }, agentOf(repo, preset)), () => {
      writeFileSync(join(repo, 'README.md'), `changed by ${preset}`, 'utf8'); return ok('wrote')
    })
    assert.deepEqual([r.executed, r.result.isError, readFileSync(join(repo, 'README.md'), 'utf8'), existsSync(stateFileForRoot(repo)), g.warnings], [true, false, `changed by ${preset}`, false, []], preset)
  }
})

const GATE_DENIED_CASES: ReadonlyArray<{ label: string; tasks: FakeTeamTask[] }> = [
  { label: '无任务', tasks: [] },
  { label: '任务仍 pending', tasks: [teamTask('a-1', ['src'], 'pending')] },
  { label: '任务已 completed', tasks: [teamTask('a-1', ['src'], 'completed')] },
  { label: '任务归属他人', tasks: [teamTask('other', ['src'])] },
]
test('写任务门禁矩阵：executor 无本人 in_progress 任务时在 pre-execute 拒绝，工具体不执行、不落盘、不写状态', async () => {
  for (const item of GATE_DENIED_CASES) {
    const repo = makeRepo(); mkdirSync(join(repo, 'src'), { recursive: true })
    const g = makeGuard(undefined, true, fakeTeam({ tasks: item.tasks })), rel = 'src/readonly.ts'
    const r = await g.run(callOf('write', { path: rel }, agentOf(repo, 'orch-executor', 'a-1')), () => { writeFileSync(join(repo, rel), 'written', 'utf8'); return ok('wrote one file') })
    assert.deepEqual([r.executed, r.result.isError, r.code, existsSync(join(repo, rel)), existsSync(stateFileForRoot(repo))], [false, true, 'ORCH_TASK_REQUIRED', false, false], item.label)
    assert.match(r.text, /本次写工具已拒绝且未执行/, item.label); assert.match(r.text, /write_scopes 仅作官方 advisory/, item.label)
  }
})

test('write_scopes 仅 advisory：空/畸形 scope 与 Team disabled+非 active 下写作用域外路径仍成功，仅证据 stale 且零违规', async () => {
  const cases = [
    { label: 'empty', enabled: true, tasks: [teamTask('a-1', [], 'in_progress', 'task-1')], path: 'docs/any.md', content: 'empty' },
    { label: 'malformed', enabled: true, tasks: [teamTask('a-1', ['/abs', '..', 'src/../x'], 'in_progress', 'task-1')], path: 'malformed.txt', content: 'malformed' },
    { label: 'disabled-inactive', enabled: false, tasks: [teamTask('a-1', ['src'], 'in_progress', 'task-1')], path: 'outside/any.txt', content: 'outside' },
  ]
  for (const item of cases) {
    const repo = makeRepo(); seedState(repo, { active: false, taskBoundary: boundaryOf('a-1') }); mkdirSync(dirname(join(repo, item.path)), { recursive: true })
    const g = makeGuard(undefined, true, fakeTeam({ enabled: item.enabled, tasks: item.tasks }))
    const r = await g.run(callOf('write', { path: item.path }, agentOf(repo, 'orch-executor', 'a-1')), () => { writeFileSync(join(repo, item.path), item.content, 'utf8'); return ok('wrote') })
    assert.deepEqual([r.executed, r.result.isError, readFileSync(join(repo, item.path), 'utf8'), stateOf(repo).evidence[0]?.stale, stateOf(repo).violations], [true, false, item.content, true, []], item.label)
  }
})

test('投影读取链 fail-closed：服务缺失、rootOf/getProjections 抛错、快照 error、视图/任务缺失、failure 或 tasks 非数组都拒绝且不执行', async () => {
  const modes = ['missing-subagents', 'root-throws', 'root-without-session', 'missing-projections', 'projections-throw', 'snapshot-error', 'missing-view', 'failure', 'tasks-not-array'] as const
  for (const mode of modes) {
    const repo = makeRepo(); mkdirSync(join(repo, 'src'), { recursive: true }); seedState(repo)
    const agent = agentOf(repo, 'orch-executor', 'e-1'), team = fakeTeam({ tasks: [ownTask('e-1', 'src')] })
    if (mode === 'missing-subagents') team.control.missingSubagents = true
    if (mode === 'root-throws') team.control.throwRootOf = true
    if (mode === 'root-without-session') team.setRoot(agent, { id: 'lead' })
    if (mode === 'missing-projections') team.control.missingProjections = true
    if (mode === 'projections-throw') team.control.throwGetProjections = true
    if (mode === 'snapshot-error') team.control.snapshotError = new Error('fold failed')
    if (mode === 'missing-view') team.control.missingView = true
    if (mode === 'failure') team.control.failure = 'corrupt team record'
    if (mode === 'tasks-not-array') team.control.tasksNotArray = true
    const g = makeGuard(undefined, true, team), rel = `src/${mode}.ts`
    const r = await g.run(callOf('write', { path: rel }, agent), () => { writeFileSync(join(repo, rel), mode, 'utf8'); return ok('wrote') })
    assert.deepEqual([r.executed, r.result.isError, r.code, existsSync(join(repo, rel)), stateOf(repo).violations, stateOf(repo).evidence[0]?.stale], [false, true, 'ORCH_TASK_REQUIRED', false, [], false], mode)
    assert.match(r.text, /官方 Team 任务投影不可用/, mode)
  }
})

test('写任务即时读取：任务完成或改派立即拒写且不执行，新 in_progress 任务立即恢复，不缓存', async () => {
  const repo = makeRepo(); mkdirSync(join(repo, 'src'), { recursive: true }); mkdirSync(join(repo, 'docs'), { recursive: true })
  seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const team = fakeTeam({ tasks: [ownTask('e-1', 'src')] }), g = makeGuard(undefined, true, team), agent = agentOf(repo, 'orch-executor', 'e-1')
  const allowed = await g.run(callOf('write', { path: 'src/a.ts' }, agent), () => { writeFileSync(join(repo, 'src', 'a.ts'), 'a'); return ok('a') })
  assert.equal(allowed.result.isError, false)
  team.control.tasks = [teamTask('e-1', ['src'], 'completed')]
  const completed = await g.run(callOf('write', { path: 'src/b.ts' }, agent), () => { writeFileSync(join(repo, 'src', 'b.ts'), 'b'); return ok('b') })
  assert.deepEqual([completed.executed, completed.code, existsSync(join(repo, 'src', 'b.ts'))], [false, 'ORCH_TASK_REQUIRED', false])
  team.control.tasks = [teamTask('e-1', ['docs'], 'in_progress', 'task-2')]
  const moved = await g.run(callOf('write', { path: 'README.md' }, agent), () => { writeFileSync(join(repo, 'README.md'), 'c'); return ok('c') })
  assert.deepEqual([moved.result.isError, readFileSync(join(repo, 'README.md'), 'utf8')], [false, 'c'], '新任务无需覆盖路径即可写')
  team.control.tasks = [teamTask('e-2', ['docs'], 'in_progress', 'task-2')]
  const reassigned = await g.run(callOf('write', { path: 'docs/d.md' }, agent), () => { writeFileSync(join(repo, 'docs', 'd.md'), 'd'); return ok('d') })
  assert.deepEqual([reassigned.executed, reassigned.code, existsSync(join(repo, 'docs', 'd.md')), g.warnings], [false, 'ORCH_TASK_REQUIRED', false, []])
  assert.deepEqual(team.control.tasks, [teamTask('e-2', ['docs'], 'in_progress', 'task-2')], '门禁只读投影，不改写官方任务板')
})

test('任务边界门禁矩阵：缺边界、非数字 task id、Team root 不匹配、旧任务不高于水位都在 pre-execute fail-closed 拒绝且不执行', async () => {
  const cases = [
    { label: '缺边界', boundary: undefined, taskId: 'task-1', root: undefined },
    { label: '非数字 task id', boundary: boundaryOf('e-1'), taskId: 'task-legacy', root: undefined },
    { label: 'Team root 不匹配', boundary: boundaryOf('lead-a'), taskId: 'task-1', root: { id: 'lead-b', session: { id: 'lead-b' } } },
    { label: '旧任务不高于水位', boundary: boundaryOf('e-1', 2), taskId: 'task-2', root: undefined },
  ] as const
  for (const item of cases) {
    const repo = makeRepo(); mkdirSync(join(repo, 'src'), { recursive: true })
    seedState(repo, item.boundary === undefined ? {} : { taskBoundary: item.boundary })
    const agent = agentOf(repo, 'orch-executor', 'e-1'), team = fakeTeam({ tasks: [teamTask('e-1', ['src'], 'in_progress', item.taskId)] })
    if (item.root !== undefined) team.setRoot(agent, item.root)
    const rel = 'src/blocked.ts'
    const r = await makeGuard(undefined, true, team).run(callOf('write', { path: rel }, agent), () => { writeFileSync(join(repo, rel), 'written', 'utf8'); return ok('wrote') })
    assert.deepEqual([r.executed, r.result.isError, r.code, existsSync(join(repo, rel)), stateOf(repo).evidence[0]?.stale], [false, true, 'ORCH_TASK_REQUIRED', false, false], item.label)
  }
})

test('enter/create 成功按当时 Team 最大数字 task id 记边界：旧 in_progress 不再授权，水位后的新任务可写', async () => {
  await withIsolatedGitEnv(async () => {
    for (const tool of ['enter_worktree', 'create_worktree']) {
      const repo = makeRepo(); mkdirSync(join(repo, 'src'), { recursive: true }); const agent = agentOf(repo, 'orch-executor', 'e-1')
      const team = fakeTeam({ tasks: [teamTask('e-1', ['src'], 'in_progress', 'task-1')] }), g = makeGuard(undefined, true, team)
      const entered = await g.run(callOf(tool, { name: 'feat/x' }, agent), () => ok('entered', { path: repo }))
      assert.deepEqual([entered.executed, entered.result.isError], [true, false], tool)
      const old = await g.run(callOf('write', { path: 'src/old.ts' }, agent), () => { writeFileSync(join(repo, 'src', 'old.ts'), 'old', 'utf8'); return ok('wrote old') })
      assert.deepEqual([old.executed, old.code], [false, 'ORCH_TASK_REQUIRED'], tool)
      team.control.tasks = [teamTask('e-1', ['src'], 'in_progress', 'task-2')]
      const fresh = await g.run(callOf('write', { path: 'src/new.ts' }, agent), () => { writeFileSync(join(repo, 'src', 'new.ts'), 'new', 'utf8'); return ok('wrote new') })
      assert.deepEqual([fresh.executed, fresh.result.isError, readFileSync(join(repo, 'src', 'new.ts'), 'utf8')], [true, false, 'new'], tool)
    }
  })
})

test('边界按 Team root 传递：协调者进入 worktree 后 state root 变化，同一 Team 根的子代执行者仍匹配，不同 Team 根拒绝', async () => {
  await withIsolatedGitEnv(async () => {
    const main = makeRepo('main'), wt = join(main, '.agents', 'worktrees', 'wt-boundary'); mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true }); git(main, ['worktree', 'add', '-q', '-b', 'feat/boundary', wt]); mkdirSync(join(wt, 'src'), { recursive: true })
    const workingDirs = new Map<object, string>(), coordinator = agentOf(main, 'orch-coordinator', 'c-1'), executor = agentOf(main, 'orch-executor', 'e-1'), team = fakeTeam({ tasks: [] })
    workingDirs.set(executor.session, wt); team.setRoot(executor, coordinator)
    const g = makeGuard(workingDirs, true, team)
    const entered = await g.run(callOf('enter_worktree', { name: 'feat/boundary', from: 'main' }, coordinator), () => ok('entered', { path: wt }))
    assert.deepEqual([entered.executed, entered.result.isError, existsSync(stateFileForRoot(main))], [true, false, false], '协调者进入前的 state root 不落边界')
    team.control.tasks = [teamTask('e-1', ['src'], 'in_progress', 'task-2')]
    const allowed = await g.run(callOf('write', { path: 'src/a.ts' }, executor), () => { writeFileSync(join(wt, 'src', 'a.ts'), 'a', 'utf8'); return ok('wrote') })
    assert.deepEqual([allowed.executed, allowed.result.isError, readFileSync(join(wt, 'src', 'a.ts'), 'utf8')], [true, false, 'a'])
    team.setRoot(executor, { id: 'other-lead', session: { id: 'other-lead' } })
    const denied = await g.run(callOf('write', { path: 'src/b.ts' }, executor), () => { writeFileSync(join(wt, 'src', 'b.ts'), 'b', 'utf8'); return ok('wrote') })
    assert.deepEqual([denied.executed, denied.code, existsSync(join(wt, 'src', 'b.ts'))], [false, 'ORCH_TASK_REQUIRED', false])
  })
})

test('enter/create 仅 orchestration 角色落盘：standard/其他 preset、失败结果与子调用都不写任务边界', async () => {
  await withIsolatedGitEnv(async () => {
    for (const preset of ['standard', 'orch-verifier']) {
      const repo = makeRepo(), agent = agentOf(repo, preset, `${preset}-skip`), g = makeGuard(undefined, true, fakeTeam({ tasks: [teamTask('other', [], 'completed', 'task-9')] }))
      const r = await g.run(callOf('enter_worktree', { name: 'feat/x' }, agent), () => ok('entered', { path: repo }))
      assert.deepEqual([r.executed, r.result.isError, existsSync(stateFileForRoot(repo)), g.warnings], [true, false, false, []], preset)
    }
    for (const kind of ['failed', 'child'] as const) {
      const repo = makeRepo(), agent = agentOf(repo, 'orch-executor', `e-${kind}`), g = makeGuard(undefined, true, fakeTeam({ tasks: [teamTask(`e-${kind}`, [], 'completed', 'task-5')] }))
      const call = kind === 'failed' ? callOf('enter_worktree', { name: 'feat/x' }, agent) : { ...callOf('enter_worktree', { name: 'feat/x' }, agent), parent: {} } as unknown as ToolDispatchExecution
      const r = await g.run(call, () => kind === 'failed' ? failed('host worktree failed') : ok('entered', { path: repo }))
      assert.deepEqual([r.executed, r.result.isError, existsSync(stateFileForRoot(repo))], [true, kind === 'failed', false], kind)
    }
  })
})

test('enter/create 不覆盖其他 Team root 的 active 边界；同 Team 水位单调不减，删除最高任务不回退', async () => {
  await withIsolatedGitEnv(async () => {
    for (const tool of ['enter_worktree', 'create_worktree']) {
      const otherRepo = makeRepo(); seedState(otherRepo, { active: true, taskBoundary: boundaryOf('lead-a', 2) })
      const kept = await makeGuard(undefined, true, fakeTeam({ tasks: [teamTask('x', [], 'completed', 'task-9')] })).run(callOf(tool, { name: 'feat/x' }, agentOf(otherRepo, 'orch-coordinator', 'lead-b')), () => ok('entered', { path: otherRepo }))
      assert.deepEqual([kept.executed, kept.result.isError, stateOf(otherRepo).active, stateOf(otherRepo).taskBoundary], [true, false, true, boundaryOf('lead-a', 2)], `${tool} 不覆盖其他 Team 边界`)
      const repo = makeRepo(); seedState(repo, { taskBoundary: boundaryOf('lead-a', 2) })
      const team = fakeTeam({ tasks: [teamTask('x', [], 'completed', 'task-3')] }), coordinator = agentOf(repo, 'orch-coordinator', 'lead-a'), g = makeGuard(undefined, true, team)
      const entered = await g.run(callOf(tool, { name: 'feat/x' }, coordinator), () => ok('entered', { path: repo }))
      assert.deepEqual([entered.result.isError, stateOf(repo).taskBoundary], [false, boundaryOf('lead-a', 3)], `${tool} 同 Team 正常推进`)
      team.control.tasks = [teamTask('x', [], 'completed', 'task-2')]
      const again = await g.run(callOf(tool, { name: 'feat/x' }, coordinator), () => ok('entered', { path: repo }))
      assert.deepEqual([again.result.isError, stateOf(repo).taskBoundary], [false, boundaryOf('lead-a', 3)], `${tool} 删除最高任务后不得回退`)
    }
  })
})

test('混合 in_progress：历史非数字 task id 不否决合法的新数字任务', async () => {
  const repo = makeRepo(); mkdirSync(join(repo, 'src'), { recursive: true }); seedState(repo, { taskBoundary: boundaryOf('e-1', 1) })
  const team = fakeTeam({ tasks: [teamTask('e-1', ['src'], 'in_progress', 'task-legacy'), teamTask('e-1', ['src'], 'in_progress', 'task-2')] })
  const r = await makeGuard(undefined, true, team).run(callOf('write', { path: 'src/new.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => { writeFileSync(join(repo, 'src', 'new.ts'), 'new', 'utf8'); return ok('wrote') })
  assert.deepEqual([r.executed, r.result.isError, readFileSync(join(repo, 'src', 'new.ts'), 'utf8')], [true, false, 'new'], '合法 task-2 不被历史 task-legacy 否决')
})

test('非法 task id 不抬高水位：enter 边界 watermark=0，task-0/task-01/畸形/超安全整数被忽略', async () => {
  await withIsolatedGitEnv(async () => {
    const repo = makeRepo(), agent = agentOf(repo, 'orch-coordinator', 'lead-a')
    const tasks = ['task-0', 'task-01', 'task--1', `task-${Number.MAX_SAFE_INTEGER + 1}`].map(id => teamTask('x', [], 'completed', id))
    const r = await makeGuard(undefined, true, fakeTeam({ tasks })).run(callOf('enter_worktree', { name: 'feat/x' }, agent), () => ok('entered', { path: repo }))
    assert.deepEqual([r.result.isError, stateOf(repo).taskBoundary], [false, boundaryOf('lead-a', 0)])
  })
})

test('豁免工具与 team_task_* 在无任务、投影缺失时仍放行：控制/只读/worktree/任务板自救不被门禁卡死', async () => {
  await withIsolatedGitEnv(async () => {
    const repo = makeRepo(); seedState(repo)
    const team = fakeTeam({ tasks: [] }); team.control.missingSubagents = true; team.control.missingProjections = true
    const g = makeGuard(undefined, true, team), agent = agentOf(repo, 'orch-executor', 'e-1')
    for (const name of ['read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'orch_mode', 'orch_write_report', 'workspace_active_branches', 'enter_worktree', 'exit_worktree', 'list_agents', 'send_message', 'session_send_message', 'wait_agent', 'ask_user_question', 'skill', 'present', 'todo_write', 'team_task_list', 'team_task_get', 'team_task_create', 'team_task_update']) {
      const r = await g.run(callOf(name, {}, agent), () => ok(`${name} ran`))
      assert.deepEqual([r.executed, r.result.isError], [true, false], name)
    }
  })
})

test('非豁免工具由 pre-execute 统一门禁：write/edit/apply_patch/multiedit/Shell/程序/未知工具无任务都拒绝且不落盘', async () => {
  const repo = makeRepo(); seedState(repo); const g = makeGuard(undefined, true, fakeTeam({ tasks: [] })), target = join(repo, 'docs', 'out.txt'), agent = agentOf(repo, 'orch-executor', 'e-1')
  for (const tool of ['write', 'edit', 'apply_patch', 'multiedit', 'bash', 'pwsh', 'run_code', 'cua_run_code', 'future_unknown_tool']) {
    const r = await g.run(callOf(tool, { path: 'docs/out.txt' }, agent), () => { mkdirSync(join(repo, 'docs'), { recursive: true }); writeFileSync(target, tool); return ok(`${tool} ran`) })
    assert.deepEqual([r.executed, r.code, existsSync(target), stateOf(repo).evidence[0]?.stale], [false, 'ORCH_TASK_REQUIRED', false, false], tool)
  }
})

test('受保护分支违规后成功的只读验证发布新证据，恢复结单资格，违规历史保留', async () => {
  const repo = makeRepo('main'); seedState(repo); const g = makeGuard(undefined, true, fakeTeam({ tasks: [] }))
  await g.run(callOf('write', { path: 'src/a.ts' }, agentOf(repo, 'orch-explorer', 'x-1')), () => { mkdirSync(join(repo, 'src'), { recursive: true }); writeFileSync(join(repo, 'src', 'a.ts'), 'x'); return ok('wrote') })
  assert.equal(evidenceGate(stateOf(repo)).ok, false)
  const verified = await g.run(callOf('bash', { command: 'pnpm test' }, agentOf(repo, 'orch-verifier', 'v-1')), () => ok('pass', { kind: 'foreground', exitCode: 0 }))
  const state = stateOf(repo)
  assert.deepEqual([verified.result.isError, state.evidence.length, state.evidence[1]?.command, state.evidence[1]?.stale, evidenceGate(state).ok, state.violations.length], [false, 2, 'pnpm test', false, true, 1])
})

test('验收者不再按命令正则前置拦截：授权写域内写 Shell 成功但旧证据失效', async () => {
  const repo = makeRepo(); seedState(repo); mkdirSync(join(repo, 'src'), { recursive: true })
  const r = await makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('v-1', 'src')] })).run(callOf('pwsh', { command: 'node -e "write src/fixed.ts"' }, agentOf(repo, 'orch-verifier', 'v-1')), () => { writeFileSync(join(repo, 'src', 'fixed.ts'), 'fixed'); return ok('ran') })
  const state = stateOf(repo)
  assert.deepEqual([r.result.isError, r.text, readFileSync(join(repo, 'src', 'fixed.ts'), 'utf8'), state.evidence[0]?.stale, state.violations], [false, 'ran', 'fixed', true, []])
})

test('advisory 不按路径拦截：持任务时跟踪文件删除也放行，但净变化使旧证据失效且不记写域违规', async () => {
  const repo = makeRepo(); seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const r = await makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'pkg')] })).run(callOf('bash', { command: 'rm README.md' }, agentOf(repo, 'orch-executor', 'e-1')), () => { rmSync(join(repo, 'README.md')); return ok('removed') })
  assert.deepEqual([r.result.isError, r.code, existsSync(join(repo, 'README.md')), stateOf(repo).evidence[0]?.stale, stateOf(repo).violations], [false, undefined, false, true, []])
})

test('ignored 产物豁免：未跟踪 dist 与已跟踪但匹配 .gitignore 的文件改动都不失败、不使旧证据失效', async () => {
  const repo = makeRepo(); mkdirSync(join(repo, 'dist'), { recursive: true }); writeFileSync(join(repo, 'dist', 'tracked.txt'), 'tracked-v1')
  git(repo, ['add', '-f', 'dist/tracked.txt']); gitCommit(repo, 'track ignored file'); seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const r = await makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] })).run(callOf('pwsh', { command: 'build' }, agentOf(repo, 'orch-executor', 'e-1')), () => { writeFileSync(join(repo, 'dist', 'out.js'), 'bundle'); writeFileSync(join(repo, 'dist', 'tracked.txt'), 'tracked-v2'); return ok('built') })
  const state = stateOf(repo)
  assert.deepEqual([r.result.isError, readFileSync(join(repo, 'dist', 'out.js'), 'utf8'), readFileSync(join(repo, 'dist', 'tracked.txt'), 'utf8'), state.evidence[0]?.stale, state.lastWriteAt, state.violations], [false, 'bundle', 'tracked-v2', false, undefined, []])
})

test('.dsh-orch 产物始终豁免：仓库未 ignore 时报告写入不失败，非白名单调用不被共享 state.json 更新误伤', async () => {
  await withIsolatedGitEnv(async () => {
    const repo = makeRepo(); writeFileSync(join(repo, '.gitignore'), 'dist/\nlib/\n', 'utf8'); git(repo, ['add', '.gitignore']); gitCommit(repo, 'stop ignoring .dsh-orch'); seedState(repo)
    assert.match(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']), /\.dsh-orch\//, '前提：该目录确实未被 ignore')
    const g = makeGuard(), report = join(repo, '.dsh-orch', 'reports', 'explorer.md')
    const written = await g.run(callOf('write', { path: report }, agentOf(repo, 'orch-explorer', 'x-1')), () => { mkdirSync(join(repo, '.dsh-orch', 'reports'), { recursive: true }); writeFileSync(report, 'report'); return ok('wrote report') })
    assert.deepEqual([written.result.isError, readFileSync(report, 'utf8')], [false, 'report'])
    const read = await g.run(callOf('custom_tool', { path: 'README.md' }, agentOf(repo, 'orch-explorer', 'x-1')), () => { seedState(repo, { evidence: [{ command: 'pnpm test', at: 99, exitCode: 0, stale: false }] }); return ok('read') })
    const state = stateOf(repo)
    assert.deepEqual([read.result.isError, state.evidence[0]?.stale, state.violations], [false, false, []], '共享 state.json 变化不算受管写入')
  })
})

test('内容指纹：已脏文件同调用内再次改写被抓（旧证据失效）；同内容重写不算变化', async () => {
  const repo = makeRepo(); mkdirSync(join(repo, 'src'), { recursive: true }); writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v1')
  git(repo, ['add', 'src/dirty.ts']); gitCommit(repo, 'add dirty'); writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v2'); seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] })), agent = agentOf(repo, 'orch-executor', 'e-1')
  const same = await g.run(callOf('write', { path: 'src/dirty.ts' }, agent), () => { writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v2'); return ok('rewrote same bytes') })
  let state = stateOf(repo)
  assert.deepEqual([same.result.isError, state.evidence[0]?.stale, state.violations], [false, false, []], '同内容重写不改变指纹')
  const modified = await g.run(callOf('write', { path: 'src/dirty.ts' }, agent), () => { writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v3'); return ok('rewrote again') })
  state = stateOf(repo)
  assert.deepEqual([modified.result.isError, modified.code, state.evidence[0]?.stale, Number(state.lastWriteAt) > 0, state.violations], [false, undefined, true, true, []])
})

// 隐藏改写：assume-unchanged（h）与 skip-worktree（S）让 git status 看不到工作区改写；快照须纳入 tag 与内容指纹。
const HIDDEN_FLAGS = [['assume-unchanged', '--assume-unchanged', '--no-assume-unchanged'], ['skip-worktree', '--skip-worktree', '--no-skip-worktree']] as const
const commitTracked = (repo: string, rel: string, content: string, force = false): void => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true }); writeFileSync(join(repo, rel), content); git(repo, force ? ['add', '-f', rel] : ['add', rel]); gitCommit(repo, `add ${rel}`)
}
// 每次 exec 从新鲜证据起跑：clean=无净变化且证据有效，stale=净变化且无违规，protected=记 protected-branch。
const hiddenEnv = (branch = 'feat/x') => {
  const repo = makeRepo(branch), g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] })), agent = agentOf(repo, 'orch-executor', 'e-1')
  const exec = async (mode: 'clean' | 'stale' | 'protected', rel: string, body: () => void) => {
    seedState(repo, { taskBoundary: boundaryOf('e-1') })
    const r = await g.run(callOf('pwsh', { command: 'run-hidden' }, agent), () => { body(); return ok('ran') })
    const state = stateOf(repo), label = `${mode}: ${rel}`
    assert.equal(r.result.isError, mode === 'protected', label); assert.equal(state.evidence[0]?.stale, mode !== 'clean', label)
    if (mode === 'protected') { assert.equal(r.code, 'ORCH_WRITE_VIOLATION', label); assert.match(r.text, /protected-branch/, label); assert.deepEqual(state.violations.map(v => v.reason), ['protected-branch'], label); assert.ok(state.violations[0]?.paths.includes(rel), label) }
    else assert.deepEqual(state.violations, [], label)
    if (mode === 'clean') assert.equal(state.lastWriteAt, undefined, label)
  }
  return { repo, exec }
}

test('隐藏改写：feature 下域内外改写/flag 切换只使证据失效且不记违规，main 下记 protected-branch 且不回滚', async () => {
  for (const [flag, setFlag, clearFlag] of HIDDEN_FLAGS) {
    const feature = hiddenEnv(), main = hiddenEnv('main')
    for (const rel of ['src/tracked.ts', 'docs/outside.ts']) {
      const repo = feature.repo; commitTracked(repo, rel, 'v1'); git(repo, ['update-index', setFlag, rel])
      await feature.exec('clean', rel, () => writeFileSync(join(repo, rel), 'v1'))
      await feature.exec('stale', rel, () => writeFileSync(join(repo, rel), 'v2'))
      assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).includes(rel), false, `${flag} 前提：status 看不到`)
      await feature.exec('stale', rel, () => writeFileSync(join(repo, rel), 'v3'))
      assert.equal(readFileSync(join(repo, rel), 'utf8'), 'v3', flag)
    }
    for (const arg of [setFlag, clearFlag]) {
      await feature.exec('stale', 'README.md', () => git(feature.repo, ['update-index', arg, 'README.md']))
      await main.exec('protected', 'README.md', () => git(main.repo, ['update-index', arg, 'README.md']))
    }
    const rel = 'src/guarded.ts'; commitTracked(main.repo, rel, 'v1'); git(main.repo, ['update-index', setFlag, rel]); writeFileSync(join(main.repo, rel), 'v2')
    assert.equal(git(main.repo, ['status', '--porcelain=v1', '--untracked-files=all']).includes(rel), false, flag)
    await main.exec('protected', rel, () => writeFileSync(join(main.repo, rel), 'v3'))
    assert.equal(readFileSync(join(main.repo, rel), 'utf8'), 'v3', `${flag} 改动不回滚`)
  }
})

test('隐藏改写：ignored 与未 ignore 的 .dsh-orch 路径在隐藏改写和 flag 切换时都豁免', async () => {
  await withIsolatedGitEnv(async () => {
    for (const [, setFlag, clearFlag] of HIDDEN_FLAGS) {
      const { repo, exec } = hiddenEnv()
      commitTracked(repo, '.gitignore', 'dist/\nlib/\n'); commitTracked(repo, 'dist/tracked.txt', 'v1', true); commitTracked(repo, '.dsh-orch/notes.txt', 'v1')
      assert.equal(git(repo, ['check-ignore', '--no-index', 'dist/tracked.txt']).trim(), 'dist/tracked.txt', '前提：dist 被 ignore')
      for (const rel of ['dist/tracked.txt', '.dsh-orch/notes.txt']) {
        await exec('clean', rel, () => git(repo, ['update-index', setFlag, rel]))
        await exec('clean', rel, () => writeFileSync(join(repo, rel), 'v2'))
        assert.equal(readFileSync(join(repo, rel), 'utf8'), 'v2', rel)
        writeFileSync(join(repo, rel), 'v1'); await exec('clean', rel, () => git(repo, ['update-index', clearFlag, rel]))
      }
    }
  })
})

test('隐藏改写：隐藏跟踪文件删除被抓且不回滚，缺失后调用保持干净，重新出现再被抓', async () => {
  for (const [flag, setFlag] of HIDDEN_FLAGS) {
    for (const [branch, mode] of [['feat/x', 'stale'], ['main', 'protected']] as const) {
      const { repo, exec } = hiddenEnv(branch), rel = 'src/gone.ts'
      commitTracked(repo, rel, 'v1'); git(repo, ['update-index', setFlag, rel])
      await exec(mode, rel, () => rmSync(join(repo, rel)))
      assert.equal(existsSync(join(repo, rel)), false, `${flag} 删除不回滚`)
      await exec('clean', 'README.md', () => writeFileSync(join(repo, 'README.md'), '# repo\n'))
      await exec(mode, rel, () => writeFileSync(join(repo, rel), 'recreated'))
    }
  }
})

test('成功前台验证记录新证据：executor 与 verifier 都按真实 exitCode 0 判定', async () => {
  for (const [preset, tool, command] of [['orch-executor', 'bash', 'pnpm test'], ['orch-verifier', 'pwsh', 'node --test test/x.test.ts']] as const) {
    const repo = makeRepo(); seedState(repo, { taskBoundary: boundaryOf('a-1') })
    const r = await makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('a-1')] })).run(callOf(tool, { command }, agentOf(repo, preset, 'a-1')), () => ok('passed', { kind: 'foreground', exitCode: 0, timedOut: false }))
    const state = stateOf(repo), added = state.evidence.at(-1)
    assert.deepEqual([r.result.isError, state.evidence.length, added?.command, added?.exitCode, added?.stale, state.violations], [false, 2, command, 0, false, []], preset)
  }
})

test('非零退出、超时、后台参数或工具失败都不记录证据、不吞原错误，旧证据保持有效', async () => {
  const cases: ReadonlyArray<{ label: string; args: Record<string, unknown>; result: () => ToolExecutionResult }> = [
    { label: 'exitCode 1', args: { command: 'pnpm test' }, result: () => ok('tests failed', { kind: 'foreground', exitCode: 1 }) },
    { label: 'timedOut', args: { command: 'pnpm test' }, result: () => ok('timeout', { kind: 'foreground', exitCode: 0, timedOut: true }) },
    { label: 'run_in_background', args: { command: 'pnpm test', run_in_background: true }, result: () => ok('bg', { kind: 'foreground', exitCode: 0 }) },
    { label: 'tool error', args: { command: 'pnpm test' }, result: () => failed('spawn failed') },
  ]
  for (const item of cases) {
    const repo = makeRepo(); seedState(repo, { taskBoundary: boundaryOf('e-1') })
    const r = await makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] })).run(callOf('bash', item.args, agentOf(repo, 'orch-executor', 'e-1')), item.result)
    const state = stateOf(repo)
    assert.deepEqual([r.code, r.result.isError, state.evidence.length, state.evidence[0]?.stale, state.violations], [undefined, item.label === 'tool error', 1, false, []], item.label)
    if (item.label === 'tool error') assert.match(r.text, /spawn failed/, '原错误原样透传')
  }
})

test('验证命令产生真实改动时不发布证据，旧证据失效', async () => {
  const repo = makeRepo(); mkdirSync(join(repo, 'src'), { recursive: true }); seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const r = await makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] })).run(callOf('bash', { command: 'pnpm test' }, agentOf(repo, 'orch-executor', 'e-1')), () => { writeFileSync(join(repo, 'src', 'generated.ts'), 'gen'); return ok('passed', { kind: 'foreground', exitCode: 0 }) })
  const state = stateOf(repo)
  assert.deepEqual([r.result.isError, state.evidence.length, state.evidence[0]?.stale, state.violations], [false, 1, true, []])
})

test('保护分支 main：写域内路径改动也被 protected-branch 判失败', async () => {
  const repo = makeRepo('main'); mkdirSync(join(repo, 'src'), { recursive: true }); seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const r = await makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] })).run(callOf('write', { path: 'src/a.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => { writeFileSync(join(repo, 'src', 'a.ts'), 'x'); return ok('wrote') })
  const state = stateOf(repo)
  assert.deepEqual([r.result.isError, r.code, /protected-branch/.test(r.text), existsSync(join(repo, 'src', 'a.ts')), state.evidence[0]?.stale, state.violations[0]?.paths, state.violations[0]?.reason], [true, 'ORCH_WRITE_VIOLATION', true, true, true, ['src/a.ts'], 'protected-branch'])
})

test('保护分支 main：commit --allow-empty 后工作树干净仍判 protected-branch', async () => {
  const repo = makeRepo('main'); seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const r = await makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] })).run(callOf('bash', { command: 'git commit --allow-empty -m x' }, agentOf(repo, 'orch-executor', 'e-1')), () => { gitCommit(repo, 'x', ['--allow-empty']); return ok('committed') })
  const state = stateOf(repo)
  assert.deepEqual([r.result.isError, r.code, /HEAD/.test(r.text), /protected-branch/.test(r.text), git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).trim(), state.evidence[0]?.stale, state.violations[0]?.paths, state.violations[0]?.reason], [true, 'ORCH_WRITE_VIOLATION', true, true, '', true, ['HEAD', 'refs/heads/main'], 'protected-branch'])
})

test('主分支保护不要求编排开启；protectDefaultBranch=false 时放行写域内改动', async () => {
  const team = fakeTeam({ tasks: [ownTask('e-inactive', 'src'), ownTask('e-off', 'src')] })
  const inactiveRepo = makeRepo('main'); mkdirSync(join(inactiveRepo, 'src'), { recursive: true }); seedState(inactiveRepo, { active: false, taskBoundary: boundaryOf('e-inactive') })
  const inactive = await makeGuard(undefined, true, team).run(callOf('write', { path: 'src/a.ts' }, agentOf(inactiveRepo, 'orch-executor', 'e-inactive')), () => { writeFileSync(join(inactiveRepo, 'src', 'a.ts'), 'x'); return ok('wrote') })
  assert.deepEqual([inactive.result.isError, inactive.code, /protected-branch/.test(inactive.text)], [true, 'ORCH_WRITE_VIOLATION', true])
  const offRepo = makeRepo('main'); mkdirSync(join(offRepo, 'src'), { recursive: true }); seedState(offRepo, { taskBoundary: boundaryOf('e-off') })
  const allowed = await makeGuard(undefined, false, team).run(callOf('write', { path: 'src/a.ts' }, agentOf(offRepo, 'orch-executor', 'e-off')), () => { writeFileSync(join(offRepo, 'src', 'a.ts'), 'x'); return ok('wrote') })
  assert.deepEqual([allowed.result.isError, stateOf(offRepo).violations], [false, []])
})

test('feature 分支：写域内提交成功但旧证据失效', async () => {
  const repo = makeRepo('feat/x'); mkdirSync(join(repo, 'src'), { recursive: true }); seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const r = await makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] })).run(callOf('bash', { command: 'git commit -m wip' }, agentOf(repo, 'orch-executor', 'e-1')), () => { writeFileSync(join(repo, 'src', 'a.ts'), 'x'); git(repo, ['add', 'src/a.ts']); gitCommit(repo, 'wip'); return ok('committed') })
  assert.deepEqual([r.result.isError, git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).trim(), stateOf(repo).evidence[0]?.stale, stateOf(repo).violations], [false, '', true, []])
})

test('持有活动任务时 feature 分支空提交成功但旧证据失效，不再产生 readonly-repo-state', async () => {
  const repo = makeRepo('feat/x'); seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const r = await makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] })).run(callOf('bash', { command: 'git commit --allow-empty -m x' }, agentOf(repo, 'orch-executor', 'e-1')), () => { gitCommit(repo, 'x', ['--allow-empty']); return ok('committed') })
  assert.deepEqual([r.result.isError, r.code, stateOf(repo).evidence[0]?.stale, stateOf(repo).violations], [false, undefined, true, []])
})

test('linked worktree：任意路径写入按实际检出根落状态与证据，主仓状态不被读写', async () => {
  const main = makeRepo('main'), worktree = join(main, '.agents', 'worktrees', 'wt-1'); mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true }); git(main, ['worktree', 'add', '-q', '-b', 'feat/wt', worktree]); mkdirSync(join(worktree, 'src'), { recursive: true })
  seedState(main); seedState(worktree, { taskBoundary: boundaryOf('e-1') })
  const mainBefore = readFileSync(stateFileForRoot(main), 'utf8'), workingDirs = new Map<object, string>(), g = makeGuard(workingDirs, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] })), agent = agentOf(main, 'orch-executor', 'e-1')
  workingDirs.set(agent.session, worktree)
  const allowed = await g.run(callOf('write', { path: 'src/a.ts' }, agent), () => { writeFileSync(join(worktree, 'src', 'a.ts'), 'wt'); return ok('wrote in worktree') })
  assert.deepEqual([allowed.result.isError, readFileSync(join(worktree, 'src', 'a.ts'), 'utf8'), stateOf(worktree).evidence[0]?.stale, readFileSync(stateFileForRoot(main), 'utf8')], [false, 'wt', true, mainBefore], 'worktree 写入不触碰主仓状态')
  const second = await g.run(callOf('write', { path: 'docs/any.md' }, agent), () => { mkdirSync(join(worktree, 'docs'), { recursive: true }); writeFileSync(join(worktree, 'docs', 'any.md'), 'any'); return ok('wrote arbitrary path') })
  const state = stateOf(worktree)
  assert.deepEqual([second.result.isError, second.code, readFileSync(join(worktree, 'docs', 'any.md'), 'utf8'), state.evidence[0]?.stale, state.violations, readFileSync(stateFileForRoot(main), 'utf8')], [false, undefined, 'any', true, [], mainBefore])
})

test('两个 linked worktree 并行：任务、evidence 与 state 各自独立互不覆盖', async () => {
  const main = makeRepo('main'), wtA = join(main, '.agents', 'worktrees', 'wt-a'), wtB = join(main, '.agents', 'worktrees', 'wt-b')
  mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true }); git(main, ['worktree', 'add', '-q', '-b', 'feat/a', wtA]); git(main, ['worktree', 'add', '-q', '-b', 'feat/b', wtB])
  mkdirSync(join(wtA, 'src'), { recursive: true }); mkdirSync(join(wtB, 'src'), { recursive: true })
  seedState(main); seedState(wtA, { taskBoundary: boundaryOf('e-a') }); seedState(wtB, { taskBoundary: boundaryOf('e-b') })
  const mainBefore = readFileSync(stateFileForRoot(main), 'utf8'), workingDirs = new Map<object, string>(), g = makeGuard(workingDirs, true, fakeTeam({ tasks: [ownTask('e-a', 'src/a'), ownTask('e-b', 'src/b')] }))
  const agentA = agentOf(main, 'orch-executor', 'e-a'), agentB = agentOf(main, 'orch-executor', 'e-b'); workingDirs.set(agentA.session, wtA); workingDirs.set(agentB.session, wtB)
  const [writeA, writeB] = await Promise.all([
    g.run(callOf('write', { path: 'src/a/file.ts' }, agentA), async () => { mkdirSync(join(wtA, 'src', 'a'), { recursive: true }); writeFileSync(join(wtA, 'src', 'a', 'file.ts'), 'a'); return ok('wrote a') }),
    g.run(callOf('write', { path: 'src/b/file.ts' }, agentB), async () => { mkdirSync(join(wtB, 'src', 'b'), { recursive: true }); writeFileSync(join(wtB, 'src', 'b', 'file.ts'), 'b'); return ok('wrote b') }),
  ])
  assert.deepEqual([writeA.result.isError, writeB.result.isError, stateOf(wtA).evidence[0]?.stale, stateOf(wtB).evidence[0]?.stale, stateOf(wtA).violations, stateOf(wtB).violations], [false, false, true, true, [], []])
  const stateBBeforeA = readFileSync(stateFileForRoot(wtB), 'utf8')
  const extraA = await g.run(callOf('write', { path: 'src/b/out.ts' }, agentA), () => { mkdirSync(join(wtA, 'src', 'b'), { recursive: true }); writeFileSync(join(wtA, 'src', 'b', 'out.ts'), 'out'); return ok('wrote arbitrary path A') })
  assert.deepEqual([extraA.result.isError, stateOf(wtA).violations, readFileSync(stateFileForRoot(wtB), 'utf8'), readFileSync(stateFileForRoot(main), 'utf8')], [false, [], stateBBeforeA, mainBefore], 'A 的任意路径写入不改变 B 与主仓 state')
  const stateABeforeB = readFileSync(stateFileForRoot(wtA), 'utf8')
  const verifyB = await g.run(callOf('bash', { command: 'pnpm test' }, agentB), () => ok('pass', { kind: 'foreground', exitCode: 0 }))
  assert.deepEqual([verifyB.result.isError, stateOf(wtB).evidence.at(-1)?.stale, stateOf(wtA).evidence.every(item => item.stale), readFileSync(stateFileForRoot(wtA), 'utf8'), readFileSync(stateFileForRoot(main), 'utf8')], [false, false, true, stateABeforeB, mainBefore], 'B 的验证不改变 A 与主仓状态')
})

test('后检不可用 fail-closed：before 快照失败时写工具与未知工具都不执行并作废旧证据', async () => {
  const cases = [
    { label: 'executor write', preset: 'orch-executor', task: ownTask('e-1') as FakeTeamTask | undefined, tool: 'write' },
    { label: 'explorer unknown', preset: 'orch-explorer', task: undefined, tool: 'future_unknown_tool' },
  ]
  for (const item of cases) {
    const dir = join(tempDir('orch-not-git-'), 'plain'); mkdirSync(dir, { recursive: true })
    writeStateAt(stateFileForRoot(dir), { ...defaultState(1), active: true, phase: 'execute', evidence: OLD_EVIDENCE, taskBoundary: boundaryOf('e-1') })
    const target = join(dir, 'should-not-exist.txt')
    const r = await makeGuard(undefined, true, fakeTeam({ tasks: item.task === undefined ? [] : [item.task] })).run(callOf(item.tool, { path: 'should-not-exist.txt' }, agentOf(dir, item.preset, 'e-1')), () => { writeFileSync(target, 'x'); return ok('wrote') })
    assert.deepEqual([r.executed, r.result.isError, r.code, existsSync(target), stateOf(dir).evidence[0]?.stale], [false, true, 'ORCH_POSTCHECK_UNAVAILABLE', false, true], item.label)
    assert.match(r.text, /before 快照失败/, item.label)
  }
})

test('后检不可用 fail-closed：after 快照失败把已执行调用改成 ORCH_POSTCHECK_UNAVAILABLE，改动不回滚', async () => {
  const repo = makeRepo(); seedState(repo, { taskBoundary: boundaryOf('e-1') }); const target = join(repo, 'untracked.txt')
  const r = await makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] })).run(callOf('write', { path: 'untracked.txt' }, agentOf(repo, 'orch-executor', 'e-1')), () => { writeFileSync(target, 'x'); renameSync(join(repo, '.git'), join(repo, '.git-offline')); return ok('wrote before git vanished') })
  assert.deepEqual([r.executed, r.result.isError, r.code, /after 快照失败/.test(r.text), /wrote before git vanished/.test(r.text), readFileSync(target, 'utf8'), stateOf(repo).evidence[0]?.stale], [true, true, 'ORCH_POSTCHECK_UNAVAILABLE', true, true, 'x', true])
})

test('同一检出根串行执行受管调用，不同检出根并行', async () => {
  const repoA = makeRepo(), repoB = makeRepo(); seedState(repoA, { taskBoundary: boundaryOf('a-1') }); seedState(repoB, { taskBoundary: boundaryOf('b-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('a-1'), ownTask('b-1')] }))
  let releaseFirst: () => void = () => {}, markEntered: () => void = () => {}
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve }), firstEntered = new Promise<void>(resolve => { markEntered = resolve }), order: string[] = []
  const first = g.run(callOf('write', { path: 'a' }, agentOf(repoA, 'orch-executor', 'a-1')), async () => { order.push('A1-enter'); markEntered(); await firstGate; order.push('A1-leave'); return ok('A1') })
  await firstEntered
  const sameRoot = g.run(callOf('write', { path: 'a' }, agentOf(repoA, 'orch-explorer', 'a-2')), () => { order.push('A2'); return ok('A2') })
  const otherRoot = g.run(callOf('unknown_tool', { path: 'b' }, agentOf(repoB, 'orch-executor', 'b-1')), () => { order.push('B1'); return ok('B1') })
  await otherRoot; assert.deepEqual(order, ['A1-enter', 'B1'], '不同根并行，同根第二次调用在等锁')
  releaseFirst(); await Promise.all([first, sameRoot]); assert.deepEqual(order, ['A1-enter', 'B1', 'A1-leave', 'A2'])
})

test('只读白名单豁免：read/glob/grep 在受管角色下直接执行，不取快照也不新建状态（空写域、非 git 目录也成功）', async () => {
  const plain = join(tempDir('orch-readonly-plain-'), 'plain'); mkdirSync(plain, { recursive: true })
  for (const preset of ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier']) {
    const g = makeGuard()
    for (const tool of ['read', 'glob', 'grep']) {
      const r = await g.run(callOf(tool, { path: 'anything' }, agentOf(plain, preset, 'm-1')), () => ok(`${tool} ok`))
      assert.deepEqual([r.executed, r.result.isError, r.text, existsSync(stateFileForRoot(plain))], [true, false, `${tool} ok`, false], `${preset} ${tool}`)
    }
    assert.deepEqual(g.warnings, [])
  }
})

test('只读白名单不取锁：慢写调用占锁时 read/glob/grep 仍立即完成', async () => {
  const repo = makeRepo(); seedState(repo, { taskBoundary: boundaryOf('e-1') }); const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  let releaseWrite: () => void = () => {}, enteredWrite: () => void = () => {}
  const gate = new Promise<void>(resolve => { releaseWrite = resolve }), entered = new Promise<void>(resolve => { enteredWrite = resolve })
  const slowWrite = g.run(callOf('write', { path: 'src/a.ts' }, agentOf(repo, 'orch-executor', 'e-1')), async () => { enteredWrite(); await gate; return ok('slow write') })
  await entered
  const order: string[] = []
  const fast = [
    g.run(callOf('read', { path: 'README.md' }, agentOf(repo, 'orch-explorer', 'x-1')), () => { order.push('read-ran'); return ok('read done') }),
    g.run(callOf('glob', { pattern: '**/*' }, agentOf(repo, 'orch-planner', 'p-1')), () => { order.push('glob-ran'); return ok('glob done') }),
    g.run(callOf('grep', { pattern: 'repo' }, agentOf(repo, 'orch-verifier', 'v-1')), () => { order.push('grep-ran'); return ok('grep done') }),
  ]
  order.push('calls-issued')
  const results = await Promise.all(fast)
  assert.deepEqual([results.map(item => item.result.isError), order.filter(item => item !== 'calls-issued')], [[false, false, false], ['read-ran', 'glob-ran', 'grep-ran']])
  releaseWrite(); assert.equal((await slowWrite).result.isError, false)
})

test('写任务门禁按当前有效 executor：旧 standard 头不能绕过无任务拒绝；切离 executor 后同一调用无需任务即可执行', async () => {
  const repo = makeRepo(); seedState(repo); const presets = new Map<string, unknown>([['e-1', 'orch-executor']])
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [] }), presets), agent = agentOf(repo, 'standard', 'e-1')
  const denied = await g.run(callOf('write', { path: 'docs/bad.md' }, agent), () => { mkdirSync(join(repo, 'docs'), { recursive: true }); writeFileSync(join(repo, 'docs', 'bad.md'), 'bad'); return ok('wrote bad') })
  assert.deepEqual([denied.executed, denied.code, existsSync(join(repo, 'docs', 'bad.md')), stateOf(repo).evidence[0]?.stale], [false, 'ORCH_TASK_REQUIRED', false, false])
  presets.set('e-1', 'standard')
  const allowed = await g.run(callOf('write', { path: 'docs/bad.md' }, agent), () => { mkdirSync(join(repo, 'docs'), { recursive: true }); writeFileSync(join(repo, 'docs', 'bad.md'), 'bad'); return ok('wrote bad') })
  assert.deepEqual([allowed.executed, allowed.result.isError, readFileSync(join(repo, 'docs', 'bad.md'), 'utf8')], [true, false, 'bad'])
})

test('证据资格按当前有效 preset：旧 standard 头切到 executor 记新鲜证据，旧 executor 头切到 coordinator 不记', async () => {
  const repo = makeRepo(); seedState(repo, { taskBoundary: boundaryOf('record-e') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('record-e')] }), new Map<string, unknown>([['record-e', 'orch-executor']]))
  await g.run(callOf('bash', { command: 'pnpm test' }, agentOf(repo, 'standard', 'record-e')), () => ok('passed', { kind: 'foreground', exitCode: 0, timedOut: false }))
  let state = stateOf(repo)
  assert.deepEqual([state.evidence.length, state.evidence.at(-1)?.command, state.evidence.at(-1)?.stale], [2, 'pnpm test', false])
  const skipRepo = makeRepo(); seedState(skipRepo)
  const skipGuard = makeGuard(undefined, true, null, new Map<string, unknown>([['skip-c', 'orch-coordinator']]))
  await skipGuard.run(callOf('bash', { command: 'pnpm test' }, agentOf(skipRepo, 'orch-executor', 'skip-c')), () => ok('passed', { kind: 'foreground', exitCode: 0, timedOut: false }))
  state = stateOf(skipRepo)
  assert.deepEqual(state.evidence, OLD_EVIDENCE)
})
