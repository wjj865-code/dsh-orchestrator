// 执行后写域守卫的行为测试：真实临时 Git 仓 + 最少 fake hook ctx，只走 createWriteGuard 的公开 Hook 入口。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { PostToolDecision, PreToolDecision, ToolDispatchExecution, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createWriteGuard, evidenceGate, takeSnapshot } from '../../src/guards.ts'
import {
  defaultState, readStateAt, stateFileForRoot, writeStateAt,
} from '../../src/state.ts'
import type { OrchState } from '../../src/state.ts'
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
  writeStateAt(stateFileForRoot(repo), {
    ...defaultState(1), active: true, phase: 'execute', evidence: OLD_EVIDENCE, ...patch,
  })
}

const boundaryOf = (teamRoot: string, watermark = 0): OrchState['taskBoundary'] => ({ teamRoot, watermark })

const stateOf = (repo: string): OrchState => readStateAt(stateFileForRoot(repo))

type Json = NonNullable<ToolExecutionResult['value']>

const ok = (text = 'ok', value: Json = {}): ToolExecutionResult => ({
  isError: false, value, content: [{ type: 'text', text }],
})

const failed = (text: string): ToolExecutionResult => ({
  isError: true, error: { message: text }, content: [{ type: 'text', text: `Error: ${text}` }],
})

const textOf = (result: ToolExecutionResult): string =>
  result.content.map(block => block.type === 'text' ? block.text : '').join('\n')

const agentOf = (repo: string, preset: string, id = `${preset}-1`) => ({
  id, session: { id, header: { agentPreset: preset, cwd: repo } },
})

const callOf = (name: string, args: unknown, agent: unknown): ToolDispatchExecution =>
  ({ name, arguments: args, agent, signal: new AbortController().signal } as unknown as ToolDispatchExecution)

type ExecuteHook = (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>
type PostHook = (exec: ToolExecution, result: ToolExecutionResult, next: () => Promise<PostToolDecision>) => Promise<PostToolDecision>
type PreHook = (exec: ToolDispatchExecution, next: () => Promise<PreToolDecision>) => Promise<PreToolDecision>

const makeGuard = (
  workingDirs?: Map<object, string>, protectDefaultBranch = true,
  team: ReturnType<typeof fakeTeam> | null = null, presets?: Map<string, unknown>,
) => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const warnings: string[] = []
  const ctx = {
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); return () => {} },
    get: (name: string) => name === 'workingDirectory' ? { get: (session: object) => workingDirs?.get(session) }
      : name === 'agentPresets' && presets !== undefined ? { presetForSession: (session: { id?: string } | undefined) => presets.get(session?.id ?? '') }
        : team?.services.get(name),
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  createWriteGuard(asContext(ctx), { protectDefaultBranch: () => protectDefaultBranch })
  const execute = handlers.get('tools/execute') as ExecuteHook
  const post = handlers.get('tools/post-execute') as PostHook
  const pre = handlers.get('tools/pre-execute') as PreHook
  const run = async (exec: ToolDispatchExecution, body: () => Promise<ToolExecutionResult> | ToolExecutionResult) => {
    const gate = await pre(exec, async () => ({ kind: 'allow' }))
    if (gate.kind === 'deny') {
      const result: ToolExecutionResult = {
        isError: true,
        error: { message: gate.reason, ...gate.info === undefined ? {} : { info: gate.info } },
        content: [{ type: 'text', text: `Error: ${gate.reason}` }],
      }
      return { executed: false, result, decision: gate, text: textOf(result), code: gate.info?.code }
    }
    assert.equal(gate.kind, 'allow')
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
      executed, result, decision, text: textOf(result),
      code: result.isError ? result.error.info?.code : undefined,
    }
  }
  return { run, warnings, team }
}

let ownTaskSeq = 0
const ownTask = (id: string, ...paths: string[]): FakeTeamTask => teamTask(id, paths, 'in_progress', `task-${++ownTaskSeq}`)

test('协调者、助理与未知角色直通：写工具照常执行，不抓状态也不判定', async () => {
  for (const preset of ['orch-coordinator', 'orch-assistant', 'standard']) {
    const repo = makeRepo()
    const g = makeGuard()
    const r = await g.run(callOf('write', { path: 'README.md' }, agentOf(repo, preset)), () => {
      writeFileSync(join(repo, 'README.md'), `changed by ${preset}`, 'utf8')
      return ok('wrote')
    })
    assert.equal(r.executed, true, preset)
    assert.equal(r.result.isError, false, preset)
    assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), `changed by ${preset}`)
    assert.equal(existsSync(stateFileForRoot(repo)), false, `${preset} 不应读/写编排状态`)
    assert.deepEqual(g.warnings, [])
  }
})

const GATE_DENIED_CASES: ReadonlyArray<{ label: string; tasks: FakeTeamTask[] }> = [
  { label: '无任务', tasks: [] },
  { label: '任务仍 pending', tasks: [teamTask('a-1', ['src'], 'pending')] },
  { label: '任务已 completed', tasks: [teamTask('a-1', ['src'], 'completed')] },
  { label: '任务归属他人', tasks: [teamTask('other', ['src'])] },
]

test('写任务门禁矩阵：executor 无本人 in_progress 任务时在 pre-execute 拒绝，工具体不执行、不落盘、不读状态', async () => {
  for (const item of GATE_DENIED_CASES) {
    const repo = makeRepo()
    mkdirSync(join(repo, 'src'), { recursive: true })
    const g = makeGuard(undefined, true, fakeTeam({ tasks: item.tasks }))
    const rel = 'src/readonly.ts'
    const r = await g.run(callOf('write', { path: rel }, agentOf(repo, 'orch-executor', 'a-1')), () => {
      writeFileSync(join(repo, rel), 'written', 'utf8')
      return ok('wrote one file')
    })
    const label = item.label
    assert.equal(r.executed, false, label)
    assert.equal(r.result.isError, true, label)
    assert.equal(r.code, 'ORCH_TASK_REQUIRED', label)
    assert.match(r.text, /本次写工具已拒绝且未执行/, label)
    assert.match(r.text, /write_scopes 仅作官方 advisory/, label)
    assert.equal(existsSync(join(repo, rel)), false, `${label} 工具体不得执行`)
    assert.equal(existsSync(stateFileForRoot(repo)), false, `${label} 门禁不读不写编排状态`)
    assert.equal(g.team?.control.calls.projections, 1, `${label} 每次调用现读投影`)
  }
})

test('write_scopes 仅 advisory：空/畸形 scope 写 scope 外路径仍成功，证据 stale 且零违规', async () => {
  const repo = makeRepo()
  seedState(repo, { active: false, taskBoundary: boundaryOf('a-1') })
  mkdirSync(join(repo, 'docs'), { recursive: true })
  const team = fakeTeam({ tasks: [teamTask('a-1', [], 'in_progress', 'task-1')] })
  const g = makeGuard(undefined, true, team)
  const agent = agentOf(repo, 'orch-executor', 'a-1')
  const empty = await g.run(callOf('write', { path: 'docs/any.md' }, agent), () => {
    writeFileSync(join(repo, 'docs', 'any.md'), 'empty', 'utf8')
    return ok('wrote')
  })
  assert.equal(empty.executed, true)
  assert.equal(empty.result.isError, false)
  assert.equal(readFileSync(join(repo, 'docs', 'any.md'), 'utf8'), 'empty')
  assert.equal(stateOf(repo).evidence[0]?.stale, true)
  assert.deepEqual(stateOf(repo).violations, [])
  team.control.tasks = [teamTask('a-1', ['/abs', '..', 'src/../x'], 'in_progress', 'task-1')]
  const malformed = await g.run(callOf('write', { path: 'malformed.txt' }, agent), () => {
    writeFileSync(join(repo, 'malformed.txt'), 'malformed', 'utf8')
    return ok('wrote')
  })
  assert.equal(malformed.executed, true)
  assert.equal(malformed.result.isError, false)
  assert.equal(readFileSync(join(repo, 'malformed.txt'), 'utf8'), 'malformed')
  assert.equal(stateOf(repo).evidence[0]?.stale, true)
  assert.deepEqual(stateOf(repo).violations, [])
})

test('write_scopes 仅 advisory：Team disabled 且非 active 时持有效任务与非空 scope 写 scope 外路径仍成功', async () => {
  const repo = makeRepo()
  seedState(repo, { active: false, taskBoundary: boundaryOf('a-1') })
  mkdirSync(join(repo, 'outside'), { recursive: true })
  const team = fakeTeam({ enabled: false, tasks: [teamTask('a-1', ['src'], 'in_progress', 'task-1')] })
  const g = makeGuard(undefined, true, team)
  const r = await g.run(callOf('write', { path: 'outside/any.txt' }, agentOf(repo, 'orch-executor', 'a-1')), () => {
    writeFileSync(join(repo, 'outside', 'any.txt'), 'outside', 'utf8')
    return ok('wrote')
  })
  assert.equal(r.executed, true)
  assert.equal(r.result.isError, false)
  assert.equal(readFileSync(join(repo, 'outside', 'any.txt'), 'utf8'), 'outside')
  assert.equal(stateOf(repo).evidence[0]?.stale, true)
  assert.deepEqual(stateOf(repo).violations, [])
})

test('投影读取链 fail-closed：服务缺失、rootOf/getProjections 抛错、快照 error、视图/任务缺失、failure 或 tasks 非数组都拒绝且不执行', async () => {
  const modes = ['missing-subagents', 'root-throws', 'root-without-session', 'missing-projections', 'projections-throw', 'snapshot-error', 'missing-view', 'failure', 'tasks-not-array'] as const
  for (const mode of modes) {
    const repo = makeRepo()
    mkdirSync(join(repo, 'src'), { recursive: true })
    seedState(repo)
    const agent = agentOf(repo, 'orch-executor', 'e-1')
    const team = fakeTeam({ tasks: [ownTask('e-1', 'src')] })
    if (mode === 'missing-subagents') team.control.missingSubagents = true
    if (mode === 'root-throws') team.control.throwRootOf = true
    if (mode === 'root-without-session') team.setRoot(agent, { id: 'lead' })
    if (mode === 'missing-projections') team.control.missingProjections = true
    if (mode === 'projections-throw') team.control.throwGetProjections = true
    if (mode === 'snapshot-error') team.control.snapshotError = new Error('fold failed')
    if (mode === 'missing-view') team.control.missingView = true
    if (mode === 'failure') team.control.failure = 'corrupt team record'
    if (mode === 'tasks-not-array') team.control.tasksNotArray = true
    const g = makeGuard(undefined, true, team)
    const rel = `src/${mode}.ts`
    const r = await g.run(callOf('write', { path: rel }, agent), () => {
      writeFileSync(join(repo, rel), mode, 'utf8')
      return ok('wrote')
    })
    assert.equal(r.executed, false, mode)
    assert.equal(r.result.isError, true, mode)
    assert.equal(r.code, 'ORCH_TASK_REQUIRED', mode)
    assert.match(r.text, /官方 Team 任务投影不可用/, mode)
    assert.equal(existsSync(join(repo, rel)), false, `${mode} 工具体不得执行`)
    assert.equal(stateOf(repo).violations.length, 0, `${mode} 不是写域违规`)
    assert.equal(stateOf(repo).evidence[0]?.stale, false, `${mode} 未执行不改证据`)
  }
})

test('写任务即时读取：任务完成或改派立即拒写且新工具体不执行，新 in_progress 任务立即恢复，不缓存、不改写官方视图', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'docs'), { recursive: true })
  seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const team = fakeTeam({ tasks: [ownTask('e-1', 'src')] })
  const g = makeGuard(undefined, true, team)
  const agent = agentOf(repo, 'orch-executor', 'e-1')
  const allowed = await g.run(callOf('write', { path: 'src/a.ts' }, agent), () => {
    writeFileSync(join(repo, 'src', 'a.ts'), 'a')
    return ok('a')
  })
  assert.equal(allowed.result.isError, false)
  team.control.tasks = [teamTask('e-1', ['src'], 'completed')]
  const completed = await g.run(callOf('write', { path: 'src/b.ts' }, agent), () => {
    writeFileSync(join(repo, 'src', 'b.ts'), 'b')
    return ok('b')
  })
  assert.equal(completed.executed, false)
  assert.equal(completed.code, 'ORCH_TASK_REQUIRED')
  assert.equal(existsSync(join(repo, 'src', 'b.ts')), false)
  team.control.tasks = [teamTask('e-1', ['docs'], 'in_progress', 'task-2')]
  const moved = await g.run(callOf('write', { path: 'README.md' }, agent), () => {
    writeFileSync(join(repo, 'README.md'), 'c')
    return ok('c')
  })
  assert.equal(moved.result.isError, false, '新任务无需覆盖路径即可写')
  assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), 'c')
  team.control.tasks = [teamTask('e-2', ['docs'], 'in_progress', 'task-2')]
  const reassigned = await g.run(callOf('write', { path: 'docs/d.md' }, agent), () => {
    writeFileSync(join(repo, 'docs', 'd.md'), 'd')
    return ok('d')
  })
  assert.equal(reassigned.executed, false)
  assert.equal(reassigned.code, 'ORCH_TASK_REQUIRED')
  assert.equal(existsSync(join(repo, 'docs', 'd.md')), false)
  assert.deepEqual(g.warnings, [])
  assert.equal(team.control.calls.projections, 4, '每次非豁免调用都现读投影')
  assert.deepEqual(team.control.tasks, [teamTask('e-2', ['docs'], 'in_progress', 'task-2')], '门禁只读投影，不改写官方视图')
})

test('任务边界门禁矩阵：缺边界、非数字 task id、Team root 不匹配、旧任务不高于水位都在 pre-execute fail-closed 拒绝且不执行', async () => {
  const cases = [
    {
      label: '缺边界', boundary: undefined, taskId: 'task-1', root: undefined,
    },
    {
      label: '非数字 task id', boundary: boundaryOf('e-1'), taskId: 'task-legacy', root: undefined,
    },
    {
      label: 'Team root 不匹配', boundary: boundaryOf('lead-a'), taskId: 'task-1', root: { id: 'lead-b', session: { id: 'lead-b' } },
    },
    {
      label: '旧任务不高于水位', boundary: boundaryOf('e-1', 2), taskId: 'task-2', root: undefined,
    },
  ] as const
  for (const item of cases) {
    const repo = makeRepo()
    mkdirSync(join(repo, 'src'), { recursive: true })
    seedState(repo, item.boundary === undefined ? {} : { taskBoundary: item.boundary })
    const agent = agentOf(repo, 'orch-executor', 'e-1')
    const team = fakeTeam({ tasks: [teamTask('e-1', ['src'], 'in_progress', item.taskId)] })
    if (item.root !== undefined) team.setRoot(agent, item.root)
    const g = makeGuard(undefined, true, team)
    const rel = 'src/blocked.ts'
    const r = await g.run(callOf('write', { path: rel }, agent), () => {
      writeFileSync(join(repo, rel), 'written', 'utf8')
      return ok('wrote')
    })
    assert.equal(r.executed, false, item.label)
    assert.equal(r.result.isError, true, item.label)
    assert.equal(r.code, 'ORCH_TASK_REQUIRED', item.label)
    assert.equal(existsSync(join(repo, rel)), false, `${item.label} 工具体不得执行`)
    assert.equal(stateOf(repo).evidence[0]?.stale, false, `${item.label} 被拒不改证据`)
  }
})

test('enter/create 成功按当时 Team 最大数字 task id 记边界：旧 in_progress 不再授权，水位后的新任务可写', async () => {
  await withIsolatedGitEnv(async () => {
    for (const tool of ['enter_worktree', 'create_worktree']) {
      const repo = makeRepo()
      mkdirSync(join(repo, 'src'), { recursive: true })
      const agent = agentOf(repo, 'orch-executor', 'e-1')
      const team = fakeTeam({ tasks: [teamTask('e-1', ['src'], 'in_progress', 'task-1')] })
      const g = makeGuard(undefined, true, team)
      const entered = await g.run(callOf(tool, { name: 'feat/x' }, agent), () => ok('entered', { path: repo }))
      assert.equal(entered.executed, true, tool)
      assert.equal(entered.result.isError, false, tool)
      const old = await g.run(callOf('write', { path: 'src/old.ts' }, agent), () => {
        writeFileSync(join(repo, 'src', 'old.ts'), 'old', 'utf8')
        return ok('wrote old')
      })
      assert.equal(old.executed, false, `${tool} 旧 task-1 不得授权`)
      assert.equal(old.code, 'ORCH_TASK_REQUIRED', tool)
      team.control.tasks = [teamTask('e-1', ['src'], 'in_progress', 'task-2')]
      const fresh = await g.run(callOf('write', { path: 'src/new.ts' }, agent), () => {
        writeFileSync(join(repo, 'src', 'new.ts'), 'new', 'utf8')
        return ok('wrote new')
      })
      assert.equal(fresh.executed, true, tool)
      assert.equal(fresh.result.isError, false, tool)
      assert.equal(readFileSync(join(repo, 'src', 'new.ts'), 'utf8'), 'new', tool)
    }
  })
})

test('边界按 Team root 传递：协调者进入 worktree 后 state root 变化，同一 Team 根的子代执行者仍匹配，不同 Team 根拒绝', async () => {
  await withIsolatedGitEnv(async () => {
    const main = makeRepo('main')
    const wt = join(main, '.agents', 'worktrees', 'wt-boundary')
    mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true })
    git(main, ['worktree', 'add', '-q', '-b', 'feat/boundary', wt])
    mkdirSync(join(wt, 'src'), { recursive: true })
    const workingDirs = new Map<object, string>()
    const coordinator = agentOf(main, 'orch-coordinator', 'c-1')
    const executor = agentOf(main, 'orch-executor', 'e-1')
    workingDirs.set(executor.session, wt)
    const team = fakeTeam({ tasks: [] })
    team.setRoot(executor, coordinator)
    const g = makeGuard(workingDirs, true, team)
    const entered = await g.run(callOf('enter_worktree', { name: 'feat/boundary', from: 'main' }, coordinator), () => ok('entered', { path: wt }))
    assert.equal(entered.executed, true)
    assert.equal(entered.result.isError, false)
    assert.equal(existsSync(stateFileForRoot(main)), false, '协调者进入前的 state root 不落边界')
    team.control.tasks = [teamTask('e-1', ['src'], 'in_progress', 'task-2')]
    const allowed = await g.run(callOf('write', { path: 'src/a.ts' }, executor), () => {
      writeFileSync(join(wt, 'src', 'a.ts'), 'a', 'utf8')
      return ok('wrote')
    })
    assert.equal(allowed.executed, true)
    assert.equal(allowed.result.isError, false)
    assert.equal(readFileSync(join(wt, 'src', 'a.ts'), 'utf8'), 'a')
    team.setRoot(executor, { id: 'other-lead', session: { id: 'other-lead' } })
    const denied = await g.run(callOf('write', { path: 'src/b.ts' }, executor), () => {
      writeFileSync(join(wt, 'src', 'b.ts'), 'b', 'utf8')
      return ok('wrote')
    })
    assert.equal(denied.executed, false)
    assert.equal(denied.code, 'ORCH_TASK_REQUIRED')
    assert.equal(existsSync(join(wt, 'src', 'b.ts')), false)
  })
})

test('enter/create 仅 orchestration 角色落盘：standard/其他 preset、失败结果与子调用都不写任务边界', async () => {
  await withIsolatedGitEnv(async () => {
    for (const preset of ['standard', 'orch-verifier']) {
      const repo = makeRepo()
      const agent = agentOf(repo, preset, `${preset}-skip`)
      const g = makeGuard(undefined, true, fakeTeam({ tasks: [teamTask('other', [], 'completed', 'task-9')] }))
      const r = await g.run(callOf('enter_worktree', { name: 'feat/x' }, agent), () => ok('entered', { path: repo }))
      assert.equal(r.executed, true, preset)
      assert.equal(r.result.isError, false, preset)
      assert.equal(existsSync(stateFileForRoot(repo)), false, `${preset} 不得落盘任务边界`)
      assert.deepEqual(g.warnings, [], `${preset} 不告警`)
    }
    const failedRepo = makeRepo()
    const failedAgent = agentOf(failedRepo, 'orch-executor', 'e-fail')
    const failedGuard = makeGuard(undefined, true, fakeTeam({ tasks: [teamTask('e-fail', [], 'completed', 'task-5')] }))
    const failedRun = await failedGuard.run(callOf('enter_worktree', { name: 'feat/x' }, failedAgent), () => failed('host worktree failed'))
    assert.equal(failedRun.executed, true, '失败路径')
    assert.equal(failedRun.result.isError, true, '失败路径')
    assert.equal(existsSync(stateFileForRoot(failedRepo)), false, '失败不得写边界')

    const childRepo = makeRepo()
    const childAgent = agentOf(childRepo, 'orch-executor', 'e-child')
    const childGuard = makeGuard(undefined, true, fakeTeam({ tasks: [teamTask('e-child', [], 'completed', 'task-5')] }))
    const childCall = { ...callOf('enter_worktree', { name: 'feat/x' }, childAgent), parent: {} } as unknown as ToolDispatchExecution
    const child = await childGuard.run(childCall, () => ok('entered', { path: childRepo }))
    assert.equal(child.executed, true, '子调用')
    assert.equal(child.result.isError, false, '子调用')
    assert.equal(existsSync(stateFileForRoot(childRepo)), false, '子调用不得写边界')
  })
})

test('enter/create 不覆盖其他 Team root 的 active 边界；同 Team 水位单调不减，删除最高任务不回退', async () => {
  await withIsolatedGitEnv(async () => {
    for (const tool of ['enter_worktree', 'create_worktree']) {
      const otherRepo = makeRepo()
      seedState(otherRepo, { active: true, taskBoundary: boundaryOf('lead-a', 2) })
      const otherCoordinator = agentOf(otherRepo, 'orch-coordinator', 'lead-b')
      const otherGuard = makeGuard(undefined, true, fakeTeam({ tasks: [teamTask('x', [], 'completed', 'task-9')] }))
      const kept = await otherGuard.run(callOf(tool, { name: 'feat/x' }, otherCoordinator), () => ok('entered', { path: otherRepo }))
      assert.equal(kept.executed, true, tool)
      assert.equal(kept.result.isError, false, tool)
      assert.equal(stateOf(otherRepo).active, true, `${tool} 不覆盖 active 状态`)
      assert.deepEqual(stateOf(otherRepo).taskBoundary, boundaryOf('lead-a', 2), `${tool} 不得覆盖其他 Team root 边界`)

      const repo = makeRepo()
      seedState(repo, { taskBoundary: boundaryOf('lead-a', 2) })
      const coordinator = agentOf(repo, 'orch-coordinator', 'lead-a')
      const team = fakeTeam({ tasks: [teamTask('x', [], 'completed', 'task-3')] })
      const g = makeGuard(undefined, true, team)
      const entered = await g.run(callOf(tool, { name: 'feat/x' }, coordinator), () => ok('entered', { path: repo }))
      assert.equal(entered.result.isError, false, tool)
      assert.deepEqual(stateOf(repo).taskBoundary, boundaryOf('lead-a', 3), `${tool} 同 Team 正常推进`)
      team.control.tasks = [teamTask('x', [], 'completed', 'task-2')]
      const again = await g.run(callOf(tool, { name: 'feat/x' }, coordinator), () => ok('entered', { path: repo }))
      assert.equal(again.result.isError, false, tool)
      assert.deepEqual(stateOf(repo).taskBoundary, boundaryOf('lead-a', 3), `${tool} 删除最高任务后不得回退`)
    }
  })
})

test('混合 in_progress：历史非数字 task id 不否决合法的新数字任务', async () => {
  const mixedRepo = makeRepo()
  mkdirSync(join(mixedRepo, 'src'), { recursive: true })
  seedState(mixedRepo, { taskBoundary: boundaryOf('e-1', 1) })
  const mixedAgent = agentOf(mixedRepo, 'orch-executor', 'e-1')
  const mixedTeam = fakeTeam({ tasks: [
    teamTask('e-1', ['src'], 'in_progress', 'task-legacy'),
    teamTask('e-1', ['src'], 'in_progress', 'task-2'),
  ] })
  const mixedGuard = makeGuard(undefined, true, mixedTeam)
  const allowed = await mixedGuard.run(callOf('write', { path: 'src/new.ts' }, mixedAgent), () => {
    writeFileSync(join(mixedRepo, 'src', 'new.ts'), 'new', 'utf8')
    return ok('wrote')
  })
  assert.equal(allowed.executed, true, '合法 task-2 不被历史 task-legacy 否决')
  assert.equal(allowed.result.isError, false)
  assert.equal(readFileSync(join(mixedRepo, 'src', 'new.ts'), 'utf8'), 'new')
})

test('非法 task id 不抬高水位：enter 边界 watermark=0，task-0/task-01/畸形/超安全整数被忽略', async () => {
  await withIsolatedGitEnv(async () => {
    const repo = makeRepo()
    const agent = agentOf(repo, 'orch-coordinator', 'lead-a')
    const tasks = [
      teamTask('x', [], 'completed', 'task-0'),
      teamTask('x', [], 'completed', 'task-01'),
      teamTask('x', [], 'completed', 'task--1'),
      teamTask('x', [], 'completed', `task-${Number.MAX_SAFE_INTEGER + 1}`),
    ]
    const g = makeGuard(undefined, true, fakeTeam({ tasks }))
    const entered = await g.run(callOf('enter_worktree', { name: 'feat/x' }, agent), () => ok('entered', { path: repo }))
    assert.equal(entered.result.isError, false)
    assert.deepEqual(stateOf(repo).taskBoundary, boundaryOf('lead-a', 0))
  })
})

test('豁免工具与 team_task_* 在无任务、投影缺失时仍放行：控制/只读/worktree/任务板自救不被门禁卡死', async () => {
  const repo = makeRepo()
  seedState(repo)
  const team = fakeTeam({ tasks: [] })
  team.control.missingSubagents = true
  team.control.missingProjections = true
  const g = makeGuard(undefined, true, team)
  const agent = agentOf(repo, 'orch-executor', 'e-1')
  for (const name of [
    'read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'orch_mode', 'orch_write_report',
    'workspace_active_branches', 'enter_worktree', 'exit_worktree', 'list_agents', 'send_message',
    'session_send_message', 'wait_agent', 'ask_user_question', 'skill', 'present', 'todo_write',
    'team_task_list', 'team_task_get', 'team_task_create', 'team_task_update',
  ]) {
    const r = await g.run(callOf(name, {}, agent), () => ok(`${name} ran`))
    assert.equal(r.executed, true, name)
    assert.equal(r.result.isError, false, name)
  }
  assert.equal(team.control.calls.projections, 0, '豁免工具不读投影')
})

test('非豁免工具由 pre-execute 统一门禁：write/edit/apply_patch/multiedit/Shell/程序/未知工具无任务都拒绝且不落盘', async () => {
  const repo = makeRepo()
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [] }))
  const target = join(repo, 'docs', 'out.txt')
  const agent = agentOf(repo, 'orch-executor', 'e-1')
  for (const tool of ['write', 'edit', 'apply_patch', 'multiedit', 'bash', 'pwsh', 'run_code', 'cua_run_code', 'future_unknown_tool']) {
    const r = await g.run(callOf(tool, { path: 'docs/out.txt' }, agent), () => {
      mkdirSync(join(repo, 'docs'), { recursive: true })
      writeFileSync(target, tool)
      return ok(`${tool} ran`)
    })
    assert.equal(r.executed, false, tool)
    assert.equal(r.code, 'ORCH_TASK_REQUIRED', tool)
    assert.equal(existsSync(target), false, tool)
    assert.equal(stateOf(repo).evidence[0]?.stale, false, `${tool} 未执行不改证据`)
  }
})

test('受保护分支违规后成功的只读验证发布新证据，恢复结单资格，违规历史保留', async () => {
  const repo = makeRepo('main')
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [] }))
  await g.run(callOf('write', { path: 'src/a.ts' }, agentOf(repo, 'orch-explorer', 'x-1')), () => {
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'a.ts'), 'x')
    return ok('wrote')
  })
  assert.equal(evidenceGate(stateOf(repo)).ok, false)
  const verified = await g.run(callOf('bash', { command: 'pnpm test' }, agentOf(repo, 'orch-verifier', 'v-1')), () =>
    ok('pass', { kind: 'foreground', exitCode: 0 }))
  assert.equal(verified.result.isError, false)
  const state = stateOf(repo)
  assert.equal(state.evidence.length, 2)
  assert.equal(state.evidence[1]?.command, 'pnpm test')
  assert.equal(state.evidence[1]?.stale, false)
  assert.equal(evidenceGate(state).ok, true)
  assert.equal(state.violations.length, 1)
})

test('验收者不再按命令正则前置拦截：授权写域内写 Shell 成功但旧证据失效', async () => {
  const repo = makeRepo()
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('v-1', 'src')] }))
  mkdirSync(join(repo, 'src'), { recursive: true })
  const r = await g.run(callOf('pwsh', { command: 'node -e "write src/fixed.ts"' }, agentOf(repo, 'orch-verifier', 'v-1')), () => {
    writeFileSync(join(repo, 'src', 'fixed.ts'), 'fixed')
    return ok('ran')
  })
  assert.equal(r.result.isError, false)
  assert.equal(r.text, 'ran')
  assert.equal(readFileSync(join(repo, 'src', 'fixed.ts'), 'utf8'), 'fixed')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
})

test('advisory 不按路径拦截：持任务时跟踪文件删除也放行，但净变化使旧证据失效且不记写域违规', async () => {
  const repo = makeRepo()
  seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'pkg')] }))
  const removed = await g.run(callOf('bash', { command: 'rm README.md' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    rmSync(join(repo, 'README.md'))
    return ok('removed')
  })
  assert.equal(removed.result.isError, false)
  assert.equal(removed.code, undefined)
  assert.equal(existsSync(join(repo, 'README.md')), false)
  assert.equal(stateOf(repo).evidence[0]?.stale, true)
  assert.deepEqual(stateOf(repo).violations, [])
})

test('ignored 产物豁免：未跟踪 dist 与已跟踪但匹配 .gitignore 的文件改动都不失败、不使旧证据失效', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'dist'), { recursive: true })
  writeFileSync(join(repo, 'dist', 'tracked.txt'), 'tracked-v1')
  git(repo, ['add', '-f', 'dist/tracked.txt'])
  gitCommit(repo, 'track ignored file')
  seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] }))
  const r = await g.run(callOf('pwsh', { command: 'build' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'dist', 'out.js'), 'bundle')
    writeFileSync(join(repo, 'dist', 'tracked.txt'), 'tracked-v2')
    return ok('built')
  })
  assert.equal(r.result.isError, false)
  assert.equal(readFileSync(join(repo, 'dist', 'out.js'), 'utf8'), 'bundle')
  assert.equal(readFileSync(join(repo, 'dist', 'tracked.txt'), 'utf8'), 'tracked-v2')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, false)
  assert.equal(state.lastWriteAt, undefined)
  assert.deepEqual(state.violations, [])
})

test('.dsh-orch 产物始终豁免：仓库未 ignore 时报告写入不失败，非白名单调用不被共享 state.json 更新误伤', async () => {
  await withIsolatedGitEnv(async () => {
    const repo = makeRepo()
    writeFileSync(join(repo, '.gitignore'), 'dist/\nlib/\n', 'utf8')
    git(repo, ['add', '.gitignore'])
    gitCommit(repo, 'stop ignoring .dsh-orch')
    seedState(repo)
    assert.match(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']), /\.dsh-orch\//, '前提：该目录确实未被 ignore')
    const g = makeGuard(); const report = join(repo, '.dsh-orch', 'reports', 'explorer.md')
    const written = await g.run(callOf('write', { path: report }, agentOf(repo, 'orch-explorer', 'x-1')), () => {
      mkdirSync(join(repo, '.dsh-orch', 'reports'), { recursive: true }); writeFileSync(report, 'report')
      return ok('wrote report')
    })
    assert.equal(written.result.isError, false)
    assert.equal(readFileSync(report, 'utf8'), 'report')
    const read = await g.run(callOf('custom_tool', { path: 'README.md' }, agentOf(repo, 'orch-explorer', 'x-1')), () => {
      seedState(repo, { evidence: [{ command: 'pnpm test', at: 99, exitCode: 0, stale: false }] })
      return ok('read')
    })
    assert.equal(read.result.isError, false)
    const state = stateOf(repo)
    assert.equal(state.evidence[0]?.stale, false, '共享 state.json 变化不算受管写入')
    assert.deepEqual(state.violations, [])
  })
})

test('内容指纹：已脏文件同调用内再次改写被抓（旧证据失效）；同内容重写不算变化', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v1')
  git(repo, ['add', 'src/dirty.ts'])
  gitCommit(repo, 'add dirty')
  writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v2')
  seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] }))
  const same = await g.run(callOf('write', { path: 'src/dirty.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v2')
    return ok('rewrote same bytes')
  })
  assert.equal(same.result.isError, false, '同内容重写不改变指纹')
  let state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, false)
  assert.deepEqual(state.violations, [])
  const modified = await g.run(callOf('write', { path: 'src/dirty.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v3')
    return ok('rewrote again')
  })
  assert.equal(modified.result.isError, false)
  assert.equal(modified.code, undefined)
  state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.ok(Number(state.lastWriteAt) > 0)
  assert.deepEqual(state.violations, [])
})

// 隐藏改写：assume-unchanged（小写 tag）与 skip-worktree（S）会让 git status 看不到工作区改写；快照须按 tag+内容指纹纳入。
const HIDDEN_FLAGS = [
  ['assume-unchanged', ['update-index', '--assume-unchanged'], ['update-index', '--no-assume-unchanged']],
  ['skip-worktree', ['update-index', '--skip-worktree'], ['update-index', '--no-skip-worktree']],
] as const

const commitTracked = (repo: string, rel: string, content: string): void => {
  mkdirSync(dirname(join(repo, rel)), { recursive: true })
  writeFileSync(join(repo, rel), content)
  git(repo, ['add', rel])
  gitCommit(repo, `add ${rel}`)
}

test('隐藏改写：assume-unchanged 与 skip-worktree 下已跟踪文件改写对 executor/只读角色都可见，feature 分支写域内外只使旧证据失效、不记违规', async () => {
  const cases = [
    ['orch-executor', 'e-1', 'src/tracked.ts'],
    ['orch-executor', 'e-1', 'docs/outside.ts'],
    ['orch-explorer', 'x-1', 'docs/outside.ts'],
  ] as const
  for (const [flag, setFlag] of HIDDEN_FLAGS) {
    for (const [preset, id, rel] of cases) {
      const repo = makeRepo('feat/x')
      commitTracked(repo, rel, 'v1')
      seedState(repo, { taskBoundary: boundaryOf(id) })
      git(repo, [...setFlag, rel])
      writeFileSync(join(repo, rel), 'v2')
      assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).includes(rel), false, `${flag} 前提：status 看不到隐藏改写`)
      const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
      const r = await g.run(callOf('write', { path: rel }, agentOf(repo, preset, id)), () => {
        writeFileSync(join(repo, rel), 'v3')
        return ok('wrote hidden')
      })
      const label = `${flag} ${preset} ${rel}`
      assert.equal(r.executed, true, label)
      assert.equal(r.result.isError, false, label)
      assert.equal(r.code, undefined, label)
      assert.equal(readFileSync(join(repo, rel), 'utf8'), 'v3', label)
      const state = stateOf(repo)
      assert.equal(state.evidence[0]?.stale, true, `${label} 旧证据失效`)
      assert.ok(Number(state.lastWriteAt) > 0, label)
      assert.deepEqual(state.violations, [], `${label} write_scopes 仅 advisory，不记违规`)
    }
  }
})

test('隐藏改写：main 保护分支上 assume-unchanged 与 skip-worktree 文件改写被拦截为 protected-branch，改动不回滚', async () => {
  for (const [flag, setFlag] of HIDDEN_FLAGS) {
    const repo = makeRepo('main')
    commitTracked(repo, 'src/guarded.ts', 'v1')
    seedState(repo, { taskBoundary: boundaryOf('e-1') })
    git(repo, [...setFlag, 'src/guarded.ts'])
    writeFileSync(join(repo, 'src', 'guarded.ts'), 'v2')
    assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).includes('src/guarded.ts'), false, flag)
    const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
    const r = await g.run(callOf('write', { path: 'src/guarded.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
      writeFileSync(join(repo, 'src', 'guarded.ts'), 'v3')
      return ok('wrote hidden')
    })
    assert.equal(r.executed, true, flag)
    assert.equal(r.result.isError, true, flag)
    assert.equal(r.code, 'ORCH_WRITE_VIOLATION', flag)
    assert.match(r.text, /src\/guarded\.ts/, flag)
    assert.match(r.text, /protected-branch/, flag)
    assert.equal(readFileSync(join(repo, 'src', 'guarded.ts'), 'utf8'), 'v3', `${flag} 改动不回滚`)
    const state = stateOf(repo)
    assert.equal(state.evidence[0]?.stale, true, flag)
    assert.equal(state.violations.length, 1, flag)
    assert.equal(state.violations[0]?.reason, 'protected-branch', flag)
    assert.ok(state.violations[0]?.paths.includes('src/guarded.ts'), flag)
  }
})

test('隐藏改写：ignored 与 .dsh-orch 路径即使被 flag 隐藏改写也豁免，不失败、不使旧证据失效', async () => {
  for (const [flag, setFlag] of HIDDEN_FLAGS) {
    const repo = makeRepo()
    mkdirSync(join(repo, 'dist'), { recursive: true })
    writeFileSync(join(repo, 'dist', 'tracked.txt'), 'v1')
    git(repo, ['add', '-f', 'dist/tracked.txt'])
    gitCommit(repo, 'force add ignored')
    seedState(repo, { taskBoundary: boundaryOf('e-1') })
    git(repo, [...setFlag, 'dist/tracked.txt'])
    writeFileSync(join(repo, 'dist', 'tracked.txt'), 'v2')
    assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).includes('dist/tracked.txt'), false, flag)
    const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] }))
    const ignored = await g.run(callOf('pwsh', { command: 'build' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
      writeFileSync(join(repo, 'dist', 'tracked.txt'), 'v3')
      return ok('built')
    })
    assert.equal(ignored.result.isError, false, `${flag} ignored`)
    assert.equal(readFileSync(join(repo, 'dist', 'tracked.txt'), 'utf8'), 'v3', flag)
    let state = stateOf(repo)
    assert.equal(state.evidence[0]?.stale, false, `${flag} ignored 豁免不失效`)
    assert.equal(state.lastWriteAt, undefined, flag)
    assert.deepEqual(state.violations, [], flag)

    await withIsolatedGitEnv(async () => {
      const infra = makeRepo()
      writeFileSync(join(infra, '.gitignore'), 'dist/\nlib/\n', 'utf8')
      git(infra, ['add', '.gitignore'])
      gitCommit(infra, 'stop ignoring .dsh-orch')
      commitTracked(infra, '.dsh-orch/notes.txt', 'v1')
      seedState(infra, { taskBoundary: boundaryOf('e-1') })
      git(infra, [...setFlag, '.dsh-orch/notes.txt'])
      writeFileSync(join(infra, '.dsh-orch', 'notes.txt'), 'v2')
      assert.match(git(infra, ['status', '--porcelain=v1', '--untracked-files=all']), /\.dsh-orch\//, `${flag} 前提：该目录确实未被 ignore`)
      const infraGuard = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] }))
      const report = await infraGuard.run(callOf('write', { path: '.dsh-orch/notes.txt' }, agentOf(infra, 'orch-executor', 'e-1')), () => {
        writeFileSync(join(infra, '.dsh-orch', 'notes.txt'), 'v3')
        return ok('wrote report')
      })
      assert.equal(report.result.isError, false, `${flag} .dsh-orch`)
      assert.equal(readFileSync(join(infra, '.dsh-orch', 'notes.txt'), 'utf8'), 'v3', flag)
      state = stateOf(infra)
      assert.equal(state.evidence[0]?.stale, false, `${flag} .dsh-orch 豁免不失效`)
      assert.equal(state.lastWriteAt, undefined, flag)
      assert.deepEqual(state.violations, [], flag)
    })
  }
})

test('隐藏改写：flag 下同内容重写不算变化，真实改写才使旧证据失效', async () => {
  for (const [flag, setFlag] of HIDDEN_FLAGS) {
    const repo = makeRepo()
    commitTracked(repo, 'src/same.ts', 'same')
    seedState(repo, { taskBoundary: boundaryOf('e-1') })
    git(repo, [...setFlag, 'src/same.ts'])
    const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
    const same = await g.run(callOf('write', { path: 'src/same.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
      writeFileSync(join(repo, 'src', 'same.ts'), 'same')
      return ok('rewrote same bytes')
    })
    assert.equal(same.result.isError, false, flag)
    let state = stateOf(repo)
    assert.equal(state.evidence[0]?.stale, false, `${flag} 同 tag 同内容指纹不算变化`)
    assert.equal(state.lastWriteAt, undefined, flag)
    assert.deepEqual(state.violations, [], flag)
    const modified = await g.run(callOf('write', { path: 'src/same.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
      writeFileSync(join(repo, 'src', 'same.ts'), 'changed')
      return ok('rewrote')
    })
    assert.equal(modified.result.isError, false, flag)
    state = stateOf(repo)
    assert.equal(state.evidence[0]?.stale, true, `${flag} 真实改写使旧证据失效`)
    assert.deepEqual(state.violations, [], flag)
  }
})

test('隐藏改写：flag 切换本身可见——feature 仅使旧证据失效，main 记 protected-branch', async () => {
  for (const [flag, setFlag, clearFlag] of HIDDEN_FLAGS) {
    const feature = makeRepo('feat/x')
    seedState(feature, { taskBoundary: boundaryOf('e-1') })
    const featureGuard = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] }))
    const agent = agentOf(feature, 'orch-executor', 'e-1')
    const set = await featureGuard.run(callOf('pwsh', { command: 'git update-index' }, agent), () => {
      git(feature, [...setFlag, 'README.md'])
      return ok('flagged')
    })
    assert.equal(set.result.isError, false, `${flag} feature 设置 flag 不失败`)
    assert.equal(stateOf(feature).evidence[0]?.stale, true, `${flag} feature 设置 flag 使旧证据失效`)
    assert.deepEqual(stateOf(feature).violations, [], flag)
    seedState(feature, { taskBoundary: boundaryOf('e-1') })
    const clear = await featureGuard.run(callOf('pwsh', { command: 'git update-index' }, agent), () => {
      git(feature, [...clearFlag, 'README.md'])
      return ok('unflagged')
    })
    assert.equal(clear.result.isError, false, `${flag} feature 清除 flag 不失败`)
    assert.equal(stateOf(feature).evidence[0]?.stale, true, `${flag} feature 清除 flag 使旧证据失效`)
    assert.deepEqual(stateOf(feature).violations, [], flag)

    const main = makeRepo('main')
    seedState(main, { taskBoundary: boundaryOf('e-1') })
    const mainGuard = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] }))
    const mainAgent = agentOf(main, 'orch-executor', 'e-1')
    const flagged = await mainGuard.run(callOf('pwsh', { command: 'git update-index' }, mainAgent), () => {
      git(main, [...setFlag, 'README.md'])
      return ok('flagged')
    })
    assert.equal(flagged.result.isError, true, `${flag} main 设置 flag 被拦截`)
    assert.equal(flagged.code, 'ORCH_WRITE_VIOLATION', flag)
    assert.match(flagged.text, /README\.md/, flag)
    assert.match(flagged.text, /protected-branch/, flag)
    let state = stateOf(main)
    assert.equal(state.evidence[0]?.stale, true, flag)
    assert.equal(state.violations[0]?.reason, 'protected-branch', flag)
    assert.ok(state.violations[0]?.paths.includes('README.md'), flag)
    seedState(main, { taskBoundary: boundaryOf('e-1') })
    const cleared = await mainGuard.run(callOf('pwsh', { command: 'git update-index' }, mainAgent), () => {
      git(main, [...clearFlag, 'README.md'])
      return ok('unflagged')
    })
    assert.equal(cleared.result.isError, true, `${flag} main 清除 flag 被拦截`)
    assert.equal(cleared.code, 'ORCH_WRITE_VIOLATION', flag)
    assert.match(cleared.text, /protected-branch/, flag)
    state = stateOf(main)
    assert.equal(state.evidence[0]?.stale, true, flag)
    assert.equal(state.violations[0]?.reason, 'protected-branch', flag)
    assert.ok(state.violations[0]?.paths.includes('README.md'), flag)
  }
})

test('隐藏改写：flag 下已跟踪文件缺失以 missing 指纹抓到——feature 失效旧证据，main 记 protected-branch', async () => {
  for (const [flag, setFlag] of HIDDEN_FLAGS) {
    const feature = makeRepo('feat/x')
    commitTracked(feature, 'src/gone.ts', 'v1')
    seedState(feature, { taskBoundary: boundaryOf('e-1') })
    git(feature, [...setFlag, 'src/gone.ts'])
    const featureGuard = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
    const removed = await featureGuard.run(callOf('bash', { command: 'rm src/gone.ts' }, agentOf(feature, 'orch-executor', 'e-1')), () => {
      rmSync(join(feature, 'src', 'gone.ts'))
      return ok('removed')
    })
    assert.equal(removed.result.isError, false, `${flag} feature`)
    assert.equal(existsSync(join(feature, 'src', 'gone.ts')), false, flag)
    assert.equal(stateOf(feature).evidence[0]?.stale, true, `${flag} feature 缺失目标使旧证据失效`)
    assert.deepEqual(stateOf(feature).violations, [], flag)

    const main = makeRepo('main')
    commitTracked(main, 'src/gone.ts', 'v1')
    seedState(main, { taskBoundary: boundaryOf('e-1') })
    git(main, [...setFlag, 'src/gone.ts'])
    const mainGuard = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
    const mainRemoved = await mainGuard.run(callOf('bash', { command: 'rm src/gone.ts' }, agentOf(main, 'orch-executor', 'e-1')), () => {
      rmSync(join(main, 'src', 'gone.ts'))
      return ok('removed')
    })
    assert.equal(mainRemoved.result.isError, true, `${flag} main`)
    assert.equal(mainRemoved.code, 'ORCH_WRITE_VIOLATION', flag)
    assert.match(mainRemoved.text, /src\/gone\.ts/, flag)
    assert.match(mainRemoved.text, /protected-branch/, flag)
    assert.equal(existsSync(join(main, 'src', 'gone.ts')), false, `${flag} 删除不回滚`)
    const state = stateOf(main)
    assert.equal(state.evidence[0]?.stale, true, flag)
    assert.equal(state.violations[0]?.reason, 'protected-branch', flag)
    assert.ok(state.violations[0]?.paths.includes('src/gone.ts'), flag)
  }
})

test('成功前台验证记录新证据：executor 与 verifier 都按真实 exitCode 0 判定', async () => {
  const cases = [
    ['orch-executor', 'bash', 'pnpm test'],
    ['orch-verifier', 'pwsh', 'node --test test/x.test.ts'],
  ] as const
  for (const [preset, tool, command] of cases) {
    const repo = makeRepo()
    seedState(repo, { taskBoundary: boundaryOf('a-1') })
    const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('a-1')] }))
    const r = await g.run(callOf(tool, { command }, agentOf(repo, preset, 'a-1')), () =>
      ok('passed', { kind: 'foreground', exitCode: 0, timedOut: false }))
    assert.equal(r.result.isError, false, preset)
    const state = stateOf(repo)
    assert.equal(state.evidence.length, 2, preset)
    const added = state.evidence.at(-1)
    assert.equal(added?.command, command)
    assert.equal(added?.exitCode, 0)
    assert.equal(added?.stale, false)
    assert.deepEqual(state.violations, [])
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
    const repo = makeRepo()
    seedState(repo, { taskBoundary: boundaryOf('e-1') })
    const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] }))
    const r = await g.run(callOf('bash', item.args, agentOf(repo, 'orch-executor', 'e-1')), item.result)
    assert.equal(r.code, undefined, `${item.label} 不应被门禁或写后守卫拦截`)
    assert.equal(r.result.isError, item.label === 'tool error', item.label)
    if (item.label === 'tool error') assert.match(r.text, /spawn failed/, '原错误原样透传')
    const state = stateOf(repo)
    assert.equal(state.evidence.length, 1, `${item.label} 不追加证据`)
    assert.equal(state.evidence[0]?.stale, false, `${item.label} 无变化不失效`)
    assert.deepEqual(state.violations, [])
  }
})

test('验证命令产生真实改动时不发布证据，旧证据失效', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'pnpm test' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'generated.ts'), 'gen')
    return ok('passed', { kind: 'foreground', exitCode: 0 })
  })
  assert.equal(r.result.isError, false)
  const state = stateOf(repo)
  assert.equal(state.evidence.length, 1)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
})

test('保护分支 main：写域内路径改动也被 protected-branch 判失败', async () => {
  const repo = makeRepo('main')
  mkdirSync(join(repo, 'src'), { recursive: true })
  seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('write', { path: 'src/a.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'a.ts'), 'x')
    return ok('wrote')
  })
  assert.equal(r.result.isError, true)
  assert.equal(r.code, 'ORCH_WRITE_VIOLATION')
  assert.match(r.text, /protected-branch/)
  assert.equal(existsSync(join(repo, 'src', 'a.ts')), true)
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations[0]?.paths, ['src/a.ts'])
  assert.equal(state.violations[0]?.reason, 'protected-branch')
})

test('保护分支 main：commit --allow-empty 后工作树干净仍判 protected-branch', async () => {
  const repo = makeRepo('main')
  seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'git commit --allow-empty -m x' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    gitCommit(repo, 'x', ['--allow-empty'])
    return ok('committed')
  })
  assert.equal(r.result.isError, true)
  assert.equal(r.code, 'ORCH_WRITE_VIOLATION')
  assert.match(r.text, /HEAD/)
  assert.match(r.text, /protected-branch/)
  assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).trim(), '', '工作树最终干净')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations[0]?.paths, ['HEAD', 'refs/heads/main'], 'HEAD 与本地 main tip 都变了')
  assert.equal(state.violations[0]?.reason, 'protected-branch')
})

test('主分支保护不要求编排开启；protectDefaultBranch=false 时放行写域内改动', async () => {
  const inactiveRepo = makeRepo('main')
  mkdirSync(join(inactiveRepo, 'src'), { recursive: true })
  seedState(inactiveRepo, { active: false, taskBoundary: boundaryOf('e-inactive') })
  const team = fakeTeam({ tasks: [ownTask('e-inactive', 'src'), ownTask('e-off', 'src')] })
  const inactive = await makeGuard(undefined, true, team).run(callOf('write', { path: 'src/a.ts' }, agentOf(inactiveRepo, 'orch-executor', 'e-inactive')), () => {
    writeFileSync(join(inactiveRepo, 'src', 'a.ts'), 'x')
    return ok('wrote')
  })
  assert.equal(inactive.result.isError, true)
  assert.equal(inactive.code, 'ORCH_WRITE_VIOLATION')
  assert.match(inactive.text, /protected-branch/)

  const offRepo = makeRepo('main')
  mkdirSync(join(offRepo, 'src'), { recursive: true })
  seedState(offRepo, { taskBoundary: boundaryOf('e-off') })
  const allowed = await makeGuard(undefined, false, team).run(callOf('write', { path: 'src/a.ts' }, agentOf(offRepo, 'orch-executor', 'e-off')), () => {
    writeFileSync(join(offRepo, 'src', 'a.ts'), 'x')
    return ok('wrote')
  })
  assert.equal(allowed.result.isError, false)
  assert.deepEqual(stateOf(offRepo).violations, [])
})

test('feature 分支：写域内提交成功但旧证据失效', async () => {
  const repo = makeRepo('feat/x')
  mkdirSync(join(repo, 'src'), { recursive: true })
  seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'git commit -m wip' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'a.ts'), 'x')
    git(repo, ['add', 'src/a.ts'])
    gitCommit(repo, 'wip')
    return ok('committed')
  })
  assert.equal(r.result.isError, false)
  assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).trim(), '')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
})

test('持有活动任务时 feature 分支空提交成功但旧证据失效，不再产生 readonly-repo-state', async () => {
  const repo = makeRepo('feat/x')
  seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] }))
  const r = await g.run(callOf('bash', { command: 'git commit --allow-empty -m x' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    gitCommit(repo, 'x', ['--allow-empty'])
    return ok('committed')
  })
  assert.equal(r.result.isError, false)
  assert.equal(r.code, undefined)
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
})

test('linked worktree：任意路径写入按实际检出根落状态与证据，主仓状态不被读写', async () => {
  const main = makeRepo('main')
  const worktree = join(main, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true })
  git(main, ['worktree', 'add', '-q', '-b', 'feat/wt', worktree])
  mkdirSync(join(worktree, 'src'), { recursive: true })
  seedState(main)
  seedState(worktree, { taskBoundary: boundaryOf('e-1') })
  const mainBefore = readFileSync(stateFileForRoot(main), 'utf8')
  const workingDirs = new Map<object, string>()
  const g = makeGuard(workingDirs, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const agent = agentOf(main, 'orch-executor', 'e-1')
  workingDirs.set(agent.session, worktree)
  const allowed = await g.run(callOf('write', { path: 'src/a.ts' }, agent), () => {
    writeFileSync(join(worktree, 'src', 'a.ts'), 'wt')
    return ok('wrote in worktree')
  })
  assert.equal(allowed.result.isError, false)
  assert.equal(readFileSync(join(worktree, 'src', 'a.ts'), 'utf8'), 'wt')
  assert.equal(stateOf(worktree).evidence[0]?.stale, true)
  assert.equal(readFileSync(stateFileForRoot(main), 'utf8'), mainBefore, 'worktree 写入不触碰主仓状态')
  const second = await g.run(callOf('write', { path: 'docs/any.md' }, agent), () => {
    mkdirSync(join(worktree, 'docs'), { recursive: true })
    writeFileSync(join(worktree, 'docs', 'any.md'), 'any')
    return ok('wrote arbitrary path')
  })
  assert.equal(second.result.isError, false)
  assert.equal(second.code, undefined)
  assert.equal(readFileSync(join(worktree, 'docs', 'any.md'), 'utf8'), 'any')
  const state = stateOf(worktree)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
  assert.equal(readFileSync(stateFileForRoot(main), 'utf8'), mainBefore)
})

test('两个 linked worktree 并行：任务、evidence 与 state 各自独立互不覆盖', async () => {
  const main = makeRepo('main')
  const wtA = join(main, '.agents', 'worktrees', 'wt-a')
  const wtB = join(main, '.agents', 'worktrees', 'wt-b')
  mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true })
  git(main, ['worktree', 'add', '-q', '-b', 'feat/a', wtA])
  git(main, ['worktree', 'add', '-q', '-b', 'feat/b', wtB])
  mkdirSync(join(wtA, 'src'), { recursive: true })
  mkdirSync(join(wtB, 'src'), { recursive: true })
  seedState(main)
  seedState(wtA, { taskBoundary: boundaryOf('e-a') })
  seedState(wtB, { taskBoundary: boundaryOf('e-b') })
  const mainBefore = readFileSync(stateFileForRoot(main), 'utf8')
  const workingDirs = new Map<object, string>()
  const g = makeGuard(workingDirs, true, fakeTeam({ tasks: [ownTask('e-a', 'src/a'), ownTask('e-b', 'src/b')] }))
  const agentA = agentOf(main, 'orch-executor', 'e-a')
  const agentB = agentOf(main, 'orch-executor', 'e-b')
  workingDirs.set(agentA.session, wtA)
  workingDirs.set(agentB.session, wtB)
  const [writeA, writeB] = await Promise.all([
    g.run(callOf('write', { path: 'src/a/file.ts' }, agentA), async () => {
      mkdirSync(join(wtA, 'src', 'a'), { recursive: true })
      writeFileSync(join(wtA, 'src', 'a', 'file.ts'), 'a')
      return ok('wrote a')
    }),
    g.run(callOf('write', { path: 'src/b/file.ts' }, agentB), async () => {
      mkdirSync(join(wtB, 'src', 'b'), { recursive: true })
      writeFileSync(join(wtB, 'src', 'b', 'file.ts'), 'b')
      return ok('wrote b')
    }),
  ])
  assert.equal(writeA.result.isError, false)
  assert.equal(writeB.result.isError, false)
  assert.equal(stateOf(wtA).evidence[0]?.stale, true)
  assert.equal(stateOf(wtB).evidence[0]?.stale, true)
  assert.deepEqual(stateOf(wtA).violations, [])
  assert.deepEqual(stateOf(wtB).violations, [])
  const stateBBeforeA = readFileSync(stateFileForRoot(wtB), 'utf8')
  const extraA = await g.run(callOf('write', { path: 'src/b/out.ts' }, agentA), () => {
    mkdirSync(join(wtA, 'src', 'b'), { recursive: true })
    writeFileSync(join(wtA, 'src', 'b', 'out.ts'), 'out')
    return ok('wrote arbitrary path A')
  })
  assert.equal(extraA.result.isError, false)
  assert.deepEqual(stateOf(wtA).violations, [])
  assert.equal(readFileSync(stateFileForRoot(wtB), 'utf8'), stateBBeforeA, 'A 的任意路径写入不改变 B 的 state')
  const stateABeforeB = readFileSync(stateFileForRoot(wtA), 'utf8')
  const verifyB = await g.run(callOf('bash', { command: 'pnpm test' }, agentB), () =>
    ok('pass', { kind: 'foreground', exitCode: 0 }))
  assert.equal(verifyB.result.isError, false)
  assert.equal(stateOf(wtB).evidence.at(-1)?.stale, false)
  assert.equal(stateOf(wtA).evidence.every(item => item.stale), true)
  assert.equal(readFileSync(stateFileForRoot(wtA), 'utf8'), stateABeforeB, 'B 的验证不改变 A 的 evidence/state')
  assert.equal(readFileSync(stateFileForRoot(main), 'utf8'), mainBefore, '两个 worktree 都不写主仓状态')
})

test('后检不可用 fail-closed：before 快照失败时不执行工具体并作废旧证据', async () => {
  const dir = join(tempDir('orch-not-git-'), 'plain')
  mkdirSync(dir, { recursive: true })
  writeStateAt(stateFileForRoot(dir), { ...defaultState(1), active: true, phase: 'execute', evidence: OLD_EVIDENCE, taskBoundary: boundaryOf('e-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] }))
  const target = join(dir, 'should-not-exist.txt')
  const r = await g.run(callOf('write', { path: 'should-not-exist.txt' }, agentOf(dir, 'orch-executor', 'e-1')), () => {
    writeFileSync(target, 'x')
    return ok('wrote')
  })
  assert.equal(r.executed, false)
  assert.equal(r.result.isError, true)
  assert.equal(r.code, 'ORCH_POSTCHECK_UNAVAILABLE')
  assert.match(r.text, /before 快照失败/)
  assert.equal(existsSync(target), false)
  assert.equal(stateOf(dir).evidence[0]?.stale, true)
})

test('后检不可用 fail-closed：after 快照失败把已执行调用改成 ORCH_POSTCHECK_UNAVAILABLE，改动不回滚', async () => {
  const repo = makeRepo()
  seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1')] }))
  const target = join(repo, 'untracked.txt')
  const r = await g.run(callOf('write', { path: 'untracked.txt' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(target, 'x')
    renameSync(join(repo, '.git'), join(repo, '.git-offline'))
    return ok('wrote before git vanished')
  })
  assert.equal(r.executed, true)
  assert.equal(r.result.isError, true)
  assert.equal(r.code, 'ORCH_POSTCHECK_UNAVAILABLE')
  assert.match(r.text, /after 快照失败/)
  assert.match(r.text, /wrote before git vanished/)
  assert.equal(readFileSync(target, 'utf8'), 'x')
  assert.equal(stateOf(repo).evidence[0]?.stale, true)
})

test('同一检出根串行执行受管调用，不同检出根并行', async () => {
  const repoA = makeRepo()
  const repoB = makeRepo()
  seedState(repoA, { taskBoundary: boundaryOf('a-1') })
  seedState(repoB, { taskBoundary: boundaryOf('b-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('a-1'), ownTask('b-1')] }))
  let releaseFirst: () => void = () => {}
  let markEntered: () => void = () => {}
  const firstGate = new Promise<void>(resolveGate => { releaseFirst = resolveGate })
  const firstEntered = new Promise<void>(resolveGate => { markEntered = resolveGate })
  const order: string[] = []
  const first = g.run(callOf('write', { path: 'a' }, agentOf(repoA, 'orch-executor', 'a-1')), async () => {
    order.push('A1-enter')
    markEntered()
    await firstGate
    order.push('A1-leave')
    return ok('A1')
  })
  await firstEntered
  const sameRoot = g.run(callOf('write', { path: 'a' }, agentOf(repoA, 'orch-explorer', 'a-2')), () => {
    order.push('A2')
    return ok('A2')
  })
  const otherRoot = g.run(callOf('unknown_tool', { path: 'b' }, agentOf(repoB, 'orch-executor', 'b-1')), () => {
    order.push('B1')
    return ok('B1')
  })
  await otherRoot
  assert.deepEqual(order, ['A1-enter', 'B1'], '不同根并行，同根第二次调用在等锁')
  releaseFirst()
  await Promise.all([first, sameRoot])
  assert.deepEqual(order, ['A1-enter', 'B1', 'A1-leave', 'A2'])
})

test('只读白名单豁免：read/glob/grep 在受管角色下直接执行，不取快照也不新建状态（空写域、非 git 目录也成功）', async () => {
  const plain = join(tempDir('orch-readonly-plain-'), 'plain')
  mkdirSync(plain, { recursive: true })
  for (const preset of ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier']) {
    const g = makeGuard()
    for (const tool of ['read', 'glob', 'grep']) {
      const r = await g.run(callOf(tool, { path: 'anything' }, agentOf(plain, preset, 'm-1')), () => ok(`${tool} ok`))
      assert.equal(r.executed, true, `${preset} ${tool}`)
      assert.equal(r.result.isError, false, `${preset} ${tool}`)
      assert.equal(r.text, `${tool} ok`)
      assert.equal(existsSync(stateFileForRoot(plain)), false, `${preset} ${tool} 不写状态`)
    }
    assert.deepEqual(g.warnings, [])
  }
})

test('只读白名单不取锁：慢写调用占锁时 read/glob/grep 仍立即完成', async () => {
  const repo = makeRepo()
  seedState(repo, { taskBoundary: boundaryOf('e-1') })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  let releaseWrite: () => void = () => {}
  let enteredWrite: () => void = () => {}
  const gate = new Promise<void>(resolveGate => { releaseWrite = resolveGate })
  const entered = new Promise<void>(resolveGate => { enteredWrite = resolveGate })
  const slowWrite = g.run(callOf('write', { path: 'src/a.ts' }, agentOf(repo, 'orch-executor', 'e-1')), async () => {
    enteredWrite()
    await gate
    return ok('slow write')
  })
  await entered
  const order: string[] = []
  const fastRead = g.run(callOf('read', { path: 'README.md' }, agentOf(repo, 'orch-explorer', 'x-1')), () => {
    order.push('read-ran')
    return ok('read done')
  })
  const fastGlob = g.run(callOf('glob', { pattern: '**/*' }, agentOf(repo, 'orch-planner', 'p-1')), () => {
    order.push('glob-ran')
    return ok('glob done')
  })
  const fastGrep = g.run(callOf('grep', { pattern: 'repo' }, agentOf(repo, 'orch-verifier', 'v-1')), () => {
    order.push('grep-ran')
    return ok('grep done')
  })
  order.push('calls-issued')
  const fast = await Promise.all([fastRead, fastGlob, fastGrep])
  assert.deepEqual(fast.map(item => item.result.isError), [false, false, false])
  assert.deepEqual(order.filter(item => item !== 'calls-issued'), ['read-ran', 'glob-ran', 'grep-ran'])
  releaseWrite()
  const slow = await slowWrite
  assert.equal(slow.result.isError, false)
})

test('未知工具在非 git 目录由写后守卫快照 fail-closed：工具体不执行，旧证据失效', async () => {
  const plain = join(tempDir('orch-unknown-plain-'), 'plain')
  mkdirSync(plain, { recursive: true })
  const target = join(plain, 'should-not-exist.txt')
  const g = makeGuard()
  const unknown = await g.run(callOf('future_unknown_tool', {}, agentOf(plain, 'orch-explorer', 'x-1')), () => {
    writeFileSync(target, 'x')
    return ok('ran')
  })
  assert.equal(unknown.executed, false, '未知工具在非 git 目录仍走 fail-closed 写后守卫')
  assert.equal(unknown.code, 'ORCH_POSTCHECK_UNAVAILABLE')
  assert.equal(existsSync(target), false)
})

test('快照行为：干净仓给出当前分支与 HEAD，缺 main/master 时为 null；main 仓给出 mainTip', () => {
  const repo = makeRepo('feat/x')
  const snap = takeSnapshot(repo)
  assert.equal(snap.headRef, 'refs/heads/feat/x')
  assert.equal(snap.headOid, git(repo, ['rev-parse', 'HEAD']).trim())
  assert.equal(snap.mainTip, null)
  assert.equal(snap.masterTip, null)

  const mainRepo = makeRepo('main')
  const mainSnap = takeSnapshot(mainRepo)
  assert.equal(mainSnap.headRef, 'refs/heads/main')
  assert.equal(mainSnap.mainTip, git(mainRepo, ['rev-parse', 'refs/heads/main']).trim())
  assert.equal(mainSnap.masterTip, null)
})

test('快照行为：.dsh-orch 基础设施脏条目不计入受管路径，普通未跟踪文件进入快照', async () => {
  await withIsolatedGitEnv(() => {
    const infraRepo = makeRepo()
    writeFileSync(join(infraRepo, '.gitignore'), 'dist/\nlib/\n', 'utf8')
    git(infraRepo, ['add', '.gitignore'])
    gitCommit(infraRepo, 'stop ignoring .dsh-orch')
    mkdirSync(join(infraRepo, '.dsh-orch', 'reports'), { recursive: true })
    writeFileSync(join(infraRepo, '.dsh-orch', 'reports', 'r.md'), 'report')
    assert.match(git(infraRepo, ['status', '--porcelain=v1', '--untracked-files=all']), /\.dsh-orch\/reports\/r\.md/, '前提：status 确实列出了基础设施条目')
    const infraSnap = takeSnapshot(infraRepo)
    assert.equal(infraSnap.paths.size, 0)

    const dirtyRepo = makeRepo()
    mkdirSync(join(dirtyRepo, 'src'), { recursive: true })
    writeFileSync(join(dirtyRepo, 'src', 'new.ts'), 'new')
    const dirtySnap = takeSnapshot(dirtyRepo)
    assert.deepEqual([...dirtySnap.paths.keys()], ['src/new.ts'])
  })
})

test('快照行为：仅 assume-unchanged/skip-worktree 隐藏的已跟踪路径进入 paths，值随 tag 与内容指纹变化，普通 H 干净文件不进入', () => {
  const repo = makeRepo('feat/x')
  commitTracked(repo, 'src/plain.ts', 'plain')
  assert.equal(takeSnapshot(repo).paths.size, 0, '普通 H 干净文件不进入 paths')

  git(repo, ['update-index', '--assume-unchanged', 'README.md'])
  writeFileSync(join(repo, 'README.md'), '# hidden v2\n')
  const assumed = takeSnapshot(repo)
  assert.deepEqual([...assumed.paths.keys()], ['README.md'], 'assume-unchanged 路径直接进入 paths')
  assert.equal(assumed.paths.has('src/plain.ts'), false, '普通 H 文件不因其它路径带 flag 被纳入')

  writeFileSync(join(repo, 'README.md'), '# hidden v2\n')
  assert.equal(takeSnapshot(repo).paths.get('README.md'), assumed.paths.get('README.md'), '同内容重写值不变')
  writeFileSync(join(repo, 'README.md'), '# hidden v3\n')
  assert.notEqual(takeSnapshot(repo).paths.get('README.md'), assumed.paths.get('README.md'), '内容变化指纹变化')

  git(repo, ['update-index', '--skip-worktree', 'src/plain.ts'])
  writeFileSync(join(repo, 'src', 'plain.ts'), 'plain-v2')
  const skipped = takeSnapshot(repo)
  assert.deepEqual([...skipped.paths.keys()].sort(), ['README.md', 'src/plain.ts'], 'skip-worktree 路径也进入 paths')
  const skippedValue = skipped.paths.get('src/plain.ts')
  rmSync(join(repo, 'src', 'plain.ts'))
  const missing = takeSnapshot(repo)
  assert.notEqual(missing.paths.get('src/plain.ts'), skippedValue, '缺失目标以 missing 指纹计入')
  assert.equal(missing.paths.has('README.md'), true, 'assume-unchanged 路径仍在')

  writeFileSync(join(repo, 'README.md'), '# repo\n')
  git(repo, ['update-index', '--no-assume-unchanged', 'README.md'])
  git(repo, ['update-index', '--skip-worktree', 'README.md'])
  writeFileSync(join(repo, 'README.md'), '# hidden v2\n')
  assert.notEqual(takeSnapshot(repo).paths.get('README.md'), assumed.paths.get('README.md'), '同内容不同 flag 的值随 tag 变化')
})

test('快照优化保持 ref 语义：初始仓无 HEAD 全为 null；detached HEAD 有 oid 但 headRef 为 null；缺 main/master 为 null', () => {
  const unborn = join(tempDir('orch-unborn-'), 'empty')
  mkdirSync(unborn, { recursive: true })
  git(unborn, ['init', '-q', '-b', 'main'])
  const unbornSnap = takeSnapshot(unborn)
  assert.equal(unbornSnap.headRef, 'refs/heads/main')
  assert.equal(unbornSnap.headOid, null)
  assert.equal(unbornSnap.mainTip, null)
  assert.equal(unbornSnap.masterTip, null)
  assert.equal(unbornSnap.paths.size, 0)

  const detachedRepo = makeRepo('main')
  const mainOid = git(detachedRepo, ['rev-parse', 'HEAD']).trim()
  git(detachedRepo, ['checkout', '-q', '--detach'])
  const detached = takeSnapshot(detachedRepo)
  assert.equal(detached.headRef, null)
  assert.equal(detached.headOid, mainOid)
  assert.equal(detached.mainTip, mainOid)
  assert.equal(detached.masterTip, null)

  const trunkRepo = makeRepo('trunk')
  const trunk = takeSnapshot(trunkRepo)
  assert.equal(trunk.headRef, 'refs/heads/trunk')
  assert.equal(trunk.mainTip, null)
  assert.equal(trunk.masterTip, null)
})

test('写任务门禁按当前有效 executor：旧 standard 头不能绕过无任务拒绝；切离 executor 后同一调用无需任务即可执行', async () => {
  const repo = makeRepo()
  seedState(repo)
  const presets = new Map<string, unknown>([['e-1', 'orch-executor']])
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [] }), presets)
  const r = await g.run(callOf('write', { path: 'docs/bad.md' }, agentOf(repo, 'standard', 'e-1')), () => {
    mkdirSync(join(repo, 'docs'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'bad.md'), 'bad')
    return ok('wrote bad')
  })
  assert.equal(r.executed, false)
  assert.equal(r.code, 'ORCH_TASK_REQUIRED')
  assert.equal(existsSync(join(repo, 'docs', 'bad.md')), false)
  assert.equal(stateOf(repo).evidence[0]?.stale, false, '被门禁拒绝不改证据')
  presets.set('e-1', 'standard')
  const allowed = await g.run(callOf('write', { path: 'docs/bad.md' }, agentOf(repo, 'standard', 'e-1')), () => {
    mkdirSync(join(repo, 'docs'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'bad.md'), 'bad')
    return ok('wrote bad')
  })
  assert.equal(allowed.executed, true)
  assert.equal(allowed.result.isError, false)
  assert.equal(readFileSync(join(repo, 'docs', 'bad.md'), 'utf8'), 'bad')
})

test('证据资格按当前有效 preset：旧 standard 头切到 executor 记新鲜证据，旧 executor 头切到 coordinator 不记', async () => {
  const repo = makeRepo()
  seedState(repo, { taskBoundary: boundaryOf('record-e') })
  const presets = new Map<string, unknown>([['record-e', 'orch-executor']])
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('record-e')] }), presets)
  await g.run(callOf('bash', { command: 'pnpm test' }, agentOf(repo, 'standard', 'record-e')), () =>
    ok('passed', { kind: 'foreground', exitCode: 0, timedOut: false }))
  let state = stateOf(repo)
  assert.equal(state.evidence.length, 2)
  assert.equal(state.evidence.at(-1)?.command, 'pnpm test')
  assert.equal(state.evidence.at(-1)?.stale, false)

  const skipRepo = makeRepo()
  seedState(skipRepo)
  const skipGuard = makeGuard(undefined, true, null, new Map<string, unknown>([['skip-c', 'orch-coordinator']]))
  await skipGuard.run(callOf('bash', { command: 'pnpm test' }, agentOf(skipRepo, 'orch-executor', 'skip-c')), () =>
    ok('passed', { kind: 'foreground', exitCode: 0, timedOut: false }))
  state = stateOf(skipRepo)
  assert.deepEqual(state.evidence, OLD_EVIDENCE)
})
