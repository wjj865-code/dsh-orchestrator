import test from 'node:test'
import assert from 'node:assert/strict'
import { createWatchdog } from '../../src/prompt/watchdog.ts'
import type { WatchdogMessage } from '../../src/prompt/watchdog.ts'
import { asContext } from '../helpers.ts'

const MIN = 60_000
const TIMEOUT_MS = 15 * MIN
const COORDINATOR = 'session-coord'
const PLAIN = 'session-plain'
const textOf = (message: WatchdogMessage | undefined): string => String(message?.content[0]?.text)

const fixture = (options: { withAgents?: boolean; failFollowupOnce?: boolean; presets?: Map<string, unknown>; timeoutMs?: number | (() => number); intervalMs?: number | (() => number); enabled?: () => boolean } = {}) => {
  const messages: WatchdogMessage[] = []
  const warnings: string[] = []
  const handlers = new Map<string, (...args: unknown[]) => void>()
  const cleanups: Array<() => void> = []
  let now = 100 * MIN
  let failures = options.failFollowupOnce === true ? 1 : 0
  const coordinator = {
    session: { id: COORDINATOR, header: { agentPreset: 'orch-coordinator' } },
    followup: (message: WatchdogMessage) => { if (failures > 0) { failures -= 1; throw new Error('followup boom') } messages.push(message) },
  }
  const known = new Map<string, unknown>([
    [COORDINATOR, coordinator],
    [PLAIN, { session: { id: PLAIN, header: { agentPreset: 'default' } }, followup: (message: WatchdogMessage) => { messages.push(message) } }],
    ['c-1', { session: { header: { agentPreset: 'orch-executor' } } }],
    ['c-sentinel', { session: { header: { agentPreset: 'orch-sentinel' } } }],
  ])
  const watchdog = createWatchdog(asContext({
    on(event: string, handler: (...args: unknown[]) => void) { handlers.set(event, handler); return () => {} },
    get: (name: string) => options.withAgents === false ? undefined
      : name === 'agents' ? { get: (id: string) => known.get(id) }
        : name === 'agentPresets' && options.presets !== undefined ? { presetForSession: (session: { id?: string } | undefined) => options.presets?.get(session?.id ?? '') } : undefined,
    effect(register: () => () => void) { cleanups.push(register()) },
    logger: { warn: (message: string) => { warnings.push(message) } },
  }), { timeoutMs: options.timeoutMs ?? TIMEOUT_MS, intervalMs: options.intervalMs ?? 60 * MIN, enabled: options.enabled, now: () => now })
  return {
    messages, warnings,
    start: (parentSessionId: string, id: string, provider = 'spawn'): void => { handlers.get('subagent/start')?.({ runId: 'run-1', provider, parentSessionId, id, local: true }) },
    end: (id: string): void => { handlers.get('subagent/end')?.({ parentSessionId: COORDINATOR, id }) },
    fire: (event: string, payload: unknown): void => { handlers.get(event)?.(payload) },
    advance: (minutes: number): void => { now += minutes * MIN },
    scan: () => watchdog.scan(),
    open: (): void => { for (const cleanup of cleanups) cleanup() },
  }
}
test('S1/S3/S2：阈值内不提醒；到点向父协调者提醒一次「未汇报」并带安全文案，之后不重复', () => {
  const f = fixture()
  f.start(COORDINATOR, 'c-1')
  f.advance(14); f.scan()
  assert.equal(f.messages.length, 0, '阈值内不提醒')
  f.advance(1); f.scan()
  assert.equal(f.messages.length, 1)
  const message = f.messages[0]
  assert.deepEqual([message?.role, message?.source.kind, /15 分钟未汇报/.test(String(message?.source.summary))], ['user', 'orchestrator-watchdog', true])
  const text = textOf(message)
  for (const expected of ['15 分钟未汇报（自派出起算）', 'orch-executor', '只提醒，不取消、不改任务状态']) assert.ok(text.includes(expected), `提醒缺少「${expected}」：${text}`)
  f.advance(20); f.scan(); assert.equal(f.messages.length, 1, '同一激活不重复提醒')
  f.advance(60); f.scan(); assert.equal(f.messages.length, 1)
  f.open()
})
test('S1/S7：预设查不到回退 provider；父缺失、非协调者与哨兵子代理不建档，同一轮协调者子代理照常提醒', () => {
  const f = fixture()
  f.start('session-missing', 'c-missing'); f.start(PLAIN, 'c-plain'); f.start(COORDINATOR, 'c-sentinel')
  f.advance(120); f.scan()
  assert.equal(f.messages.length, 0)
  f.start(COORDINATOR, 'c-fallback', 'spawn')
  f.advance(20); f.scan()
  assert.equal(f.messages.length, 1, '同一轮协调者子代理照常提醒')
  assert.match(textOf(f.messages[0]), /spawn/)
  assert.deepEqual(f.warnings, [])
  f.open()
})
test('看门狗按当前有效 preset：旧 default 头的父升为协调者时提醒一次，旧协调者头的父降为 executor 时零消息', () => {
  const f = fixture({ presets: new Map<string, unknown>([[PLAIN, 'orch-coordinator'], [COORDINATOR, 'orch-executor']]) })
  f.start(PLAIN, 'c-1'); f.start(COORDINATOR, 'c-fallback')
  f.advance(20); f.scan()
  assert.equal(f.messages.length, 1)
  assert.match(textOf(f.messages[0]), /orch-executor/)
  f.open()
})
test('S4/S5：subagent/end 在超时前销档；结束后同一 id 再激活重新计时并可再提醒一次', () => {
  const f = fixture()
  f.start(COORDINATOR, 'c-1'); f.end('c-1')
  f.advance(20); f.scan()
  assert.equal(f.messages.length, 0, '超时前结束即已汇报，不提醒')
  f.start(COORDINATOR, 'c-1')
  f.advance(20); f.scan()
  assert.equal(f.messages.length, 1, '结束后同一 id 再激活重新计时')
  assert.match(textOf(f.messages[0]), /20 分钟未汇报/)
  f.advance(20); f.scan()
  assert.equal(f.messages.length, 1, '二次激活同样只提醒一次')
  f.open()
})
test('S6：活动事件不重置计时，未结束也照常按激活时间提醒', () => {
  const f = fixture()
  f.start(COORDINATOR, 'c-1')
  f.advance(10); f.fire('agent/assistant-stream', { agent: { id: 'c-1', session: { header: { agentPreset: 'orch-executor' } } }, frame: {} })
  f.fire('tools/result', { agent: { id: 'c-1' } })
  f.fire('agent/status', { agent: { id: 'c-1' }, status: 'idle' }); f.fire('agent/status', { agent: { id: 'c-1' }, status: 'running' })
  f.advance(10); f.scan()
  assert.equal(f.messages.length, 1, '只按激活时间判定，活动事件不重置计时')
  assert.match(textOf(f.messages[0]), /20 分钟未汇报/)
  f.open()
})
test('S8：agents 服务缺失只 warn 一次不抛；投递抛错只 warn 且不置已提醒，下次巡检重试', () => {
  const missing = fixture({ withAgents: false })
  assert.doesNotThrow(() => { missing.start(COORDINATOR, 'c-1'); missing.start(COORDINATOR, 'c-2'); missing.scan() })
  assert.deepEqual([missing.messages.length, missing.warnings.length, /agents 服务不可用/.test(missing.warnings[0] ?? '')], [0, 1, true])
  missing.open()
  const f = fixture({ failFollowupOnce: true })
  f.start(COORDINATOR, 'c-1')
  f.advance(20); f.scan()
  assert.deepEqual([f.messages.length, f.warnings.length, /followup boom/.test(f.warnings[0] ?? '')], [0, 1, true])
  f.scan()
  assert.equal(f.messages.length, 1, '重试成功')
  f.scan()
  assert.equal(f.messages.length, 1, '成功投递后不再重复')
  f.open()
})
test('createWatchdog：timeoutMs 每次扫描读取最新值；关闭时定时器不扫描，重新开启后继续提醒', async () => {
  let timeoutMs = 15 * MIN; const f = fixture({ timeoutMs: () => timeoutMs })
  f.start(COORDINATOR, 'c-1'); f.advance(10)
  assert.deepEqual(f.scan(), [])
  timeoutMs = 5 * MIN
  assert.equal(f.scan().length, 1)
  assert.equal(f.messages.length, 1)
  f.open()
  let enabled = false
  const g = fixture({ enabled: () => enabled, timeoutMs: 5 * MIN, intervalMs: 5 })
  g.start(COORDINATOR, 'c-1'); g.advance(10)
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual(g.messages, [])
  enabled = true
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(g.messages.length, 1)
  g.open()
})
