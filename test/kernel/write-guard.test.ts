// 执行后写域守卫的行为测试：真实临时 Git 仓 + 最少 fake hook ctx，只走 createWriteGuard 的公开 Hook 入口。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PostToolDecision, ToolDispatchExecution, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createWriteGuard, evidenceGate, takeSnapshot } from '../../src/guards.ts'
import {
  defaultState, readStateAt, stateFileForRoot, violationsFileForRoot, writeStateAt,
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

const makeGuard = (
  workingDirs?: Map<object, string>, protectDefaultBranch = true,
  team: ReturnType<typeof fakeTeam> | null = null,
) => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const warnings: string[] = []
  const ctx = {
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); return () => {} },
    get: (name: string) => name === 'workingDirectory'
      ? { get: (session: object) => workingDirs?.get(session) }
      : team?.services.get(name),
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  createWriteGuard(asContext(ctx), { protectDefaultBranch: () => protectDefaultBranch })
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
      executed, result, decision, text: textOf(result),
      code: result.isError ? result.error.info?.code : undefined,
    }
  }
  return { run, warnings, team }
}

const ownTask = (id: string, ...paths: string[]): FakeTeamTask => teamTask(id, paths)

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

const READONLY_CASES: ReadonlyArray<{ label: string; tasks: FakeTeamTask[]; active?: boolean; enabled?: boolean }> = [
  { label: '无任务', tasks: [] },
  { label: '任务仍 pending', tasks: [teamTask('a-1', ['src'], 'pending')] },
  { label: '任务已 completed', tasks: [teamTask('a-1', ['src'], 'completed')] },
  { label: '任务归属他人', tasks: [teamTask('other', ['src'])] },
  { label: '显式空写域', tasks: [teamTask('a-1', [])] },
  { label: '编排未 active', tasks: [teamTask('a-1', ['src'])], active: false },
  { label: 'Team disabled', tasks: [teamTask('a-1', ['src'])], enabled: false },
]

test('受管角色：无本人 in_progress 任务、空写域、未 active 或 Team disabled 时只读，失败不回滚且旧证据失效', async () => {
  for (const item of READONLY_CASES) {
    const repo = makeRepo()
    seedState(repo, item.active === undefined ? {} : { active: item.active })
    const g = makeGuard(undefined, true, fakeTeam({ enabled: item.enabled ?? true, tasks: item.tasks }))
    const rel = 'src/readonly.ts'
    mkdirSync(join(repo, 'src'), { recursive: true })
    const r = await g.run(callOf('write', { path: rel }, agentOf(repo, 'orch-executor', 'a-1')), () => {
      writeFileSync(join(repo, rel), 'written', 'utf8')
      return ok('wrote one file')
    })
    const label = item.label
    assert.equal(r.executed, true, label)
    assert.equal(r.code, 'ORCH_WRITE_VIOLATION', label)
    assert.match(r.text, /工具已执行，改动未回滚/)
    assert.match(r.text, /wrote one file/, '保留原结果输出')
    assert.ok(r.text.includes(rel), '反馈列出违规路径')
    assert.equal(readFileSync(join(repo, rel), 'utf8'), 'written', `${label} 不回滚`)
    const state = stateOf(repo)
    assert.equal(state.evidence[0]?.stale, true, label)
    assert.ok(Number(state.lastWriteAt) > 0)
    const violation = state.violations[0]
    assert.equal(state.violations.length, 1, label)
    assert.deepEqual(violation?.paths, [rel])
    assert.equal(violation?.reason, 'outside-scope')
    assert.match(String(violation?.agent), /a-1/)
    const logged = JSON.parse(readFileSync(violationsFileForRoot(repo), 'utf8').trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>
    assert.deepEqual(Object.keys(logged).sort(), ['agent', 'paths', 'reason', 'time'], '只存最小违规记录，不存命令')
  }
})

test('官方 Team 服务缺失、isEnabled 抛错或 listTasks 抛错一律只读，不阻断调用也不缓存授权', async () => {
  const modes = ['missing', 'enabled-throws', 'list-throws', 'not-array'] as const
  for (const mode of modes) {
    const repo = makeRepo()
    mkdirSync(join(repo, 'src'), { recursive: true })
    seedState(repo)
    const team = fakeTeam({ tasks: [ownTask('e-1', 'src')] })
    team.control.throwEnabled = mode === 'enabled-throws'
    team.control.throwList = mode === 'list-throws'
    if (mode === 'not-array') team.agentTeams.listTasks = (() => ({ tasks: [] })) as unknown as typeof team.agentTeams.listTasks
    const g = makeGuard(undefined, true, mode === 'missing' ? null : team)
    const rel = `src/${mode}.ts`
    const r = await g.run(callOf('write', { path: rel }, agentOf(repo, 'orch-executor', 'e-1')), () => {
      writeFileSync(join(repo, rel), mode, 'utf8')
      return ok('wrote')
    })
    assert.equal(r.code, 'ORCH_WRITE_VIOLATION', mode)
    assert.equal(readFileSync(join(repo, rel), 'utf8'), mode, `${mode} 不回滚`)
    assert.deepEqual(stateOf(repo).violations[0]?.paths, [rel], mode)
    assert.deepEqual(stateOf(repo).violations[0]?.reason, 'outside-scope', mode)
  }
})

test('授权每次调用即时来自官方任务：任务完成或 owner 变更立即失效，新 in_progress 任务立即可用且不改写官方视图', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'docs'), { recursive: true })
  seedState(repo)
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
  assert.equal(completed.code, 'ORCH_WRITE_VIOLATION')
  assert.equal(readFileSync(join(repo, 'src', 'b.ts'), 'utf8'), 'b')
  team.control.tasks = [teamTask('e-1', ['docs'], 'in_progress', 'task-next')]
  const moved = await g.run(callOf('write', { path: 'docs/c.md' }, agent), () => {
    writeFileSync(join(repo, 'docs', 'c.md'), 'c')
    return ok('c')
  })
  assert.equal(moved.result.isError, false)
  assert.equal(readFileSync(join(repo, 'docs', 'c.md'), 'utf8'), 'c')
  team.control.tasks = [teamTask('e-2', ['docs'], 'in_progress', 'task-next')]
  const reassigned = await g.run(callOf('write', { path: 'docs/d.md' }, agent), () => {
    writeFileSync(join(repo, 'docs', 'd.md'), 'd')
    return ok('d')
  })
  assert.equal(reassigned.code, 'ORCH_WRITE_VIOLATION')
  assert.equal(readFileSync(join(repo, 'docs', 'd.md'), 'utf8'), 'd')
  team.control.tasks = [teamTask('e-2', ['docs'], 'in_progress', 'task-next')]
  assert.deepEqual(team.control.tasks, [teamTask('e-2', ['docs'], 'in_progress', 'task-next')])
  assert.equal(team.control.calls.enabled > 0 && team.control.calls.list >= 4, true)
  assert.deepEqual(g.warnings, [])
})

test('官方任务写的畸形、绝对、..、反斜杠或非字符串前缀一律不授权；合法相对前缀仍精确匹配路径组件', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'docs'), { recursive: true })
  seedState(repo)
  const invalid: unknown[] = [
    '/abs/src', 'C:/src', 'c:\\src', '\\\\server\\share', '../src', 'src/../src', './src', 'src/', 'src//a', 'src/./a',
    'src\\a', '', '/', 42, null, { path: 'src' },
  ]
  const team = fakeTeam({ tasks: [{ ...teamTask('e-1', ['src']), writeScopes: invalid }] })
  const g = makeGuard(undefined, true, team)
  const agent = agentOf(repo, 'orch-executor', 'e-1')
  for (const [index] of invalid.entries()) {
    const rel = `src/invalid-${index}.ts`
    const r = await g.run(callOf('write', { path: rel }, agent), () => {
      writeFileSync(join(repo, rel), String(index))
      return ok('wrote')
    })
    assert.equal(r.code, 'ORCH_WRITE_VIOLATION', `invalid[${index}]`)
  }
  team.control.tasks = [teamTask('e-1', ['src/ok'])]
  const prefix = await g.run(callOf('write', { path: 'src/ok.ts' }, agent), () => {
    writeFileSync(join(repo, 'src', 'ok.ts'), 'no')
    return ok('wrote')
  })
  assert.equal(prefix.code, 'ORCH_WRITE_VIOLATION', 'src/ok 不得匹配同前缀兄弟路径 src/ok.ts')
  team.control.tasks = [teamTask('e-1', ['src/ok'])]
  const inside = await g.run(callOf('write', { path: 'src/ok/file.ts' }, agent), () => {
    mkdirSync(join(repo, 'src', 'ok'), { recursive: true })
    writeFileSync(join(repo, 'src', 'ok', 'file.ts'), 'yes')
    return ok('wrote')
  })
  assert.equal(inside.result.isError, false)
})

test('状态文件残留旧 writeScopes 被忽略且不再序列化；没有官方任务时仍只读', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, '.dsh-orch'), { recursive: true })
  writeFileSync(stateFileForRoot(repo), JSON.stringify({
    ...defaultState(1), active: true, phase: 'execute',
    writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }],
  }), 'utf8')
  assert.equal('writeScopes' in stateOf(repo), false)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [] }))
  const r = await g.run(callOf('write', { path: 'src/legacy.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'legacy.ts'), 'x')
    return ok('wrote')
  })
  assert.equal(r.code, 'ORCH_WRITE_VIOLATION')
  assert.equal(readFileSync(stateFileForRoot(repo), 'utf8').includes('writeScopes'), false)
})

test('多个本人 in_progress 任务的写域取并集；他人任务、pending 与 completed 不并入', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'docs'), { recursive: true })
  seedState(repo)
  const team = fakeTeam({ tasks: [
    teamTask('e-1', ['src'], 'in_progress', 'task-1'), teamTask('e-1', ['docs'], 'in_progress', 'task-2'),
    teamTask('e-1', ['tests'], 'pending', 'task-3'), teamTask('e-1', ['metrics'], 'completed', 'task-4'),
    teamTask('e-2', ['scripts'], 'in_progress', 'task-5'), teamTask('e-1', ['src'], 'in_progress', 'task-dup'),
  ] })
  const g = makeGuard(undefined, true, team)
  const agent = agentOf(repo, 'orch-executor', 'e-1')
  for (const [dir, file] of [['src', 'a.ts'], ['docs', 'b.md']] as const) {
    const r = await g.run(callOf('write', { path: `${dir}/${file}` }, agent), () => {
      writeFileSync(join(repo, dir, file), dir)
      return ok('wrote')
    })
    assert.equal(r.result.isError, false, dir)
  }
  mkdirSync(join(repo, 'tests'), { recursive: true })
  const denied = await g.run(callOf('write', { path: 'tests/x.ts' }, agent), () => {
    writeFileSync(join(repo, 'tests', 'x.ts'), 'x')
    return ok('wrote')
  })
  assert.equal(denied.code, 'ORCH_WRITE_VIOLATION')
  assert.match(denied.text, /有效写域：src、docs/)
})

test('违规后成功的只读验证发布新证据，恢复结单资格，违规历史保留', async () => {
  const repo = makeRepo()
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

test('官方相对前缀写域：跟踪文件被删除按净变化判定为越界', async () => {
  const repo = makeRepo()
  const pkg = join(repo, 'pkg')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'tracked.ts'), 'v1')
  git(repo, ['add', 'pkg/tracked.ts'])
  gitCommit(repo, 'add pkg')
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'pkg')] }))
  const allowed = await g.run(callOf('write', { path: 'pkg/new.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(pkg, 'new.ts'), 'new')
    return ok('wrote')
  })
  assert.equal(allowed.result.isError, false)
  assert.equal(readFileSync(join(pkg, 'new.ts'), 'utf8'), 'new')
  const removed = await g.run(callOf('bash', { command: 'rm README.md' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    rmSync(join(repo, 'README.md'))
    return ok('removed')
  })
  assert.equal(removed.result.isError, true)
  assert.equal(removed.code, 'ORCH_WRITE_VIOLATION')
  assert.ok(removed.text.includes('README.md'))
  assert.match(removed.text, /outside-scope/)
  assert.equal(existsSync(join(repo, 'README.md')), false)
  assert.deepEqual(stateOf(repo).violations.at(-1)?.paths, ['README.md'])
})

test('执行者写域外改动：调用失败但文件与改动保留', async () => {
  const repo = makeRepo()
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('write', { path: 'docs/bad.md' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    mkdirSync(join(repo, 'docs'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'bad.md'), 'bad')
    return ok('wrote bad')
  })
  assert.equal(r.result.isError, true)
  assert.equal(r.code, 'ORCH_WRITE_VIOLATION')
  assert.ok(r.text.includes('docs/bad.md'))
  assert.match(r.text, /有效写域：src/)
  assert.equal(readFileSync(join(repo, 'docs', 'bad.md'), 'utf8'), 'bad')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations[0]?.paths, ['docs/bad.md'])
})

test('ignored 产物豁免：未跟踪 dist 与已跟踪但匹配 .gitignore 的文件改动都不失败、不使旧证据失效', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'dist'), { recursive: true })
  writeFileSync(join(repo, 'dist', 'tracked.txt'), 'tracked-v1')
  git(repo, ['add', '-f', 'dist/tracked.txt'])
  gitCommit(repo, 'track ignored file')
  seedState(repo)
  const g = makeGuard()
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

test('内容指纹：已脏文件同调用内再次改写被抓；同内容重写不算变化', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v1')
  git(repo, ['add', 'src/dirty.ts'])
  gitCommit(repo, 'add dirty')
  writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v2')
  seedState(repo)
  const g = makeGuard()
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
  assert.equal(modified.result.isError, true)
  assert.equal(modified.code, 'ORCH_WRITE_VIOLATION')
  assert.ok(modified.text.includes('src/dirty.ts'))
  state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.equal(state.violations.length, 1)
})

test('成功前台验证记录新证据：executor 与 verifier 都按真实 exitCode 0 判定', async () => {
  const cases = [
    ['orch-executor', 'bash', 'pnpm test'],
    ['orch-verifier', 'pwsh', 'node --test test/x.test.ts'],
  ] as const
  for (const [preset, tool, command] of cases) {
    const repo = makeRepo()
    seedState(repo)
    const g = makeGuard()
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
    seedState(repo)
    const g = makeGuard()
    const r = await g.run(callOf('bash', item.args, agentOf(repo, 'orch-executor', 'e-1')), item.result)
    assert.equal(r.code, undefined, `${item.label} 不应被写域后检拦截`)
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
  seedState(repo)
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
  seedState(repo)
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
  seedState(repo)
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
  seedState(inactiveRepo, { active: false })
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
  seedState(offRepo)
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
  seedState(repo)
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

test('feature 分支：一次调用新增并提交写域外文件，记录越界违规且不回滚提交', async () => {
  const repo = makeRepo('feat/x')
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'git add -A && git commit -m outside' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    mkdirSync(join(repo, 'docs'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'bad.md'), 'outside', 'utf8')
    git(repo, ['add', '-A'])
    gitCommit(repo, 'outside')
    return ok('committed')
  })
  assert.equal(r.executed, true)
  assert.equal(r.result.isError, true)
  assert.equal(r.code, 'ORCH_WRITE_VIOLATION')
  assert.match(r.text, /工具已执行，改动未回滚/)
  assert.match(r.text, /docs\/bad\.md/)
  assert.match(r.text, /outside-scope/)
  assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).trim(), '')
  assert.equal(git(repo, ['show', 'HEAD:docs/bad.md']).trim(), 'outside')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.equal(state.violations.length, 1)
  assert.deepEqual(state.violations[0]?.paths, ['docs/bad.md'])
  assert.equal(state.violations[0]?.reason, 'outside-scope')
  const logged = JSON.parse(readFileSync(violationsFileForRoot(repo), 'utf8').trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>
  assert.deepEqual(logged.paths, ['docs/bad.md'])
  assert.equal(logged.reason, 'outside-scope')
})

test('feature 分支：修改并提交已跟踪的写域外文件，记录越界违规且不回滚提交', async () => {
  const repo = makeRepo('feat/x')
  mkdirSync(join(repo, 'docs'), { recursive: true })
  writeFileSync(join(repo, 'docs', 'tracked.md'), 'v1', 'utf8')
  git(repo, ['add', 'docs/tracked.md'])
  gitCommit(repo, 'track outside file')
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'git add -A && git commit -m outside' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'docs', 'tracked.md'), 'v2', 'utf8')
    git(repo, ['add', '-A'])
    gitCommit(repo, 'outside tracked')
    return ok('committed')
  })
  assert.equal(r.executed, true)
  assert.equal(r.code, 'ORCH_WRITE_VIOLATION')
  assert.match(r.text, /docs\/tracked\.md/)
  assert.match(r.text, /outside-scope/)
  assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).trim(), '')
  assert.equal(git(repo, ['show', 'HEAD:docs/tracked.md']).trim(), 'v2')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.equal(state.violations.length, 1)
  assert.deepEqual(state.violations[0]?.paths, ['docs/tracked.md'])
  assert.equal(state.violations[0]?.reason, 'outside-scope')
})

test('feature 分支：混合提交写域内外文件只判越界路径，写域内文件照常提交', async () => {
  const repo = makeRepo('feat/x')
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'git add -A && git commit -m mixed' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    mkdirSync(join(repo, 'src'), { recursive: true })
    mkdirSync(join(repo, 'docs'), { recursive: true })
    writeFileSync(join(repo, 'src', 'good.ts'), 'good', 'utf8')
    writeFileSync(join(repo, 'docs', 'bad.md'), 'bad', 'utf8')
    git(repo, ['add', '-A'])
    gitCommit(repo, 'mixed')
    return ok('committed mixed')
  })
  assert.equal(r.executed, true)
  assert.equal(r.code, 'ORCH_WRITE_VIOLATION')
  assert.match(r.text, /docs\/bad\.md/)
  assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).trim(), '')
  assert.equal(git(repo, ['show', 'HEAD:docs/bad.md']).trim(), 'bad')
  assert.equal(git(repo, ['show', 'HEAD:src/good.ts']).trim(), 'good')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.equal(state.violations.length, 1)
  assert.deepEqual(state.violations[0]?.paths, ['docs/bad.md'])
  assert.equal(state.violations[0]?.reason, 'outside-scope')
})

test('feature 分支：有有效写域时空提交不误报，仍作废旧证据', async () => {
  const repo = makeRepo('feat/x')
  seedState(repo)
  const before = git(repo, ['rev-parse', 'HEAD']).trim()
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'git commit --allow-empty -m empty' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    gitCommit(repo, 'empty', ['--allow-empty'])
    return ok('committed empty')
  })
  assert.notEqual(git(repo, ['rev-parse', 'HEAD']).trim(), before)
  assert.equal(r.result.isError, false)
  assert.equal(r.code, undefined)
  assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).trim(), '')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
})

test('feature 分支：切换到同树新分支不误报，仍作废旧证据', async () => {
  const repo = makeRepo('feat/x')
  seedState(repo)
  const before = git(repo, ['rev-parse', 'HEAD']).trim()
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'git switch -q -c feat/same-tree' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    git(repo, ['switch', '-q', '-c', 'feat/same-tree'])
    return ok('switched')
  })
  assert.equal(git(repo, ['rev-parse', 'HEAD']).trim(), before)
  assert.equal(git(repo, ['symbolic-ref', '--short', 'HEAD']).trim(), 'feat/same-tree')
  assert.equal(r.result.isError, false)
  assert.equal(r.code, undefined)
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
})

test('feature 分支：提交被忽略的新旧文件不误报越界，HEAD 变化仍作废旧证据', async () => {
  const repo = makeRepo('feat/x')
  mkdirSync(join(repo, 'dist'), { recursive: true })
  writeFileSync(join(repo, 'dist', 'tracked.txt'), 'tracked-v1', 'utf8')
  git(repo, ['add', '-f', 'dist/tracked.txt'])
  gitCommit(repo, 'track ignored file')
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'git add -f dist && git commit -m build' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'dist', 'out.js'), 'bundle', 'utf8')
    writeFileSync(join(repo, 'dist', 'tracked.txt'), 'tracked-v2', 'utf8')
    git(repo, ['add', '-f', 'dist/out.js', 'dist/tracked.txt'])
    gitCommit(repo, 'commit ignored')
    return ok('committed ignored')
  })
  assert.equal(r.result.isError, false)
  assert.equal(r.code, undefined)
  assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).trim(), '')
  assert.equal(git(repo, ['show', 'HEAD:dist/out.js']).trim(), 'bundle')
  assert.equal(git(repo, ['show', 'HEAD:dist/tracked.txt']).trim(), 'tracked-v2')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
})

test('feature 分支：.dsh-orch 未被忽略时提交报告与凭据也不误报越界', async () => {
  await withIsolatedGitEnv(async () => {
    const repo = makeRepo('feat/x')
    writeFileSync(join(repo, '.gitignore'), 'dist/\nlib/\n', 'utf8')
    git(repo, ['add', '.gitignore'])
    gitCommit(repo, 'stop ignoring .dsh-orch')
    seedState(repo)
    const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
    const r = await g.run(callOf('bash', { command: 'git add .dsh-orch && git commit -m internal' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
      const reports = join(repo, '.dsh-orch', 'reports')
      mkdirSync(reports, { recursive: true })
      writeFileSync(join(reports, 'nightly.md'), '# nightly', 'utf8')
      writeFileSync(join(repo, '.dsh-orch', 'credentials.json'), '{"token":"fixture-only"}', 'utf8')
      assert.match(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']), /\.dsh-orch\/credentials\.json/, '前提：凭据未被忽略')
      git(repo, ['add', '--', '.dsh-orch/reports/nightly.md', '.dsh-orch/credentials.json'])
      gitCommit(repo, 'commit internal files')
      return ok('committed internal files')
    })
    assert.equal(r.result.isError, false)
    assert.equal(r.code, undefined)
    assert.equal(git(repo, ['show', 'HEAD:.dsh-orch/reports/nightly.md']).trim(), '# nightly')
    assert.equal(git(repo, ['show', 'HEAD:.dsh-orch/credentials.json']).trim(), '{"token":"fixture-only"}')
    const state = stateOf(repo)
    assert.equal(state.evidence[0]?.stale, true)
    assert.deepEqual(state.violations, [])
  })
})

test('初始仓首次提交：仅写域内文件成功且旧证据失效', async () => {
  const repo = join(tempDir('orch-write-guard-root-'), 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', 'feat/root'])
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'git add src && git commit -m root' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    mkdirSync(join(repo, 'src'), { recursive: true })
    writeFileSync(join(repo, 'src', 'a.ts'), 'root-in-scope', 'utf8')
    git(repo, ['add', 'src/a.ts'])
    gitCommit(repo, 'root in scope')
    return ok('root committed')
  })
  assert.equal(r.result.isError, false)
  assert.equal(r.code, undefined)
  assert.equal(git(repo, ['show', 'HEAD:src/a.ts']).trim(), 'root-in-scope')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
})

test('初始仓首次提交：根提交含写域外新文件判越界且不回滚', async () => {
  const repo = join(tempDir('orch-write-guard-root-'), 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', 'feat/root'])
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'git add docs && git commit -m root' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    mkdirSync(join(repo, 'docs'), { recursive: true })
    writeFileSync(join(repo, 'docs', 'bad.md'), 'root-outside', 'utf8')
    git(repo, ['add', 'docs/bad.md'])
    gitCommit(repo, 'root outside scope')
    return ok('root committed')
  })
  assert.equal(r.executed, true)
  assert.equal(r.code, 'ORCH_WRITE_VIOLATION')
  assert.match(r.text, /docs\/bad\.md/)
  assert.match(r.text, /outside-scope/)
  assert.equal(git(repo, ['show', 'HEAD:docs/bad.md']).trim(), 'root-outside')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.equal(state.violations.length, 1)
  assert.deepEqual(state.violations[0]?.paths, ['docs/bad.md'])
  assert.equal(state.violations[0]?.reason, 'outside-scope')
})

test('只读（空有效写域）时 feature 分支空提交也判 readonly-repo-state', async () => {
  const repo = makeRepo('feat/x')
  seedState(repo)
  const g = makeGuard()
  const r = await g.run(callOf('bash', { command: 'git commit --allow-empty -m x' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    gitCommit(repo, 'x', ['--allow-empty'])
    return ok('committed')
  })
  assert.equal(r.result.isError, true)
  assert.equal(r.code, 'ORCH_WRITE_VIOLATION')
  assert.match(r.text, /HEAD/)
  assert.match(r.text, /readonly-repo-state/)
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations[0]?.paths, ['HEAD'])
  assert.equal(state.violations[0]?.reason, 'readonly-repo-state')
})

test('linked worktree：状态与证据落在各自检出根，主仓状态不被读写', async () => {
  const main = makeRepo('main')
  const worktree = join(main, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true })
  git(main, ['worktree', 'add', '-q', '-b', 'feat/wt', worktree])
  mkdirSync(join(worktree, 'src'), { recursive: true })
  seedState(main)
  seedState(worktree)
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
  const denied = await g.run(callOf('write', { path: 'docs/bad.md' }, agent), () => {
    mkdirSync(join(worktree, 'docs'), { recursive: true })
    writeFileSync(join(worktree, 'docs', 'bad.md'), 'bad')
    return ok('wrote outside')
  })
  assert.equal(denied.result.isError, true)
  assert.match(denied.text, /outside-scope/)
  assert.equal(readFileSync(join(worktree, 'docs', 'bad.md'), 'utf8'), 'bad')
  const state = stateOf(worktree)
  assert.equal(state.violations.length, 1)
  assert.deepEqual(state.violations[0]?.paths, ['docs/bad.md'])
  assert.equal(readFileSync(stateFileForRoot(main), 'utf8'), mainBefore)
})

test('两个 linked worktree 并行：scope、evidence、violations 与 state 各自独立互不覆盖', async () => {
  const main = makeRepo('main')
  const wtA = join(main, '.agents', 'worktrees', 'wt-a')
  const wtB = join(main, '.agents', 'worktrees', 'wt-b')
  mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true })
  git(main, ['worktree', 'add', '-q', '-b', 'feat/a', wtA])
  git(main, ['worktree', 'add', '-q', '-b', 'feat/b', wtB])
  mkdirSync(join(wtA, 'src'), { recursive: true })
  mkdirSync(join(wtB, 'src'), { recursive: true })
  seedState(main)
  seedState(wtA)
  seedState(wtB)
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
  const badA = await g.run(callOf('write', { path: 'src/b/out.ts' }, agentA), () => {
    writeFileSync(join(wtA, 'src', 'b-out.ts'), 'out')
    return ok('wrote outside A scope')
  })
  assert.equal(badA.code, 'ORCH_WRITE_VIOLATION')
  assert.deepEqual(stateOf(wtA).violations.map(item => item.paths), [['src/b-out.ts']])
  assert.equal(readFileSync(stateFileForRoot(wtB), 'utf8'), stateBBeforeA, 'A 的越权不写入 B 的 violations/state')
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
  writeStateAt(stateFileForRoot(dir), { ...defaultState(1), active: true, phase: 'execute', evidence: OLD_EVIDENCE })
  const g = makeGuard()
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
  seedState(repo)
  const g = makeGuard()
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
  const g = makeGuard()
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
  seedState(repo)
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

test('非白名单工具默认后检：write/edit/apply_patch/multiedit/bash/pwsh/run_code/未知工具越界都失败且不回滚', async () => {
  const tools = ['write', 'edit', 'apply_patch', 'multiedit', 'bash', 'pwsh', 'run_code', 'future_unknown_tool']
  for (const tool of tools) {
    const repo = makeRepo()
    seedState(repo)
    const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
    const r = await g.run(callOf(tool, { path: 'docs/out.txt' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
      mkdirSync(join(repo, 'docs'), { recursive: true })
      writeFileSync(join(repo, 'docs', 'out.txt'), tool)
      return ok(`${tool} ran`)
    })
    assert.equal(r.executed, true, tool)
    assert.equal(r.result.isError, true, tool)
    assert.equal(r.code, 'ORCH_WRITE_VIOLATION', tool)
    assert.match(r.text, /工具已执行，改动未回滚/, tool)
    assert.equal(readFileSync(join(repo, 'docs', 'out.txt'), 'utf8'), tool, `${tool} 不回滚`)
    assert.equal(stateOf(repo).evidence[0]?.stale, true, `${tool} 作废旧证据`)
    assert.deepEqual(stateOf(repo).violations[0]?.paths, ['docs/out.txt'], tool)
  }
  const plain = join(tempDir('orch-unknown-plain-'), 'plain')
  mkdirSync(plain, { recursive: true })
  const target = join(plain, 'should-not-exist.txt')
  const g = makeGuard()
  const unknown = await g.run(callOf('future_unknown_tool', {}, agentOf(plain, 'orch-explorer', 'x-1')), () => {
    writeFileSync(target, 'x')
    return ok('ran')
  })
  assert.equal(unknown.executed, false, '未知工具在非 git 目录仍走 fail-closed 后检')
  assert.equal(unknown.code, 'ORCH_POSTCHECK_UNAVAILABLE')
  assert.equal(existsSync(target), false)
})

const recordingGit = () => {
  const calls: string[][] = []
  const run = (root: string, args: readonly string[], input?: string) => {
    calls.push([...args])
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', input, windowsHide: true })
    return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
  return { calls, run }
}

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

test('快照调用量级：Git 调用次数有界，不随受管脏路径数线性或平方增长', () => {
  const snapshotOf = (fileCount: number) => {
    const repo = makeRepo()
    mkdirSync(join(repo, 'src'), { recursive: true })
    for (let index = 0; index < fileCount; index++) writeFileSync(join(repo, 'src', `f${index}.ts`), `${index}`)
    const recorder = recordingGit()
    const snap = takeSnapshot(repo, recorder.run)
    return { calls: recorder.calls.length, paths: snap.paths.size }
  }
  const single = snapshotOf(1)
  const many = snapshotOf(120)
  assert.equal(single.paths, 1)
  assert.equal(many.paths, 120)
  assert.ok(single.calls <= 12, `单路径快照 Git 调用 ${single.calls} 次，超过常数预算 12 次`)
  assert.ok(many.calls <= single.calls * 2 + 2, `120 条受管脏路径 Git 调用 ${many.calls} 次（单路径 ${single.calls} 次），不应随路径数线性或平方增长`)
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
