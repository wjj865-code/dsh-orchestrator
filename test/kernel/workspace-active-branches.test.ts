import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createActiveBranchesTool, type GitRunner } from '../../src/guard/worktree.ts'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { asContext } from '../helpers.ts'
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0), DAY = 86_400_000
const GIT_ENV = { GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com' }
const tempDir = (t: { after(fn: () => void): void }): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-active-branches-'))
  t.after(() => { try { rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 }) } catch { /* Windows 临时目录句柄残留由系统清理 */ } })
  return dir
}
const dateEnv = (dateMs: number): Record<string, string> => ({ ...GIT_ENV, GIT_AUTHOR_DATE: new Date(dateMs).toISOString(), GIT_COMMITTER_DATE: new Date(dateMs).toISOString() })
const git = (repo: string, args: readonly string[], dateMs?: number): string =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...GIT_ENV, ...(dateMs === undefined ? {} : dateEnv(dateMs)) }, stdio: ['ignore', 'pipe', 'pipe'] })
const initRepo = (dir: string): void => { git(dir, ['init', '-q', '-b', 'main']) }
const commit = (repo: string, name: string, dateMs: number): void => {
  writeFileSync(join(repo, `${name}.txt`), `${name}\n`); git(repo, ['add', `${name}.txt`]); git(repo, ['commit', '-q', '-m', name], dateMs)
}
const normalized = (path: string): string => {
  const real = existsSync(path) ? realpathSync.native(path) : path
  const unified = process.platform === 'win32' ? real.replace(/\\/g, '/') : real
  return ((process.platform === 'win32' || process.platform === 'darwin') ? unified.toLowerCase() : unified).replace(/[\\/]+$/, '')
}
const makeTool = (options: { agentCwd?: string; registry?: unknown; workingDirectory?: string; now?: number; runGit?: GitRunner } = {}) => {
  const ctx = { get: (name: string) => name === 'workspaceRegistry' ? options.registry : name === 'workingDirectory' && options.workingDirectory !== undefined ? { get: () => options.workingDirectory } : undefined }
  const tool = createActiveBranchesTool(asContext(ctx), { now: () => options.now ?? NOW, ...(options.runGit === undefined ? {} : { runGit: options.runGit }) })
  const agent = { id: 'agent-1', session: { id: 'session-1', header: { cwd: options.agentCwd ?? process.cwd(), agentPreset: 'orch-executor' } } }
  return { tool, call: async (args: unknown = {}): Promise<string> => String(await tool.execute(args, { agent } as unknown as ToolRunContext)) }
}
type ToolOutput = { workspace: string; branches: Array<{ name: string; lastCommitAt: string; worktreePath?: string }>; truncated?: true }
const parseOutput = (raw: string): ToolOutput => JSON.parse(raw) as ToolOutput

test('工具声明：workspace_active_branches 根工具，入参 strict，days 为 1..365 整数且默认 7', () => {
  const { tool } = makeTool()
  assert.equal(tool.name, 'workspace_active_branches')
  const p = tool.parameters as { additionalProperties?: boolean; required?: string[]; properties?: Record<string, Record<string, unknown>> }
  assert.deepEqual([p.additionalProperties, p.required ?? [], p.properties?.workspace_id?.type, p.properties?.workspace_path?.type], [false, [], 'string', 'string'])
  assert.deepEqual([p.properties?.days?.type, p.properties?.days?.default, p.properties?.days?.minimum, p.properties?.days?.maximum], ['integer', 7, 1, 365])
})

test('输出与窗口：空仓/无匹配为 branches:[]；单分支名字+UTC ISO 且省略可选字段；1/7/30/365 日按提交降序只列本地 heads；等号边界保留、并列按名升序', async t => {
  const empty = tempDir(t); initRepo(empty)
  const { call: emptyCall } = makeTool({ registry: { list: () => [{ id: 'ws-empty', title: 'empty', defaultEnvironmentId: 'env-empty' }], environments: { mainDirectory: () => empty } } })
  assert.deepEqual(parseOutput(await emptyCall({ workspace_id: 'ws-empty' })), { workspace: normalized(empty), branches: [] })
  const oldRepo = tempDir(t); initRepo(oldRepo); commit(oldRepo, 'old', NOW - 400 * DAY)
  assert.deepEqual(parseOutput(await makeTool({ agentCwd: oldRepo }).call({ days: 7 })), { workspace: normalized(oldRepo), branches: [] })
  const single = tempDir(t); initRepo(single); commit(single, 'one', NOW - 2 * DAY)
  assert.deepEqual(parseOutput(await makeTool({ agentCwd: single }).call({})), { workspace: normalized(single), branches: [{ name: 'main', lastCommitAt: new Date(NOW - 2 * DAY).toISOString() }] })

  const repo = tempDir(t); initRepo(repo)
  commit(repo, 'root', NOW - 50 * DAY); commit(repo, 'main-tip', NOW - 10 * DAY)
  git(repo, ['checkout', '-q', '-b', 'recent']); commit(repo, 'recent-work', NOW - 2 * DAY); git(repo, ['checkout', '-q', 'main', '--'])
  git(repo, ['checkout', '-q', '-b', 'fresh']); commit(repo, 'fresh-work', NOW - 12 * 3600_000); git(repo, ['checkout', '-q', 'main', '--'])
  git(repo, ['checkout', '-q', '-b', 'ancient']); commit(repo, 'ancient-work', NOW - 40 * DAY); git(repo, ['checkout', '-q', 'main', '--'])
  const recentSha = git(repo, ['rev-parse', 'recent']).trim()
  git(repo, ['update-ref', 'refs/remotes/origin/remote-only', recentSha]); git(repo, ['tag', 'v-recent', recentSha])
  const { call } = makeTool({ agentCwd: repo })
  for (const [args, names] of [[{ days: 1 }, ['fresh']], [{}, ['fresh', 'recent']], [{ days: 30 }, ['fresh', 'recent', 'main']], [{ days: 365 }, ['fresh', 'recent', 'main', 'ancient']]] as const) {
    assert.deepEqual(parseOutput(await call(args)).branches.map(branch => branch.name), names, JSON.stringify(args))
  }
  const boundary = tempDir(t); initRepo(boundary)
  commit(boundary, 'root', NOW - 5 * DAY); git(boundary, ['checkout', '-q', '-b', 'zeta']); commit(boundary, 'zeta-work', NOW - DAY)
  git(boundary, ['checkout', '-q', 'main', '--']); commit(boundary, 'main-work', NOW - DAY); git(boundary, ['branch', 'alpha'])
  git(boundary, ['checkout', '-q', '-b', 'stale', 'main~1']); commit(boundary, 'stale-work', NOW - DAY - 1000); git(boundary, ['checkout', '-q', 'main', '--'])
  assert.deepEqual(parseOutput(await makeTool({ agentCwd: boundary }).call({ days: 1 })).branches.map(branch => branch.name), ['alpha', 'main', 'zeta'])
})

test('days 与路径参数非法时返回中文参数错误文本而不抛，且不执行 git', async () => {
  let gitCalls = 0
  const { call } = makeTool({ runGit: async () => { gitCalls += 1; return '' } })
  for (const days of [0, 366, 1.5, '7', null]) assert.match(await call({ workspace_path: process.cwd(), days }), /参数非法.*days/, String(days))
  for (const workspacePath of ['', '   ', 42]) assert.match(await call({ workspace_path: workspacePath }), /参数非法.*workspace_path/, String(workspacePath))
  assert.match(await call({ workspace_id: '   ' }), /参数非法/)
  assert.match(await call({ workspace_path: process.cwd(), cwd: process.cwd() }), /参数非法.*cwd/)
  assert.equal(gitCalls, 0)
})

test('workspace_path：绝对路径、相对会话有效 cwd（workingDirectory 优先于 header.cwd）与默认 cwd 都解析到同一规范化工作区', async t => {
  const parent = tempDir(t); const repo = join(parent, 'project'); mkdirSync(repo); initRepo(repo); commit(repo, 'main-work', NOW - 30 * 60_000)
  const other = tempDir(t); const expected = normalized(repo)
  const cases = [
    [{ agentCwd: other }, { workspace_path: repo }],
    [{ agentCwd: parent }, { workspace_path: 'project' }],
    [{ agentCwd: other, workingDirectory: parent }, { workspace_path: 'project' }],
    [{ agentCwd: repo }, {}],
    [{ agentCwd: other, workingDirectory: repo }, {}],
  ]
  for (const [options, args] of cases) {
    const out = parseOutput(await makeTool(options).call(args))
    assert.deepEqual([out.workspace, out.branches.map(branch => branch.name)], [expected, ['main']], JSON.stringify(args))
  }
})

test('workspace_id：registry.list 经默认环境主目录或旧 row.path 查询；未知 id/registry 缺失/ctx.get 缺失可读报错且路径调用可用；id 与 path 一致才放行', async t => {
  const repo = tempDir(t); initRepo(repo); commit(repo, 'main-work', NOW - 30 * 60_000)
  const registry = { list: () => [{ id: 'ws-one', title: 'one', defaultEnvironmentId: 'env-one' }], environments: { mainDirectory: (id: string) => id === 'env-one' ? repo : undefined } }
  const { call } = makeTool({ registry })
  const byId = parseOutput(await call({ workspace_id: 'ws-one' }))
  assert.deepEqual([byId.workspace, byId.branches.map(branch => branch.name)], [normalized(repo), ['main']])
  const legacy = makeTool({ registry: { list: () => [{ id: 'ws-legacy', title: 'legacy', path: repo }] } })
  assert.equal(parseOutput(await legacy.call({ workspace_id: 'ws-legacy' })).workspace, normalized(repo))
  assert.match(await call({ workspace_id: 'ws-missing' }), /未知工作区.*ws-missing.*workspace_path/)
  const { call: noRegistry } = makeTool({})
  assert.match(await noRegistry({ workspace_id: 'ws-one' }), /workspaceRegistry 不可用.*workspace_path/)
  assert.equal(parseOutput(await noRegistry({ workspace_path: repo })).workspace, normalized(repo))
  const bareCall = async (args: unknown): Promise<string> => String(await createActiveBranchesTool(asContext({}), { now: () => NOW }).execute(args, { agent: undefined } as unknown as ToolRunContext))
  assert.match(await bareCall({ workspace_id: 'ws-one' }), /workspaceRegistry 不可用/)
  assert.equal(parseOutput(await bareCall({ workspace_path: repo })).workspace, normalized(repo))

  const parent = tempDir(t); const project = join(parent, 'project'); mkdirSync(project); initRepo(project); commit(project, 'main-work', NOW - 30 * 60_000)
  const pair = makeTool({ registry: { list: () => [{ id: 'ws-one', title: 'one', defaultEnvironmentId: 'env-one' }], environments: { mainDirectory: (id: string) => id === 'env-one' ? project : undefined } }, agentCwd: parent })
  for (const path of [project, 'project']) assert.equal(parseOutput(await pair.call({ workspace_id: 'ws-one', workspace_path: path })).workspace, normalized(project))
  assert.match(await pair.call({ workspace_id: 'ws-one', workspace_path: tempDir(t) }), /workspace_id.*workspace_path.*不一致/)
})

test('路径与 git 失败都返回可读中文错误文本而不抛栈：不存在/非目录/非 git；ENOENT、超时、非零退出经 runner seam 映射', async t => {
  const dir = tempDir(t); const { call } = makeTool()
  assert.match(await call({ workspace_path: join(dir, 'does-not-exist') }), /路径不存在/)
  const file = join(dir, 'plain.txt'); writeFileSync(file, 'x\n')
  assert.match(await call({ workspace_path: file }), /不是目录/)
  const notGit = await call({ workspace_path: dir })
  assert.match(notGit, /workspace_active_branches 失败.*不是 git 仓库/)
  assert.equal(notGit.includes('    at '), false)
  const cases: Array<{ label: string; fail: unknown; expected: RegExp }> = [
    { label: 'ENOENT', fail: { code: 'ENOENT', message: 'spawn git ENOENT' }, expected: /未找到 git 可执行文件/ },
    { label: 'killed', fail: { killed: true, signal: 'SIGTERM', message: 'killed' }, expected: /超时/ },
    { label: 'ETIMEDOUT', fail: { code: 'ETIMEDOUT', message: 'timeout' }, expected: /超时/ },
    { label: 'exit-128', fail: { code: 128, stderr: 'fatal: bad object HEAD\nmore detail', message: 'Command failed' }, expected: /bad object HEAD/ },
  ]
  for (const item of cases) assert.match(await makeTool({ runGit: async () => { throw item.fail } }).call({ workspace_path: dir }), item.expected, item.label)
})

test('linked worktree：被检出的分支带规范化路径且不排除，主检出分支无 worktreePath；从 linked 调用不误标主检出', async t => {
  const repo = tempDir(t); initRepo(repo); commit(repo, 'main-work', NOW - 2 * DAY)
  const linked = join(repo, '.agents', 'worktrees', 'feat-live'); mkdirSync(dirname(linked), { recursive: true })
  git(repo, ['worktree', 'add', '-q', '-b', 'feat/live', linked]); commit(linked, 'live-work', NOW - DAY)
  const { call } = makeTool()
  const expectedBranches = [
    { name: 'feat/live', lastCommitAt: new Date(NOW - DAY).toISOString(), worktreePath: normalized(linked) },
    { name: 'main', lastCommitAt: new Date(NOW - 2 * DAY).toISOString() },
  ]
  assert.deepEqual(parseOutput(await call({ workspace_path: repo, days: 7 })), { workspace: normalized(repo), branches: expectedBranches })
  assert.deepEqual(parseOutput(await call({ workspace_path: linked, days: 7 })), { workspace: normalized(linked), branches: expectedBranches })
})

const makeManyBranches = (t: { after(fn: () => void): void }, count: number): string => {
  const repo = tempDir(t); initRepo(repo); commit(repo, 'root', NOW - 400 * DAY)
  const rootSha = git(repo, ['rev-parse', 'HEAD']).trim(), treeSha = git(repo, ['rev-parse', `${rootSha}^{tree}`]).trim()
  for (let index = 0; index < count; index += 1) {
    const name = `b${String(index + 1).padStart(2, '0')}`
    const sha = execFileSync('git', ['-C', repo, 'commit-tree', treeSha, '-p', rootSha, '-m', name], { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...dateEnv(NOW - index * 60_000) }, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    git(repo, ['update-ref', `refs/heads/${name}`, sha])
  }
  return repo
}
test('上限 50：51 个匹配只返回最新 50 个并带 truncated: true，恰好 50 个不出现该字段', async t => {
  const over = parseOutput(await makeTool({ agentCwd: makeManyBranches(t, 51) }).call({ days: 1 }))
  assert.deepEqual([over.truncated, over.branches.map(branch => branch.name)], [true, Array.from({ length: 50 }, (_, index) => `b${String(index + 1).padStart(2, '0')}`)])
  const exact = parseOutput(await makeTool({ agentCwd: makeManyBranches(t, 50) }).call({ days: 1 }))
  assert.deepEqual([exact.branches.length, 'truncated' in exact], [50, false])
})
