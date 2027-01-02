import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { defaultState, findRepoRoot, findStateRoot, isLinkedWorktreeRoot, readStateAt, stateFileForRoot, updateStateAt, writeStateAt, type OrchState } from '../../src/guard/state.ts'
import { tempDir } from '../helpers.ts'
const makeRepo = (): string => { const repo = tempDir('orch-kernel-'); mkdirSync(join(repo, '.git'), { recursive: true }); return repo }
const literal = (updatedAt: number): OrchState => ({ version: 1, active: false, phase: 'idle', requireWorktreeOnParallel: true, evidence: [], violations: [], updatedAt })
const seed = (path: string, value: unknown): void => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value), 'utf8') }
test('检出根定位：从深层向上找 .git，linked worktree 与普通目录各自为根，isLinkedWorktreeRoot 只认规范指针', () => {
  const repo = makeRepo()
  const deep = join(repo, 'packages', 'app', 'src')
  mkdirSync(deep, { recursive: true })
  assert.equal(findRepoRoot(deep), repo)
  assert.equal(findStateRoot(repo), repo)
  const wt = join(repo, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(repo, '.git', 'worktrees', 'wt-1'), { recursive: true })
  mkdirSync(wt, { recursive: true })
  assert.equal(isLinkedWorktreeRoot(repo), false)
  assert.equal(isLinkedWorktreeRoot(wt), false)
  writeFileSync(join(wt, '.git'), 'gitdir: ../../../.git/worktrees/wt-1\n', 'utf8')
  assert.equal(isLinkedWorktreeRoot(wt), true)
  assert.notEqual(findStateRoot(wt), repo)
  assert.equal(findStateRoot(wt), wt)
  assert.equal(findStateRoot(join(wt, 'src', 'deep')), wt)
  writeFileSync(join(wt, '.git'), 'not a gitdir pointer\n', 'utf8')
  assert.equal(isLinkedWorktreeRoot(wt), false)
  const bare = tempDir('orch-kernel-bare-')
  assert.deepEqual([findRepoRoot(bare), findStateRoot(bare), isLinkedWorktreeRoot(bare)], [bare, bare, false])
})
test('状态读写与残留字段：缺文件回落字面默认值，写入读回且 updateStateAt 收口；残留 writeScopes 只读忽略、下次更新丢弃', () => {
  const repo = makeRepo(), path = stateFileForRoot(repo)
  assert.deepEqual(readStateAt(path, 7), literal(7))
  const state: OrchState = { ...literal(1), active: true, phase: 'execute' }
  writeStateAt(path, state)
  assert.deepEqual(readStateAt(path), state)
  assert.match(readFileSync(path, 'utf8'), /"phase": "execute"/)
  assert.equal(readFileSync(path, 'utf8').includes('writeScopes'), false)
  const next = updateStateAt(path, s => ({ ...s, active: true, phase: 'verify' }), 42)
  assert.deepEqual([next.version, next.updatedAt, next.active, next.phase, readStateAt(path).phase], [1, 42, true, 'verify', 'verify'])
  seed(path, { ...defaultState(1), active: true, phase: 'execute', writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  assert.equal(readStateAt(path).active, true)
  assert.equal('writeScopes' in readStateAt(path), false)
  assert.equal(readFileSync(path, 'utf8').includes('writeScopes'), true, '只读窥视不迁移旧文件')
  updateStateAt(path, current => ({ ...current, phase: 'verify' }), 9)
  assert.equal(readFileSync(path, 'utf8').includes('writeScopes'), false, '下次写入自然丢弃残留')
  assert.equal(readStateAt(path).phase, 'verify')
})
test('旧状态兼容：缺 violations 读为空列表且违规往返；缺 taskBoundary 不伪造水位、不丢证据；损坏 JSON 改名回落并留证', () => {
  const repo = makeRepo(), path = stateFileForRoot(repo)
  const { violations: _violations, ...legacy } = defaultState(1)
  seed(path, legacy)
  assert.deepEqual(readStateAt(path).violations, [])
  const recorded: OrchState = { ...defaultState(1), violations: [{ time: 9, agent: 'orch-executor（e-1）', paths: ['src/a.ts'], reason: 'outside-scope' }] }
  writeStateAt(path, recorded)
  assert.deepEqual(readStateAt(path).violations, recorded.violations)
  seed(path, {
    version: 1, active: true, phase: 'execute', requireWorktreeOnParallel: true,
    evidence: [{ command: 'pnpm test', at: 3, exitCode: 0, stale: false }], violations: [], updatedAt: 1,
  })
  const state = readStateAt(path)
  assert.deepEqual([state.active, state.taskBoundary, state.evidence[0]?.command], [true, undefined, 'pnpm test'])
  updateStateAt(path, current => ({ ...current, phase: 'verify' }), 9)
  assert.deepEqual([readStateAt(path).phase, readStateAt(path).taskBoundary], ['verify', undefined])
  seed(path, '{not json')
  assert.deepEqual(readStateAt(path, 99), literal(99))
  const files = readdirSync(join(repo, '.dsh-orch'))
  assert.ok(files.some(file => file.startsWith('state.json.corrupt-99')), files.join(','))
  for (const poisoned of [{ ...defaultState(1), active: 'yes' }, { ...defaultState(1), active: true, phase: 'bogus' }]) {
    seed(path, poisoned)
    assert.deepEqual(readStateAt(path, 1), literal(1), JSON.stringify(poisoned))
  }
})
