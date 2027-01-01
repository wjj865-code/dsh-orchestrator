import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { appendSentinelBinding } from '../../src/dispatch-ledger.ts'
import { Config, apply, inject, name, sentinelConfigSchema } from '../../src/sentinel-plugin.ts'
import { readSentinelStore, sentinelStorePath } from '../../src/sentinel-state.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/state.ts'
import { asContext, tempDir } from '../helpers.ts'

const SENTINEL_ENTRY = pathToFileURL(fileURLToPath(new URL('../../src/sentinel-plugin.ts', import.meta.url))).href
const PACKAGE_URL = new URL('../../package.json', import.meta.url).href

const sleep = (ms: number): Promise<void> => new Promise(resolve => { setTimeout(resolve, ms) })
const waitFor = async (predicate: () => boolean, timeoutMs = 1500): Promise<boolean> => {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return true
    await sleep(5)
  }
  return predicate()
}

interface VolatileRef<T> {
  get: () => T
  set: (next: T) => void
  [key: symbol]: unknown
}
const volatile = <T>(initial: T): VolatileRef<T> => {
  let current = initial
  return {
    get: () => current,
    set: (next: T) => { current = next },
    [Symbol.for('cosmokit.volatile.write')]: undefined,
  }
}

const setup = () => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const warnings: string[] = []
  const cleanups: Array<() => void> = []
  const ctx = {
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); return () => {} },
    effect(register: () => () => void) { cleanups.push(register()); return () => {} },
    logger: { warn: (message: string) => { warnings.push(message) } },
    get: (_key: string): unknown => undefined,
  }
  return { ctx: asContext(ctx), handlers, warnings, cleanups }
}

test('入口契约：独立 dsh-orchestrator-sentinel，inject 为空，自有 Config 恰含哨兵 9 键与心跳 4 键且全部 volatile', () => {
  assert.equal(name, 'dsh-orchestrator-sentinel')
  assert.deepEqual(inject, [])
  assert.equal(typeof apply, 'function')
  const dict = Config.dict as Record<string, { meta?: { default?: unknown; volatile?: boolean } }>
  const expected = [
    'sentinel', 'sentinelIntervalMinutes', 'sentinelMinAgeMinutes', 'sentinelRecheckMinutes',
    'sentinelStallMinutes', 'sentinelDuplicateMinutes', 'sentinelMaxAuditsPerHour',
    'sentinelMaxNoticesPerHour', 'sentinelContextChars',
    'progressHeartbeat', 'progressHeartbeatMinutes', 'progressStallMinutes',
    'progressCooldownMinutes',
  ]
  assert.deepEqual(Object.keys(dict).sort(), [...expected].sort())
  for (const key of expected) assert.equal(dict[key]?.meta?.volatile, true, `${key} 必须 volatile`)
  for (const key of ['protectDefaultBranch', 'idleWatchdog', 'idleWatchdogMinutes', 'idleWatchdogIntervalMinutes']) {
    assert.equal(key in dict, false, `哨兵 Config 不得持有 ${key}`)
  }
})

test('sentinelConfigSchema：13 键默认值保持哨兵关、心跳开，退役键被忽略；正小数与正整数可配，非法配置回落默认并 warn 后仍建默认心跳运行时', () => {
  const defaults = sentinelConfigSchema.parse({})
  assert.deepEqual(defaults, {
    sentinel: false,
    sentinelIntervalMinutes: 5,
    sentinelMinAgeMinutes: 10,
    sentinelRecheckMinutes: 15,
    sentinelStallMinutes: 20,
    sentinelDuplicateMinutes: 60,
    sentinelMaxAuditsPerHour: 6,
    sentinelMaxNoticesPerHour: 3,
    sentinelContextChars: 16000,
    progressHeartbeat: true,
    progressHeartbeatMinutes: 10,
    progressStallMinutes: 20,
    progressCooldownMinutes: 15,
  })
  const configured = sentinelConfigSchema.parse({
    sentinel: true, sentinelIntervalMinutes: 0.5, sentinelMinAgeMinutes: 2.125, sentinelRecheckMinutes: 3,
    sentinelStallMinutes: 4, sentinelDuplicateMinutes: 30, sentinelMaxAuditsPerHour: 2,
    sentinelMaxNoticesPerHour: 1, sentinelContextChars: 2000,
  })
  assert.equal(configured.sentinel, true)
  assert.equal(configured.sentinelIntervalMinutes, 0.5)
  assert.equal(configured.sentinelMinAgeMinutes, 2.125)
  assert.equal(configured.sentinelContextChars, 2000)
  const progress = sentinelConfigSchema.parse({
    progressHeartbeat: false, progressHeartbeatMinutes: 3, progressStallMinutes: 9,
    progressCooldownMinutes: 7, progressSourceNotice: true,
  })
  assert.equal(progress.progressHeartbeat, false)
  assert.equal(progress.progressHeartbeatMinutes, 3)
  assert.equal(progress.progressStallMinutes, 9)
  assert.equal(progress.progressCooldownMinutes, 7)
  assert.equal(Object.hasOwn(progress, 'progressSourceNotice'), false, '退役键不进入运行时配置')

  const f = setup()
  apply(f.ctx, { sentinel: 'yes', sentinelIntervalMinutes: -1, progressHeartbeatMinutes: 0 })
  assert.ok(f.warnings.some(message => message.includes('哨兵与心跳配置非法')), '非法配置必须 warn 并回落')
  assert.equal(f.cleanups.length, 1, '回落后默认 progressHeartbeat=true 仍创建共享运行时')
  for (const cleanup of f.cleanups) cleanup()
})

test('运行时条件：默认心跳单独开启也创建运行时；两者都关不创建；只开哨兵创建一份；缺事件服务明确 warn 降级并清理安全', () => {
  const bothOff = setup()
  apply(bothOff.ctx, { sentinel: false, progressHeartbeat: false })
  assert.equal(bothOff.cleanups.length, 0, '两者都关闭不注册运行时清理')
  assert.deepEqual(bothOff.warnings, [])
  assert.equal(bothOff.handlers.has('loader/volatile-update'), true, '关闭时仍监听热更新以便重新开启')

  const defaultOn = setup()
  apply(defaultOn.ctx, {})
  assert.equal(defaultOn.cleanups.length, 1, '默认 progressHeartbeat=true 注册共享运行时')
  assert.deepEqual(defaultOn.warnings, [], '默认构造不补审、不立即告警')
  for (const cleanup of defaultOn.cleanups) cleanup()

  const sentinelOnly = setup()
  apply(sentinelOnly.ctx, { sentinel: true, progressHeartbeat: false })
  assert.equal(sentinelOnly.cleanups.length, 1)
  assert.deepEqual(sentinelOnly.warnings, [])
  for (const cleanup of sentinelOnly.cleanups) cleanup()

  const missingOn = setup()
  const { on: _on, ...withoutOn } = missingOn.ctx
  assert.doesNotThrow(() => apply(asContext(withoutOn), { sentinel: true, progressHeartbeat: false }))
  assert.equal(missingOn.cleanups.length, 0)
  assert.ok(missingOn.warnings.some(message => /事件服务不可用，哨兵与进度心跳未启用/.test(message)))

  const missingOff = setup()
  const { on: _off, ...withoutOnOff } = missingOff.ctx
  assert.doesNotThrow(() => apply(asContext(withoutOnOff), { sentinel: false, progressHeartbeat: false }))
  assert.deepEqual(missingOff.warnings, [], '两者都关且缺事件服务时无需告警')
})

test('volatile 热更新：关闭态启用创建共享运行时并定时触发降级提醒；关闭立即停表，再开启恢复新运行时', async () => {
  const f = setup()
  const raw = {
    sentinel: volatile(false),
    progressHeartbeat: volatile(false),
    sentinelIntervalMinutes: volatile(0.0002),
  }
  apply(f.ctx, raw)
  assert.equal(f.cleanups.length, 0)
  const hot = f.handlers.get('loader/volatile-update')
  assert.ok(hot !== undefined, '必须监听 loader/volatile-update')
  raw.sentinel.set(true)
  hot()
  assert.equal(f.cleanups.length, 1)
  raw.sentinel.set(false)
  hot()
  await sleep(80)
  assert.equal(f.warnings.some(message => message.includes('orchestrator sentinel: 哨兵缺少服务')), false, '关闭后停表取消首个 tick')
  raw.sentinel.set(true)
  raw.sentinelIntervalMinutes.set(0.0001)
  hot()
  assert.equal(await waitFor(() => f.warnings.some(message => message.includes('orchestrator sentinel: 哨兵缺少服务'))), true, '重开后由定时器触发巡检并明确告警缺服务')
  for (const cleanup of f.cleanups) cleanup()
})

const warningsOf = (app: Context): string[] => app.logger.buffer
  .filter(message => message.type === 'warn')
  .flatMap(message => message.args)
  .filter((arg): arg is string => typeof arg === 'string')

const withApp = async (run: (app: Context) => Promise<void>): Promise<void> => {
  const app = new Context()
  const loaderFiber = app.plugin(Loader, { baseUrl: PACKAGE_URL })
  await loaderFiber
  try {
    await run(app)
  } finally {
    await loaderFiber.dispose()
    await app.fiber.dispose()
  }
}

const createEntry = (app: Context, options: { id?: string; name: string; config?: unknown }): Promise<string> =>
  app.loader.create(options as unknown as Parameters<Loader['create']>[0])

const makeLegacyFixture = (): { dir: string; url: string } => {
  const dir = tempDir('orch-sentinel-legacy-fixture-')
  const file = join(dir, 'orchestrator-fixture.mjs')
  writeFileSync(file, "export const name = 'legacy-orchestrator-fixture'\nexport function apply() {}\n", 'utf8')
  return { dir, url: pathToFileURL(file).href }
}

test('真实 Cordis Loader：独立入口保持 ACTIVE；volatile 热更新可即时启用/停用/重建共享运行时，不重挂 Fiber', async () => {
  await withApp(async app => {
    const id = await createEntry(app, { name: SENTINEL_ENTRY, config: { sentinel: false, progressHeartbeat: false } })
    await app.loader.await()
    const entry = app.loader.resolve(id)
    const fiber = entry.fiber
    assert.ok(fiber !== undefined)
    assert.equal(fiber.state, app.fiber.state)
    assert.deepEqual(warningsOf(app), [])
    const missingWarnings = (): string[] => warningsOf(app).filter(message => message.includes('orchestrator sentinel: 哨兵缺少服务'))

    await app.loader.update(id, { config: { sentinel: true, progressHeartbeat: false, sentinelIntervalMinutes: 0.0001 } })
    assert.equal(app.loader.resolve(id).fiber, fiber, '热更新不得重挂 Fiber')
    assert.equal(fiber.state, app.fiber.state)
    assert.equal(await waitFor(() => missingWarnings().length === 1), true, '新行配置即时启用定时巡检')

    await app.loader.update(id, { config: { sentinel: false, progressHeartbeat: false, sentinelIntervalMinutes: 0.0001 } })
    await sleep(60)
    assert.equal(missingWarnings().length, 1, '关闭后旧运行时停表，不再触发 tick')

    await app.loader.update(id, { config: { sentinel: true, progressHeartbeat: false, sentinelIntervalMinutes: 0.0001 } })
    assert.equal(await waitFor(() => missingWarnings().length === 2), true, '重新开启会创建新运行时并再次触发')
    await app.loader.update(id, { config: { sentinel: false, progressHeartbeat: false } })
    assert.equal(warningsOf(app).some(message => message.includes('配置非法')), false)
  })
})

test('旧 profile 兼容：新行未显式配置时读取 orchestrator 旧覆盖里的 13 键并运行；无 configEditor 时只告警不丢配置', async () => {
  const fixture = makeLegacyFixture()
  try {
    await withApp(async app => {
      await createEntry(app, {
        id: 'orchestrator', name: fixture.url,
        config: {
          protectDefaultBranch: true, sentinel: true, progressHeartbeat: false,
          sentinelIntervalMinutes: 0.0001, sentinelContextChars: 8000, progressHeartbeatMinutes: 3,
        },
      })
      const id = await createEntry(app, { id: 'orch-sentinel-runtime', name: SENTINEL_ENTRY, config: {} })
      await app.loader.await()
      assert.equal(await waitFor(() => warningsOf(app).some(message => message.includes('orchestrator sentinel: 哨兵缺少服务'))), true, '旧行 sentinel=true 必须驱动新运行时')
      const warnings = warningsOf(app)
      assert.ok(warnings.some(message => message.includes('宿主未提供 configEditor') && message.includes('兼容读取')), '无迁移宿主时明确说明仍兼容读取')
      assert.equal(warnings.some(message => message.includes('配置非法')), false)
      const rootConfig = app.loader.resolve('orchestrator').options.config as Record<string, unknown>
      assert.equal(rootConfig.sentinel, true, '未提供迁移能力时不得修改旧行')
      assert.equal(rootConfig.sentinelContextChars, 8000)
      await app.loader.update(id, { config: { sentinel: false, progressHeartbeat: false } })
    })
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

class FakeConfigEditor extends Service {
  readonly edits: Array<{ id: string; next: Record<string, unknown> }> = []
  fail = false
  constructor(ctx: Context) { super(ctx, 'configEditor') }
  async editRow(
    entry: { options: { id: string; config?: unknown } },
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    if (this.fail) throw new Error('simulated editor failure')
    const raw = entry.options.config
    const current = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw as Record<string, unknown> } : {}
    const next = change(current, {})
    await this.ctx.loader.update(entry.options.id, { config: next })
    this.edits.push({ id: entry.options.id, next: { ...next } })
  }
}

test('旧配置迁移：先写新行再清旧行；新行显式键优先，缺失键从旧行补齐，其余键保留', async () => {
  const fixture = makeLegacyFixture()
  try {
    await withApp(async app => {
      const editor = new FakeConfigEditor(app)
      await createEntry(app, {
        id: 'orchestrator', name: fixture.url,
        config: {
          protectDefaultBranch: true, customKeeper: 'keep', sentinel: true, progressHeartbeat: false,
          sentinelIntervalMinutes: 0.0001, sentinelContextChars: 8000, progressHeartbeatMinutes: 3,
        },
      })
      // 新行只显式给出 3 个键且全部与旧行相反：这些必须由新行赢，其余缺省键从旧行补。
      const id = await createEntry(app, {
        id: 'orch-sentinel-runtime', name: SENTINEL_ENTRY,
        config: { sentinel: false, progressHeartbeat: false, sentinelIntervalMinutes: 1, ownKeeper: 'keep' },
      })
      await app.loader.await()
      const migrated = await waitFor(() => editor.edits.length === 2)
      assert.equal(migrated, true, `迁移应完成新行写入与旧行清理两次编辑；warnings=${warningsOf(app).join(' | ')}；edits=${JSON.stringify(editor.edits)}`)
      assert.deepEqual(editor.edits.map(item => item.id), ['orch-sentinel-runtime', 'orchestrator'])
      const own = app.loader.resolve(id).options.config as Record<string, unknown>
      assert.equal(own.sentinel, false, '新行显式键优先于旧行')
      assert.equal(own.progressHeartbeat, false)
      assert.equal(own.sentinelIntervalMinutes, 1)
      assert.equal(own.sentinelContextChars, 8000, '旧行缺失于新行的键迁移过来')
      assert.equal(own.progressHeartbeatMinutes, 3)
      assert.equal(own.ownKeeper, 'keep', '新行其它键保留')
      const root = app.loader.resolve('orchestrator').options.config as Record<string, unknown>
      for (const key of Object.keys(own).filter(key => key !== 'ownKeeper')) {
        if (['sentinel', 'progressHeartbeat', 'sentinelIntervalMinutes', 'sentinelContextChars', 'progressHeartbeatMinutes'].includes(key)) {
          assert.equal(key in root, false, `旧行不得残留哨兵/心跳键 ${key}`)
        }
      }
      assert.equal(root.protectDefaultBranch, true, '旧行其它内核配置保留')
      assert.equal(root.customKeeper, 'keep', '旧行未知自定义键保留')
      assert.equal(warningsOf(app).some(message => message.includes('迁移失败') || message.includes('配置非法')), false)
      await sleep(40)
      assert.equal(warningsOf(app).some(message => message.includes('orchestrator sentinel: 哨兵缺少服务')), false, '迁移后新行显式停用两开关，不启动运行时')
    })
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

test('迁移失败韧性：宿主 configEditor 写入抛错只 warn，不改旧行，运行时继续按兼容回落生效', async () => {
  const fixture = makeLegacyFixture()
  try {
    await withApp(async app => {
      const editor = new FakeConfigEditor(app)
      editor.fail = true
      await createEntry(app, {
        id: 'orchestrator', name: fixture.url,
        config: { sentinel: true, progressHeartbeat: false, sentinelIntervalMinutes: 0.0001, sentinelContextChars: 8000 },
      })
      const id = await createEntry(app, { id: 'orch-sentinel-runtime', name: SENTINEL_ENTRY, config: {} })
      await app.loader.await()
      assert.equal(await waitFor(() => warningsOf(app).some(message => message.includes('迁移失败') && message.includes('继续按兼容读取运行'))), true)
      assert.equal(editor.edits.length, 0)
      const root = app.loader.resolve('orchestrator').options.config as Record<string, unknown>
      assert.equal(root.sentinel, true)
      assert.equal(root.sentinelContextChars, 8000)
      assert.equal(await waitFor(() => warningsOf(app).some(message => message.includes('orchestrator sentinel: 哨兵缺少服务'))), true, '迁移失败后旧行 sentinel=true 仍驱动运行时')
      await app.loader.update(id, { config: { sentinel: false, progressHeartbeat: false } })
    })
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true })
  }
})

const HOT_MIN = 60_000
const HOT_TARGET = 'target-1'
const HOT_SOURCE = 'assistant-1'
const hotUser = (seq: number, time: number, text: string) => ({
  seq, time, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } },
})
const hotAssistant = (seq: number, time: number, text: string, turn = 1) => ({
  seq, time, type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'hidden reasoning' }, { type: 'text', text }], source: { kind: 'model' } } },
})
const hotToolCall = (seq: number, time: number, callId: string) => ({
  seq, time, type: 'tool/call', data: { turn: 1, step: 1, callId, name: 'pwsh', arguments: JSON.stringify({ command: 'pnpm test' }) },
})
const hotToolResult = (seq: number, time: number, callId: string) => ({
  seq, time, type: 'tool/result', data: {
    turn: 1, step: 1,
    message: { role: 'tool', toolCallId: callId, isError: false, content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId } },
  },
})
type HotResult = { output: Array<{ type: 'text'; text: string }>; stopReason: string }
type HotMessage = { source: { kind: string }; content: Array<{ text: string }> }
const HOT_FINDING = {
  category: 'instruction', severity: 'high', confidence: 0.9,
  summary: '需求要求删除又要求保留，建议先核对取舍', evidence: ['goal:S0'], suggestion: '核对原话并确认唯一目标',
}
const hotOk = (findings: unknown[]): HotResult => ({ output: [{ type: 'text', text: JSON.stringify({ findings }) }], stopReason: 'completed' })
const sentinelMessages = (messages: HotMessage[]): HotMessage[] => messages.filter(message => message.source.kind === 'orchestrator-sentinel')
const heartbeatMessages = (messages: HotMessage[]): HotMessage[] => messages.filter(message => message.source.kind === 'orchestrator-progress')

interface HotConfig {
  sentinel: VolatileRef<boolean>
  progressHeartbeat: VolatileRef<boolean>
  sentinelIntervalMinutes: VolatileRef<number>
  sentinelMinAgeMinutes: VolatileRef<number>
  sentinelRecheckMinutes: VolatileRef<number>
  sentinelStallMinutes: VolatileRef<number>
  sentinelDuplicateMinutes: VolatileRef<number>
  sentinelMaxAuditsPerHour: VolatileRef<number>
  sentinelMaxNoticesPerHour: VolatileRef<number>
  sentinelContextChars: VolatileRef<number>
  progressHeartbeatMinutes: VolatileRef<number>
  progressStallMinutes: VolatileRef<number>
  progressCooldownMinutes: VolatileRef<number>
}
const hotConfig = (overrides: Partial<HotConfig> = {}): HotConfig => ({
  sentinel: volatile(true),
  progressHeartbeat: volatile(true),
  sentinelIntervalMinutes: volatile(0.001),
  sentinelMinAgeMinutes: volatile(0.001),
  sentinelRecheckMinutes: volatile(15),
  sentinelStallMinutes: volatile(20),
  sentinelDuplicateMinutes: volatile(60),
  sentinelMaxAuditsPerHour: volatile(10),
  sentinelMaxNoticesPerHour: volatile(10),
  sentinelContextChars: volatile(6000),
  progressHeartbeatMinutes: volatile(0.001),
  progressStallMinutes: volatile(0.001),
  progressCooldownMinutes: volatile(0.001),
  ...overrides,
})

/** 插件接线夹具：真实临时 state/账本/私有状态 + 可控 startActivation，热更新只经 loader/volatile-update handler。 */
const hotRuntime = () => {
  const repo = tempDir('orch-sentinel-hot-repo-')
  const home = tempDir('orch-sentinel-hot-dsh-')
  const env = { DSH_HOME: home }
  const t0 = Date.now() - 11 * HOT_MIN
  writeStateAt(stateFileForRoot(repo), { ...defaultState(t0), active: true, phase: 'execute' })
  const sourceEvents: Array<Record<string, unknown>> = [hotUser(0, t0, '修复登录，并补回归测试')]
  const targetEvents: Array<Record<string, unknown>> = [
    { seq: 0, time: t0, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [] } },
    hotUser(1, t0 + HOT_MIN, '修复登录，并补回归测试'),
    hotAssistant(2, t0 + 2 * HOT_MIN, '先检查登录模块，计划补一组回归测试'),
    hotToolCall(3, t0 + 2 * HOT_MIN, 'c3'),
    hotToolResult(4, t0 + 2 * HOT_MIN, 'c3'),
    hotAssistant(5, t0 + 3 * HOT_MIN, '登录修复已初步完成，正在核对测试输出', 2),
  ]
  appendSentinelBinding({ sourceSessionId: HOT_SOURCE, targetSessionId: HOT_TARGET, targetSeqAtDispatch: 1, dispatchedAt: t0, bindingId: 'binding-1' }, env)
  let calls = 0
  let reads = 0
  let disposed = 0
  const disposedAborted: boolean[] = []
  const specs: Array<Record<string, unknown>> = []
  const messages: HotMessage[] = []
  const warnings: string[] = []
  let pending: Promise<HotResult> | undefined
  let resolvePending: ((result: HotResult) => void) | undefined
  let readHook: ((sessionId: string, call: number) => Promise<void> | void) | undefined
  const liveAgent = {
    id: HOT_TARGET,
    session: { id: HOT_TARGET, header: { agentPreset: 'orch-executor', cwd: repo } },
    followup(message: HotMessage) { messages.push(message) },
  }
  const services: Record<string, unknown> = {
    subagents: {
      async startActivation(spec: Record<string, unknown>) {
        calls += 1
        specs.push(spec)
        return {
          childId: 'sentinel-child',
          result: pending ?? Promise.resolve(hotOk([])),
          dispose: () => { disposed += 1; disposedAborted.push(Boolean((spec.signal as AbortSignal).aborted)); return Promise.resolve() },
        }
      },
    },
    sessionQuery: {
      async readSession(sessionId: string) {
        reads += 1
        if (readHook !== undefined) await readHook(sessionId, reads)
        const events = sessionId === HOT_SOURCE ? sourceEvents : sessionId === HOT_TARGET ? targetEvents : undefined
        if (events === undefined) throw new Error(`unknown session ${sessionId}`)
        return { events: structuredClone(events) }
      },
    },
    agents: { get: (id: string) => id === HOT_TARGET ? liveAgent : undefined },
    agentPresets: { presetForSession: (session: { id?: string } | undefined) => session?.id === HOT_TARGET ? 'orch-coordinator' : undefined },
    workingDirectory: { get: (session: { id?: string } | undefined) => session?.id === HOT_TARGET ? repo : undefined },
  }
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const activeEffects = new Map<number, () => void>()
  let effectSeq = 0
  let onCalls = 0
  const ctx = {
    get: (name: string) => services[name],
    logger: { warn: (message: string) => { warnings.push(message) } },
    effect: (register: () => () => void) => {
      const id = ++effectSeq
      activeEffects.set(id, register())
      return () => {
        const cleanup = activeEffects.get(id)
        if (cleanup === undefined) return
        activeEffects.delete(id)
        cleanup()
      }
    },
    on(event: string, handler: (...args: unknown[]) => unknown) {
      onCalls += 1
      handlers.set(event, handler)
      return () => {}
    },
    loader: { entries: () => [] },
  }
  const dispose = async (): Promise<void> => {
    for (const cleanup of [...activeEffects.values()]) cleanup()
    activeEffects.clear()
    await sleep(15)
  }
  return {
    repo, home, env, specs, messages, warnings, disposedAborted,
    calls: () => calls, reads: () => reads, disposed: () => disposed,
    effects: () => activeEffects.size, onCalls: () => onCalls,
    setPending: () => { pending = new Promise<HotResult>(resolve => { resolvePending = resolve }) },
    resolvePending: (result: HotResult) => { resolvePending?.(result) },
    setReadHook: (hook: ((sessionId: string, call: number) => Promise<void> | void) | undefined) => { readHook = hook },
    store: () => readSentinelStore(sentinelStorePath(env)),
    apply: (raw: HotConfig) => { apply(asContext(ctx), raw) },
    hot: () => { handlers.get('loader/volatile-update')?.() },
    dispose,
  }
}

const withHotEnv = async (run: (f: ReturnType<typeof hotRuntime>) => Promise<void>): Promise<void> => {
  const f = hotRuntime()
  const savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = f.home
  try {
    await run(f)
  } finally {
    const pending = f.dispose()
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
    await pending
  }
}

test('volatile 热更新：在飞仅关闭 sentinel 立即中止审视、释放 activation、丢弃迟到结果不投递且保留心跳；重开不补审不重建运行时', async () => {
  await withHotEnv(async f => {
    const raw = hotConfig()
    f.setPending()
    f.apply(raw)
    assert.equal(await waitFor(() => f.specs.length === 1), true, `首个 tick 未启动审视：${f.warnings.join(' | ')}`)
    const signal = f.specs[0]!.signal as AbortSignal
    const heartbeatBefore = heartbeatMessages(f.messages).length
    assert.ok(heartbeatBefore >= 1, '首个 tick 心跳先正常运行')
    raw.sentinel.set(false)
    f.hot()
    assert.equal(signal.aborted, true, '关闭 sentinel 必须立即中止在飞审视')
    assert.equal(f.disposed(), 1, '取消必须释放 activation')
    assert.deepEqual(f.disposedAborted, [true], '释放时 signal 已中止')
    assert.equal(await waitFor(() => f.store().targets[HOT_TARGET]?.lastAuditAt === undefined), true, '取消回滚本次审视资格')
    assert.equal(f.store().targets[HOT_TARGET]?.lastError, undefined, '取消不记失败/超时')
    assert.equal(f.store().audits.length, 1, '已持久化的全局调用计数保留')
    assert.equal(await waitFor(() => heartbeatMessages(f.messages).length > heartbeatBefore), true, '关闭 sentinel 后心跳仍按间隔催办')
    assert.equal(f.specs.length, 1, '关闭 sentinel 后不再新增审视')
    f.resolvePending(hotOk([HOT_FINDING]))
    await sleep(80)
    assert.equal(sentinelMessages(f.messages).length, 0, '迟到结果不得投递')
    assert.equal(f.store().targets[HOT_TARGET]?.lastAuditAt, undefined, '迟到结果不得提交审视状态')
    assert.equal(f.store().targets[HOT_TARGET]?.failures ?? 0, 0, '迟到结果不得记失败')
    raw.sentinel.set(true)
    f.hot()
    assert.equal(f.specs.length, 1, '重新开启 sentinel 不立即补审')
    assert.equal(await waitFor(() => f.specs.length === 2), true, '重开后下一个间隔按定时触发审视')
    assert.equal(f.effects(), 1, '仅开关 sentinel 不重建运行时、不累积运行时清理监听')
    assert.equal(f.onCalls(), 1, '事件监听只注册一次')
  })
})

test('volatile 热更新：仅关闭 progressHeartbeat 立即停止新增心跳催办但不取消在飞审视', async () => {
  await withHotEnv(async f => {
    const raw = hotConfig()
    f.setPending()
    f.apply(raw)
    assert.equal(await waitFor(() => f.specs.length === 1), true, `首个 tick 未启动审视：${f.warnings.join(' | ')}`)
    const signal = f.specs[0]!.signal as AbortSignal
    assert.ok(heartbeatMessages(f.messages).length >= 1, '首个 tick 心跳先正常运行')
    raw.progressHeartbeat.set(false)
    f.hot()
    assert.equal(signal.aborted, false, '仅关心跳不得取消在飞审视')
    assert.equal(f.disposed(), 0, '仅关心跳不得释放 activation')
    f.resolvePending(hotOk([HOT_FINDING]))
    assert.equal(await waitFor(() => sentinelMessages(f.messages).length === 1), true, '在飞审视仍正常完成并投递')
    const heartbeatAfter = heartbeatMessages(f.messages).length
    const readsAfter = f.reads()
    await sleep(200)
    assert.equal(heartbeatMessages(f.messages).length, heartbeatAfter, '关闭心跳后不再新增催办')
    assert.ok(f.reads() > readsAfter, 'sentinel 仍开启，共享定时器继续巡检')
    assert.equal(f.specs.length, 1, '无新到期项不新增审视')
    const target = f.store().targets[HOT_TARGET]!
    assert.equal(target.failures, 0)
    assert.ok(target.lastAuditAt !== undefined)
  })
})

test('volatile 热更新：sentinelIntervalMinutes 变更清除旧 timer 按新间隔重排，无关 volatile 更新不重置 timer', async () => {
  await withHotEnv(async f => {
    const raw = hotConfig({
      progressHeartbeat: volatile(false),
      sentinelIntervalMinutes: volatile(0.002),
      sentinelMinAgeMinutes: volatile(100000),
      sentinelRecheckMinutes: volatile(100000),
      sentinelStallMinutes: volatile(100000),
    })
    f.apply(raw)
    assert.equal(f.reads(), 0, '启动不立即扫描')
    raw.sentinelIntervalMinutes.set(0.02)
    f.hot()
    await sleep(300)
    assert.equal(f.reads(), 0, '拉长间隔后旧 120ms timer 已清除，300ms 内不得触发')
    raw.sentinelIntervalMinutes.set(0.001)
    f.hot()
    assert.equal(await waitFor(() => f.reads() > 0), true, '缩短间隔后按新 60ms 间隔即时触发')
    assert.equal(f.calls(), 0, '未到门槛不调用模型')
    await sleep(10)
    const readsAfterFirstTick = f.reads()
    for (let i = 0; i < 8; i += 1) {
      await sleep(15)
      raw.sentinelDuplicateMinutes.set(30 + i)
      f.hot()
    }
    assert.ok(f.reads() > readsAfterFirstTick, '无关 volatile 更新不重置已排 timer，间隔到期仍触发')
    assert.equal(f.calls(), 0)
  })
})

test('volatile 热更新：两开关全关 stop 取消在飞并清表释放运行时，重开新 runtime 首个间隔后才审视且不累积', async () => {
  await withHotEnv(async f => {
    const raw = hotConfig({
      progressHeartbeat: volatile(false),
      sentinelIntervalMinutes: volatile(0.002),
    })
    f.setPending()
    f.apply(raw)
    assert.equal(await waitFor(() => f.specs.length === 1), true, `首个 tick 未启动审视：${f.warnings.join(' | ')}`)
    assert.equal(f.effects(), 1, '运行中只持有一个运行时清理监听')
    const signal = f.specs[0]!.signal as AbortSignal
    raw.sentinel.set(false)
    f.hot()
    assert.equal(signal.aborted, true, '两开关全关立即取消在飞')
    assert.equal(f.disposed(), 1)
    assert.equal(await waitFor(() => f.effects() === 0), true, 'stop 释放旧运行时清理监听，不随重开累积')
    assert.equal(await waitFor(() => f.store().targets[HOT_TARGET]?.lastAuditAt === undefined), true)
    const readsStopped = f.reads()
    await sleep(300)
    assert.equal(f.reads(), readsStopped, '关闭后旧 timer 已清表，不再触发 tick')
    assert.equal(f.specs.length, 1)
    raw.sentinel.set(true)
    f.hot()
    assert.equal(f.effects(), 1, '重开只持有新的一个运行时清理监听')
    assert.equal(f.reads(), readsStopped, '重开不立即扫描/补审')
    assert.equal(f.specs.length, 1)
    await sleep(40)
    assert.equal(f.reads(), readsStopped, '新 runtime 首个 tick 须等完整间隔，不补审')
    assert.equal(await waitFor(() => f.specs.length === 2), true, '一个间隔后定时触发新审视')
    assert.equal(f.onCalls(), 1, '事件监听只注册一次')
  })
})

test('volatile 热更新：结果已回、重核实读日志等待中关闭 sentinel 仍取消，不投递也不提交 lastAuditAt/指纹', async () => {
  await withHotEnv(async f => {
    const raw = hotConfig()
    f.setPending()
    let armGate = false
    let gateEntered = false
    let releaseGate!: () => void
    const gate = new Promise<void>(resolve => { releaseGate = resolve })
    f.setReadHook(async (sessionId) => {
      if (armGate && sessionId === HOT_SOURCE) {
        armGate = false
        gateEntered = true
        await gate
      }
    })
    f.apply(raw)
    assert.equal(await waitFor(() => f.specs.length === 1), true, `首个 tick 未启动审视：${f.warnings.join(' | ')}`)
    const signal = f.specs[0]!.signal as AbortSignal
    armGate = true
    f.resolvePending(hotOk([HOT_FINDING]))
    assert.equal(await waitFor(() => gateEntered), true, '未进入结果返回后的重核实读日志窗口')
    raw.sentinel.set(false)
    f.hot()
    assert.equal(signal.aborted, true, '重核实等待中关闭 sentinel 仍立即中止')
    assert.equal(f.disposed(), 1, '释放 activation')
    releaseGate()
    await sleep(80)
    assert.equal(sentinelMessages(f.messages).length, 0, '重核实窗口关闭后不得投递迟到结果')
    const target = f.store().targets[HOT_TARGET]!
    assert.equal(target.lastAuditAt, undefined, '取消必须回滚 lastAuditAt')
    assert.equal(target.lastAuditedProgressSeq, undefined, '取消不得提交已审进展水位')
    assert.equal(target.fingerprints.length, 0, '取消不得提交指纹')
    assert.equal(target.lastNoticeAt.length, 0, '取消不得提交提醒窗口')
    assert.equal(target.lastError, undefined, '取消不记失败/超时')
    assert.equal(f.store().audits.length, 1, '已持久化的全局调用计数保留')
    assert.equal(f.specs.length, 1, '取消后不再新增审视')
  })
})

test('volatile 热更新：预写前读日志等待中关闭 sentinel 放弃本次审视，不预写、不记小时窗口也不启动激活', async () => {
  for (const gateName of ['source', 'target'] as const) {
    await withHotEnv(async f => {
      const raw = hotConfig()
      f.setPending()
      let sourceReads = 0
      let targetReads = 0
      let gateEntered = false
      let releaseGate!: () => void
      const gate = new Promise<void>(resolve => { releaseGate = resolve })
      f.setReadHook(async (sessionId) => {
        if (sessionId === HOT_SOURCE) sourceReads += 1
        if (sessionId === HOT_TARGET) targetReads += 1
        const atGate = gateName === 'source'
          ? sessionId === HOT_SOURCE && sourceReads === 2
          : sessionId === HOT_TARGET && targetReads === 2
        if (atGate) {
          gateEntered = true
          await gate
        }
      })
      f.apply(raw)
      assert.equal(await waitFor(() => gateEntered), true, `${gateName} 读日志窗口未出现：${f.warnings.join(' | ')}`)
      raw.sentinel.set(false)
      f.hot()
      releaseGate()
      await sleep(80)
      assert.equal(f.specs.length, 0, `${gateName} 等待中取消不得进入预写或启动模型审视`)
      assert.equal(f.calls(), 0)
      assert.equal(f.disposed(), 0, '未启动激活无需释放')
      assert.equal(sentinelMessages(f.messages).length, 0)
      assert.equal(f.store().targets[HOT_TARGET]?.lastAuditAt, undefined, '取消不得预写 lastAuditAt')
      assert.equal(f.store().targets[HOT_TARGET]?.lastError, undefined)
      assert.equal(f.store().audits.length, 0, '取消不得消耗小时审视窗口')
    })
  }
})
