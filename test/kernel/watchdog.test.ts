import test from 'node:test'
import assert from 'node:assert/strict'
import { createWatchdog } from '../../src/prompt/watchdog.ts'
import type { WatchdogMessage } from '../../src/prompt/watchdog.ts'
import { asContext } from '../helpers.ts'

const MIN = 60_000
const NOW = 100 * MIN
const TIMEOUT_MS = 15 * MIN
const COORDINATOR = 'session-coord'
const PLAIN = 'session-plain'

interface ChildAgent {
  session: { id: string; header: { agentPreset: string } }
}

interface FixtureOptions {
  withAgents?: boolean
  failFollowupOnce?: boolean
  presets?: Map<string, unknown>
}

const textOf = (message: WatchdogMessage | undefined): string => String(message?.content[0]?.text)

/** 单个用例的宿主夹具：事件表、agents 服务、可推进时钟与投递记录。 */
const fixture = (options: FixtureOptions = {}) => {
  const messages: WatchdogMessage[] = []
  const warnings: string[] = []
  const handlers = new Map<string, (...args: unknown[]) => void>()
  const cleanups: Array<() => void> = []
  let now = NOW
  let failures = options.failFollowupOnce === true ? 1 : 0

  const coordinator: ChildAgent & { followup: (message: WatchdogMessage) => void } = {
    session: { id: COORDINATOR, header: { agentPreset: 'orch-coordinator' } },
    followup(message) {
      if (failures > 0) {
        failures -= 1
        throw new Error('followup boom')
      }
      messages.push(message)
    },
  }
  const plain: ChildAgent & { followup: (message: WatchdogMessage) => void } = {
    session: { id: PLAIN, header: { agentPreset: 'default' } },
    followup(message) { messages.push(message) },
  }
  const known = new Map<string, unknown>([
    [COORDINATOR, coordinator],
    [PLAIN, plain],
    ['c-1', { session: { header: { agentPreset: 'orch-executor' } } }],
    ['c-sentinel', { session: { header: { agentPreset: 'orch-sentinel' } } }],
  ])
  const agents = { get: (id: string) => known.get(id) }
  const ctx = {
    on(event: string, handler: (...args: unknown[]) => void) { handlers.set(event, handler); return () => {} },
    get: (name: string) => options.withAgents === false ? undefined
      : name === 'agents' ? agents
        : name === 'agentPresets' && options.presets !== undefined ? { presetForSession: (session: { id?: string } | undefined) => options.presets?.get(session?.id ?? '') } : undefined,
    effect(register: () => () => void) { cleanups.push(register()) },
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  const watchdog = createWatchdog(asContext(ctx), { timeoutMs: TIMEOUT_MS, intervalMs: 60 * MIN, now: () => now })
  return {
    messages,
    warnings,
    /** 宿主真实事件只带 info（runId / provider / parentSessionId / id / local），没有第二个父对象参数。 */
    start: (parentSessionId: string, id: string, provider = 'spawn'): void => {
      handlers.get('subagent/start')?.({ runId: 'run-1', provider, parentSessionId, id, local: true })
    },
    end: (id: string): void => { handlers.get('subagent/end')?.({ parentSessionId: COORDINATOR, id }) },
    fire: (event: string, payload: unknown): void => { handlers.get(event)?.(payload) },
    advance: (minutes: number): void => { now += minutes * MIN },
    scan: () => watchdog.scan(),
    open: (): void => { for (const cleanup of cleanups) cleanup() },
  }
}

test('S1/S3：阈值内不提醒；越过阈值向父协调者提醒一次「未汇报」', () => {
  const f = fixture()
  f.start(COORDINATOR, 'c-1')
  f.advance(14)
  f.scan()
  assert.equal(f.messages.length, 0, '阈值内不提醒')
  f.advance(1)
  f.scan()
  assert.equal(f.messages.length, 1)
  const message = f.messages[0]
  assert.equal(message?.role, 'user')
  assert.equal(message?.source.kind, 'orchestrator-watchdog')
  assert.match(String(message?.source.summary), /15 分钟未汇报/)
  assert.match(textOf(message), /15 分钟未汇报（自派出起算）/)
  assert.match(textOf(message), /orch-executor/, '子代理预设由 agents 服务解析')
  assert.match(textOf(message), /只提醒，不取消、不改任务状态/)
  f.open()
})

test('S1：子代理预设查不到时回退事件里的 provider', () => {
  const f = fixture()
  f.start(COORDINATOR, 'c-fallback', 'spawn')
  f.advance(20)
  f.scan()
  assert.equal(f.messages.length, 1)
  assert.match(textOf(f.messages[0]), /spawn/)
  f.open()
})

test('看门狗按当前有效 preset：旧 default 头的父实际为协调者时超时提醒一次', () => {
  const presets = new Map<string, unknown>([[PLAIN, 'orch-coordinator']])
  const f = fixture({ presets })
  f.start(PLAIN, 'c-1')
  f.advance(20)
  f.scan()
  assert.equal(f.messages.length, 1)
  f.open()
})

test('看门狗按当前有效 preset：旧协调者头的父切到 executor 后超时零消息', () => {
  const presets = new Map<string, unknown>([[COORDINATOR, 'orch-executor']])
  const f = fixture({ presets })
  f.start(COORDINATOR, 'c-1')
  f.advance(20)
  f.scan()
  assert.equal(f.messages.length, 0)
  f.open()
})

test('S2：同一激活推进到两个阈值仍只提醒一次', () => {
  const f = fixture()
  f.start(COORDINATOR, 'c-1')
  f.advance(20)
  f.scan()
  assert.equal(f.messages.length, 1)
  f.advance(20)
  f.scan()
  assert.equal(f.messages.length, 1, '同一激活不重复提醒')
  f.advance(60)
  f.scan()
  assert.equal(f.messages.length, 1)
  f.open()
})

test('S4：subagent/end 视为已汇报，之后不再提醒', () => {
  const f = fixture()
  f.start(COORDINATOR, 'c-1')
  f.advance(20)
  f.scan()
  assert.equal(f.messages.length, 1)
  f.end('c-1')
  f.advance(20)
  f.scan()
  assert.equal(f.messages.length, 1, '结束后表项已清空')
  f.advance(120)
  f.scan()
  assert.equal(f.messages.length, 1)
  f.open()
})

test('S5：同一子代理 id 结束后再次激活，可再提醒一次', () => {
  const f = fixture()
  f.start(COORDINATOR, 'c-1')
  f.advance(20)
  f.scan()
  assert.equal(f.messages.length, 1)
  f.end('c-1')
  f.start(COORDINATOR, 'c-1')
  f.advance(20)
  f.scan()
  assert.equal(f.messages.length, 2, '新激活重新计时')
  assert.match(textOf(f.messages[1]), /20 分钟未汇报/)
  f.advance(20)
  f.scan()
  assert.equal(f.messages.length, 2, '二次激活同样只提醒一次')
  f.open()
})

test('S6：活动事件不再参与判定，未结束就照常提醒', () => {
  const f = fixture()
  f.start(COORDINATOR, 'c-1')
  f.advance(10)
  f.fire('agent/assistant-stream', { agent: { id: 'c-1', session: { header: { agentPreset: 'orch-executor' } } }, frame: {} })
  f.fire('tools/result', { agent: { id: 'c-1' } })
  f.fire('agent/status', { agent: { id: 'c-1' }, status: 'idle' })
  f.fire('agent/status', { agent: { id: 'c-1' }, status: 'running' })
  f.advance(10)
  f.scan()
  assert.equal(f.messages.length, 1, '只按激活时间判定，活动事件不重置计时')
  assert.match(textOf(f.messages[0]), /20 分钟未汇报/)
  f.open()
})

test('S7：父会话查不到或不是协调者时不建档、不投递', () => {
  const f = fixture()
  f.start('session-missing', 'c-missing')
  f.start(PLAIN, 'c-plain')
  f.advance(30)
  f.scan()
  assert.equal(f.messages.length, 0)
  f.start(COORDINATOR, 'c-1')
  f.advance(30)
  f.scan()
  assert.equal(f.messages.length, 1, '同一轮巡检里协调者子代理照常提醒')
  f.open()
})

test('S8：agents 服务缺失时不抛，只 warn 一次', () => {
  const f = fixture({ withAgents: false })
  assert.doesNotThrow(() => f.start(COORDINATOR, 'c-1'))
  assert.doesNotThrow(() => f.start(COORDINATOR, 'c-2'))
  assert.doesNotThrow(() => f.scan())
  assert.equal(f.messages.length, 0)
  assert.equal(f.warnings.length, 1)
  assert.match(f.warnings[0] ?? '', /agents 服务不可用/)
  f.open()
})

test('S8：投递抛错只 warn 且不置已提醒，下次巡检重试', () => {
  const f = fixture({ failFollowupOnce: true })
  f.start(COORDINATOR, 'c-1')
  f.advance(20)
  f.scan()
  assert.equal(f.messages.length, 0)
  assert.equal(f.warnings.length, 1)
  assert.match(f.warnings[0] ?? '', /followup boom/)
  f.scan()
  assert.equal(f.messages.length, 1, '重试成功')
  f.scan()
  assert.equal(f.messages.length, 1, '成功投递后不再重复')
  f.open()
})

test('createWatchdog：timeoutMs 每次扫描读取最新值，运行期下调阈值即时生效', () => {
  const messages: WatchdogMessage[] = []
  const handlers = new Map<string, (...args: unknown[]) => void>()
  let at = NOW
  let timeoutMs = 15 * MIN
  const watchdog = createWatchdog(asContext({
    on(event: string, handler: (...args: unknown[]) => void) { handlers.set(event, handler); return () => {} },
    get: () => ({
      get: () => ({
        session: { header: { agentPreset: 'orch-coordinator' } },
        followup(message: WatchdogMessage) { messages.push(message) },
      }),
    }),
  }), { timeoutMs: () => timeoutMs, intervalMs: () => 60 * MIN, now: () => at })
  handlers.get('subagent/start')?.({ parentSessionId: 'session-coord', id: 'c-1' })
  at += 10 * MIN
  assert.deepEqual(watchdog.scan(), [])
  timeoutMs = 5 * MIN
  assert.equal(watchdog.scan().length, 1)
  assert.equal(messages.length, 1)
  watchdog.stop()
})

test('createWatchdog：关闭时定时器不扫描，重新开启后继续提醒', async () => {
  const messages: WatchdogMessage[] = []
  const handlers = new Map<string, (...args: unknown[]) => void>()
  let enabled = false
  let at = NOW
  const watchdog = createWatchdog(asContext({
    on(event: string, handler: (...args: unknown[]) => void) { handlers.set(event, handler); return () => {} },
    get: () => ({
      get: () => ({
        session: { header: { agentPreset: 'orch-coordinator' } },
        followup(message: WatchdogMessage) { messages.push(message) },
      }),
    }),
  }), { enabled: () => enabled, timeoutMs: 5 * MIN, intervalMs: 5, now: () => at })
  handlers.get('subagent/start')?.({ parentSessionId: 'session-coord', id: 'c-1' })
  at += 10 * MIN
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.deepEqual(messages, [])
  enabled = true
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(messages.length, 1)
  watchdog.stop()
})

test('哨兵子代理不进入超时看门狗：即使父协调者在线、超时很久也不提醒', () => {
  const f = fixture()
  f.start(COORDINATOR, 'c-sentinel')
  f.advance(120)
  f.scan()
  assert.equal(f.messages.length, 0)
  assert.deepEqual(f.warnings, [])
  f.open()
})
