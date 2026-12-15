import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createActiveBranchesTool, type GitRunner } from '../../src/worktree.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { asContext } from '../helpers.ts'

const NOW = Date.UTC(2026, 5, 15, 12, 0, 0)
const DAY = 86_400_000
const GIT_ENV = {
  GIT_AUTHOR_NAME: 'test',
  GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test',
  GIT_COMMITTER_EMAIL: 'test@example.com',
}

const tempDir = (t: { after(fn: () => void): void }): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-active-branches-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 })
    } catch {
      // Windows 上 git 子进程退出后可能短暂持有临时目录句柄；残留由系统清理。
    }
  })
  return dir
}

const dateEnv = (dateMs: number): Record<string, string> => ({
  ...GIT_ENV,
  GIT_AUTHOR_DATE: new Date(dateMs).toISOString(),
  GIT_COMMITTER_DATE: new Date(dateMs).toISOString(),
})

const git = (repo: string, args: readonly string[], dateMs?: number): string =>
  execFileSync('git', ['-C', repo, ...args], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, ...GIT_ENV, ...(dateMs === undefined ? {} : dateEnv(dateMs)) },
    stdio: ['ignore', 'pipe', 'pipe'],
  })

const initRepo = (dir: string): void => { git(dir, ['init', '-q', '-b', 'main']) }

const commit = (repo: string, name: string, dateMs: number): void => {
  writeFileSync(join(repo, `${name}.txt`), `${name}\n`)
  git(repo, ['add', `${name}.txt`])
  git(repo, ['commit', '-q', '-m', name], dateMs)
}

const normalized = (path: string): string => {
  const real = existsSync(path) ? realpathSync.native(path) : path
  const unified = process.platform === 'win32' ? real.replace(/\\/g, '/') : real
  return ((process.platform === 'win32' || process.platform === 'darwin') ? unified.toLowerCase() : unified).replace(/[\\/]+$/, '')
}

interface CallOptions {
  agentCwd?: string
  registry?: unknown
  workingDirectory?: string
  now?: number
  runGit?: GitRunner
}

const makeTool = (options: CallOptions = {}) => {
  const ctx = {
    get: (name: string) => {
      if (name === 'workspaceRegistry') return options.registry
      if (name === 'workingDirectory' && options.workingDirectory !== undefined) return { get: () => options.workingDirectory }
      return undefined
    },
  }
  const tool = createActiveBranchesTool(asContext(ctx), {
    now: () => options.now ?? NOW,
    ...(options.runGit === undefined ? {} : { runGit: options.runGit }),
  })
  const agent = {
    id: 'agent-1',
    session: { id: 'session-1', header: { cwd: options.agentCwd ?? process.cwd(), agentPreset: 'orch-executor' } },
  }
  const call = async (args: unknown = {}): Promise<string> =>
    String(await tool.execute(args, { agent } as unknown as ToolRunContext))
  return { call, tool }
}

interface BranchOutput {
  name: string
  lastCommitAt: string
  worktreePath?: string
}

interface ToolOutput {
  workspace: string
  branches: BranchOutput[]
  truncated?: true
}

const parseOutput = (raw: string): ToolOutput => JSON.parse(raw) as ToolOutput

test('工具声明：workspace_active_branches 根工具，入参 strict，days 为 1..365 整数且默认 7', () => {
  const { tool } = makeTool()
  assert.equal(tool.name, 'workspace_active_branches')
  const params = tool.parameters as {
    additionalProperties?: boolean
    required?: string[]
    properties?: Record<string, { type?: string; default?: unknown; minimum?: number; maximum?: number }>
  }
  assert.equal(params.additionalProperties, false)
  assert.deepEqual(params.required ?? [], [])
  assert.equal(params.properties?.workspace_id?.type, 'string')
  assert.equal(params.properties?.workspace_path?.type, 'string')
  assert.equal(params.properties?.days?.type, 'integer')
  assert.equal(params.properties?.days?.default, 7)
  assert.equal(params.properties?.days?.minimum, 1)
  assert.equal(params.properties?.days?.maximum, 365)
})

test('空仓库与窗口内 0 匹配都返回 branches: []；单分支返回名字与 UTC ISO，省略 truncated 与 worktreePath', async t => {
  const empty = tempDir(t)
  initRepo(empty)
  const { call: emptyCall } = makeTool({ registry: { list: () => [{ id: 'ws-empty', title: 'empty', path: empty }] } })
  assert.deepEqual(parseOutput(await emptyCall({ workspace_id: 'ws-empty' })), { workspace: normalized(empty), branches: [] })

  const repo = tempDir(t)
  initRepo(repo)
  commit(repo, 'one', NOW - 2 * DAY)
  const { call } = makeTool({ agentCwd: repo })
  const result = parseOutput(await call({}))
  assert.equal(result.workspace, normalized(repo))
  assert.deepEqual(result.branches, [{ name: 'main', lastCommitAt: new Date(NOW - 2 * DAY).toISOString() }])
  assert.equal('truncated' in result, false)
  assert.equal('worktreePath' in (result.branches[0] ?? {}), false)

  const oldRepo = tempDir(t)
  initRepo(oldRepo)
  commit(oldRepo, 'old', NOW - 400 * DAY)
  const noMatch = parseOutput(await makeTool({ agentCwd: oldRepo }).call({ days: 7 }))
  assert.equal(noMatch.workspace, normalized(oldRepo))
  assert.deepEqual(noMatch.branches, [])
  assert.equal('truncated' in noMatch, false)
})

test('显式 1/30 日与默认 7 日窗口：按最近提交降序，只列本地 refs/heads（排除远端/tag/窗口外）', async t => {
  const repo = tempDir(t)
  initRepo(repo)
  commit(repo, 'root', NOW - 50 * DAY)
  commit(repo, 'main-tip', NOW - 10 * DAY)
  git(repo, ['checkout', '-q', '-b', 'recent'])
  commit(repo, 'recent-work', NOW - 2 * DAY)
  git(repo, ['checkout', '-q', 'main', '--'])
  git(repo, ['checkout', '-q', '-b', 'fresh'])
  commit(repo, 'fresh-work', NOW - 12 * 3600_000)
  git(repo, ['checkout', '-q', 'main', '--'])
  git(repo, ['checkout', '-q', '-b', 'ancient'])
  commit(repo, 'ancient-work', NOW - 40 * DAY)
  git(repo, ['checkout', '-q', 'main', '--'])
  const recentSha = git(repo, ['rev-parse', 'recent']).trim()
  git(repo, ['update-ref', 'refs/remotes/origin/remote-only', recentSha])
  git(repo, ['tag', 'v-recent', recentSha])
  const { call } = makeTool({ agentCwd: repo })

  const oneDay = parseOutput(await call({ days: 1 }))
  assert.deepEqual(oneDay.branches.map(branch => branch.name), ['fresh'])
  assert.equal(oneDay.branches[0]?.lastCommitAt, new Date(NOW - 12 * 3600_000).toISOString())

  const sevenDays = parseOutput(await call({}))
  assert.deepEqual(sevenDays.branches.map(branch => branch.name), ['fresh', 'recent'])

  const thirtyDays = parseOutput(await call({ days: 30 }))
  assert.deepEqual(thirtyDays.branches.map(branch => branch.name), ['fresh', 'recent', 'main'])
  assert.equal(thirtyDays.branches[2]?.lastCommitAt, new Date(NOW - 10 * DAY).toISOString())

  const year = parseOutput(await call({ days: 365 }))
  assert.deepEqual(year.branches.map(branch => branch.name), ['fresh', 'recent', 'main', 'ancient'])
  assert.equal(year.branches.some(branch => ['remote-only', 'origin/remote-only', 'v-recent'].includes(branch.name)), false)
  assert.equal('truncated' in year, false)
})

test('窗口边界含等号（lastCommit == now - days*86400000 保留），并列按分支名升序稳定', async t => {
  const repo = tempDir(t)
  initRepo(repo)
  commit(repo, 'root', NOW - 5 * DAY)
  git(repo, ['checkout', '-q', '-b', 'zeta'])
  commit(repo, 'zeta-work', NOW - DAY)
  git(repo, ['checkout', '-q', 'main', '--'])
  commit(repo, 'main-work', NOW - DAY)
  git(repo, ['branch', 'alpha'])
  git(repo, ['checkout', '-q', '-b', 'stale', 'main~1'])
  commit(repo, 'stale-work', NOW - DAY - 1000)
  git(repo, ['checkout', '-q', 'main', '--'])
  const { call } = makeTool({ agentCwd: repo })
  const result = parseOutput(await call({ days: 1 }))
  assert.deepEqual(result.branches.map(branch => branch.name), ['alpha', 'main', 'zeta'])
  for (const branch of result.branches) assert.equal(branch.lastCommitAt, new Date(NOW - DAY).toISOString())
})

test('days 与路径参数非法时返回中文参数错误文本而不抛，且不执行 git', async () => {
  let gitCalls = 0
  const { call } = makeTool({ runGit: async () => { gitCalls += 1; return '' } })
  for (const days of [0, -1, 366, 1.5, '7', null]) {
    const message = await call({ workspace_path: process.cwd(), days })
    assert.match(message, /参数非法/, String(days))
    assert.match(message, /days/, String(days))
  }
  for (const workspacePath of ['', '   ', 42]) {
    const message = await call({ workspace_path: workspacePath })
    assert.match(message, /参数非法/, String(workspacePath))
    assert.match(message, /workspace_path/, String(workspacePath))
  }
  assert.match(await call({ workspace_id: '   ' }), /参数非法/)
  const unknown = await call({ workspace_path: process.cwd(), cwd: process.cwd() })
  assert.match(unknown, /参数非法/)
  assert.match(unknown, /cwd/)
  assert.equal(gitCalls, 0)
})

test('workspace_path：绝对路径、相对会话有效 cwd（workingDirectory 优先于 header.cwd）与默认 cwd', async t => {
  const parent = tempDir(t)
  const repo = join(parent, 'project')
  mkdirSync(repo)
  initRepo(repo)
  commit(repo, 'main-work', NOW - 30 * 60_000)
  const other = tempDir(t)
  const expected = [normalized(repo)]

  const absolute = parseOutput(await makeTool({ agentCwd: other }).call({ workspace_path: repo }))
  assert.equal(absolute.workspace, expected[0])
  assert.deepEqual(absolute.branches.map(branch => branch.name), ['main'])

  const relative = parseOutput(await makeTool({ agentCwd: parent }).call({ workspace_path: 'project' }))
  assert.equal(relative.workspace, expected[0])

  const viaEffectiveCwd = parseOutput(await makeTool({ agentCwd: other, workingDirectory: parent }).call({ workspace_path: 'project' }))
  assert.equal(viaEffectiveCwd.workspace, expected[0])

  const defaultCwd = parseOutput(await makeTool({ agentCwd: repo }).call({}))
  assert.equal(defaultCwd.workspace, expected[0])
  assert.deepEqual(defaultCwd.branches.map(branch => branch.name), ['main'])

  const defaultEffectiveCwd = parseOutput(await makeTool({ agentCwd: other, workingDirectory: repo }).call({}))
  assert.equal(defaultEffectiveCwd.workspace, expected[0])
})

test('workspace_id：仅 list 的 registry 可查；未知 id、registry 缺失或 ctx.get 缺失都返回可读错误，路径调用不受影响', async t => {
  const repo = tempDir(t)
  initRepo(repo)
  commit(repo, 'main-work', NOW - 30 * 60_000)
  const registry = { list: () => [{ id: 'ws-one', title: 'one', path: repo }] }
  const { call } = makeTool({ registry })
  const byId = parseOutput(await call({ workspace_id: 'ws-one' }))
  assert.equal(byId.workspace, normalized(repo))
  assert.deepEqual(byId.branches.map(branch => branch.name), ['main'])

  const unknown = await call({ workspace_id: 'ws-missing' })
  assert.match(unknown, /未知工作区/)
  assert.match(unknown, /ws-missing/)
  assert.match(unknown, /workspace_path/)

  const { call: noRegistry } = makeTool({})
  const missing = await noRegistry({ workspace_id: 'ws-one' })
  assert.match(missing, /workspaceRegistry 不可用/)
  assert.match(missing, /workspace_path/)
  const byPath = parseOutput(await noRegistry({ workspace_path: repo }))
  assert.equal(byPath.workspace, normalized(repo))

  const getFailures: string[] = []
  const bareTool = createActiveBranchesTool(asContext({}), { now: () => NOW })
  const bareCall = async (args: unknown): Promise<string> =>
    String(await bareTool.execute(args, { agent: undefined } as unknown as ToolRunContext))
  getFailures.push(await bareCall({ workspace_id: 'ws-one' }))
  assert.match(getFailures[0] ?? '', /workspaceRegistry 不可用/)
  const barePath = parseOutput(await bareCall({ workspace_path: repo }))
  assert.equal(barePath.workspace, normalized(repo))
})

test('workspace_id 与 workspace_path 同时传：规范化绝对路径一致才放行，不一致报错', async t => {
  const parent = tempDir(t)
  const repo = join(parent, 'project')
  mkdirSync(repo)
  initRepo(repo)
  commit(repo, 'main-work', NOW - 30 * 60_000)
  const other = tempDir(t)
  const registry = { list: () => [{ id: 'ws-one', title: 'one', path: repo }] }
  const { call } = makeTool({ registry, agentCwd: parent })

  const consistent = parseOutput(await call({ workspace_id: 'ws-one', workspace_path: repo }))
  assert.equal(consistent.workspace, normalized(repo))
  const relativeConsistent = parseOutput(await call({ workspace_id: 'ws-one', workspace_path: 'project' }))
  assert.equal(relativeConsistent.workspace, normalized(repo))

  const mismatch = await call({ workspace_id: 'ws-one', workspace_path: other })
  assert.match(mismatch, /不一致/)
  assert.match(mismatch, /workspace_id/)
  assert.match(mismatch, /workspace_path/)
  assert.equal(mismatch.trimStart().startsWith('{'), false)
})

test('路径不存在、不是目录、非 git 目录都返回可读中文错误文本而不抛栈', async t => {
  const dir = tempDir(t)
  const missingPath = join(dir, 'does-not-exist')
  const { call } = makeTool()
  const missing = await call({ workspace_path: missingPath })
  assert.match(missing, /路径不存在/)
  const file = join(dir, 'plain.txt')
  writeFileSync(file, 'x\n')
  const notDir = await call({ workspace_path: file })
  assert.match(notDir, /不是目录/)
  const notGit = await call({ workspace_path: dir })
  assert.match(notGit, /workspace_active_branches 失败/)
  assert.match(notGit, /不是 git 仓库/)
  assert.equal(notGit.includes('    at '), false)
})

test('git 不可用、超时、非零退出等失败经 runner seam 映射为可读错误，不抛异常', async t => {
  const dir = tempDir(t)
  const cases: Array<{ label: string; fail: unknown; expected: RegExp }> = [
    { label: 'ENOENT', fail: { code: 'ENOENT', message: 'spawn git ENOENT' }, expected: /未找到 git 可执行文件/ },
    { label: 'killed', fail: { killed: true, signal: 'SIGTERM', message: 'killed' }, expected: /超时/ },
    { label: 'ETIMEDOUT', fail: { code: 'ETIMEDOUT', message: 'timeout' }, expected: /超时/ },
    { label: 'not-git', fail: { stderr: 'fatal: not a git repository (or any of the parent directories): .git' }, expected: /不是 git 仓库/ },
    { label: 'exit-128', fail: { code: 128, stderr: 'fatal: bad object HEAD\nmore detail', message: 'Command failed' }, expected: /bad object HEAD/ },
  ]
  for (const item of cases) {
    const { call } = makeTool({ runGit: async () => { throw item.fail } })
    const message = await call({ workspace_path: dir })
    assert.match(message, /workspace_active_branches 失败/, item.label)
    assert.match(message, item.expected, item.label)
    assert.equal(message.includes('    at '), false, item.label)
  }
})

test('linked worktree：主检出分支无 worktreePath，被 linked worktree 检出的分支带该路径且不排除；从 linked worktree 调用不误标主检出', async t => {
  const repo = tempDir(t)
  initRepo(repo)
  commit(repo, 'main-work', NOW - 2 * DAY)
  const linked = join(repo, '.agents', 'worktrees', 'feat-live')
  mkdirSync(dirname(linked), { recursive: true })
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/live', linked])
  commit(linked, 'live-work', NOW - DAY)
  const { call } = makeTool()

  const fromMain = parseOutput(await call({ workspace_path: repo, days: 7 }))
  assert.equal(fromMain.workspace, normalized(repo))
  assert.deepEqual(fromMain.branches.map(branch => branch.name), ['feat/live', 'main'])
  const live = fromMain.branches[0]
  const main = fromMain.branches[1]
  assert.equal(live?.worktreePath, normalized(linked))
  assert.equal(live?.lastCommitAt, new Date(NOW - DAY).toISOString())
  assert.equal(main?.worktreePath, undefined)
  assert.equal('worktreePath' in (main ?? {}), false)

  const fromLinked = parseOutput(await call({ workspace_path: linked, days: 7 }))
  assert.equal(fromLinked.workspace, normalized(linked))
  assert.deepEqual(fromLinked.branches.map(branch => branch.name), ['feat/live', 'main'])
  assert.equal(fromLinked.branches[0]?.worktreePath, normalized(linked))
  assert.equal('worktreePath' in (fromLinked.branches[1] ?? {}), false)
})

const makeManyBranches = (t: { after(fn: () => void): void }, count: number): string => {
  const repo = tempDir(t)
  initRepo(repo)
  commit(repo, 'root', NOW - 400 * DAY)
  const rootSha = git(repo, ['rev-parse', 'HEAD']).trim()
  const treeSha = git(repo, ['rev-parse', `${rootSha}^{tree}`]).trim()
  for (let index = 0; index < count; index += 1) {
    const name = `b${String(index + 1).padStart(2, '0')}`
    const sha = execFileSync('git', ['-C', repo, 'commit-tree', treeSha, '-p', rootSha, '-m', name], {
      encoding: 'utf8',
      windowsHide: true,
      env: { ...process.env, ...dateEnv(NOW - index * 60_000) },
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
    git(repo, ['update-ref', `refs/heads/${name}`, sha])
  }
  return repo
}

test('上限 50：51 个匹配只返回最新 50 个并带 truncated: true，恰好 50 个不出现该字段', async t => {
  const repo51 = makeManyBranches(t, 51)
  const { call: call51 } = makeTool({ agentCwd: repo51 })
  const over = parseOutput(await call51({ days: 1 }))
  assert.equal(over.truncated, true)
  assert.equal(over.branches.length, 50)
  assert.deepEqual(over.branches.map(branch => branch.name), Array.from({ length: 50 }, (_, index) => `b${String(index + 1).padStart(2, '0')}`))
  assert.equal(over.branches.some(branch => branch.name === 'b51'), false)
  assert.equal(over.branches[0]?.lastCommitAt, new Date(NOW).toISOString())

  const repo50 = makeManyBranches(t, 50)
  const { call: call50 } = makeTool({ agentCwd: repo50 })
  const exact = parseOutput(await call50({ days: 1 }))
  assert.equal(exact.branches.length, 50)
  assert.equal('truncated' in exact, false)
})
