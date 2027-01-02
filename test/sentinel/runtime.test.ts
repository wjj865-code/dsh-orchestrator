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

const MIN = 60_000
const T0 = 1_700_000_000_000
const INITIAL_NOW = T0 + 11 * MIN
const TARGET = 'target-1'
const SOURCE = 'assistant-1'

const user = (seq: number, time: number, text: string, kind = 'user', extra: Record<string, unknown> = {}) => ({
  seq, time, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }], source: { kind, ...extra } },
})
const assistant = (seq: number, time: number, text: string, turn = 1) => ({
  seq, time, type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden reasoning' }, { type: 'text', text }], source: { kind: 'model' } } },
})
const tool = (seq: number, time: number, args: Record<string, unknown>) => ({
  seq, time, type: 'tool/call', data: { turn: 1, step: 1, callId: `c${seq}`, name: 'pwsh', arguments: JSON.stringify(args) },
})
const namedCall = (seq: number, time: number, callId: string, name: string, args: Record<string, unknown> = {}) => ({
  seq, time, type: 'tool/call', data: { turn: 1, step: 1, callId, name, arguments: JSON.stringify(args) },
})
const resultOf = (seq: number, time: number, callId: string, failed = false) => ({
  seq, time, type: 'tool/result', data: {
    turn: 1, step: 1,
    message: { role: 'tool', toolCallId: callId, isError: failed, content: [{ type: 'text', text: failed ? 'boom' : 'ok' }], source: { kind: 'tool', callId } },
    ...(failed ? { error: { name: 'ToolError', code: 'E', reason: 'boom' } } : {}),
  },
})

const finding = (overrides: Partial<SentinelFinding> = {}): SentinelFinding => ({
  category: 'instruction', severity: 'high', confidence: 0.9, summary: '需求要求删除又要求保留，建议先核对取舍', evidence: ['goal:S0'], suggestion: '核对原话并确认唯一目标', ...overrides,
})
type Result = { output: Array<{ type: 'text'; text: string }>; stopReason: string }
const ok = (findings: SentinelFinding[]): Result => ({ output: [{ type: 'text', text: JSON.stringify({ findings }) }], stopReason: 'completed' })
const rawOutput = (text: string, stopReason = 'completed'): Result => ({ output: [{ type: 'text', text }], stopReason })

interface FixtureOptions {
  now?: number
  heartbeat?: boolean
  heartbeatMinutes?: number
  stallMinutes?: number
  cooldownMinutes?: number
  maxAudits?: number
  maxNotices?: number
  timeoutMs?: number
  contextChars?: number
  omit?: string[]
}

/** 假宿主：真实临时 state.json/账本/私有状态文件 + 可推进时钟 + 可控的 startActivation。 */
const fixture = async (options: FixtureOptions = {}) => {
  const repo = tempDir('orch-sentinel-repo-')
  const home = tempDir('orch-sentinel-dsh-')
  const env = { DSH_HOME: home }
  const storeFile = sentinelStorePath(env)
  writeStateAt(stateFileForRoot(repo), { ...defaultState(T0), active: true, phase: 'execute' })
  const sourceEvents: Array<Record<string, unknown>> = [user(0, T0, '修复登录，并补回归测试'), user(1, T0, '看门狗合成提醒', 'orchestrator-watchdog')]
  const targetEvents: Array<Record<string, unknown>> = [
    { seq: 0, time: T0, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [] } },
    user(1, T0 + MIN, '修复登录，并补回归测试'),
    assistant(2, T0 + 2 * MIN, '先检查登录模块，计划补一组回归测试'),
    tool(3, T0 + 2 * MIN, { command: 'pnpm test' }),
    tool(4, T0 + 2 * MIN, { command: 'pnpm   test' }),
    assistant(5, T0 + 3 * MIN, '登录修复已初步完成，正在核对测试输出', 1),
  ]
  appendSentinelBinding({ sourceSessionId: SOURCE, targetSessionId: TARGET, targetSeqAtDispatch: 1, dispatchedAt: T0, bindingId: 'binding-1' }, env)
  let now = options.now ?? INITIAL_NOW
  let enabled = true
  let calls = 0
  let id = 0
  let failFollowup = false
  const messages: Array<{ id: string; role: string; content: Array<{ type: string; text: string }>; source: { kind: string; form: string; summary: string } }> = []
  const warnings: string[] = []
  const specs: Array<Record<string, unknown>> = []
  let disposed = 0
  let factory: (spec: Record<string, unknown>) => { result: Promise<Result> | Result } = () => ({ result: ok([finding()]) })
  const liveAgent = {
    id: TARGET,
    // header 故意保留旧 preset，角色必须从有效 preset 投影读取。
    session: { id: TARGET, header: { agentPreset: 'orch-executor', cwd: repo } },
    followup(message: typeof messages[number]) {
      if (failFollowup) throw new Error('followup boom')
      messages.push(message)
    },
  }
  const presets = new Map<string, string | null>([[TARGET, 'orch-coordinator']])
  const knownAgents = new Map<string, unknown>([[TARGET, liveAgent]])
  const services: Record<string, unknown> = {
    subagents: {
      async startActivation(spec: Record<string, unknown>) {
        calls += 1
        specs.push(spec)
        const made = factory(spec)
        return {
          childId: 'sentinel-child',
          result: Promise.resolve(made.result),
          dispose: () => { disposed += 1; return Promise.resolve() },
        }
      },
    },
    sessionQuery: {
      async readSession(sessionId: string) {
        const events = sessionId === SOURCE ? sourceEvents : sessionId === TARGET ? targetEvents : undefined
        if (events === undefined) throw new Error(`unknown session ${sessionId}`)
        return { events: structuredClone(events) }
      },
    },
    agents: { get: (id: string) => knownAgents.get(id) },
    agentPresets: { presetForSession: (session: { id?: string } | undefined) => presets.get(session?.id ?? '') ?? null },
    workingDirectory: { get: (session: { id?: string } | undefined) => session?.id === TARGET ? repo : undefined },
  }
  const omit = new Set(options.omit ?? [])
  const cleanups: Array<() => void> = []
  const ctx = {
    get: (name: string) => omit.has(name) ? undefined : services[name],
    logger: { warn: (message: string) => { warnings.push(message) } },
    effect: (register: () => () => void) => { cleanups.push(register()) },
  }
  const runtime: SentinelRuntime = createSentinel(asContext(ctx), {
    enabled: () => enabled,
    heartbeatEnabled: () => options.heartbeat === true,
    intervalMs: () => 24 * 60 * MIN,
    minAgeMs: () => 10 * MIN,
    recheckMs: () => 15 * MIN,
    stallMs: () => 20 * MIN,
    duplicateMs: () => 60 * MIN,
    maxAuditsPerHour: () => options.maxAudits ?? 6,
    maxNoticesPerHour: () => options.maxNotices ?? 3,
    contextChars: () => options.contextChars ?? 6000,
    progressHeartbeatMs: () => (options.heartbeatMinutes ?? 10) * MIN,
    progressStallMs: () => (options.stallMinutes ?? 20) * MIN,
    progressCooldownMs: () => (options.cooldownMinutes ?? 15) * MIN,
    timeoutMs: () => options.timeoutMs ?? 5000,
    now: () => now,
    newMessageId: () => `sentinel-msg-${++id}`,
    env,
  })
  const stateFile = stateFileForRoot(repo)
  return {
    env, runtime, sourceEvents, targetEvents, liveAgent, stateFile,
    messages, warnings, specs, calls: () => calls,
    setFactory: (next: typeof factory) => { factory = next },
    setFailFollowup: (value: boolean) => { failFollowup = value },
    setEnabled: (value: boolean) => { enabled = value },
    advance: (delta: number) => { now += delta },
    store: () => readSentinelStore(storeFile),
    disposed: () => disposed,
    writeActive: (active: boolean) => { writeStateAt(stateFile, { ...defaultState(T0), active, phase: active ? 'execute' : 'deliver' }) },
    stop: () => { for (const cleanup of cleanups) cleanup() },
  }
}

const waitFor = async (predicate: () => boolean): Promise<void> => {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  throw new Error('condition not reached')
}

test('运行时：启动不补审；到期后调用独立零工具 preset 的精确 parent，投递一次提醒并持久化成功审视状态', async () => {
  const f = await fixture()
  try {
    assert.equal(f.calls(), 0, '构造时不立即扫描')
    await f.runtime.scan()
    assert.equal(f.calls(), 1)
    const spec = f.specs[0]!
    assert.equal(spec.provider, 'spawn')
    assert.equal(spec.agentPreset, 'orch-sentinel')
    assert.equal(spec.delivery, 'caller')
    assert.equal(spec.parent, f.liveAgent, 'parent 是目标精确 live Agent')
    assert.ok(spec.signal instanceof AbortSignal)
    assert.equal(f.messages.length, 1)
    assert.equal(f.messages[0]!.role, 'user')
    assert.equal(f.messages[0]!.source.kind, 'orchestrator-sentinel')
    assert.equal(f.messages[0]!.source.form, 'notice')
    const target = f.store().targets[TARGET]!
    assert.equal(target.failures, 0)
    assert.equal(target.fingerprints.length, 1)
    assert.equal(target.lastNoticeAt.length, 1)
    assert.equal(target.lastAuditAt, INITIAL_NOW)
    assert.equal(target.lastError, undefined)
    assert.equal(target.lastAuditedProgressSeq, 5)
    assert.deepEqual(f.store().audits, [INITIAL_NOW])
  } finally { f.stop() }
})

test('运行时：新增进展满 recheck 再审视并推进持久化进展锚点，同一版本精确指纹跨扫描去重', async () => {
  const f = await fixture()
  try {
    await f.runtime.scan()
    assert.equal(f.messages.length, 1)
    f.targetEvents.push(assistant(6, T0 + 12 * MIN, '继续排查并补充了测试', 2))
    f.advance(16 * MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), 2)
    assert.equal(f.messages.length, 1, '重复发现被跨扫描去重')
    const target = f.store().targets[TARGET]!
    assert.equal(target.fingerprints.length, 1)
    assert.equal(target.lastNoticeAt.length, 1)
    assert.equal(target.lastAuditedProgressSeq, 6)
    assert.equal(target.lastAuditAt, INITIAL_NOW + 16 * MIN)
    assert.equal(target.failures, 0)
  } finally { f.stop() }
})

test('运行时：解析失败/非 completed/坏引用不消耗进展门槛并按 15→30→60 分钟退避，退避后重试成功清零失败状态', async () => {
  const f = await fixture()
  try {
    const responses: Array<[Result, number, string]> = [
      [rawOutput('自由文本，不是 JSON'), 15, 'parse-not-json'],
      [{ output: [], stopReason: 'error' }, 30, 'stop-error'],
      [rawOutput(JSON.stringify({ findings: [finding({ evidence: ['goal:S999'] })] })), 60, 'parse-unknown-evidence'],
    ]
    f.setFactory(() => ({ result: responses[f.calls() - 1]?.[0] ?? ok([finding()]) }))
    let base = INITIAL_NOW
    for (const [index, [, minutes, code]] of responses.entries()) {
      await f.runtime.scan()
      assert.equal(f.calls(), index + 1)
      assert.equal(f.messages.length, 0)
      const target = f.store().targets[TARGET]!
      assert.equal(target.failures, index + 1)
      assert.equal(target.backoffUntil, base + minutes * MIN)
      assert.equal(target.lastError?.code, code)
      assert.equal(target.lastAuditedProgressSeq, undefined, '失败不消耗进展门槛')
      f.advance((minutes - 1) * MIN)
      await f.runtime.scan()
      assert.equal(f.calls(), index + 1, '退避未到不调用')
      f.advance(MIN)
      base += minutes * MIN
    }
    await f.runtime.scan()
    assert.equal(f.calls(), 4, '60 分钟封顶后重试成功')
    assert.equal(f.messages.length, 1)
    const target = f.store().targets[TARGET]!
    assert.equal(target.failures, 0)
    assert.equal(target.backoffUntil, undefined)
    assert.equal(target.lastError, undefined)
    assert.equal(target.lastAuditedProgressSeq, 5)
  } finally { f.stop() }
})

test('运行时：在飞期间真人修订或目标退出 active 时丢弃过期结果并回滚门槛，真实调用仍计入小时窗口', async () => {
  for (const change of ['revision', 'inactive'] as const) {
    let resolveResult!: (value: Result) => void
    const pending = new Promise<Result>(resolve => { resolveResult = resolve })
    const f = await fixture()
    try {
      f.setFactory(() => ({ result: pending }))
      const scan = f.runtime.scan()
      await waitFor(() => f.calls() === 1)
      if (change === 'revision') f.sourceEvents.push(user(2, T0 + 11 * MIN, '修订：不要动注册模块'))
      else f.writeActive(false)
      resolveResult(ok([finding()]))
      await scan
      assert.equal(f.messages.length, 0, change)
      const target = f.store().targets[TARGET]!
      assert.equal(target.lastAuditAt, undefined, change)
      assert.equal(target.lastAuditedProgressSeq, undefined, change)
      assert.equal(target.fingerprints.length, 0, change)
      assert.equal(target.lastError, undefined, change)
      assert.equal(target.failures, 0, change)
      assert.equal(f.store().audits.length, 1, '真实调用仍计入全局小时限频')
    } finally { f.stop() }
  }
})

test('运行时：审视超时中止在飞、释放激活，按失败退避且绝不投递半成品输出', async () => {
  const never = new Promise<Result>(() => { /* 永不由模型返回，只能由超时中止 */ })
  const f = await fixture({ timeoutMs: 40 })
  try {
    f.setFactory(() => ({ result: never }))
    await f.runtime.scan()
    const signal = f.specs[0]!.signal as AbortSignal
    assert.equal(signal.aborted, true)
    assert.equal(f.disposed() >= 1, true)
    assert.equal(f.messages.length, 0)
    const target = f.store().targets[TARGET]!
    assert.equal(target.failures, 1)
    assert.equal(target.lastError?.code, 'timeout')
    assert.equal(target.backoffUntil, INITIAL_NOW + 15 * MIN)
    assert.equal(target.lastAuditedProgressSeq, undefined)
    assert.equal(target.fingerprints.length, 0)
  } finally { f.stop() }
})

test('运行时：先持久化已投递判定再同步 followup；抛错时回滚指纹/冷却/小时窗口与进展并退避，重试可成功', async () => {
  const f = await fixture()
  try {
    f.setFailFollowup(true)
    await f.runtime.scan()
    assert.equal(f.calls(), 1)
    assert.equal(f.messages.length, 0)
    let target = f.store().targets[TARGET]!
    assert.equal(target.fingerprints.length, 0)
    assert.deepEqual(target.categoryNotices, {})
    assert.deepEqual(target.lastNoticeAt, [])
    assert.equal(target.failures, 1)
    assert.equal(target.backoffUntil, INITIAL_NOW + 15 * MIN)
    assert.equal(target.lastError?.code, 'followup-failed')
    assert.equal(target.lastAuditedProgressSeq, undefined)
    f.setFailFollowup(false)
    f.advance(15 * MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), 2)
    assert.equal(f.messages.length, 1)
    target = f.store().targets[TARGET]!
    assert.equal(target.failures, 0)
    assert.equal(target.backoffUntil, undefined)
    assert.equal(target.lastError, undefined)
    assert.equal(target.lastAuditAt, INITIAL_NOW + 15 * MIN)
    assert.equal(target.fingerprints.length, 1)
    assert.equal(target.lastNoticeAt.length, 1)
  } finally { f.stop() }
})

test('运行时：单飞 maxConcurrent=1，重复 scan 返回同一在飞 promise；全局滚动一小时审视上限不扩大', async () => {
  let resolveResult!: (value: Result) => void
  const pending = new Promise<Result>(resolve => { resolveResult = resolve })
  const f = await fixture({ maxAudits: 1 })
  try {
    f.setFactory(() => ({ result: pending }))
    const first = f.runtime.scan()
    const second = f.runtime.scan()
    assert.equal(first, second)
    await waitFor(() => f.calls() === 1)
    resolveResult(ok([finding()]))
    await Promise.all([first, second])
    assert.equal(f.messages.length, 1)
    f.targetEvents.push(assistant(6, T0 + 12 * MIN, '继续进展', 2))
    f.advance(16 * MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), 1, '全局一小时最多 1 次真实调用')
    assert.equal(f.messages.length, 1)
    f.advance(60 * MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), 2, '滚动一小时窗口释放后允许下一次审视')
  } finally { f.stop() }
})

test('运行时：缺少哨兵或心跳所需服务只 warn 一次并降级跳过，不抛异常也不调用模型', async () => {
  const cases = [
    ...['subagents', 'sessionQuery', 'agents', 'agentPresets'].map(name => ({ name, heartbeat: false, marker: '哨兵缺少服务' })),
    ...['sessionQuery', 'agents', 'agentPresets'].map(name => ({ name, heartbeat: true, marker: '进度心跳缺少服务' })),
  ]
  for (const { name, heartbeat, marker } of cases) {
    const f = await fixture({ heartbeat, omit: [name], now: T0 + 20 * MIN })
    try {
      f.setEnabled(!heartbeat)
      await f.runtime.scan()
      await f.runtime.scan()
      assert.equal(f.warnings.filter(message => message.includes(marker)).length, 1, name)
      assert.equal(f.warnings.some(message => message.includes('降级')), true, name)
      assert.equal(f.calls(), 0, name)
      assert.equal(f.messages.length, 0, name)
    } finally { f.stop() }
  }
})

test('进度心跳：纯本地催办不调模型也不改任务 state，次数落盘并在成功汇报后跨扫描重置', async () => {
  const f = await fixture({ heartbeat: true, now: T0 + 9 * MIN })
  f.setEnabled(false)
  try {
    const stateBefore = readFileSync(f.stateFile, 'utf8')
    f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    await f.runtime.scan()
    assert.equal(f.messages.length, 0, '满 10 分钟前不催')
    f.advance(MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), 0, '心跳不调用模型')
    assert.equal(f.messages.length, 1)
    assert.equal(f.messages[0]!.source.kind, 'orchestrator-progress')
    assert.equal(f.messages[0]!.source.form, 'notice')
    assert.equal(readFileSync(f.stateFile, 'utf8'), stateBefore, '不改任务 state/证据')
    const first = f.store().targets[TARGET]!
    assert.equal(first.heartbeat?.notices, 1)
    assert.equal(first.heartbeat?.lastNoticeAt, T0 + 10 * MIN)
    assert.equal(first.heartbeat?.lastProgressSeq, 6)
    assert.equal(first.lastAuditAt, undefined)
    assert.deepEqual(f.store().audits, [])
    f.targetEvents.push(namedCall(7, T0 + 11 * MIN, 'send-ok', 'session_send_message', { session_id: SOURCE, message: '阶段汇报' }))
    f.targetEvents.push(resultOf(8, T0 + 11 * MIN, 'send-ok'))
    f.targetEvents.push(resultOf(9, T0 + 12 * MIN, 'c4'))
    f.advance(3 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 1, '汇报后未满 10 分钟不催')
    const reset = f.store().targets[TARGET]!.heartbeat!
    assert.deepEqual([reset.notices, reset.lastNoticeAt, reset.lastNoticeKind], [0, undefined, undefined])
    assert.equal(reset.lastReportSeq, 8)
    assert.equal(reset.lastProgressRemindedSeq, 8)
    f.advance(8 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 2)
    const again = f.store().targets[TARGET]!.heartbeat!
    assert.deepEqual([again.notices, again.lastNoticeAt, again.lastNoticeKind], [1, T0 + 21 * MIN, 'report'])
    assert.equal(f.calls(), 0)
    assert.equal(readFileSync(f.stateFile, 'utf8'), stateBefore)
  } finally { f.stop() }
})

test('进度心跳：冷却窗口与最多 3 次上限跨扫描持久化，上限后新进展也不再催办', async () => {
  const f = await fixture({ heartbeat: true, now: T0 + 10 * MIN })
  f.setEnabled(false)
  try {
    f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    await f.runtime.scan()
    f.targetEvents.push(resultOf(7, T0 + 12 * MIN, 'c4'))
    f.advance(15 * MIN)
    await f.runtime.scan()
    assert.equal(f.store().targets[TARGET]!.heartbeat?.notices, 2)
    f.advance(14 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 2, '第二次后持久化冷却未到期不再催')
    f.advance(16 * MIN)
    await f.runtime.scan()
    const hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(hb.notices, 3)
    assert.equal(hb.lastNoticeKind, 'stall')
    f.targetEvents.push(tool(8, T0 + 65 * MIN, { command: '新进展' }))
    f.targetEvents.push(resultOf(9, T0 + 65 * MIN, 'c8'))
    f.advance(100 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 3, '同一无汇报间隔最多 3 次')
    assert.equal(f.store().targets[TARGET]!.heartbeat?.notices, 3)
    assert.equal(f.calls(), 0)
  } finally { f.stop() }
})

test('进度心跳：followup 抛错时回滚已预写次数与冷却并告警，恢复后从第 1 次重试成功', async () => {
  const f = await fixture({ heartbeat: true, now: T0 + 10 * MIN })
  f.setEnabled(false)
  try {
    f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    f.setFailFollowup(true)
    await f.runtime.scan()
    assert.equal(f.messages.length, 0)
    const failed = f.store().targets[TARGET]!
    assert.deepEqual([failed.heartbeat?.notices, failed.heartbeat?.lastNoticeAt], [0, undefined])
    assert.equal(failed.heartbeat?.lastProgressSeq, 6, '观察到的进展锚点保留，但本次催办不算成功')
    assert.equal(failed.lastAuditAt, undefined)
    assert.equal(f.warnings.some(message => message.includes('投递心跳失败') && message.includes('回滚')), true)
    f.setFailFollowup(false)
    f.advance(MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 1)
    const retried = f.store().targets[TARGET]!.heartbeat!
    assert.deepEqual([retried.notices, retried.lastNoticeAt, retried.lastNoticeKind], [1, T0 + 11 * MIN, 'report'])
    assert.equal(f.calls(), 0)
  } finally { f.stop() }
})

test('进度心跳：reuse 新派发换绑后落盘重置心跳锚点，后续催办在新周期重新计数', async () => {
  const f = await fixture({ heartbeat: true, now: T0 + 10 * MIN })
  f.setEnabled(false)
  try {
    f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    await f.runtime.scan()
    const reusedAt = T0 + 10 * MIN
    appendSentinelBinding({ sourceSessionId: SOURCE, targetSessionId: TARGET, targetSeqAtDispatch: 100, dispatchedAt: reusedAt, bindingId: 'binding-2' }, f.env)
    await f.runtime.scan()
    assert.equal(f.messages.length, 1, '新派发未满 10 分钟不催且旧进展不计入新周期')
    const reset = f.store().targets[TARGET]!
    assert.equal(reset.bindingId, 'binding-2')
    assert.equal(reset.heartbeat?.dispatchedAt, reusedAt)
    assert.deepEqual([reset.heartbeat?.notices, reset.heartbeat?.lastNoticeAt, reset.heartbeat?.lastProgressSeq], [0, undefined, undefined])
    f.advance(20 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 2)
    const hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(hb.notices, 1)
    assert.equal(hb.lastNoticeKind, 'stall')
    assert.equal(hb.lastProgressSeq, undefined)
    assert.equal(f.calls(), 0)
  } finally { f.stop() }
})
