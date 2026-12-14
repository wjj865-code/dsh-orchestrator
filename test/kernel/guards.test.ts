import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  branchOf, guardExecution, isDestructiveShell, pathWithin, writePathsOf,
} from '../../src/guards.ts'
import type { GuardExecution } from '../../src/guards.ts'
import { defaultState } from '../../src/state.ts'
import type { OrchState } from '../../src/state.ts'
import { tempDir } from '../helpers.ts'

const CONFIG = { protectDefaultBranch: true }

const repoWithBranch = (branch: string): string => {
  const repo = join(tempDir('orch-guard-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, '.git', 'HEAD'), `ref: refs/heads/${branch}\n`, 'utf8')
  return repo
}

const runGit = (repo: string, args: readonly string[]): string => {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

/** 主仓在 main 上有提交，并建一个检出 feat/wt 的 linked worktree。 */
const repoWithLinkedWorktree = (): { repo: string; worktree: string } => {
  const repo = join(tempDir('orch-guard-wt-'), 'repo')
  mkdirSync(repo, { recursive: true })
  runGit(repo, ['init', '-q', '-b', 'main'])
  writeFileSync(join(repo, 'README.md'), '# repo\n', 'utf8')
  runGit(repo, ['add', 'README.md'])
  runGit(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init'])
  const worktree = join(repo, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(repo, '.agents', 'worktrees'), { recursive: true })
  runGit(repo, ['worktree', 'add', '-q', '-b', 'feat/wt', worktree])
  return { repo, worktree }
}

const exec = (preset: string, name: string, args?: unknown, id = 'a-1'): GuardExecution => ({
  name,
  arguments: args,
  agent: { id, session: { id, header: { agentPreset: preset } } },
})

const activeState = (patch: Partial<OrchState> = {}): OrchState => ({
  ...defaultState(1), active: true, phase: 'execute', ...patch,
})

const guard = (execution: GuardExecution, state: OrchState, repo: string, branch = 'feat/x'): string | undefined =>
  guardExecution(execution, CONFIG, { state, root: repo, cwd: repo, branch })

test('名称级边界只声明在预设：协调者的写/Shell/wait_agent 在 guard 里一律放行', () => {
  const repo = repoWithBranch('feat/x')
  for (const name of ['write', 'edit', 'apply_patch', 'bash', 'pwsh', 'wait_agent']) {
    assert.equal(guard(exec('orch-coordinator', name, { path: 'a.ts', command: 'ls' }), activeState(), repo), undefined, name)
  }
})

test('验收者：拒绝写仓/破坏性命令，放行只读命令与测试', () => {
  const repo = repoWithBranch('feat/x')
  const state = activeState()
  assert.equal(guard(exec('orch-verifier', 'write', { path: 'a.ts' }), state, repo), undefined)
  for (const command of ['git commit -m x', 'git push', 'git reset --hard', 'rm -rf src', 'pnpm test > log.txt', 'sed -i s/a/b/ a.ts', 'pnpm install']) {
    assert.match(String(guard(exec('orch-verifier', 'bash', { command }), state, repo)), /只允许读命令/, command)
  }
  for (const command of ['pnpm test', 'pnpm run typecheck', 'node --test test/x.test.ts', 'git status', 'git diff --stat', 'pnpm test 2>&1']) {
    assert.equal(guard(exec('orch-verifier', 'bash', { command }), state, repo), undefined, command)
  }
})

test('执行者主分支保护：开启时拒绝写 main/master，隔离分支与非写工具放行', () => {
  const main = repoWithBranch('main')
  const state = activeState()
  assert.match(String(guard(exec('orch-executor', 'write', { path: 'a.ts' }), state, main, 'main')), /create_worktree/)
  assert.equal(guard(exec('orch-executor', 'read', { path: 'a.ts' }), state, main, 'main'), undefined)
  assert.equal(guard(exec('orch-executor', 'write', { path: 'a.ts' }), state, main, 'feat/x'), undefined)
  const inactive = { ...state, active: false }
  assert.equal(guard(exec('orch-executor', 'write', { path: 'a.ts' }), inactive, main, 'main'), undefined)
  const relaxed = guardExecution(exec('orch-executor', 'write', { path: 'a.ts' }), { protectDefaultBranch: false }, {
    state: { ...state, requireWorktreeOnParallel: false }, root: main, cwd: main, branch: 'main',
  })
  assert.equal(relaxed, undefined)
})

test('执行者：.dsh-orch 里的报告/状态不受主分支保护与写域约束', () => {
  const main = repoWithBranch('main')
  const state = activeState({ writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  assert.equal(guard(exec('orch-executor', 'write', { path: '.dsh-orch/reports/plan.md' }), state, main, 'main'), undefined)
  assert.equal(guard(exec('orch-executor', 'write', { path: join(main, '.dsh-orch', 'reports', 'plan.md') }), state, main, 'main'), undefined)
  assert.match(String(guard(exec('orch-executor', 'write', { path: 'src/a.ts' }), state, main, 'main')), /create_worktree/)
  assert.match(String(guard(exec('orch-executor', 'write', { path: 'docs/report.md' }), state, main, 'feat/x')), /写域越界/)
})

test('写域硬拦截：范围内放行、越界拒绝；没有匹配写域时不限制', () => {
  const repo = repoWithBranch('feat/x')
  const state = activeState({ writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  assert.equal(guard(exec('orch-executor', 'write', { path: 'src/a.ts' }), state, repo), undefined)
  assert.match(String(guard(exec('orch-executor', 'write', { path: 'docs/b.md' }), state, repo)), /写域越界/)
  assert.equal(guard(exec('orch-executor', 'write', { path: 'docs/b.md', file_path: 'docs/b.md' }), activeState(), repo), undefined)
  assert.equal(guard(exec('orch-verifier', 'write', { path: 'docs/b.md' }), state, repo), undefined)
})

test('写域按仓库根解析：子目录相对路径不越界，跨目录逃逸被拒', () => {
  const repo = repoWithBranch('feat/x')
  const state = activeState({ writeScopes: [{ agentId: 'a-1', paths: ['src'] }] })
  const sub = join(repo, 'src')
  mkdirSync(sub, { recursive: true })
  const inScope = guardExecution(exec('orch-executor', 'write', { path: 'a.ts' }), CONFIG, { state, root: repo, cwd: sub, branch: 'feat/x' })
  assert.equal(inScope, undefined)
  const escape = guardExecution(exec('orch-executor', 'write', { path: '../docs/b.md' }), CONFIG, { state, root: repo, cwd: sub, branch: 'feat/x' })
  assert.match(String(escape), /写域越界/)
})

test('apply_patch 从补丁头提取全部目标文件并逐个校验', () => {
  const repo = repoWithBranch('feat/x')
  const state = activeState({ writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const patch = '*** Begin Patch\n*** Update File: src/a.ts\n*** Add File: docs/b.md\n*** End Patch'
  assert.deepEqual(writePathsOf(exec('orch-executor', 'apply_patch', { patch })), ['src/a.ts', 'docs/b.md'])
  const denied = guard(exec('orch-executor', 'apply_patch', { patch }), state, repo)
  assert.match(String(denied), /docs\/b\.md/)
  assert.match(String(denied), /写域越界/)
})

test('worktree 写入按目标检出判分支：主仓 cwd + 绝对 worktree 路径放行', () => {
  const main = repoWithBranch('main')
  const wt = join(main, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(main, '.git', 'worktrees', 'wt-1'), { recursive: true })
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(main, '.git', 'worktrees', 'wt-1', 'HEAD'), 'ref: refs/heads/feat/wt\n', 'utf8')
  writeFileSync(join(wt, '.git'), 'gitdir: ../../../.git/worktrees/wt-1\n', 'utf8')
  const target = join(wt, 'a.ts')
  const denied = guardExecution(exec('orch-executor', 'write', { path: target, file_path: target }), CONFIG, {
    state: activeState(), root: main, cwd: main,
  })
  assert.equal(denied, undefined)
})

test('worktree 内相对 apply_patch 按有效 cwd 判分支：worktree 放行，主仓 cwd 仍拦', () => {
  const { repo, worktree } = repoWithLinkedWorktree()
  assert.equal(branchOf(worktree), 'feat/wt')
  const patch = '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch'
  assert.equal(guardExecution(exec('orch-executor', 'apply_patch', { patch }), CONFIG, {
    state: activeState(), root: repo, cwd: worktree,
  }), undefined)
  assert.match(String(guardExecution(exec('orch-executor', 'apply_patch', { patch }), CONFIG, {
    state: activeState(), root: repo, cwd: repo,
  })), /受保护分支 main/)
  const absolute = `*** Begin Patch\n*** Update File: ${join(worktree, 'src', 'a.ts')}\n*** End Patch`
  assert.equal(guardExecution(exec('orch-executor', 'apply_patch', { patch: absolute }), CONFIG, {
    state: activeState(), root: repo, cwd: repo,
  }), undefined)
})

test('worktree 内写域按目标仓库根解析：scope src 放行，scope docs 仍越界', () => {
  const { repo, worktree } = repoWithLinkedWorktree()
  const patch = '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch'
  const scoped = activeState({ writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  assert.equal(guardExecution(exec('orch-executor', 'apply_patch', { patch }), CONFIG, {
    state: scoped, root: repo, cwd: worktree,
  }), undefined)
  assert.match(String(guardExecution(exec('orch-executor', 'apply_patch', { patch }), CONFIG, {
    state: scoped, root: repo, cwd: repo,
  })), /受保护分支 main/)
  const docsOnly = activeState({ writeScopes: [{ agentPreset: 'orch-executor', paths: ['docs'] }] })
  assert.match(String(guardExecution(exec('orch-executor', 'apply_patch', { patch }), CONFIG, {
    state: docsOnly, root: repo, cwd: worktree,
  })), /写域越界/)
})

test('branchOf：普通仓库读 .git/HEAD，worktree 的 gitdir 指针也能解析', () => {
  const repo = repoWithBranch('main')
  assert.equal(branchOf(repo), 'main')
  const wt = join(repo, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(repo, '.git', 'worktrees', 'wt-1'), { recursive: true })
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(repo, '.git', 'worktrees', 'wt-1', 'HEAD'), 'ref: refs/heads/feat/wt\n', 'utf8')
  writeFileSync(join(wt, '.git'), 'gitdir: ../../../.git/worktrees/wt-1\n', 'utf8')
  assert.equal(branchOf(wt), 'feat/wt')
})

test('pathWithin 与破坏性命令判定是纯函数且区分边界', () => {
  assert.equal(pathWithin('/repo/src', '/repo/src/a.ts'), true)
  assert.equal(pathWithin('/repo/src', '/repo/src'), true)
  assert.equal(pathWithin('/repo/src', '/repo/src-other/a.ts'), false)
  assert.equal(pathWithin('/repo/src', '/repo/docs/a.ts'), false)
  assert.equal(isDestructiveShell('pnpm test'), false)
  assert.equal(isDestructiveShell('git log --oneline -3'), false)
  assert.equal(isDestructiveShell('git commit -m x'), true)
  assert.equal(isDestructiveShell('echo x > out.txt'), true)
  assert.equal(isDestructiveShell('node --test 2>&1'), false)
})
