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

test('执行者主分支保护：编排未开启也生效，只看 protectDefaultBranch，不看兼容字段 requireWorktreeOnParallel', () => {
  const main = repoWithBranch('main')
  const state = activeState()
  const write = exec('orch-executor', 'write', { path: 'a.ts' })
  // 编排开启（active）与直派（inactive）都拒绝写 main/master，文案保留两种 worktree 工具名。
  const activeDenied = String(guard(write, state, main, 'main'))
  assert.match(activeDenied, /受保护分支 main/)
  assert.match(activeDenied, /enter_worktree/)
  assert.match(activeDenied, /create_worktree/)
  const inactive = { ...state, active: false }
  assert.match(String(guard(write, inactive, main, 'main')), /受保护分支 main/)
  assert.match(String(guard(write, inactive, main, 'master')), /受保护分支 master/)
  // 兼容字段不驱动 guard：state 里为 false 仍拦，config 显式 false 时即使 state 为 true 也放行。
  assert.match(String(guard(write, { ...inactive, requireWorktreeOnParallel: false }, main, 'main')), /受保护分支 main/)
  const relaxed = guardExecution(write, { protectDefaultBranch: false }, {
    state: { ...inactive, requireWorktreeOnParallel: true }, root: main, cwd: main, branch: 'main',
  })
  assert.equal(relaxed, undefined)
  // 非主分支与非写工具始终放行。
  assert.equal(guard(write, inactive, main, 'feat/x'), undefined)
  assert.equal(guard(exec('orch-executor', 'read', { path: 'a.ts' }), inactive, main, 'main'), undefined)
})

test('执行者：.dsh-orch 里的报告/状态不受主分支保护与写域约束；写域只在编排开启时校验', () => {
  const main = repoWithBranch('main')
  const state = activeState({ writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const inactive = { ...state, active: false }
  assert.equal(guard(exec('orch-executor', 'write', { path: '.dsh-orch/reports/plan.md' }), inactive, main, 'main'), undefined)
  assert.equal(guard(exec('orch-executor', 'write', { path: join(main, '.dsh-orch', 'reports', 'plan.md') }), inactive, main, 'main'), undefined)
  assert.match(String(guard(exec('orch-executor', 'write', { path: 'src/a.ts' }), inactive, main, 'main')), /enter_worktree/)
  assert.match(String(guard(exec('orch-executor', 'write', { path: 'docs/report.md' }), state, main, 'feat/x')), /写域越界/)
  assert.equal(guard(exec('orch-executor', 'write', { path: 'docs/report.md' }), inactive, main, 'feat/x'), undefined)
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

test('多目标 apply_patch 逐目标判分支：第一目标特性分支放行、第二目标主检出 main 被拒', () => {
  const { repo, worktree } = repoWithLinkedWorktree()
  const patch = `*** Begin Patch\n*** Update File: ${join(worktree, 'src', 'a.ts')}\n*** Update File: ${join(repo, 'src', 'b.ts')}\n*** End Patch`
  const denied = guardExecution(exec('orch-executor', 'apply_patch', { patch }), CONFIG, {
    state: activeState(), root: repo, cwd: repo,
  })
  assert.match(String(denied), /受保护分支 main/)
  assert.match(String(denied), /b\.ts/)
  const featureOnly = `*** Begin Patch\n*** Update File: ${join(worktree, 'src', 'a.ts')}\n*** End Patch`
  assert.equal(guardExecution(exec('orch-executor', 'apply_patch', { patch: featureOnly }), CONFIG, {
    state: activeState(), root: repo, cwd: repo,
  }), undefined)
})

test('detached HEAD 的执行者写目标 fail-closed 拒绝；.dsh-orch 报告仍放行，非 git 目录保持放行', () => {
  const { repo, worktree } = repoWithLinkedWorktree()
  runGit(worktree, ['checkout', '-q', '--detach'])
  assert.equal(branchOf(worktree), undefined)
  const write = exec('orch-executor', 'write', { path: 'a.ts' })
  const denied = guardExecution(write, CONFIG, { state: { ...activeState(), active: false }, root: repo, cwd: worktree })
  assert.match(String(denied), /detached HEAD|HEAD 不可读/)
  assert.match(String(denied), /enter_worktree/)
  assert.match(String(denied), /create_worktree/)
  assert.equal(guardExecution(exec('orch-executor', 'write', { path: '.dsh-orch/reports/plan.md' }), CONFIG, {
    state: activeState(), root: repo, cwd: worktree,
  }), undefined)
  const plain = tempDir('orch-guard-plain-')
  assert.equal(guardExecution(write, CONFIG, { state: activeState(), root: plain, cwd: plain }), undefined)
})

test('git 仓库 HEAD 缺失或损坏时执行者写目标 fail-closed 拒绝（.dsh-orch 仍豁免）', () => {
  for (const head of [undefined, 'garbage\n', 'ref: refs/heads/\n']) {
    const repo = join(tempDir('orch-guard-head-'), 'repo')
    mkdirSync(join(repo, '.git'), { recursive: true })
    if (head !== undefined) writeFileSync(join(repo, '.git', 'HEAD'), head, 'utf8')
    const denied = guardExecution(exec('orch-executor', 'write', { path: 'a.ts' }), CONFIG, {
      state: activeState(), root: repo, cwd: repo,
    })
    assert.match(String(denied), /HEAD 不可读|detached HEAD/, String(head))
    assert.match(String(denied), /create_worktree/)
    assert.equal(guardExecution(exec('orch-executor', 'write', { path: '.dsh-orch/reports/plan.md' }), CONFIG, {
      state: activeState(), root: repo, cwd: repo,
    }), undefined)
  }
})

test('.dsh-orch 豁免只限仓库根与 worktree 根：嵌套 src/.dsh-orch 不豁免；linked worktree 根的报告仍放行', () => {
  const main = repoWithBranch('main')
  const nested = join(main, 'src', '.dsh-orch', 'escape.ts')
  const denied = guardExecution(exec('orch-executor', 'write', { path: nested }), CONFIG, {
    state: activeState(), root: main, cwd: main,
  })
  assert.match(String(denied), /受保护分支 main/)
  assert.equal(guardExecution(exec('orch-executor', 'write', {
    path: join(main, '.dsh-orch', 'reports', 'plan.md'),
  }), CONFIG, { state: activeState(), root: main, cwd: main }), undefined)
  const { repo, worktree } = repoWithLinkedWorktree()
  const scoped = activeState({ writeScopes: [{ agentPreset: 'orch-executor', paths: ['docs'] }] })
  assert.equal(guardExecution(exec('orch-executor', 'write', {
    path: join(worktree, '.dsh-orch', 'reports', 'plan.md'),
  }), CONFIG, { state: scoped, root: repo, cwd: repo }), undefined)
  assert.match(String(guardExecution(exec('orch-executor', 'write', {
    path: join(worktree, 'src', '.dsh-orch', 'escape.ts'),
  }), CONFIG, { state: scoped, root: repo, cwd: repo })), /写域越界/)
})

test('官方补丁语法：缩进 Update/Add/Delete 头与 input 参数仍被提取，main 上单目标被拒', () => {
  const main = repoWithBranch('main')
  const updatePatch = '*** Begin Patch\n  *** Update File: src/a.ts\n@@\n-old\n+new\n*** End Patch'
  assert.deepEqual(writePathsOf(exec('orch-executor', 'apply_patch', { input: updatePatch })), ['src/a.ts'])
  const updateDenied = guardExecution(exec('orch-executor', 'apply_patch', { input: updatePatch }), CONFIG, {
    state: activeState(), root: main, cwd: main,
  })
  assert.match(String(updateDenied), /受保护分支 main/)
  assert.match(String(updateDenied), /src\/a\.ts/)
  const addPatch = '*** Begin Patch\n\t*** Add File: src/new.ts\n+hi\n*** End Patch'
  assert.deepEqual(writePathsOf(exec('orch-executor', 'apply_patch', { input: addPatch })), ['src/new.ts'])
  assert.match(String(guardExecution(exec('orch-executor', 'apply_patch', { input: addPatch }), CONFIG, {
    state: activeState(), root: main, cwd: main,
  })), /受保护分支 main/)
  const deletePatch = '*** Begin Patch\n   *** Delete File: src/old.ts\n*** End Patch'
  assert.deepEqual(writePathsOf(exec('orch-executor', 'apply_patch', { input: deletePatch })), ['src/old.ts'])
  assert.match(String(guardExecution(exec('orch-executor', 'apply_patch', { input: deletePatch }), CONFIG, {
    state: activeState(), root: main, cwd: main,
  })), /受保护分支 main/)
  // 官方 input 与旧 patch 同时存在时取并集，不能只保护其中一个。
  assert.deepEqual(writePathsOf(exec('orch-executor', 'apply_patch', {
    input: '*** Begin Patch\n*** Update File: a.ts\n*** End Patch',
    patch: '*** Begin Patch\n*** Update File: b.ts\n*** End Patch',
  })), ['a.ts', 'b.ts'])
  const contextLike = '*** Begin Patch\n*** Update File: src/a.ts\n *** Update File: docs/b.md\n*** End Patch'
  assert.deepEqual(writePathsOf(exec('orch-executor', 'apply_patch', { input: contextLike })), ['src/a.ts'])
  const heredoc = '<<EOF\n*** Begin Patch\n  *** Update File: src/here.ts\n@@\n-a\n+b\n*** End Patch\nEOF'
  assert.deepEqual(writePathsOf(exec('orch-executor', 'apply_patch', { input: heredoc })), ['src/here.ts'])
  assert.match(String(guardExecution(exec('orch-executor', 'apply_patch', { input: heredoc }), CONFIG, {
    state: activeState(), root: main, cwd: main,
  })), /受保护分支 main/)
})

test('Move to 目的纳入保护与写域：特性 worktree Update 源 + Move to main 被拒，两目标都提取', () => {
  const { repo, worktree } = repoWithLinkedWorktree()
  const source = join(worktree, 'src', 'a.ts')
  const destination = join(repo, 'src', 'moved.ts')
  const patch = `*** Begin Patch\n*** Update File: ${source}\n*** Move to: ${destination}\n@@\n-old\n+new\n*** End Patch`
  const execution = exec('orch-executor', 'apply_patch', { input: patch })
  assert.deepEqual(writePathsOf(execution), [source, destination])
  const denied = guardExecution(execution, CONFIG, { state: activeState(), root: repo, cwd: repo })
  assert.match(String(denied), /受保护分支 main/)
  assert.match(String(denied), /moved\.ts/)
  const scoped = activeState({ writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const relative = '*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: moved/b.ts\n@@\n-old\n+new\n*** End Patch'
  const scopeDenied = guardExecution(exec('orch-executor', 'apply_patch', { input: relative }), CONFIG, {
    state: scoped, root: repo, cwd: worktree,
  })
  assert.match(String(scopeDenied), /写域越界/)
  assert.match(String(scopeDenied), /moved\/b\.ts/)
})

test('补丁有内容但提取不到目标：git 工作区 protect 开启时 fail-closed；空 patch 与非 git 不误伤', () => {
  const main = repoWithBranch('main')
  const malformed = '*** Begin Patch\n*** Rename File: src/a.ts\n*** End Patch'
  for (const name of ['apply_patch', 'applyPatch']) {
    const execution = exec('orch-executor', name, { input: malformed })
    assert.deepEqual(writePathsOf(execution), [])
    const denied = guardExecution(execution, CONFIG, { state: activeState(), root: main, cwd: main })
    assert.match(String(denied), /无法从补丁中解析出任何写入目标/)
    assert.match(String(denied), /enter_worktree/)
    assert.match(String(denied), /create_worktree/)
    assert.equal(guardExecution(execution, { protectDefaultBranch: false }, { state: activeState(), root: main, cwd: main }), undefined)
  }
  assert.match(String(guardExecution(exec('orch-executor', 'apply_patch', { input: 'not a patch at all' }), CONFIG, {
    state: activeState(), root: main, cwd: main,
  })), /无法从补丁中解析/)
  const { repo, worktree } = repoWithLinkedWorktree()
  assert.match(String(guardExecution(exec('orch-executor', 'apply_patch', { input: malformed }), CONFIG, {
    state: activeState(), root: repo, cwd: worktree,
  })), /无法从补丁中解析/)
  for (const empty of ['', '   \n', '*** Begin Patch\n*** End Patch', '*** Begin Patch\n   \n*** End Patch']) {
    const execution = exec('orch-executor', 'apply_patch', { input: empty })
    assert.equal(guardExecution(execution, CONFIG, { state: { ...activeState(), active: false }, root: main, cwd: main }), undefined, JSON.stringify(empty))
  }
  const plain = tempDir('orch-guard-plain-')
  assert.equal(guardExecution(exec('orch-executor', 'apply_patch', { input: malformed }), CONFIG, {
    state: activeState(), root: plain, cwd: plain,
  }), undefined)
})

test('write/edit 收集官方 file_path 与 path：file_path 在 main 被拒，同时含特性分支 path 也不能绕过', () => {
  const { repo, worktree } = repoWithLinkedWorktree()
  const mainTarget = join(repo, 'src', 'b.ts')
  const featureTarget = join(worktree, 'src', 'a.ts')
  for (const name of ['write', 'edit']) {
    const official = exec('orch-executor', name, { file_path: mainTarget })
    assert.match(String(guardExecution(official, CONFIG, { state: activeState(), root: repo, cwd: repo })), /受保护分支 main/)
    const mixed = exec('orch-executor', name, { path: featureTarget, file_path: mainTarget })
    assert.deepEqual(writePathsOf(mixed), [mainTarget, featureTarget])
    const denied = guardExecution(mixed, CONFIG, { state: activeState(), root: repo, cwd: repo })
    assert.match(String(denied), /受保护分支 main/)
    assert.match(String(denied), /b\.ts/)
    const reversed = exec('orch-executor', name, { path: mainTarget, file_path: featureTarget })
    assert.match(String(guardExecution(reversed, CONFIG, { state: activeState(), root: repo, cwd: repo })), /受保护分支 main/)
  }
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
