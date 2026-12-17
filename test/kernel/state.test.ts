import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  defaultState, findRepoRoot, findStateRoot, isLinkedWorktreeRoot, readStateAt, stateFileForRoot, updateStateAt,
  writeStateAt,
} from '../../src/state.ts'
import { tempDir } from '../helpers.ts'

const makeRepo = (): string => {
  const repo = join(tempDir('orch-kernel-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  return repo
}

test('findRepoRoot：从深层目录向上找到 .git；没有 .git 时退回起始目录', () => {
  const repo = makeRepo()
  const deep = join(repo, 'packages', 'app', 'src')
  mkdirSync(deep, { recursive: true })
  assert.equal(findRepoRoot(deep), repo)
  const bare = tempDir('orch-kernel-bare-')
  assert.equal(findRepoRoot(bare), bare)
})

test('findStateRoot：普通仓库与 linked worktree 都返回当前检出根，不折回主仓', () => {
  const repo = makeRepo()
  assert.equal(findStateRoot(repo), repo)
  const wt = join(repo, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(repo, '.git', 'worktrees', 'wt-1'), { recursive: true })
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(wt, '.git'), 'gitdir: ../../../.git/worktrees/wt-1\n', 'utf8')
  assert.notEqual(findStateRoot(wt), repo)
  assert.equal(findStateRoot(wt), wt)
  assert.equal(findStateRoot(join(wt, 'src', 'deep')), wt)
  const bare = tempDir('orch-kernel-bare-')
  assert.equal(findStateRoot(bare), bare)
})

test('isLinkedWorktreeRoot：只认指向 .git/worktrees/<name> 的 .git 文件；主仓、普通目录与畸形指针都不算', () => {
  const repo = makeRepo()
  assert.equal(isLinkedWorktreeRoot(repo), false)
  const wt = join(repo, '.agents', 'worktrees', 'wt-1')
  mkdirSync(wt, { recursive: true })
  assert.equal(isLinkedWorktreeRoot(wt), false)
  writeFileSync(join(wt, '.git'), 'gitdir: ../../../.git/worktrees/wt-1\n', 'utf8')
  assert.equal(isLinkedWorktreeRoot(wt), true)
  writeFileSync(join(wt, '.git'), 'not a gitdir pointer\n', 'utf8')
  assert.equal(isLinkedWorktreeRoot(wt), false)
  const bare = tempDir('orch-kernel-bare-')
  assert.equal(isLinkedWorktreeRoot(bare), false)
})

test('状态读写：缺文件回落默认值，写入后可完整读回', () => {
  const repo = makeRepo()
  const path = stateFileForRoot(repo)
  const missing = readStateAt(path, 7)
  assert.deepEqual(missing, defaultState(7))
  assert.equal(missing.active, false)
  assert.equal(missing.phase, 'idle')
  assert.deepEqual(missing.violations, [])
  assert.equal('writeScopes' in missing, false, '默认状态不得保留第二份写域')

  const state = { ...defaultState(1), active: true, phase: 'execute' as const }
  writeStateAt(path, state)
  assert.deepEqual(readStateAt(path), state)
  assert.match(readFileSync(path, 'utf8'), /"phase": "execute"/)
  assert.equal(readFileSync(path, 'utf8').includes('writeScopes'), false)
})

test('旧状态文件缺少 violations 时按默认空列表读取，受保护分支违规记录可往返', () => {
  const repo = makeRepo()
  const path = stateFileForRoot(repo)
  mkdirSync(join(repo, '.dsh-orch'), { recursive: true })
  const { violations: _violations, ...legacy } = defaultState(1)
  writeFileSync(path, JSON.stringify(legacy), 'utf8')
  assert.deepEqual(readStateAt(path).violations, [])
  const recorded = {
    ...defaultState(1),
    violations: [{ time: 9, agent: 'orch-executor（e-1）', paths: ['src/a.ts'], reason: 'protected-branch' as const }],
  }
  writeStateAt(path, recorded)
  assert.deepEqual(readStateAt(path).violations, recorded.violations)
})

test('旧状态里的写域违规历史被丢弃：outside-scope/readonly-repo-state 不复活，受保护分支记录保留', () => {
  const repo = makeRepo()
  const path = stateFileForRoot(repo)
  mkdirSync(join(repo, '.dsh-orch'), { recursive: true })
  const legacy = {
    ...defaultState(1), active: true, phase: 'execute',
    violations: [
      { time: 3, agent: 'orch-executor（e-1）', paths: ['docs/a.md'], reason: 'outside-scope' },
      { time: 4, agent: 'orch-explorer（x-1）', paths: ['HEAD'], reason: 'readonly-repo-state' },
      { time: 5, agent: 'orch-executor（e-1）', paths: ['src/a.ts'], reason: 'protected-branch' },
    ],
  }
  writeFileSync(path, JSON.stringify(legacy), 'utf8')
  const state = readStateAt(path)
  assert.equal(state.active, true, '旧写域历史不使整份状态损坏回落')
  assert.deepEqual(state.violations, [{ time: 5, agent: 'orch-executor（e-1）', paths: ['src/a.ts'], reason: 'protected-branch' }])
})

test('updateStateAt：更新体只改业务字段，version/updatedAt 统一收口', () => {
  const repo = makeRepo()
  const path = stateFileForRoot(repo)
  const next = updateStateAt(path, state => ({ ...state, active: true, phase: 'verify' }), 42)
  assert.equal(next.version, 1)
  assert.equal(next.updatedAt, 42)
  assert.equal(next.active, true)
  assert.equal(next.phase, 'verify')
  assert.equal(readStateAt(path).phase, 'verify')
})

test('损坏状态：改名留证并回落默认值，不抛错', () => {
  const repo = makeRepo()
  const path = stateFileForRoot(repo)
  mkdirSync(join(repo, '.dsh-orch'), { recursive: true })
  writeFileSync(path, '{not json', 'utf8')
  const state = readStateAt(path, 99)
  assert.deepEqual(state, defaultState(99))
  const files = readdirSync(join(repo, '.dsh-orch'))
  assert.ok(files.some(file => file.startsWith('state.json.corrupt-99')), files.join(','))
})

test('旧状态残留 writeScopes 可读但被忽略，不回写、不迁移为第二份状态', () => {
  const repo = makeRepo()
  const path = stateFileForRoot(repo)
  mkdirSync(join(repo, '.dsh-orch'), { recursive: true })
  const legacy = {
    ...defaultState(1), active: true, phase: 'execute',
    writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }],
  }
  writeFileSync(path, JSON.stringify(legacy), 'utf8')
  const state = readStateAt(path)
  assert.equal(state.active, true)
  assert.equal('writeScopes' in state, false)
  assert.equal(readFileSync(path, 'utf8').includes('writeScopes'), true, '只读窥视不迁移旧文件')
  updateStateAt(path, current => ({ ...current, phase: 'verify' }), 9)
  assert.equal(readFileSync(path, 'utf8').includes('writeScopes'), false, '下次写入自然丢弃残留')
  assert.equal(readStateAt(path).phase, 'verify')
})

test('zod 边界：非法阶段与错误字段类型回落默认值', () => {
  const poisoned = { ...defaultState(1), active: 'yes' }
  assert.equal(readStateAt((() => {
    const repo = makeRepo()
    const path = stateFileForRoot(repo)
    mkdirSync(join(repo, '.dsh-orch'), { recursive: true })
    writeFileSync(path, JSON.stringify(poisoned), 'utf8')
    return path
  })()).active, false)
})
