import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { appendSentinelBinding, dispatchWatermarkFromEvents, latestBindingsByTarget, readSentinelBindings, sentinelBindingsPath } from '../../src/guard/dispatch-ledger.ts'
import { readSentinelStore, sentinelStorePath, writeSentinelStore } from '../../src/sentinel/sentinel-state.ts'
import { defaultState, peekStateAt, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import { tempDir } from '../helpers.ts'

test('账本：追加式 JSONL、半行与坏行容错、新记录不粘半行；按目标取最后派发', () => {
  const home = tempDir('orch-sentinel-state-'), env = { DSH_HOME: home }, path = sentinelBindingsPath(env)
  const append = (bindingId: string, targetSessionId: string, targetSeqAtDispatch: number, dispatchedAt: number) => appendSentinelBinding({ sourceSessionId: 'a', targetSessionId, targetSeqAtDispatch, dispatchedAt, bindingId }, env)
  append('b1', 't', 3, 100); assert.equal(path, join(home, 'state', 'orchestrator', 'sentinel-bindings.jsonl'))
  writeFileSync(path, '{"bindingId":"half', { encoding: 'utf8', flag: 'a' }); assert.equal(append('b2', 't', 8, 200).targetSeqAtDispatch, 8)
  append('b3', 't', 9, 200); append('b4', 'other', 0, 150)
  const read = readSentinelBindings(path), latest = latestBindingsByTarget(read)
  assert.deepEqual(read.map(item => item.bindingId), ['b1', 'b2', 'b3', 'b4'], '坏行/半行不拖累其它记录，新记录不粘半行'); assert.deepEqual([latest.get('t')?.bindingId, latest.get('other')?.bindingId], ['b3', 'b4'], '同一毫秒按账本靠后者')
  assert.deepEqual(readSentinelBindings(join(home, 'missing.jsonl')), [])
})
test('账本：派发边界取最后一条 inbox splice 的下一序号；无 splice 时取日志末尾之后', () => {
  const w = dispatchWatermarkFromEvents
  assert.deepEqual([w([]), w([{ seq: 0, type: 'user/message' }, { seq: 1, type: 'agent/inbox/spliced' }, { seq: 2, type: 'agent/inbox/spliced' }]), w([{ seq: 0, type: 'user/message' }, { seq: 1, type: 'assistant/message' }]), w([{ seq: 'bad' }, null, { seq: 4, type: 'x' }])], [0, 3, 2, 5])
})
test('私有状态：原子写入可读回；损坏/半写状态回默认且不抛', () => {
  const home = tempDir('orch-sentinel-home-'), path = sentinelStorePath({ DSH_HOME: home })
  writeSentinelStore(path, { version: 1, audits: [10], targets: {}, updatedAt: 10 }); assert.deepEqual(readSentinelStore(path).audits, [10]); assert.equal(readdirSync(join(path, '..')).some(name => name.endsWith('.tmp')), false, 'rename 后不遗留临时文件')
  writeFileSync(path, '{"version":1,"audits":[', 'utf8'); assert.deepEqual(readSentinelStore(path), { version: 1, audits: [], targets: {} }); assert.deepEqual(readSentinelStore(join(home, 'none.json')), { version: 1, audits: [], targets: {} })
})
test('私有状态 v1：旧文件含已删诊断字段仍可读；失败原因、退避、指纹、窗口与心跳保留，重写后剥离旧键', () => {
  const path = sentinelStorePath({ DSH_HOME: tempDir('orch-sentinel-legacy-v1-') }); mkdirSync(join(path, '..'), { recursive: true })
  const target = {
    bindingId: 'b', goalRevision: 'r', firstSeenAt: 1, lastSeenAt: 2, lastAuditAt: 8, lastAuditedProgressSeq: 6, lastProgressSeq: 4, lastProgressAt: 4,
    stallAudited: true, failures: 2, backoffUntil: 99, lastError: { at: 7, code: 'timeout', message: '审视超时' }, lastAuditFinishedAt: 8, lastAuditOutcome: { outcome: 'qualified-deferred', findingCount: 2, reason: 'window' },
    lastNoticeAt: [1, 5], categoryNotices: { instruction: 1 }, fingerprints: [{ hash: 'fp-1', at: 1 }],
    heartbeat: { dispatchedAt: 0, lastReportSeq: 1, lastReportAt: 2, lastProgressSeq: 4, lastProgressAt: 4, lastProgressRemindedSeq: 0, stallNotified: true, notices: 2, lastNoticeAt: 5, lastNoticeKind: 'stall' },
  }
  const legacyText = `${JSON.stringify({ version: 1, audits: [1, 5], targets: { t: target }, updatedAt: 9 })}\n`
  writeFileSync(path, legacyText, 'utf8')
  const store = readSentinelStore(path), { lastAuditFinishedAt: _finished, lastAuditOutcome: _outcome, ...kept } = target
  assert.deepEqual(store, { version: 1, audits: [1, 5], targets: { t: kept }, updatedAt: 9 }, '已删诊断键被忽略，其余运行状态完整保留'); assert.equal(readFileSync(path, 'utf8'), legacyText, '读取不改写旧文件')
  writeSentinelStore(path, store); assert.equal(/lastAudit(?:FinishedAt|Outcome)/.test(readFileSync(path, 'utf8')), false, '重写后剥离已删诊断键'); assert.deepEqual(readSentinelStore(path), store, '重写后仍保留失败原因、退避、指纹、窗口与心跳')
})
test('私有状态 v1：heartbeat 可选兼容，缺失保持 undefined，部分对象补齐默认次数 0/未催停滞', () => {
  const path = sentinelStorePath({ DSH_HOME: tempDir('orch-sentinel-heartbeat-state-') }), baseTarget = { bindingId: 'b', goalRevision: 'r', firstSeenAt: 1, lastSeenAt: 2 }
  const readTarget = (heartbeat?: { notices?: number }) => { writeSentinelStore(path, { version: 1, audits: [], targets: { legacy: { ...baseTarget, ...(heartbeat === undefined ? {} : { heartbeat }) } }, updatedAt: 2 } as never); return readSentinelStore(path).targets.legacy }
  assert.equal(readTarget()?.heartbeat, undefined); assert.deepEqual(readTarget({})?.heartbeat, { notices: 0, stallNotified: false }); assert.deepEqual(readTarget({ notices: 2 })?.heartbeat, { notices: 2, stallNotified: false })
})
test('目标 state.json 纯窥视：损坏返回不可判定，不回落默认、不改名、不写盘', () => {
  const root = tempDir('orch-sentinel-peek-'), path = stateFileForRoot(root), dir = join(root, '.dsh-orch')
  assert.deepEqual([peekStateAt(path), existsSync(path)], [undefined, false], '缺失不可判定'); mkdirSync(dir, { recursive: true }); writeStateAt(path, { ...defaultState(1), active: true, phase: 'execute' }); assert.equal(peekStateAt(path)?.active, true)
  writeFileSync(path, '{"version":1,"active":', 'utf8'); assert.deepEqual([peekStateAt(path), readFileSync(path, 'utf8'), readdirSync(dir)], [undefined, '{"version":1,"active":', ['state.json']], '损坏不可判定，不改名不写盘')
  writeFileSync(path, '{"version":1,"active":false}', 'utf8'); assert.equal(peekStateAt(path), undefined, '缺必填字段同样不可判定')
})
