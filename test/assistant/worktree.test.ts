import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { activeWriteSessionsIn, recentBranches, type AgentHeaderLike, type AgentLike } from '../../src/worktree.ts'

const agent = (id: string, header: AgentHeaderLike, status = 'running'): AgentLike =>
  ({ id, status, session: { header } })

const tempDir = (t: { after(fn: () => void): void }): string => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-worktree-'))
  t.after(() => {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    } catch {
      // 临时目录残留由系统清理，不作为测试失败。
    }
  })
  return dir
}

test('同仓根的运行中顶层写会话算冲突；只读 preset、子代理与空闲会话不计', t => {
  const root = tempDir(t)
  mkdirSync(join(root, '.git'))
  const other = tempDir(t)
  const agents = [
    agent('writer-1', { cwd: root, agentPreset: 'orch-executor' }),
    agent('coordinator', { cwd: root, agentPreset: 'orch-coordinator' }, 'idle'),
    agent('child', { cwd: root, parentSession: 'coordinator', origin: 'subagent', agentPreset: 'orch-executor' }),
    agent('reader-1', { cwd: root, agentPreset: 'orch-explorer' }),
    agent('idle-writer', { cwd: root, agentPreset: 'orch-executor' }, 'idle'),
    agent('writer-2', { cwd: other, agentPreset: 'orch-executor' }),
  ]
  assert.deepEqual(activeWriteSessionsIn(agents, root, []).map(row => row.id), ['writer-1', 'coordinator'])
})

test('非 git 路径按规范化路径匹配，排除调用方自身', t => {
  const root = tempDir(t)
  const agents = [agent('writer-1', { cwd: root, agentPreset: 'orch-executor' })]
  assert.equal(activeWriteSessionsIn(agents, root, []).length, 1)
  assert.equal(activeWriteSessionsIn(agents, root, ['writer-1']).length, 0)
})

test('recentBranches 按近 7 日提交时间排序，并排除已检出到 linked worktree 的分支', async t => {
  const repo = tempDir(t)
  const git = (args: readonly string[], date: string): void => {
    execFileSync('git', ['-C', repo, ...args], {
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
        GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
        GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date,
      },
      stdio: 'ignore',
    })
  }
  const commit = (name: string, daysAgo: number): void => {
    writeFileSync(join(repo, name), `${name}\n`)
    const date = new Date(Date.now() - daysAgo * 86_400_000).toISOString()
    git(['add', name], date)
    git(['commit', '-m', name], date)
  }
  git(['init', '-b', 'main'], new Date().toISOString())
  commit('base.txt', 6)
  git(['checkout', '-b', 'older'], new Date().toISOString())
  commit('older.txt', 3)
  git(['checkout', '-b', 'newer'], new Date().toISOString())
  commit('newer.txt', 1)
  git(['checkout', 'main'], new Date().toISOString())
  commit('main-new.txt', 2)
  git(['worktree', 'add', '-b', 'feat/live', join(repo, '.agents', 'worktrees', 'feat-live')], new Date().toISOString())
  const branches = await recentBranches(repo, Date.now())
  assert.deepEqual(branches?.map(branch => branch.name), ['newer', 'main', 'older'])
})
