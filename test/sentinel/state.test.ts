import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  appendSentinelBinding, dispatchWatermarkFromEvents, latestBindingsByTarget, readSentinelBindings, sentinelBindingsPath,
} from '../../src/dispatch-ledger.ts'
import { readSentinelStore, sentinelStorePath, writeSentinelReport, writeSentinelStore } from '../../src/sentinel-state.ts'
import { defaultState, peekStateAt, readStateAt, stateFileForRoot, writeStateAt } from '../../src/state.ts'
import { tempDir } from '../helpers.ts'

test('账本：追加式 JSONL、半行与坏行容错、新记录不粘在半行上；按目标取最后派发', () => {
  const home = tempDir('orch-sentinel-state-')
  const env = { DSH_HOME: home }
  const path = sentinelBindingsPath(env)
  const first = appendSentinelBinding({ sourceSessionId: 'a', targetSessionId: 't', targetSeqAtDispatch: 3, dispatchedAt: 100, bindingId: 'b1' }, env)
  assert.equal(path, join(home, 'state', 'orchestrator', 'sentinel-bindings.jsonl'))
  assert.equal(first.bindingId, 'b1')
  writeFileSync(path, '{"bindingId":"half', { encoding: 'utf8', flag: 'a' })
  const second = appendSentinelBinding({ sourceSessionId: 'a2', targetSessionId: 't', targetSeqAtDispatch: 8, dispatchedAt: 200, bindingId: 'b2' }, env)
  appendSentinelBinding({ sourceSessionId: 'a', targetSessionId: 't', targetSeqAtDispatch: 9, dispatchedAt: 200, bindingId: 'b3' }, env)
  appendSentinelBinding({ sourceSessionId: 'a', targetSessionId: 'other', targetSeqAtDispatch: 0, dispatchedAt: 150, bindingId: 'b4' }, env)
  const read = readSentinelBindings(path)
  assert.deepEqual(read.map(item => item.bindingId), ['b1', 'b2', 'b3', 'b4'])
  assert.equal(second.targetSeqAtDispatch, 8)
  const latest = latestBindingsByTarget(read)
  assert.equal(latest.get('t')?.bindingId, 'b3', '同一毫秒按账本靠后者')
  assert.equal(latest.get('other')?.bindingId, 'b4')
  assert.deepEqual(readSentinelBindings(join(home, 'missing.jsonl')), [])
})

test('账本：派发边界取最后一条 inbox splice 的下一序号；无 splice 时取日志末尾之后', () => {
  assert.equal(dispatchWatermarkFromEvents([]), 0)
  assert.equal(dispatchWatermarkFromEvents([
    { seq: 0, type: 'user/message' }, { seq: 1, type: 'agent/inbox/spliced' }, { seq: 2, type: 'agent/inbox/spliced' },
  ]), 3)
  assert.equal(dispatchWatermarkFromEvents([{ seq: 0, type: 'user/message' }, { seq: 1, type: 'assistant/message' }]), 2)
  assert.equal(dispatchWatermarkFromEvents([{ seq: 'bad' }, null, { seq: 4, type: 'x' }]), 5)
})

test('私有状态：原子写入可读回；损坏/半写状态回默认且不抛', () => {
  const home = tempDir('orch-sentinel-home-')
  const path = sentinelStorePath({ DSH_HOME: home })
  writeSentinelStore(path, { version: 1, audits: [10], targets: {}, updatedAt: 10 })
  assert.deepEqual(readSentinelStore(path).audits, [10])
  assert.equal(readdirSync(join(path, '..')).some(name => name.endsWith('.tmp')), false, 'rename 后不遗留临时文件')
  writeFileSync(path, '{"version":1,"audits":[', 'utf8')
  assert.deepEqual(readSentinelStore(path), { version: 1, audits: [], targets: {} })
  assert.deepEqual(readSentinelStore(join(home, 'none.json')), { version: 1, audits: [], targets: {} })
})

test('报告：独占创建不覆盖已有文件，重名自动换后缀，返回相对目标根路径', () => {
  const root = tempDir('orch-sentinel-reports-')
  const first = writeSentinelReport(root, '第一份', 2000, () => 'abcd1234')
  const second = writeSentinelReport(root, '第二份', 2000, () => 'abcd1234')
  assert.notEqual(first.absolutePath, second.absolutePath)
  assert.ok(first.relativePath.startsWith('.dsh-orch/reports/sentinel-'))
  assert.match(first.relativePath, /^\.dsh-orch\/reports\/sentinel-\d{8}T\d{6}\d{3}Z-abcd1234\.md$/)
  assert.equal(readFileSync(first.absolutePath, 'utf8'), '第一份')
  assert.equal(readFileSync(second.absolutePath, 'utf8'), '第二份')
  assert.equal(readdirSync(join(root, '.dsh-orch', 'reports')).length, 2)
  const heartbeat = writeSentinelReport(root, '心跳报告', 2000, () => 'beef0011', 'heartbeat')
  assert.match(heartbeat.relativePath, /^\.dsh-orch\/reports\/heartbeat-19700101T000002000Z-beef0011\.md$/)
  assert.equal(readFileSync(heartbeat.absolutePath, 'utf8'), '心跳报告')
})

test('私有状态 v1：heartbeat 为可选兼容字段；缺失按默认次数 0/未催停滞，旧状态仍可读', () => {
  const home = tempDir('orch-sentinel-heartbeat-state-')
  const path = sentinelStorePath({ DSH_HOME: home })
  const baseTarget = { bindingId: 'b', goalRevision: 'r', firstSeenAt: 1, lastSeenAt: 2 }
  writeSentinelStore(path, { version: 1, audits: [], targets: { legacy: baseTarget }, updatedAt: 2 } as never)
  let store = readSentinelStore(path)
  assert.equal(store.version, 1)
  assert.equal(store.targets.legacy?.heartbeat, undefined)
  writeSentinelStore(path, { version: 1, audits: [], targets: { legacy: { ...baseTarget, heartbeat: { notices: 2 } } }, updatedAt: 2 } as never)
  store = readSentinelStore(path)
  assert.equal(store.targets.legacy?.heartbeat?.notices, 2)
  assert.equal(store.targets.legacy?.heartbeat?.stallNotified, false, '默认字段补齐')
})

test('目标 state.json 纯窥视：损坏返回不可判定，不回落默认、不改名、不写盘', () => {
  const root = tempDir('orch-sentinel-peek-')
  const path = stateFileForRoot(root)
  assert.equal(peekStateAt(path), undefined, '缺失不可判定')
  assert.equal(existsSync(path), false)
  mkdirSync(join(root, '.dsh-orch'), { recursive: true })
  writeSentinelState(path)
  assert.equal(peekStateAt(path)?.active, true)
  writeFileSync(path, '{"version":1,"active":', 'utf8')
  assert.equal(peekStateAt(path), undefined)
  assert.equal(readFileSync(path, 'utf8'), '{"version":1,"active":', '被窥视损坏文件保持原样')
  assert.deepEqual(readdirSync(join(root, '.dsh-orch')), ['state.json'])
  writeFileSync(path, '{"version":1,"active":false}', 'utf8')
  assert.equal(peekStateAt(path), undefined, '缺必填字段同样不可判定')
  // 两套读取语义独立：读改写的 readStateAt 仍承担坏文件留证恢复，窥视不参与。
  const recovered = readStateAt(path, 777)
  assert.equal(recovered.active, false)
  assert.equal(existsSync(`${path}.corrupt-777`), true)
})

function writeSentinelState(path: string): void {
  writeStateAt(path, { ...defaultState(1), active: true, phase: 'execute' })
}
