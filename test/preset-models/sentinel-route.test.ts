import test from 'node:test'
import assert from 'node:assert/strict'
import { appendSentinelBinding } from '../../src/guard/dispatch-ledger.ts'
import type { PresetModelRoute } from '../../src/prompt/preset-models.ts'
import { createSentinel } from '../../src/sentinel/sentinel.ts'
import type { SentinelOptions, SentinelRuntime } from '../../src/sentinel/sentinel.ts'
import { apply as applySentinelPlugin } from '../../src/sentinel/sentinel-plugin.ts'
import { readSentinelStore, sentinelStorePath } from '../../src/sentinel/sentinel-state.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import { asContext, tempDir } from '../helpers.ts'

const MIN = 60_000
const TARGET = 'target-1'
const SOURCE = 'assistant-1'

const user = (seq: number, time: number, text: string) => ({
  seq, time, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const assistant = (seq: number, time: number, text: string, turn = 1) => ({
  seq, time, type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text }], source: { kind: 'model' } } },
})
const tool = (seq: number, time: number) => ({
  seq, time, type: 'tool/call', data: { turn: 1, step: 1, callId: `c${seq}`, name: 'pwsh', arguments: JSON.stringify({ command: 'pnpm test' }) },
})

/** 假宿主：真实临时状态/账本/私有状态文件 + 可控 startActivation，用于观察 sentinel 启动参数。 */
const fixture = (options: { startFailure?: string; env?: NodeJS.ProcessEnv } = {}) => {
  const repo = tempDir('orch-preset-sentinel-repo-')
  const home = options.env === undefined ? tempDir('orch-preset-sentinel-dsh-') : undefined
  const env = options.env ?? { DSH_HOME: home! }
  writeStateAt(stateFileForRoot(repo), { ...defaultState(Date.now()), active: true, phase: 'execute' })
  const t0 = Date.now() - 11 * MIN
  const sourceEvents = [user(0, t0, '修复登录，并补回归测试')]
  const targetEvents: Array<Record<string, unknown>> = [
    { seq: 0, time: t0, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [] } },
    user(1, t0 + MIN, '修复登录，并补回归测试'),
    assistant(2, t0 + 2 * MIN, '先检查登录模块，计划补一组回归测试'),
    tool(3, t0 + 2 * MIN),
    assistant(5, t0 + 3 * MIN, '登录修复已初步完成，正在核对测试输出'),
  ]
  appendSentinelBinding({ sourceSessionId: SOURCE, targetSessionId: TARGET, targetSeqAtDispatch: 1, dispatchedAt: t0, bindingId: 'binding-1' }, env)
  const specs: Array<Record<string, unknown>> = []
  const warnings: string[] = []
  const cleanups: Array<() => void> = []
  const messages: unknown[] = []
  const liveAgent = {
    id: TARGET,
    // header 故意旧 preset，角色由有效 preset 投影决定。
    session: { id: TARGET, header: { agentPreset: 'orch-executor', cwd: repo } },
    followup(message: unknown) { messages.push(message) },
  }
  const services: Record<string, unknown> = {
    subagents: {
      async startActivation(spec: Record<string, unknown>) {
        specs.push(spec)
        if (options.startFailure !== undefined) throw new Error(options.startFailure)
        return {
          childId: 'sentinel-child',
          result: Promise.resolve({ output: [{ type: 'text', text: JSON.stringify({ findings: [] }) }], stopReason: 'completed' }),
          dispose: () => {},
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
    agents: { get: (id: string) => id === TARGET ? liveAgent : undefined },
    agentPresets: { presetForSession: (session: { id?: string } | undefined) => session?.id === TARGET ? 'orch-coordinator' : undefined },
  }
  const ctx = {
    get: (name: string) => services[name],
    logger: { warn: (message: string) => { warnings.push(message) } },
    effect: (register: () => () => void) => { cleanups.push(register()) },
  }
  return { repo, home, env, ctx, targetEvents, specs, warnings, cleanups, liveAgent, services, messages }
}

const makeRuntime = (f: ReturnType<typeof fixture>, modelRoute: () => PresetModelRoute | undefined): SentinelRuntime => {
  let id = 0
  const options: SentinelOptions = {
    enabled: () => true,
    heartbeatEnabled: () => false,
    intervalMs: () => 24 * 60 * MIN,
    minAgeMs: () => 0,
    recheckMs: () => 0,
    stallMs: () => 0,
    duplicateMs: () => 60 * MIN,
    maxAuditsPerHour: () => 100,
    maxNoticesPerHour: () => 100,
    contextChars: () => 6000,
    timeoutMs: () => 5000,
    now: () => Date.now(),
    newMessageId: () => `sentinel-msg-${++id}`,
    env: f.env,
    modelRoute,
  }
  return createSentinel(asContext(f.ctx), options)
}

const waitFor = async (predicate: () => boolean, timeoutMs = 2000): Promise<boolean> => {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 5))
  }
  return predicate()
}

test('哨兵直启：显式路由以 camelCase agentOptions 传给 startActivation，effort 为空省略，继承时不传', async () => {
  const withEffort = fixture()
  const runtimeWithEffort = makeRuntime(withEffort, () => ({ provider: 'prov-s', model: 'model-s', reasoningEffort: 'high' }))
  try {
    await runtimeWithEffort.scan()
    assert.equal(withEffort.specs.length, 1)
    const spec = withEffort.specs[0]!
    assert.equal(spec.provider, 'spawn', '后端 provider 仍是 spawn，模型 provider 在 agentOptions 内')
    assert.equal(spec.agentPreset, 'orch-sentinel')
    assert.deepEqual(spec.agentOptions, { provider: 'prov-s', model: 'model-s', reasoningEffort: 'high' })
    assert.equal(Object.hasOwn(spec, 'reasoning_effort'), false, '启动参数不得使用工具层 snake_case')
    assert.equal(Object.hasOwn(spec.agentOptions as object, 'reasoning_effort'), false)
  } finally { runtimeWithEffort.stop() }

  const withoutEffort = fixture()
  const runtimeWithoutEffort = makeRuntime(withoutEffort, () => ({ provider: 'prov-s', model: 'model-s' }))
  try {
    await runtimeWithoutEffort.scan()
    const agentOptions = withoutEffort.specs[0]!.agentOptions as Record<string, unknown>
    assert.deepEqual(agentOptions, { provider: 'prov-s', model: 'model-s' })
    assert.equal(Object.hasOwn(agentOptions, 'reasoningEffort'), false, 'effort 为空时不传 reasoningEffort')
  } finally { runtimeWithoutEffort.stop() }

  const inherited = fixture()
  const runtimeInherited = makeRuntime(inherited, () => undefined)
  try {
    await runtimeInherited.scan()
    assert.equal(inherited.specs.length, 1)
    assert.equal(Object.hasOwn(inherited.specs[0]!, 'agentOptions'), false, '继承父会话时不传 agentOptions')
  } finally { runtimeInherited.stop() }
})

test('哨兵直启：每次启动读取最新路由，配置变更或清除后下一次启动即时生效', async () => {
  const f = fixture()
  let route: PresetModelRoute | undefined = { provider: 'prov-a', model: 'model-a', reasoningEffort: 'max' }
  const runtime = makeRuntime(f, () => route)
  try {
    await runtime.scan()
    assert.equal(f.specs.length, 1)
    assert.deepEqual(f.specs[0]!.agentOptions, { provider: 'prov-a', model: 'model-a', reasoningEffort: 'max' })

    f.targetEvents.push(assistant(6, Date.now(), '继续补充测试', 2))
    route = { provider: 'prov-b', model: 'model-b' }
    await runtime.scan()
    assert.equal(f.specs.length, 2)
    assert.deepEqual(f.specs[1]!.agentOptions, { provider: 'prov-b', model: 'model-b' })

    f.targetEvents.push(assistant(7, Date.now(), '再次核对测试输出', 2))
    route = undefined
    await runtime.scan()
    assert.equal(f.specs.length, 3)
    assert.equal(Object.hasOwn(f.specs[2]!, 'agentOptions'), false, '清除配置后回到继承')
  } finally { runtime.stop() }
})

test('哨兵直启：宿主以模型路由拒绝启动时不静默吞掉，记录 start-failed 与错误信息', async () => {
  const f = fixture({ startFailure: 'model route rejected: not allowed' })
  const runtime = makeRuntime(f, () => ({ provider: 'prov-x', model: 'model-x' }))
  try {
    await runtime.scan()
    assert.equal(f.specs.length, 1)
    assert.deepEqual(f.specs[0]!.agentOptions, { provider: 'prov-x', model: 'model-x' })
    const target = readSentinelStore(sentinelStorePath(f.env)).targets[TARGET]
    assert.equal(target?.lastError?.code, 'start-failed')
    assert.match(target?.lastError?.message ?? '', /model route rejected/)
    assert.ok((target?.failures ?? 0) >= 1, '启动失败必须进入退避计数')
    assert.equal(f.messages.length, 0, '启动失败不得投递成功提醒')
  } finally { runtime.stop() }
})

test('哨兵入口：从 orchestrator 根配置读取 presetModels.sentinel，热改后下一次启动使用新路由，清空后继承', async () => {
  const savedHome = process.env.DSH_HOME
  const home = tempDir('orch-preset-sentinel-plugin-')
  process.env.DSH_HOME = home
  const f = fixture({ env: { DSH_HOME: home } })
  const rootEntry: { options: { id: string; config: Record<string, unknown> } } = { options: { id: 'orchestrator', config: { presetModels: { 'orch-sentinel': { provider: 'prov-1', model: 'model-1', reasoningEffort: 'high' } } } } }
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const ctx = {
    ...f.ctx,
    loader: { entries: () => [rootEntry] },
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); return () => {} },
  }
  try {
    applySentinelPlugin(asContext(ctx), {
      sentinel: true, progressHeartbeat: false,
      sentinelIntervalMinutes: 0.0002, sentinelMinAgeMinutes: 0.0001, sentinelRecheckMinutes: 0.0001, sentinelStallMinutes: 0.0001,
      sentinelDuplicateMinutes: 0.0001, sentinelMaxAuditsPerHour: 100, sentinelMaxNoticesPerHour: 100, sentinelContextChars: 6000,
    })
    assert.equal(handlers.has('loader/volatile-update'), true)
    assert.equal(await waitFor(() => f.specs.length >= 1), true, `首次 tick 未启动哨兵：${f.warnings.join(' | ')}`)
    assert.deepEqual(f.specs[0]!.agentOptions, { provider: 'prov-1', model: 'model-1', reasoningEffort: 'high' })

    rootEntry.options.config = { presetModels: { 'orch-sentinel': { provider: 'prov-2', model: 'model-2' } } }
    f.targetEvents.push(assistant(6, Date.now(), '进展一', 2))
    assert.equal(await waitFor(() => f.specs.length >= 2), true, `热改后未再次启动：${f.warnings.join(' | ')}`)
    assert.deepEqual(f.specs[1]!.agentOptions, { provider: 'prov-2', model: 'model-2' })
    assert.equal(Object.hasOwn(f.specs[1]!.agentOptions as object, 'reasoningEffort'), false)

    rootEntry.options.config = {}
    f.targetEvents.push(assistant(7, Date.now(), '进展二', 2))
    assert.equal(await waitFor(() => f.specs.length >= 3), true, `清空路由后未再次启动：${f.warnings.join(' | ')}`)
    assert.equal(Object.hasOwn(f.specs.at(-1)!, 'agentOptions'), false, '清空配置后回到继承')
  } finally {
    for (const cleanup of f.cleanups) cleanup()
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
  }
})
