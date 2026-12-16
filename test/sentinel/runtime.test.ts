import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createSentinel } from '../../src/sentinel.ts'
import type { SentinelRuntime } from '../../src/sentinel.ts'
import { findingFingerprint, sentinelBackoffMs } from '../../src/sentinel-policy.ts'
import type { SentinelFinding } from '../../src/sentinel-protocol.ts'
import { appendSentinelBinding } from '../../src/dispatch-ledger.ts'
import { readSentinelStore, sentinelStorePath } from '../../src/sentinel-state.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/state.ts'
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
  deferred?: boolean
  heartbeat?: boolean
  heartbeatMinutes?: number
  stallMinutes?: number
  cooldownMinutes?: number
  sourceNotice?: boolean
  maxAudits?: number
  maxNotices?: number
  timeoutMs?: number
  monitorMs?: number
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
  const binding = appendSentinelBinding({ sourceSessionId: SOURCE, targetSessionId: TARGET, targetSeqAtDispatch: 1, dispatchedAt: T0, bindingId: 'binding-1' }, env)
  let now = options.now ?? INITIAL_NOW
  let enabled = true
  let calls = 0
  let id = 0
  let failFollowup = false
  const messages: Array<{ id: string; role: string; content: Array<{ type: string; text: string }>; source: { kind: string; form: string; summary: string } }> = []
  const warnings: string[] = []
  const sourceNotices: Array<{ id: string; role: string; content: Array<{ type: string; text: string }>; source: { kind: string; form: string; summary: string } }> = []
  const specs: Array<Record<string, unknown>> = []
  const disposedSignals: boolean[] = []
  let disposed = 0
  const prompt = (): string => String(specs[specs.length - 1]?.prompt && (specs[specs.length - 1]?.prompt as Array<{ text: string }>)[0]?.text)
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
  const liveSource = {
    id: SOURCE,
    session: { id: SOURCE, header: { agentPreset: 'orch-main', cwd: repo } },
    followup(message: typeof sourceNotices[number]) { sourceNotices.push(message) },
  }
  const presets = new Map<string, string | null>([[TARGET, 'orch-coordinator']])
  const knownAgents = new Map<string, unknown>([[TARGET, liveAgent], [SOURCE, liveSource]])
  let heartbeatOn = options.heartbeat === true
  const services: Record<string, unknown> = {
    subagents: {
      async startActivation(spec: Record<string, unknown>) {
        calls += 1
        specs.push(spec)
        const made = factory(spec)
        return {
          childId: 'sentinel-child',
          result: Promise.resolve(made.result),
          dispose: () => { disposed += 1; disposedSignals.push(Boolean((spec.signal as AbortSignal).aborted)); return Promise.resolve() },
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
  const handlers = new Map<string, (info: unknown) => void>()
  const ctx = {
    get: (name: string) => omit.has(name) ? undefined : services[name],
    logger: { warn: (message: string) => { warnings.push(message) } },
    effect: (register: () => () => void) => { cleanups.push(register()) },
    on: (event: string, handler: (info: unknown) => void) => { handlers.set(event, handler); return () => { handlers.delete(event) } },
  }
  const runtime: SentinelRuntime = createSentinel(asContext(ctx), {
    enabled: () => enabled,
    heartbeatEnabled: () => heartbeatOn,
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
    progressSourceNotice: () => options.sourceNotice === true,
    timeoutMs: () => options.timeoutMs ?? 5000,
    monitorMs: () => options.monitorMs ?? 0,
    now: () => now,
    randomId: () => 'fixed01',
    newMessageId: () => `sentinel-msg-${++id}`,
    env,
  })
  const stateFile = stateFileForRoot(repo)
  const reportsDir = join(repo, '.dsh-orch', 'reports')
  return {
    repo, home, env, runtime, binding, sourceEvents, targetEvents, liveAgent, presets, storeFile, stateFile, reportsDir,
    messages, sourceNotices, warnings, specs, prompt, calls: () => calls,
    setFactory: (next: typeof factory) => { factory = next },
    setFailFollowup: (value: boolean) => { failFollowup = value },
    setEnabled: (value: boolean) => { enabled = value },
    setHeartbeatEnabled: (value: boolean) => { heartbeatOn = value },
    setSourceLive: (value: boolean) => { if (value) knownAgents.set(SOURCE, liveSource); else knownAgents.delete(SOURCE) },
    addAgent: (id: string, preset: string) => { knownAgents.set(id, { id, session: { id, header: { agentPreset: preset } }, followup: () => undefined }); presets.set(id, preset) },
    emit: (event: string, payload: unknown) => { handlers.get(event)?.(payload) },
    advance: (delta: number) => { now += delta },
    now: () => now,
    store: () => readSentinelStore(storeFile),
    reports: () => existsSync(reportsDir) ? readdirSync(reportsDir) : [],
    disposed: () => disposed,
    disposedSignals,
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

test('运行时：启动不补审；到期后真实调用独立零工具 preset，校验后投递一次只读提醒并写完整报告', async () => {
  const f = await fixture()
  try {
    assert.equal(f.calls(), 0, '构造时绝不立即扫描，启动不补审')
    await f.runtime.scan()
    assert.equal(f.calls(), 1)
    const spec = f.specs[0]!
    assert.equal(spec.provider, 'spawn')
    assert.equal(spec.agentPreset, 'orch-sentinel')
    assert.equal(spec.delivery, 'caller')
    assert.equal(spec.parent, f.liveAgent, 'parent 是目标精确 live Agent')
    assert.ok(spec.signal instanceof AbortSignal)
    assert.equal(typeof spec.label, 'string')
    assert.ok(f.prompt().includes('[goal:S0]'))
    assert.ok(f.prompt().includes('[progress:T2]'))
    assert.equal(f.prompt().includes('hidden reasoning'), false)
    assert.equal(f.prompt().includes('看门狗合成提醒'), false)
    assert.equal(f.messages.length, 1)
    const message = f.messages[0]!
    assert.equal(message.role, 'user')
    assert.equal(message.source.kind, 'orchestrator-sentinel')
    assert.equal(message.source.form, 'notice')
    const text = message.content[0]!.text
    assert.match(text, /^\[系统·哨兵审视｜建议非命令\] 结论：/)
    assert.match(text, /改动：无（只读提醒）/)
    assert.match(text, /验证：goal:S0（置信度 0\.90，基于日志证据非实跑证明）/)
    assert.match(text, /风险：/)
    assert.match(text, /不替代用户决定/)
    const relative = text.split('详情：')[1]!
    assert.match(relative, /^\.dsh-orch\/reports\/sentinel-[\w.-]+\.md$/)
    assert.deepEqual(f.reports(), [relative.split('/').pop()])
    const report = readFileSync(join(f.repo, relative), 'utf8')
    assert.match(report, /需求要求删除又要求保留/)
    assert.match(report, /goal:S0/)
    assert.match(report, /核对原话并确认唯一目标/)
    const target = f.store().targets[TARGET]!
    assert.equal(target.failures, 0)
    assert.equal(target.fingerprints.length, 1)
    assert.equal(target.lastNoticeAt.length, 1)
    assert.equal(target.lastAuditOutcome?.delivered?.category, 'instruction')
    assert.equal(target.lastAuditedProgressSeq, 5)
    assert.deepEqual(f.store().audits, [INITIAL_NOW])
    assert.equal(existsSync(join(f.repo, '.dsh-orch', 'state.json')), true)
  } finally { f.stop() }
})

test('运行时：新增进展满 recheck 再审视，但同一版本精确指纹重复不生成报告也不再投递', async () => {
  const f = await fixture()
  try {
    await f.runtime.scan()
    assert.equal(f.messages.length, 1)
    assert.equal(f.reports().length, 1)
    f.targetEvents.push(assistant(6, T0 + 12 * MIN, '继续排查并补充了测试', 2))
    f.advance(16 * MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), 2)
    assert.equal(f.messages.length, 1, '重复发现被去重')
    assert.equal(f.reports().length, 1, '未投递不生成报告')
    const target = f.store().targets[TARGET]!
    assert.equal(target.fingerprints.length, 1)
    assert.equal(target.lastNoticeAt.length, 1)
    assert.equal(target.lastAuditedProgressSeq, 6)
    assert.equal(target.lastAuditOutcome?.findings, 1)
    assert.equal(target.lastAuditOutcome?.delivered, undefined)
    assert.equal(target.lastAuditOutcome?.deferred.length, 1, '合格但被去重的发现只记录')
  } finally { f.stop() }
})

test('运行时：低于门槛或 findings:[] 只记录不投递；不生成报告，也不计失败', async () => {
  const f = await fixture()
  try {
    f.setFactory(() => ({ result: ok([
      finding({ severity: 'low', confidence: 1, summary: '低严重度' }),
      finding({ severity: 'high', confidence: 0.74, summary: '低于置信门槛', evidence: ['progress:T2'] }),
    ]) }))
    await f.runtime.scan()
    assert.equal(f.calls(), 1)
    assert.equal(f.messages.length, 0)
    assert.equal(f.reports().length, 0)
    const target = f.store().targets[TARGET]!
    assert.equal(target.lastAuditOutcome?.findings, 2)
    assert.equal(target.lastAuditOutcome?.delivered, undefined)
    assert.equal(target.fingerprints.length, 0)
    assert.equal(target.failures, 0)
    assert.equal(target.lastAuditFinishedAt, INITIAL_NOW)
  } finally { f.stop() }
})

test('运行时：解析失败/非 completed/坏引用均无结论并按 15→30→60 分钟退避，无新进展也会在退避后重试', async () => {
  const f = await fixture()
  try {
    const responses: Result[] = [
      rawOutput('自由文本，不是 JSON'),
      { output: [], stopReason: 'error' },
      rawOutput(JSON.stringify({ findings: [finding({ evidence: ['goal:S999'] })] })),
    ]
    f.setFactory(() => ({ result: responses[f.calls() - 1]! }))
    await f.runtime.scan()
    assert.equal(f.calls(), 1)
    assert.equal(f.messages.length, 0)
    assert.equal(f.reports().length, 0)
    let target = f.store().targets[TARGET]!
    assert.equal(target.failures, 1)
    assert.equal(target.backoffUntil, INITIAL_NOW + 15 * MIN)
    assert.equal(target.lastError?.code, 'parse-not-json')
    assert.equal(target.lastAuditedProgressSeq, undefined, '失败不消耗进展门槛')
    f.advance(14 * MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), 1, '退避未到不调用')
    f.advance(1 * MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), 2)
    target = f.store().targets[TARGET]!
    assert.equal(target.failures, 2)
    assert.equal(target.backoffUntil, INITIAL_NOW + 15 * MIN + 30 * MIN)
    assert.equal(target.lastError?.code, 'stop-error')
    assert.equal(target.lastError?.message.includes('哨兵未正常完成'), true)
    f.advance(29 * MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), 2)
    f.advance(1 * MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), 3)
    target = f.store().targets[TARGET]!
    assert.equal(target.failures, 3)
    assert.equal(target.backoffUntil, INITIAL_NOW + 15 * MIN + 30 * MIN + 60 * MIN)
    assert.equal(target.lastError?.code, 'parse-unknown-evidence')
    assert.equal(target.lastError?.message.includes('goal:S999'), true)
    f.advance(60 * MIN)
    f.setFactory(() => ({ result: ok([finding()]) }))
    await f.runtime.scan()
    assert.equal(f.calls(), 4, '60 分钟封顶后重试成功')
    target = f.store().targets[TARGET]!
    assert.equal(target.failures, 0)
    assert.equal(target.backoffUntil, undefined)
    assert.equal(target.lastError, undefined)
    assert.equal(f.messages.length, 1)
    assert.equal(sentinelBackoffMs(1), 30 * MIN)
  } finally { f.stop() }
})

test('运行时：在飞期间真人修订（goalRevision 变）→ 过期结果丢弃、不投递、不落报告并回滚本次门槛', async () => {
  let resolveResult!: (value: Result) => void
  const pending = new Promise<Result>(resolve => { resolveResult = resolve })
  const f = await fixture()
  try {
    f.setFactory(() => ({ result: pending }))
    const scan = f.runtime.scan()
    await waitFor(() => f.calls() === 1)
    f.sourceEvents.push(user(2, T0 + 11 * MIN, '修订：不要动注册模块'))
    resolveResult(ok([finding()]))
    await scan
    assert.equal(f.messages.length, 0)
    assert.equal(f.reports().length, 0)
    assert.equal(f.store().targets[TARGET]?.lastAuditAt, undefined, '旧版本尝试回滚，不消费新版本资格')
    assert.equal(f.store().audits.length, 1, '真实调用仍计入全局小时限频')
    assert.equal(f.store().targets[TARGET]?.lastError, undefined)
  } finally { f.stop() }
})

test('运行时：在飞期间目标退出 active → 重新核实失败，丢弃结果、不投递并回滚', async () => {
  let resolveResult!: (value: Result) => void
  const pending = new Promise<Result>(resolve => { resolveResult = resolve })
  const f = await fixture()
  try {
    f.setFactory(() => ({ result: pending }))
    const scan = f.runtime.scan()
    await waitFor(() => f.calls() === 1)
    f.writeActive(false)
    resolveResult(ok([finding()]))
    await scan
    assert.equal(f.messages.length, 0)
    assert.equal(f.reports().length, 0)
    assert.equal(f.store().targets[TARGET]?.lastAuditAt, undefined)
    assert.equal(f.store().targets[TARGET]?.lastAuditedProgressSeq, undefined)
  } finally { f.stop() }
})

test('运行时：关闭配置立即取消在飞、停止定时并回滚资格；持久化过的小时调用计数保留', async () => {
  let resolveResult!: (value: Result) => void
  const pending = new Promise<Result>(resolve => { resolveResult = resolve })
  const f = await fixture()
  try {
    f.setFactory(() => ({ result: pending }))
    const scan = f.runtime.scan()
    await waitFor(() => f.calls() === 1)
    const signal = f.specs[0]!.signal as AbortSignal
    f.setEnabled(false)
    f.runtime.refresh()
    await scan
    assert.equal(signal.aborted, true)
    assert.equal(f.disposed() >= 1, true)
    assert.equal(f.messages.length, 0)
    assert.equal(f.reports().length, 0)
    assert.equal(f.store().targets[TARGET]?.lastAuditAt, undefined)
    assert.equal(f.store().audits.length, 1)
    resolveResult(ok([finding()]))
  } finally { f.stop() }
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
    assert.equal(f.reports().length, 0)
    const target = f.store().targets[TARGET]!
    assert.equal(target.failures, 1)
    assert.equal(target.lastError?.code, 'timeout')
    assert.equal(target.backoffUntil, INITIAL_NOW + 15 * MIN)
    assert.equal(target.lastAuditedProgressSeq, undefined)
    assert.equal(target.lastAuditOutcome, undefined)
  } finally { f.stop() }
})

test('运行时：在飞期间目标退出 active 由轻量监视器立即取消并释放激活，结果不再投递', async () => {
  const never = new Promise<Result>(() => { /* 取消后结果即使晚到也必须丢弃 */ })
  const f = await fixture({ monitorMs: 10 })
  try {
    f.setFactory(() => ({ result: never }))
    const scan = f.runtime.scan()
    await waitFor(() => f.calls() === 1)
    const signal = f.specs[0]!.signal as AbortSignal
    assert.equal(signal.aborted, false)
    f.writeActive(false)
    await waitFor(() => signal.aborted)
    await scan
    assert.equal(f.disposed() >= 1, true)
    assert.equal(f.messages.length, 0)
    assert.equal(f.reports().length, 0)
    assert.equal(f.store().targets[TARGET]?.lastAuditAt, undefined)
    assert.equal(f.store().targets[TARGET]?.failures, 0, '取消不是失败，不占退避')
  } finally { f.stop() }
})

test('运行时：先持久化已投递判定再同步 followup；抛错时回滚指纹/冷却/小时窗口与进展并退避，重试可成功', async () => {
  const f = await fixture()
  try {
    f.setFailFollowup(true)
    await f.runtime.scan()
    assert.equal(f.calls(), 1)
    assert.equal(f.messages.length, 0)
    assert.equal(f.reports().length, 0, '未真正投递不留报告')
    let target = f.store().targets[TARGET]!
    const fp = findingFingerprint(TARGET, f.binding.bindingId + ':' + target.goalRevision, finding()).length
    assert.equal(fp, 64)
    assert.equal(target.fingerprints.length, 0)
    assert.deepEqual(target.categoryNotices, {})
    assert.deepEqual(target.lastNoticeAt, [])
    assert.equal(target.failures, 1)
    assert.equal(target.backoffUntil, INITIAL_NOW + 15 * MIN)
    assert.equal(target.lastError?.code, 'followup-failed')
    assert.equal(target.lastAuditedProgressSeq, undefined)
    assert.equal(target.lastAuditOutcome?.delivered, undefined)
    f.setFailFollowup(false)
    f.advance(15 * MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), 2)
    assert.equal(f.messages.length, 1)
    assert.equal(f.reports().length, 1)
    target = f.store().targets[TARGET]!
    assert.equal(target.failures, 0)
    assert.equal(target.backoffUntil, undefined)
    assert.equal(target.fingerprints.length, 1)
    assert.equal(target.lastNoticeAt.length, 1)
    assert.equal(Object.keys(target.categoryNotices).length, 1)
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
    assert.equal(f.calls(), 1)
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

test('运行时：缺少宿主服务只 warn 一次并静默跳过，不抛异常、不发起调用', async () => {
  for (const name of ['subagents', 'sessionQuery', 'agents', 'agentPresets']) {
    const f = await fixture({ omit: [name] })
    try {
      await f.runtime.scan()
      assert.equal(f.warnings.some(message => message.includes('缺少服务') && message.includes('降级')), true, name)
      await f.runtime.scan()
      assert.equal(f.calls(), 0)
      assert.equal(f.messages.length, 0)
      assert.equal(f.warnings.filter(message => message.includes('缺少服务')).length, 1, '不重复告警')
    } finally { f.stop() }
  }
})

const heartbeatText = (f: Awaited<ReturnType<typeof fixture>>, index = 0): string => f.messages[index]?.content[0]?.text ?? ''

test('进度心跳：纯本地阶段催办不调模型，只入箱四字段短提醒并写 heartbeat 报告，不写任务状态/代码', async () => {
  const f = await fixture({ heartbeat: true, now: T0 + 9 * MIN })
  try {
    f.setEnabled(false)
    const stateBefore = readFileSync(f.stateFile, 'utf8')
    f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    await f.runtime.scan()
    assert.equal(f.messages.length, 0, '派发满 10 分钟前不催')
    assert.equal(f.calls(), 0)
    f.advance(1 * MIN)
    await f.runtime.scan()
    assert.equal(f.calls(), 0, '心跳不调用任何 LLM/startActivation')
    assert.equal(f.specs.length, 0)
    assert.equal(f.messages.length, 1)
    const message = f.messages[0]!
    assert.equal(message.role, 'user')
    assert.equal(message.source.kind, 'orchestrator-progress')
    assert.equal(message.source.form, 'notice')
    const text = heartbeatText(f)
    assert.ok(text.startsWith('[系统·进度心跳｜只读催办] 结论：'))
    for (const field of ['；改动：无（只读）；验证：', '；风险：']) assert.ok(text.includes(field), field)
    assert.ok(text.length <= 200, `actual=${text.length}`)
    const relative = text.split('详情：')[1]!
    assert.match(relative, /^\.dsh-orch\/reports\/heartbeat-[\w.-]+\.md$/)
    assert.deepEqual(f.reports(), [relative.split('/').pop()])
    assert.equal(f.reports().some(name => name.startsWith('sentinel-')), false)
    const report = readFileSync(join(f.repo, relative), 'utf8')
    for (const part of ['# 进度心跳报告', '类型：阶段汇报', '第 1/3 次', '下次冷却：下次冷却15分钟', '确认进展', 'seq T6', '未完成工具调用：1', '不调用模型', '不修改任务状态']) {
      assert.ok(report.includes(part), part)
    }
    assert.equal(readFileSync(f.stateFile, 'utf8'), stateBefore, '不写任务 state/证据')
    const target = f.store().targets[TARGET]!
    assert.equal(target.heartbeat?.notices, 1)
    assert.equal(target.heartbeat?.lastNoticeKind, 'report')
    assert.equal(target.heartbeat?.lastNoticeAt, T0 + 10 * MIN)
    assert.equal(target.heartbeat?.stallNotified, false)
    assert.equal(target.heartbeat?.lastProgressSeq, 6)
    assert.equal(target.lastAuditAt, undefined, '心跳不占哨兵 LLM 审计状态')
    assert.deepEqual(f.store().audits, [])
    assert.equal(f.sourceNotices.length, 0, '默认不提示源主会话')
  } finally { f.stop() }
})

test('进度心跳：仅 assistant/tool/call/失败结果/启动子代理都不算进展；running/未完成工具/活跃子代理/近期活动只进措辞，仍催卡点说明', async () => {
  const f = await fixture({ heartbeat: true, now: T0 + 20 * MIN })
  try {
    f.setEnabled(false)
    f.targetEvents.push(resultOf(6, T0 + 5 * MIN, 'c4', true))
    f.targetEvents.push(tool(7, T0 + 19 * MIN, { command: '仍在执行' }))
    f.emit('agent/status', { agent: { id: TARGET }, status: 'running' })
    f.addAgent('child-1', 'orch-executor')
    f.emit('subagent/start', { id: 'child-1', parentSessionId: TARGET, provider: 'spawn', runId: 'r1', local: true })
    f.addAgent('sentinel-child', 'orch-sentinel')
    f.emit('subagent/start', { id: 'sentinel-child', parentSessionId: TARGET, provider: 'spawn', runId: 'r2', local: true })
    await f.runtime.scan()
    assert.equal(f.calls(), 0)
    assert.equal(f.messages.length, 1)
    const text = heartbeatText(f)
    assert.match(text, /无新确认进展.*请说明卡点.*不判定卡死/)
    assert.match(text, /协调者运行中、1个子代理活跃、2个工具未完成、近期有活动/, '哨兵子代理不计入活跃直接子代理')
    assert.equal(text.includes('阶段汇报'), false)
    assert.ok(text.length <= 200)
    assert.equal(f.reports().length, 1)
    assert.match(readFileSync(join(f.repo, '.dsh-orch', 'reports', f.reports()[0]!), 'utf8'), /卡点说明/)
    const hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(hb.notices, 1)
    assert.equal(hb.lastNoticeKind, 'stall')
    assert.equal(hb.stallNotified, true)
    assert.equal(hb.lastProgressSeq, undefined, '失败结果/running/通知都不写入确认进展锚点')
    assert.equal(hb.lastProgressAt, undefined)
  } finally { f.stop() }
})

test('进度心跳：精确成功对外汇报才清零次数/冷却并重置锚点；错发会话或失败汇报不重置，汇报后新进展重新从第 1 次算', async () => {
  const f = await fixture({ heartbeat: true, now: T0 + 10 * MIN })
  try {
    f.setEnabled(false)
    f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    await f.runtime.scan()
    assert.equal(f.messages.length, 1)
    assert.equal(f.store().targets[TARGET]!.heartbeat?.notices, 1)
    f.targetEvents.push(namedCall(7, T0 + 11 * MIN, 'send-ok', 'session_send_message', { session_id: SOURCE, message: '阶段汇报' }))
    f.targetEvents.push(resultOf(8, T0 + 11 * MIN, 'send-ok'))
    f.targetEvents.push(resultOf(9, T0 + 12 * MIN, 'c4'))
    f.advance(3 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 1, '汇报后 2 分钟且未满 10 分钟不催')
    let hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(hb.notices, 0, '成功对外汇报清零次数')
    assert.equal(hb.lastNoticeAt, undefined, '成功对外汇报清零冷却')
    assert.equal(hb.lastNoticeKind, undefined)
    assert.equal(hb.stallNotified, false)
    assert.equal(hb.lastReportSeq, 8)
    assert.equal(hb.lastReportAt, T0 + 11 * MIN)
    assert.equal(hb.lastProgressRemindedSeq, 8)
    f.advance(8 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 2)
    assert.match(heartbeatText(f, 1), /第1\/3次，下次冷却15分钟/, '汇报后新进展重新从第 1 次开始')
    hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(hb.notices, 1)
    assert.equal(hb.lastNoticeAt, T0 + 21 * MIN)
    // 发错会话与失败汇报都不是成功对外汇报；失败结果也不刷新确认进展锚点。
    f.targetEvents.push(namedCall(10, T0 + 22 * MIN, 'send-wrong', 'session_send_message', { session_id: 'assistant-OTHER', message: '错发' }))
    f.targetEvents.push(resultOf(11, T0 + 22 * MIN, 'send-wrong'))
    f.targetEvents.push(namedCall(12, T0 + 22 * MIN, 'send-failed', 'session_send_message', { session_id: SOURCE, message: '失败' }))
    f.targetEvents.push(resultOf(13, T0 + 22 * MIN, 'send-failed', true))
    f.advance(4 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 2)
    hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(hb.notices, 1)
    assert.equal(hb.lastNoticeAt, T0 + 21 * MIN)
    assert.equal(hb.lastReportSeq, 8)
    assert.equal(hb.lastReportAt, T0 + 11 * MIN)
    assert.equal(hb.lastProgressSeq, 9, '失败结果/失败汇报不刷新进度锚点')
    assert.equal(f.calls(), 0)
  } finally { f.stop() }
})

test('进度心跳：冷却 15→30、最多 3 次；新进展开新无进展周期但不清零次数；第 3 次后即使再有新进展也静默', async () => {
  const f = await fixture({ heartbeat: true, now: T0 + 10 * MIN })
  try {
    f.setEnabled(false)
    f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    await f.runtime.scan()
    assert.equal(f.messages.length, 1)
    f.targetEvents.push(resultOf(7, T0 + 12 * MIN, 'c4'))
    f.advance(15 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 2)
    assert.match(heartbeatText(f, 1), /第2\/3次，下次冷却30分钟/)
    f.advance(14 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 2, '第二次后的冷却为 30 分钟')
    f.advance(16 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 3)
    assert.match(heartbeatText(f, 2), /第3\/3次，已达3次上限/)
    let hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(hb.notices, 3)
    assert.equal(hb.lastNoticeKind, 'stall')
    assert.equal(hb.stallNotified, true)
    f.targetEvents.push(tool(8, T0 + 65 * MIN, { command: '新进展也不能突破上限' }))
    f.targetEvents.push(resultOf(9, T0 + 65 * MIN, 'c8'))
    f.advance(100 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 3, '同一无汇报间隔最多 3 次')
    hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(hb.notices, 3)
    assert.equal(hb.lastNoticeKind, 'stall')
    assert.equal(f.calls(), 0)
  } finally { f.stop() }
})

test('进度心跳：followup 抛错不记成功并回滚次数/冷却且清理未投递报告；恢复后仍从第 1 次可重试', async () => {
  const f = await fixture({ heartbeat: true, now: T0 + 10 * MIN })
  try {
    f.setEnabled(false)
    f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    f.setFailFollowup(true)
    await f.runtime.scan()
    assert.equal(f.messages.length, 0)
    assert.equal(f.reports().length, 0)
    let hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(hb.notices, 0)
    assert.equal(hb.lastNoticeAt, undefined)
    assert.equal(hb.lastNoticeKind, undefined)
    assert.equal(hb.stallNotified, false)
    assert.equal(hb.lastProgressSeq, 6, '已观察到的进展锚点保留，但本次催办不算成功')
    assert.equal(hb.lastProgressAt, T0 + 2 * MIN)
    assert.equal(f.store().targets[TARGET]!.lastAuditAt, undefined)
    assert.equal(f.warnings.some(message => message.includes('投递心跳失败') && message.includes('回滚')), true)
    f.setFailFollowup(false)
    f.advance(1 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 1)
    assert.equal(f.reports().length, 1)
    hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(hb.notices, 1)
    assert.equal(hb.lastNoticeAt, T0 + 11 * MIN)
    assert.equal(hb.lastNoticeKind, 'report')
  } finally { f.stop() }
})

test('进度心跳：报告写入失败仍发短提醒且不引用假路径、不出现详情；协调者入箱仍计数一次', async () => {
  const f = await fixture({ heartbeat: true, now: T0 + 10 * MIN })
  try {
    f.setEnabled(false)
    f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    const blocker = join(f.repo, '.dsh-orch', 'reports')
    writeFileSync(blocker, '这里故意是文件，阻止报告目录创建', 'utf8')
    await f.runtime.scan()
    assert.equal(f.warnings.some(message => message.includes('心跳报告写入失败')), true)
    assert.equal(f.messages.length, 1)
    const text = heartbeatText(f)
    assert.equal(text.includes('详情：'), false)
    assert.equal(text.includes('.dsh-orch/reports'), false)
    assert.equal(text.includes('heartbeat-'), false)
    assert.match(text, /改动：无（只读）；验证：/)
    assert.ok(text.length <= 200)
    assert.equal(readFileSync(blocker, 'utf8'), '这里故意是文件，阻止报告目录创建')
    const hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(hb.notices, 1)
    assert.equal(hb.lastNoticeKind, 'report')
    assert.equal(f.calls(), 0)
  } finally { f.stop() }
})

test('进度心跳：可选源主会话提示默认关闭、开启后只对绑定且精确 live 的源 followup；源不在线不冷恢复不报错', async () => {
  const on = await fixture({ heartbeat: true, sourceNotice: true, now: T0 + 10 * MIN })
  try {
    on.setEnabled(false)
    on.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    await on.runtime.scan()
    assert.equal(on.messages.length, 1)
    assert.equal(on.sourceNotices.length, 1)
    const notice = on.sourceNotices[0]!
    assert.equal(notice.role, 'user')
    assert.equal(notice.source.kind, 'orchestrator-progress')
    assert.equal(notice.source.form, 'notice')
    const text = notice.content[0]!.text
    assert.match(text, new RegExp(`协调者会话 ${TARGET}`))
    assert.match(text, /只读知情，不能判定卡死，无需回复或转发/)
    assert.match(text, /不代表协调者已汇报/)
    assert.match(text, /\.dsh-orch\/reports\/heartbeat-/)
    assert.equal(on.calls(), 0)
  } finally { on.stop() }
  const offline = await fixture({ heartbeat: true, sourceNotice: true, now: T0 + 10 * MIN })
  try {
    offline.setEnabled(false)
    offline.setSourceLive(false)
    offline.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    await offline.runtime.scan()
    assert.equal(offline.messages.length, 1, '协调者仍收到催办')
    assert.equal(offline.sourceNotices.length, 0, '源不在线只跳过，不冷恢复')
    assert.equal(offline.store().targets[TARGET]!.heartbeat?.notices, 1)
    assert.equal(offline.warnings.some(message => message.includes('只读知情投递失败')), false)
    assert.equal(offline.calls(), 0)
  } finally { offline.stop() }
})

test('进度心跳：配置关闭后 refresh 停止新增且不调模型；重新启用恢复；目标离开 active 不再催办', async () => {
  const f = await fixture({ heartbeat: true, now: T0 + 10 * MIN })
  try {
    f.setEnabled(false)
    f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    f.setHeartbeatEnabled(false)
    f.runtime.refresh()
    await f.runtime.scan()
    assert.equal(f.messages.length, 0)
    assert.equal(f.reports().length, 0)
    assert.equal(f.calls(), 0)
    f.setHeartbeatEnabled(true)
    f.runtime.refresh()
    await f.runtime.scan()
    assert.equal(f.messages.length, 1)
    f.writeActive(false)
    f.advance(30 * MIN)
    f.targetEvents.push(resultOf(7, T0 + 20 * MIN, 'c4'))
    await f.runtime.scan()
    assert.equal(f.messages.length, 1, '目标离开 active 后不再新增催办')
    assert.equal(f.reports().length, 1)
    assert.equal(f.calls(), 0)
  } finally { f.stop() }
})

test('进度心跳：reuse 新派发产生新 binding 时重置次数/冷却/进展锚点，旧派发进展与通知不串新周期', async () => {
  const f = await fixture({ heartbeat: true, now: T0 + 10 * MIN })
  try {
    f.setEnabled(false)
    f.targetEvents.push(resultOf(6, T0 + 2 * MIN, 'c3'))
    await f.runtime.scan()
    assert.equal(f.messages.length, 1)
    assert.equal(f.store().targets[TARGET]!.heartbeat?.notices, 1)
    const reusedAt = T0 + 10 * MIN
    appendSentinelBinding({ sourceSessionId: SOURCE, targetSessionId: TARGET, targetSeqAtDispatch: 100, dispatchedAt: reusedAt, bindingId: 'binding-2' }, f.env)
    await f.runtime.scan()
    assert.equal(f.messages.length, 1, '新派发未满 10 分钟不催；旧进展不计入新周期')
    let hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(f.store().targets[TARGET]!.bindingId, 'binding-2')
    assert.equal(hb.dispatchedAt, reusedAt)
    assert.equal(hb.notices, 0)
    assert.equal(hb.lastNoticeAt, undefined)
    assert.equal(hb.lastProgressSeq, undefined)
    assert.equal(hb.lastProgressAt, undefined)
    f.advance(20 * MIN)
    await f.runtime.scan()
    assert.equal(f.messages.length, 2)
    assert.match(heartbeatText(f, 1), /第1\/3次/)
    hb = f.store().targets[TARGET]!.heartbeat!
    assert.equal(hb.notices, 1)
    assert.equal(hb.lastNoticeKind, 'stall')
    assert.equal(hb.lastProgressSeq, undefined)
    assert.equal(f.calls(), 0)
  } finally { f.stop() }
})

test('进度心跳：缺少心跳所需服务只降级告警一次、不调模型不抛错', async () => {
  for (const name of ['sessionQuery', 'agents', 'agentPresets']) {
    const f = await fixture({ heartbeat: true, omit: [name], now: T0 + 20 * MIN })
    try {
      f.setEnabled(false)
      await f.runtime.scan()
      await f.runtime.scan()
      assert.equal(f.warnings.some(message => message.includes('进度心跳缺少服务') && message.includes('降级') && message.includes('不调用模型')), true, name)
      assert.equal(f.warnings.filter(message => message.includes('进度心跳缺少服务')).length, 1)
      assert.equal(f.calls(), 0)
      assert.equal(f.messages.length, 0)
    } finally { f.stop() }
  }
})
