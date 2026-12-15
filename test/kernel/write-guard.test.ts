// 执行后写域守卫的行为测试：真实临时 Git 仓 + 最少 fake hook ctx，只走 createWriteGuard 的公开 Hook 入口。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PostToolDecision, ToolDispatchExecution, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createWriteGuard, evidenceGate } from '../../src/guards.ts'
import {
  defaultState, readStateAt, stateFileForRoot, violationsFileForRoot, writeStateAt,
} from '../../src/state.ts'
import type { OrchState } from '../../src/state.ts'
import { asContext, tempDir } from '../helpers.ts'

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

const makeGuard = (workingDirs?: Map<object, string>, protectDefaultBranch = true) => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const warnings: string[] = []
  const ctx = {
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); return () => {} },
    get: (name: string) => name === 'workingDirectory'
      ? { get: (session: object) => workingDirs?.get(session) }
      : undefined,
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
  return { run, warnings }
}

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

const READONLY_CASES: ReadonlyArray<{ preset: string; scopes: OrchState['writeScopes']; active?: boolean }> = [
  { preset: 'orch-explorer', scopes: [] },
  { preset: 'orch-planner', scopes: [{ agentPreset: 'orch-planner', paths: [] }] },
  { preset: 'orch-verifier', scopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] },
  { preset: 'orch-executor', scopes: [{ agentPreset: 'orch-executor', paths: ['src'] }], active: false },
]

test('受管四角色：未登记、不匹配、显式空 paths 或未 active 时默认只读，调用失败但文件仍在，违规落盘且旧证据失效', async () => {
  for (const item of READONLY_CASES) {
    const repo = makeRepo()
    seedState(repo, { ...item.active === undefined ? {} : { active: item.active }, writeScopes: item.scopes })
    const g = makeGuard()
    const rel = `src/${item.preset}.ts`
    mkdirSync(join(repo, 'src'), { recursive: true })
    const r = await g.run(callOf('write', { path: rel }, agentOf(repo, item.preset, 'a-1')), () => {
      writeFileSync(join(repo, rel), 'written', 'utf8')
      return ok('wrote one file')
    })
    const label = `${item.preset} active=${String(item.active)}`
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

test('违规后成功的只读验证发布新证据，恢复结单资格，违规历史保留', async () => {
  const repo = makeRepo()
  seedState(repo, { writeScopes: [] })
  const g = makeGuard()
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
  seedState(repo, { writeScopes: [{ agentPreset: 'orch-verifier', paths: ['src'] }] })
  const g = makeGuard()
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

test('写域支持绝对路径 scope，且跟踪文件被删除同样按净变化判定', async () => {
  const repo = makeRepo()
  const pkg = join(repo, 'pkg')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'tracked.ts'), 'v1')
  git(repo, ['add', 'pkg/tracked.ts'])
  gitCommit(repo, 'add pkg')
  seedState(repo, { writeScopes: [{ agentPreset: 'orch-executor', paths: [pkg] }] })
  const g = makeGuard()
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
  seedState(repo, { writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const g = makeGuard()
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
  seedState(repo, { writeScopes: [] })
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

test('.dsh-orch 产物始终豁免：仓库未 ignore 时报告写入不失败，纯读不被共享 state.json 更新误伤', async () => {
  const repo = makeRepo()
  writeFileSync(join(repo, '.gitignore'), 'dist/\nlib/\n', 'utf8')
  git(repo, ['add', '.gitignore'])
  gitCommit(repo, 'stop ignoring .dsh-orch')
  seedState(repo, { writeScopes: [] })
  assert.match(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']), /\.dsh-orch\//, '前提：该目录确实未被 ignore')
  const g = makeGuard()
  const report = join(repo, '.dsh-orch', 'reports', 'explorer.md')
  const written = await g.run(callOf('write', { path: report }, agentOf(repo, 'orch-explorer', 'x-1')), () => {
    mkdirSync(join(repo, '.dsh-orch', 'reports'), { recursive: true })
    writeFileSync(report, 'report')
    return ok('wrote report')
  })
  assert.equal(written.result.isError, false)
  assert.equal(readFileSync(report, 'utf8'), 'report')
  const read = await g.run(callOf('read', { path: 'README.md' }, agentOf(repo, 'orch-explorer', 'x-1')), () => {
    seedState(repo, { writeScopes: [], evidence: [{ command: 'pnpm test', at: 99, exitCode: 0, stale: false }] })
    return ok('read')
  })
  assert.equal(read.result.isError, false)
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, false, '共享 state.json 变化不算受管写入')
  assert.deepEqual(state.violations, [])
})

test('内容指纹：已脏文件同调用内再次改写被抓；同内容重写不算变化', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v1')
  git(repo, ['add', 'src/dirty.ts'])
  gitCommit(repo, 'add dirty')
  writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v2')
  seedState(repo, { writeScopes: [] })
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
    seedState(repo, { writeScopes: [] })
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
    seedState(repo, { writeScopes: [] })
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
  seedState(repo, { writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const g = makeGuard()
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
  seedState(repo, { writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const g = makeGuard()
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
  seedState(repo, { writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const g = makeGuard()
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
  seedState(inactiveRepo, { active: false, writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const inactive = await makeGuard().run(callOf('write', { path: 'src/a.ts' }, agentOf(inactiveRepo, 'orch-executor', 'e-inactive')), () => {
    writeFileSync(join(inactiveRepo, 'src', 'a.ts'), 'x')
    return ok('wrote')
  })
  assert.equal(inactive.result.isError, true)
  assert.equal(inactive.code, 'ORCH_WRITE_VIOLATION')
  assert.match(inactive.text, /protected-branch/)

  const offRepo = makeRepo('main')
  mkdirSync(join(offRepo, 'src'), { recursive: true })
  seedState(offRepo, { writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const allowed = await makeGuard(undefined, false).run(callOf('write', { path: 'src/a.ts' }, agentOf(offRepo, 'orch-executor', 'e-off')), () => {
    writeFileSync(join(offRepo, 'src', 'a.ts'), 'x')
    return ok('wrote')
  })
  assert.equal(allowed.result.isError, false)
  assert.deepEqual(stateOf(offRepo).violations, [])
})

test('feature 分支：写域内提交成功但旧证据失效', async () => {
  const repo = makeRepo('feat/x')
  mkdirSync(join(repo, 'src'), { recursive: true })
  seedState(repo, { writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const g = makeGuard()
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

test('只读（空有效写域）时 feature 分支空提交也判 readonly-repo-state', async () => {
  const repo = makeRepo('feat/x')
  seedState(repo, { writeScopes: [] })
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

test('linked worktree：按目标检出根解析相对写域，状态回到主仓', async () => {
  const main = makeRepo('main')
  const worktree = join(main, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true })
  git(main, ['worktree', 'add', '-q', '-b', 'feat/wt', worktree])
  mkdirSync(join(worktree, 'src'), { recursive: true })
  seedState(main, { writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const workingDirs = new Map<object, string>()
  const g = makeGuard(workingDirs)
  const agent = agentOf(main, 'orch-executor', 'e-1')
  workingDirs.set(agent.session, worktree)
  const allowed = await g.run(callOf('write', { path: 'src/a.ts' }, agent), () => {
    writeFileSync(join(worktree, 'src', 'a.ts'), 'wt')
    return ok('wrote in worktree')
  })
  assert.equal(allowed.result.isError, false)
  assert.equal(readFileSync(join(worktree, 'src', 'a.ts'), 'utf8'), 'wt')
  assert.equal(stateOf(main).evidence[0]?.stale, true)
  const denied = await g.run(callOf('write', { path: 'docs/bad.md' }, agent), () => {
    mkdirSync(join(worktree, 'docs'), { recursive: true })
    writeFileSync(join(worktree, 'docs', 'bad.md'), 'bad')
    return ok('wrote outside')
  })
  assert.equal(denied.result.isError, true)
  assert.match(denied.text, /outside-scope/)
  assert.equal(readFileSync(join(worktree, 'docs', 'bad.md'), 'utf8'), 'bad')
  const state = stateOf(main)
  assert.equal(state.violations.length, 1)
  assert.deepEqual(state.violations[0]?.paths, ['docs/bad.md'])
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
  const first = g.run(callOf('read', { path: 'a' }, agentOf(repoA, 'orch-executor', 'a-1')), async () => {
    order.push('A1-enter')
    markEntered()
    await firstGate
    order.push('A1-leave')
    return ok('A1')
  })
  await firstEntered
  const sameRoot = g.run(callOf('read', { path: 'a' }, agentOf(repoA, 'orch-explorer', 'a-2')), () => {
    order.push('A2')
    return ok('A2')
  })
  const otherRoot = g.run(callOf('read', { path: 'b' }, agentOf(repoB, 'orch-executor', 'b-1')), () => {
    order.push('B1')
    return ok('B1')
  })
  await otherRoot
  assert.deepEqual(order, ['A1-enter', 'B1'], '不同根并行，同根第二次调用在等锁')
  releaseFirst()
  await Promise.all([first, sameRoot])
  assert.deepEqual(order, ['A1-enter', 'B1', 'A1-leave', 'A2'])
})
