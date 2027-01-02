import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createSentinel } from '../../src/sentinel/sentinel.ts'
import type { SentinelRuntime } from '../../src/sentinel/sentinel.ts'
import type { SentinelFinding } from '../../src/sentinel/sentinel-protocol.ts'
import { appendSentinelBinding } from '../../src/guard/dispatch-ledger.ts'
import { readSentinelStore, sentinelStorePath } from '../../src/sentinel/sentinel-state.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import { asContext, tempDir } from '../helpers.ts'

const MIN = 60_000, T0 = 1_700_000_000_000, INITIAL_NOW = T0 + 11 * MIN, TARGET = 'target-1', SOURCE = 'assistant-1'
const user = (seq: number, time: number, text: string, kind = 'user', extra: Record<string, unknown> = {}) => ({ seq, time, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }], source: { kind, ...extra } } })
const assistant = (seq: number, time: number, text: string, turn = 1) => ({ seq, time, type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden reasoning' }, { type: 'text', text }], source: { kind: 'model' } } } })
const tool = (seq: number, time: number, args: Record<string, unknown>) => ({ seq, time, type: 'tool/call', data: { turn: 1, step: 1, callId: `c${seq}`, name: 'pwsh', arguments: JSON.stringify(args) } })
const namedCall = (seq: number, time: number, callId: string, name: string, args: Record<string, unknown> = {}) => ({ seq, time, type: 'tool/call', data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) } })
const resultOf = (seq: number, time: number, callId: string, failed = false) => ({ seq, time, type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, isError: failed, content: [{ type: 'text', text: failed ? 'boom' : 'ok' }], source: { kind: 'tool', callId } }, ...(failed ? { error: { name: 'ToolError', code: 'E', reason: 'boom' } } : {}) } })
const finding = (overrides: Partial<SentinelFinding> = {}): SentinelFinding => ({ category: 'instruction', severity: 'high', confidence: 0.9, summary: '需求要求删除又要求保留，建议先核对取舍', evidence: ['goal:S0'], suggestion: '核对原话并确认唯一目标', ...overrides })
type Result = { output: Array<{ type: 'text'; text: string }>; stopReason: string }
const ok = (findings: SentinelFinding[]): Result => ({ output: [{ type: 'text', text: JSON.stringify({ findings }) }], stopReason: 'completed' })
const rawOutput = (text: string, stopReason = 'completed'): Result => ({ output: [{ type: 'text', text }], stopReason })
interface FixtureOptions { now?: number; heartbeat?: boolean; heartbeatMinutes?: number; stallMinutes?: number; cooldownMinutes?: number; maxAudits?: number; maxNotices?: number; timeoutMs?: number; contextChars?: number; omit?: string[] }
/** 假宿主：真实临时 state.json/账本/私有状态文件 + 可推进时钟 + 可控的 startActivation。 */
const fixture = async (options: FixtureOptions = {}) => {
  const repo = tempDir('orch-sentinel-repo-'), home = tempDir('orch-sentinel-dsh-'), env = { DSH_HOME: home }, storeFile = sentinelStorePath(env)
  writeStateAt(stateFileForRoot(repo), { ...defaultState(T0), active: true, phase: 'execute' })
  const sourceEvents: Array<Record<string, unknown>> = [user(0, T0, '修复登录，并补回归测试'), user(1, T0, '看门狗合成提醒', 'orchestrator-watchdog')]
  const targetEvents: Array<Record<string, unknown>> = [
    { seq: 0, time: T0, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [] } }, user(1, T0 + MIN, '修复登录，并补回归测试'),
    assistant(2, T0 + 2 * MIN, '先检查登录模块，计划补一组回归测试'), tool(3, T0 + 2 * MIN, { command: 'pnpm test' }), tool(4, T0 + 2 * MIN, { command: 'pnpm   test' }),
    assistant(5, T0 + 3 * MIN, '登录修复已初步完成，正在核对测试输出', 1),
  ]
  appendSentinelBinding({ sourceSessionId: SOURCE, targetSessionId: TARGET, targetSeqAtDispatch: 1, dispatchedAt: T0, bindingId: 'binding-1' }, env)
  let now = options.now ?? INITIAL_NOW, enabled = true, calls = 0, id = 0, failFollowup = false
  const messages: Array<{ id: string; role: string; content: Array<{ type: string; text: string }>; source: { kind: string; form: string; summary: string } }> = []
  const warnings: string[] = [], specs: Array<Record<string, unknown>> = []
  let disposed = 0, factory: (spec: Record<string, unknown>) => { result: Promise<Result> | Result } = () => ({ result: ok([finding()]) })
  const liveAgent = { id: TARGET, session: { id: TARGET, header: { agentPreset: 'orch-executor', cwd: repo } }, followup(message: typeof messages[number]) { if (failFollowup) throw new Error('followup boom'); messages.push(message) } }
  const presets = new Map<string, string | null>([[TARGET, 'orch-coordinator']]), knownAgents = new Map<string, unknown>([[TARGET, liveAgent]])
  const services: Record<string, unknown> = {
    subagents: { async startActivation(spec: Record<string, unknown>) {
      calls += 1; specs.push(spec)
      const made = factory(spec)
      return { childId: 'sentinel-child', result: Promise.resolve(made.result), dispose: () => { disposed += 1; return Promise.resolve() } }
    } },
    sessionQuery: { async readSession(sessionId: string) {
      const events = sessionId === SOURCE ? sourceEvents : sessionId === TARGET ? targetEvents : undefined
      if (events === undefined) throw new Error(`unknown session ${sessionId}`)
      return { events: structuredClone(events) }
    } },
    agents: { get: (id: string) => knownAgents.get(id) },
    agentPresets: { presetForSession: (session: { id?: string } | undefined) => presets.get(session?.id ?? '') ?? null },
    workingDirectory: { get: (session: { id?: string } | undefined) => session?.id === TARGET ? repo : undefined },
  }
  const omit = new Set(options.omit ?? []), cleanups: Array<() => void> = []
  const ctx = { get: (name: string) => omit.has(name) ? undefined : services[name], logger: { warn: (message: string) => { warnings.push(message) } }, effect: (register: () => () => void) => { cleanups.push(register()) } }
  const runtime: SentinelRuntime = createSentinel(asContext(ctx), {
    enabled: () => enabled, heartbeatEnabled: () => options.heartbeat === true, intervalMs: () => 24 * 60 * MIN, minAgeMs: () => 10 * MIN, recheckMs: () => 15 * MIN, stallMs: () => 20 * MIN,
    duplicateMs: () => 60 * MIN, maxAuditsPerHour: () => options.maxAudits ?? 6, maxNoticesPerHour: () => options.maxNotices ?? 3, contextChars: () => options.contextChars ?? 6000,
    progressHeartbeatMs: () => (options.heartbeatMinutes ?? 10) * MIN, progressStallMs: () => (options.stallMinutes ?? 20) * MIN, progressCooldownMs: () => (options.cooldownMinutes ?? 15) * MIN,
    timeoutMs: () => options.timeoutMs ?? 5000, now: () => now, newMessageId: () => `sentinel-msg-${++id}`, env,
  })
  const stateFile = stateFileForRoot(repo)
  return {
    env, runtime, sourceEvents, targetEvents, liveAgent, stateFile, messages, warnings, specs, calls: () => calls,
    setFactory: (next: typeof factory) => { factory = next }, setFailFollowup: (value: boolean) => { failFollowup = value }, setEnabled: (value: boolean) => { enabled = value },
    advance: (delta: number) => { now += delta }, store: () => readSentinelStore(storeFile), disposed: () => disposed,
    writeActive: (active: boolean) => { writeStateAt(stateFile, { ...defaultState(T0), active, phase: active ? 'execute' : 'deliver' }) }, stop: () => { for (const cleanup of cleanups) cleanup() },
  }
}
const waitFor = async (predicate: () => boolean): Promise<void> => { for (let attempt = 0; attempt < 100; attempt += 1) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 5)) } throw new Error('condition not reached') }
test('运行时：启动不补审；到期后调用独立零工具 preset 的精确 parent 投递一次并持久化，新增进展满 recheck 再审且同版本指纹跨扫描去重', async t => {
  const f = await fixture(); t.after(() => f.stop())
  assert.equal(f.calls(), 0, '构造时不立即扫描')
  await f.runtime.scan()
  assert.equal(f.calls(), 1)
  const spec = f.specs[0]!
  assert.deepEqual([spec.provider, spec.agentPreset, spec.delivery, spec.parent, spec.signal instanceof AbortSignal], ['spawn', 'orch-sentinel', 'caller', f.liveAgent, true])
  assert.deepEqual(f.messages.map(message => [message.role, message.source.kind, message.source.form]), [['user', 'orchestrator-sentinel', 'notice']])
  const first = f.store().targets[TARGET]!
  assert.deepEqual([f.store().audits, first.failures, first.fingerprints.length, first.lastNoticeAt.length, first.lastAuditAt, first.lastError, first.lastAuditedProgressSeq], [[INITIAL_NOW], 0, 1, 1, INITIAL_NOW, undefined, 5])
  f.targetEvents.push(assistant(6, T0 + 12 * MIN, '继续排查并补充了测试', 2))
  f.advance(16 * MIN)
  await f.runtime.scan()
  assert.deepEqual([f.calls(), f.messages.length], [2, 1], '重复发现被跨扫描去重')
  const second = f.store().targets[TARGET]!
  assert.deepEqual([second.fingerprints.length, second.lastNoticeAt.length, second.lastAuditedProgressSeq, second.lastAuditAt, second.failures], [1, 1, 6, INITIAL_NOW + 16 * MIN, 0])
})
test('运行时：解析失败/非 completed/坏引用不消耗进展门槛并按 15→30→60 分钟退避，退避后重试成功清零失败状态', async t => {
  const f = await fixture(); t.after(() => f.stop())
  const responses: Array<[Result, number, string]> = [
    [rawOutput('自由文本，不是 JSON'), 15, 'parse-not-json'], [{ output: [], stopReason: 'error' }, 30, 'stop-error'], [rawOutput(JSON.stringify({ findings: [finding({ evidence: ['goal:S999'] })] })), 60, 'parse-unknown-evidence'],
  ]
  f.setFactory(() => ({ result: responses[f.calls() - 1]?.[0] ?? ok([finding()]) }))
  let base = INITIAL_NOW
  for (const [index, [, minutes, code]] of responses.entries()) {
    await f.runtime.scan()
    const target = f.store().targets[TARGET]!
    assert.deepEqual([f.calls(), f.messages.length, target.failures, target.backoffUntil, target.lastError?.code, target.lastAuditedProgressSeq], [index + 1, 0, index + 1, base + minutes * MIN, code, undefined], `第 ${index + 1} 次失败不消耗进展门槛`)
    f.advance((minutes - 1) * MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), index + 1, '退避未到不调用')
    f.advance(MIN); base += minutes * MIN
  }
  await f.runtime.scan()
  assert.equal(f.calls(), 4, '60 分钟封顶后重试成功')
  assert.equal(f.messages.length, 1)
  const target = f.store().targets[TARGET]!
  assert.deepEqual([target.failures, target.backoffUntil, target.lastError, target.lastAuditedProgressSeq], [0, undefined, undefined, 5])
})
test('运行时：在飞期间真人修订或目标退出 active 时丢弃过期结果并回滚门槛，真实调用仍计入小时窗口', async t => {
  for (const change of ['revision', 'inactive'] as const) {
    let resolveResult!: (value: Result) => void
    const pending = new Promise<Result>(resolve => { resolveResult = resolve })
    const f = await fixture(); t.after(() => f.stop())
    f.setFactory(() => ({ result: pending }))
    const scan = f.runtime.scan()
    await waitFor(() => f.calls() === 1)
    if (change === 'revision') f.sourceEvents.push(user(2, T0 + 11 * MIN, '修订：不要动注册模块'))
    else f.writeActive(false)
    resolveResult(ok([finding()]))
    await scan
    const target = f.store().targets[TARGET]!
    assert.deepEqual([f.messages.length, target.lastAuditAt, target.lastAuditedProgressSeq, target.fingerprints.length, target.lastError, target.failures, f.store().audits.length], [0, undefined, undefined, 0, undefined, 0, 1], `${change}：回滚门槛/指纹且不投递，真实调用仍计入全局小时限频`)
  }
})
test('运行时：审视超时中止在飞、释放激活，按失败退避且绝不投递半成品输出', async t => {
  const never = new Promise<Result>(() => { /* 只由超时中止 */ })
  const f = await fixture({ timeoutMs: 40 }); t.after(() => f.stop())
  f.setFactory(() => ({ result: never }))
  await f.runtime.scan()
  const signal = f.specs[0]!.signal as AbortSignal, target = f.store().targets[TARGET]!
  assert.deepEqual([signal.aborted, f.disposed() >= 1, f.messages.length, target.failures, target.lastError?.code, target.backoffUntil, target.lastAuditedProgressSeq, target.fingerprints.length], [true, true, 0, 1, 'timeout', INITIAL_NOW + 15 * MIN, undefined, 0])
})
test('运行时：先持久化已投递判定再同步 followup；抛错时回滚指纹/冷却/小时窗口与进展并退避，重试可成功', async t => {
  const f = await fixture(); t.after(() => f.stop())
  f.setFailFollowup(true)
  await f.runtime.scan()
  let target = f.store().targets[TARGET]!
  assert.deepEqual([f.calls(), f.messages.length, target.fingerprints.length, target.categoryNotices, target.lastNoticeAt, target.failures, target.backoffUntil, target.lastError?.code, target.lastAuditedProgressSeq], [1, 0, 0, {}, [], 1, INITIAL_NOW + 15 * MIN, 'followup-failed', undefined], '投递抛错后回滚并退避')
  f.setFailFollowup(false); f.advance(15 * MIN)
  await f.runtime.scan()
  target = f.store().targets[TARGET]!
  assert.deepEqual([f.calls(), f.messages.length, target.failures, target.backoffUntil, target.lastError, target.lastAuditAt, target.fingerprints.length, target.lastNoticeAt.length], [2, 1, 0, undefined, undefined, INITIAL_NOW + 15 * MIN, 1, 1], '重试成功且只投递一次')
})
test('运行时：单飞 maxConcurrent=1，重复 scan 返回同一在飞 promise；全局滚动一小时审视上限不扩大', async t => {
  let resolveResult!: (value: Result) => void
  const pending = new Promise<Result>(resolve => { resolveResult = resolve })
  const f = await fixture({ maxAudits: 1 }); t.after(() => f.stop())
  f.setFactory(() => ({ result: pending }))
  const first = f.runtime.scan(), second = f.runtime.scan()
  assert.equal(first, second)
  await waitFor(() => f.calls() === 1)
  resolveResult(ok([finding()])); await Promise.all([first, second])
  assert.equal(f.messages.length, 1)
  f.targetEvents.push(assistant(6, T0 + 12 * MIN, '继续进展', 2)); f.advance(16 * MIN)
  await f.runtime.scan()
  assert.deepEqual([f.calls(), f.messages.length], [1, 1], '全局一小时最多 1 次真实调用')
  f.advance(60 * MIN); await f.runtime.scan()
  assert.equal(f.calls(), 2, '滚动一小时窗口释放后允许下一次审视')
})
test('运行时：缺少哨兵或心跳所需服务只 warn 一次并降级跳过，不抛异常也不调用模型', async t => {
  const cases = [
    ...['subagents', 'sessionQuery', 'agents', 'agentPresets'].map(name => ({ name, heartbeat: false, marker: '哨兵缺少服务' })),
    ...['sessionQuery', 'agents', 'agentPresets'].map(name => ({ name, heartbeat: true, marker: '进度心跳缺少服务' })),
  ]
  for (const { name, heartbeat, marker } of cases) {
    const f = await fixture({ heartbeat, omit: [name], now: T0 + 20 * MIN }); t.after(() => f.stop())
    f.setEnabled(!heartbeat)
    await f.runtime.scan(); await f.runtime.scan()
    assert.deepEqual([f.warnings.filter(message => message.includes(marker)).length, f.warnings.some(message => message.includes('降级')), f.calls(), f.messages.length], [1, true, 0, 0], name)
  }
})
test('进度心跳：纯本地催办不调模型也不改任务 state，次数落盘并在成功汇报后跨扫描重置', async t => {
  const f = await fixture({ heartbeat: true, now: T0 + 9 * MIN }); t.after(() => f.stop())
  f.setEnabled(false)
  const stateBefore = readFileSync(f.stateFile, 'utf8')
  f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
  await f.runtime.scan()
  assert.equal(f.messages.length, 0, '满 10 分钟前不催')
  f.advance(MIN); await f.runtime.scan()
  assert.equal(f.calls(), 0, '心跳不调用模型')
  assert.deepEqual([f.messages.length, f.messages[0]!.source.kind, f.messages[0]!.source.form, readFileSync(f.stateFile, 'utf8')], [1, 'orchestrator-progress', 'notice', stateBefore], '投递一次提醒且不改任务 state/证据')
  const first = f.store().targets[TARGET]!
  assert.deepEqual([first.heartbeat?.notices, first.heartbeat?.lastNoticeAt, first.heartbeat?.lastProgressSeq, first.lastAuditAt, f.store().audits], [1, T0 + 10 * MIN, 6, undefined, []])
  f.targetEvents.push(namedCall(7, T0 + 11 * MIN, 'send-ok', 'session_send_message', { session_id: SOURCE, message: '阶段汇报' }), resultOf(8, T0 + 11 * MIN, 'send-ok'), resultOf(9, T0 + 12 * MIN, 'c4'))
  f.advance(3 * MIN); await f.runtime.scan()
  assert.equal(f.messages.length, 1, '汇报后未满 10 分钟不催')
  const reset = f.store().targets[TARGET]!.heartbeat!
  assert.deepEqual([reset.notices, reset.lastNoticeAt, reset.lastNoticeKind, reset.lastReportSeq, reset.lastProgressRemindedSeq], [0, undefined, undefined, 8, 8])
  f.advance(8 * MIN); await f.runtime.scan()
  assert.equal(f.messages.length, 2)
  const again = f.store().targets[TARGET]!.heartbeat!
  assert.deepEqual([again.notices, again.lastNoticeAt, again.lastNoticeKind, f.calls(), readFileSync(f.stateFile, 'utf8')], [1, T0 + 21 * MIN, 'report', 0, stateBefore])
})
test('进度心跳：冷却窗口与最多 3 次上限跨扫描持久化，上限后新进展也不再催办', async t => {
  const f = await fixture({ heartbeat: true, now: T0 + 10 * MIN }); t.after(() => f.stop())
  f.setEnabled(false)
  f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
  await f.runtime.scan()
  f.targetEvents.push(resultOf(7, T0 + 12 * MIN, 'c4')); f.advance(15 * MIN); await f.runtime.scan()
  assert.equal(f.store().targets[TARGET]!.heartbeat?.notices, 2)
  f.advance(14 * MIN); await f.runtime.scan(); assert.equal(f.messages.length, 2, '第二次后持久化冷却未到期不再催')
  f.advance(16 * MIN); await f.runtime.scan()
  const hb = f.store().targets[TARGET]!.heartbeat!
  assert.deepEqual([hb.notices, hb.lastNoticeKind], [3, 'stall'])
  f.targetEvents.push(tool(8, T0 + 65 * MIN, { command: '新进展' }), resultOf(9, T0 + 65 * MIN, 'c8'))
  f.advance(100 * MIN); await f.runtime.scan()
  assert.deepEqual([f.messages.length, f.store().targets[TARGET]!.heartbeat?.notices, f.calls()], [3, 3, 0], '同一无汇报间隔最多 3 次')
})
test('进度心跳：followup 抛错时回滚已预写次数与冷却并告警，恢复后从第 1 次重试成功', async t => {
  const f = await fixture({ heartbeat: true, now: T0 + 10 * MIN }); t.after(() => f.stop())
  f.setEnabled(false)
  f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3')); f.setFailFollowup(true)
  await f.runtime.scan()
  assert.equal(f.messages.length, 0)
  const failed = f.store().targets[TARGET]!
  assert.deepEqual([failed.heartbeat?.notices, failed.heartbeat?.lastNoticeAt, failed.heartbeat?.lastProgressSeq, failed.lastAuditAt, f.warnings.some(message => message.includes('投递心跳失败') && message.includes('回滚'))], [0, undefined, 6, undefined, true])
  f.setFailFollowup(false); f.advance(MIN); await f.runtime.scan()
  assert.equal(f.messages.length, 1)
  const retried = f.store().targets[TARGET]!.heartbeat!
  assert.deepEqual([retried.notices, retried.lastNoticeAt, retried.lastNoticeKind, f.calls()], [1, T0 + 11 * MIN, 'report', 0])
})
test('进度心跳：reuse 新派发换绑后落盘重置心跳锚点，后续催办在新周期重新计数', async t => {
  const f = await fixture({ heartbeat: true, now: T0 + 10 * MIN }); t.after(() => f.stop())
  f.setEnabled(false)
  f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3')); await f.runtime.scan()
  const reusedAt = T0 + 10 * MIN
  appendSentinelBinding({ sourceSessionId: SOURCE, targetSessionId: TARGET, targetSeqAtDispatch: 100, dispatchedAt: reusedAt, bindingId: 'binding-2' }, f.env)
  await f.runtime.scan()
  assert.equal(f.messages.length, 1, '新派发未满 10 分钟不催且旧进展不计入新周期')
  const reset = f.store().targets[TARGET]!
  assert.deepEqual([reset.bindingId, reset.heartbeat?.dispatchedAt, reset.heartbeat?.notices, reset.heartbeat?.lastNoticeAt, reset.heartbeat?.lastProgressSeq], ['binding-2', reusedAt, 0, undefined, undefined])
  f.advance(20 * MIN); await f.runtime.scan()
  assert.equal(f.messages.length, 2)
  const hb = f.store().targets[TARGET]!.heartbeat!
  assert.deepEqual([hb.notices, hb.lastNoticeKind, hb.lastProgressSeq, f.calls()], [1, 'stall', undefined, 0])
})
