import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  appendSentinelBinding, dispatchWatermarkFromEvents, latestBindingsByTarget, readSentinelBindings, sentinelBindingsPath,
} from '../../src/guard/dispatch-ledger.ts'
import { readSentinelStore, sentinelStorePath, writeSentinelStore } from '../../src/sentinel/sentinel-state.ts'
import { defaultState, peekStateAt, readStateAt, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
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

test('私有状态 v1：旧文件含已删诊断字段仍可读；错误、退避、指纹、小时窗口与心跳保留，重写后剥离旧键', () => {
  const home = tempDir('orch-sentinel-legacy-v1-')
  const path = sentinelStorePath({ DSH_HOME: home })
  mkdirSync(join(path, '..'), { recursive: true })
  const target = {
    bindingId: 'b', goalRevision: 'r', firstSeenAt: 1, lastSeenAt: 2, lastAuditAt: 8, lastAuditedProgressSeq: 6, lastProgressSeq: 4, lastProgressAt: 4,
    stallAudited: true, failures: 2, backoffUntil: 99, lastError: { at: 7, code: 'timeout', message: '审视超时' },
    lastAuditFinishedAt: 8, lastAuditOutcome: { outcome: 'qualified-deferred', findingCount: 2, reason: 'window' },
    lastNoticeAt: [1, 5], categoryNotices: { instruction: 1 }, fingerprints: [{ hash: 'fp-1', at: 1 }],
    heartbeat: { dispatchedAt: 0, lastReportSeq: 1, lastReportAt: 2, lastProgressSeq: 4, lastProgressAt: 4, lastProgressRemindedSeq: 0, stallNotified: true, notices: 2, lastNoticeAt: 5, lastNoticeKind: 'stall' },
  }
  const legacyText = `${JSON.stringify({ version: 1, audits: [1, 5], targets: { t: target }, updatedAt: 9 })}\n`
  writeFileSync(path, legacyText, 'utf8')
  const store = readSentinelStore(path)
  assert.equal(store.version, 1)
  assert.deepEqual(store.audits, [1, 5])
  const restored = store.targets.t!
  assert.equal(Object.hasOwn(restored, 'lastAuditOutcome'), false, '已删诊断键被忽略')
  assert.equal(Object.hasOwn(restored, 'lastAuditFinishedAt'), false)
  assert.deepEqual(restored.lastError, { at: 7, code: 'timeout', message: '审视超时' })
  assert.deepEqual([restored.failures, restored.backoffUntil, restored.lastAuditAt, restored.lastAuditedProgressSeq, restored.stallAudited], [2, 99, 8, 6, true])
  assert.deepEqual(restored.lastNoticeAt, [1, 5])
  assert.deepEqual(restored.categoryNotices, { instruction: 1 })
  assert.deepEqual(restored.fingerprints, [{ hash: 'fp-1', at: 1 }])
  assert.deepEqual(restored.heartbeat, target.heartbeat)
  assert.equal(readFileSync(path, 'utf8'), legacyText, '读取不改写旧文件')
  writeSentinelStore(path, store)
  const rewritten = readFileSync(path, 'utf8')
  assert.equal(rewritten.includes('lastAuditOutcome'), false)
  assert.equal(rewritten.includes('lastAuditFinishedAt'), false)
  assert.deepEqual(readSentinelStore(path).targets.t?.lastError, target.lastError, '重写后仍保留失败原因')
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
