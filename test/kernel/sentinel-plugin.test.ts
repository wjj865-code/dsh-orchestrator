import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { appendSentinelBinding } from '../../src/guard/dispatch-ledger.ts'
import { Config, apply, inject, name, sentinelConfigSchema } from '../../src/sentinel/sentinel-plugin.ts'
import { readSentinelStore, sentinelStorePath } from '../../src/sentinel/sentinel-state.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import { asContext, tempDir } from '../helpers.ts'

const SENTINEL_ENTRY = pathToFileURL(fileURLToPath(new URL('../../src/sentinel/sentinel-plugin.ts', import.meta.url))).href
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
    const runtimeCleanupEffects = (): number => fiber.getEffects().filter(effect => effect.label === 'anonymous').length
    assert.equal(runtimeCleanupEffects(), 0, '两开关全关不注册运行时清理 effect')

    await app.loader.update(id, { config: { sentinel: true, progressHeartbeat: false, sentinelIntervalMinutes: 0.0001 } })
    assert.equal(app.loader.resolve(id).fiber, fiber, '热更新不得重挂 Fiber')
    assert.equal(fiber.state, app.fiber.state)
    assert.equal(await waitFor(() => missingWarnings().length === 1), true, '新行配置即时启用定时巡检')
    assert.equal(await waitFor(() => runtimeCleanupEffects() === 1), true, '启用后注册一个运行时清理 effect')

    await app.loader.update(id, { config: { sentinel: false, progressHeartbeat: false, sentinelIntervalMinutes: 0.0001 } })
    await sleep(60)
    assert.equal(missingWarnings().length, 1, '关闭后旧运行时停表，不再触发 tick')
    assert.equal(await waitFor(() => runtimeCleanupEffects() === 0), true, '两开关全关后运行时清理 effect 已释放')

    await app.loader.update(id, { config: { sentinel: true, progressHeartbeat: false, sentinelIntervalMinutes: 0.0001 } })
    assert.equal(await waitFor(() => missingWarnings().length === 2), true, '重新开启会创建新运行时并再次触发')
    assert.equal(await waitFor(() => runtimeCleanupEffects() === 1), true, '重开只注册一个新的运行时清理 effect，不累积')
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

const HOT_MIN = 60_000, HOT_TARGET = 'target-1', HOT_SOURCE = 'assistant-1'
type HotResult = { output: Array<{ type: 'text'; text: string }>; stopReason: string }
const HOT_FINDING = { category: 'instruction', severity: 'high', confidence: 0.9, summary: '需求要求删除又要求保留，建议先核对取舍', evidence: ['goal:S0'], suggestion: '核对原话并确认唯一目标' }
const hotOk = (findings: unknown[] = [HOT_FINDING]): HotResult => ({ output: [{ type: 'text', text: JSON.stringify({ findings }) }], stopReason: 'completed' })
const hotConfig = (overrides: Record<string, boolean | number> = {}): Record<string, VolatileRef<boolean | number>> => {
  const values: Record<string, boolean | number> = {
    ...sentinelConfigSchema.parse({}), sentinel: true, sentinelIntervalMinutes: 0.002, sentinelMinAgeMinutes: 0.001,
    progressHeartbeatMinutes: 0.001, progressStallMinutes: 0.001, progressCooldownMinutes: 0.001, ...overrides,
  }
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key, volatile(value)]))
}

/** 插件接线夹具：真实临时 state/账本/私有状态 + 可控 startActivation，热更新只经 loader/volatile-update handler。 */
const hotRuntime = () => {
  const repo = tempDir('orch-sentinel-hot-repo-'), home = tempDir('orch-sentinel-hot-dsh-')
  const env = { DSH_HOME: home }, t0 = Date.now() - 11 * HOT_MIN
  writeStateAt(stateFileForRoot(repo), { ...defaultState(t0), active: true, phase: 'execute' })
  appendSentinelBinding({ sourceSessionId: HOT_SOURCE, targetSessionId: HOT_TARGET, targetSeqAtDispatch: 1, dispatchedAt: t0, bindingId: 'binding-1' }, env)
  const hotUser = (seq: number, time: number) => ({ seq, time, type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: '修复登录，并补回归测试' }], source: { kind: 'user' } } })
  const hotAssistant = (seq: number, time: number, turn = 1) => ({ seq, time, type: 'assistant/message', data: { turn, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: '排查登录模块并核对测试' }], source: { kind: 'model' } } } })
  const sourceEvents = [hotUser(0, t0)]
  const targetEvents: Array<Record<string, unknown>> = [
    { seq: 0, time: t0, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [] } }, hotUser(1, t0 + HOT_MIN),
    hotAssistant(2, t0 + 2 * HOT_MIN),
    { seq: 3, time: t0 + 2 * HOT_MIN, type: 'tool/call', data: { turn: 1, step: 1, callId: 'c3', name: 'pwsh', arguments: '{"command":"pnpm test"}' } },
    { seq: 4, time: t0 + 2 * HOT_MIN, type: 'tool/result', data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c3', isError: false, content: [{ type: 'text', text: 'ok' }], source: { kind: 'tool', callId: 'c3' } } } },
    hotAssistant(5, t0 + 3 * HOT_MIN, 2),
  ]
  let reads = 0, disposed = 0
  const specs: Array<Record<string, unknown>> = [], cleanups: Array<() => void> = []
  const warnings: string[] = [], messages: Array<{ source: { kind: string } }> = []
  let pending: Promise<HotResult> | undefined, resolvePending: (r: HotResult) => void = () => {}
  let readHook: ((id: string, nth: number) => Promise<void>) | undefined
  const readCounts: Record<string, number> = {}, handlers = new Map<string, (...args: unknown[]) => unknown>()
  const liveAgent = { id: HOT_TARGET, session: { id: HOT_TARGET, header: { agentPreset: 'orch-executor', cwd: repo } }, followup: (m: { source: { kind: string } }) => { messages.push(m) } }
  const services: Record<string, unknown> = {
    subagents: { startActivation: async (spec: Record<string, unknown>) => { specs.push(spec); return { childId: 'child', result: pending ?? Promise.resolve(hotOk()), dispose: async () => { disposed += 1 } } } },
    sessionQuery: { readSession: async (id: string) => {
      reads += 1
      const nth = (readCounts[id] = (readCounts[id] ?? 0) + 1)
      if (readHook !== undefined) await readHook(id, nth)
      if (id !== HOT_SOURCE && id !== HOT_TARGET) throw new Error(`unknown session ${id}`)
      return { events: structuredClone(id === HOT_SOURCE ? sourceEvents : targetEvents) }
    } },
    agents: { get: (id: string) => id === HOT_TARGET ? liveAgent : undefined },
    agentPresets: { presetForSession: (s?: { id?: string }) => s?.id === HOT_TARGET ? 'orch-coordinator' : undefined },
    workingDirectory: { get: (s?: { id?: string }) => s?.id === HOT_TARGET ? repo : undefined },
  }
  const ctx = {
    get: (key: string) => services[key], logger: { warn: (m: string) => { warnings.push(m) } },
    effect: (register: () => () => void) => { cleanups.push(register()); return () => {} },
    on: (event: string, handler: (...args: unknown[]) => unknown) => { handlers.set(event, handler); return () => {} },
    loader: { entries: () => [] },
  }
  return {
    home, specs, warnings,
    reads: () => reads, disposed: () => disposed,
    sentinelNotices: () => messages.filter(m => m.source.kind === 'orchestrator-sentinel').length,
    heartbeatNotices: () => messages.filter(m => m.source.kind === 'orchestrator-progress').length,
    setPending: () => { pending = new Promise(r => { resolvePending = r }) }, resolvePending: () => { resolvePending(hotOk()) },
    target: () => readSentinelStore(sentinelStorePath(env)).targets[HOT_TARGET], audits: () => readSentinelStore(sentinelStorePath(env)).audits.length,
    apply: (raw: Record<string, VolatileRef<boolean | number>>) => { apply(asContext(ctx), raw) }, hot: () => { handlers.get('loader/volatile-update')?.() },
    dispose: async () => { for (const cleanup of cleanups) cleanup(); await sleep(15) },
    gateReads: (match: (id: string, nth: number) => boolean) => {
      let entered = false, release: () => void = () => {}
      const gate = new Promise<void>(r => { release = r })
      readHook = async (id, nth) => { if (!entered && match(id, nth)) { entered = true; await gate } }
      return { entered: () => entered, release }
    },
  }
}

const withHotEnv = async (run: (f: ReturnType<typeof hotRuntime>) => Promise<void>): Promise<void> => {
  const f = hotRuntime(), savedHome = process.env.DSH_HOME
  process.env.DSH_HOME = f.home
  try { await run(f) } finally {
    await f.dispose()
    if (savedHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = savedHome
  }
}

test('volatile 热更新：在飞仅关 sentinel 中止回滚不投递且保留心跳，重开不补审', async () => {
  await withHotEnv(async f => {
    const raw = hotConfig()
    f.setPending()
    f.apply(raw)
    assert.equal(await waitFor(() => f.specs.length === 1), true, f.warnings.join(' | '))
    const signal = f.specs[0]!.signal as AbortSignal
    const hbBefore = f.heartbeatNotices()
    assert.ok(hbBefore >= 1, '首 tick 心跳正常')
    raw.sentinel.set(false); f.hot()
    assert.deepEqual([signal.aborted, f.disposed()], [true, 1], '中止在飞并释放 activation')
    assert.equal(await waitFor(() => f.target()?.lastAuditAt === undefined), true, '回滚 lastAuditAt')
    assert.deepEqual([f.target()?.lastError, f.audits()], [undefined, 1], '不记失败且保留小时计数')
    assert.equal(await waitFor(() => f.heartbeatNotices() > hbBefore), true, '心跳继续')
    f.resolvePending()
    await sleep(60)
    assert.deepEqual([f.sentinelNotices(), f.target()?.lastAuditAt, f.specs.length], [0, undefined, 1], '迟到结果丢弃且不新增审视')
    raw.sentinel.set(true); f.hot()
    await sleep(25)
    assert.equal(f.specs.length, 1, '重开不立即补审')
    assert.equal(await waitFor(() => f.specs.length === 2), true, '重开后按间隔触发')
  })
})

test('volatile 热更新：仅关心跳不取消在飞审视，停止后续心跳且共享定时器继续巡检', async () => {
  await withHotEnv(async f => {
    const raw = hotConfig()
    f.setPending()
    f.apply(raw)
    assert.equal(await waitFor(() => f.specs.length === 1), true, f.warnings.join(' | '))
    const signal = f.specs[0]!.signal as AbortSignal
    assert.ok(f.heartbeatNotices() >= 1)
    raw.progressHeartbeat.set(false); f.hot()
    assert.deepEqual([signal.aborted, f.disposed()], [false, 0], '在飞审视不中止不释放')
    f.resolvePending()
    assert.equal(await waitFor(() => f.sentinelNotices() === 1), true, '在飞审视完成投递')
    const [hbAfter, readsAfter] = [f.heartbeatNotices(), f.reads()]
    await sleep(250)
    assert.equal(f.heartbeatNotices(), hbAfter, '不再新增心跳')
    assert.ok(f.reads() > readsAfter, 'sentinel 共享定时器继续巡检')
    assert.deepEqual([f.specs.length, f.target()?.failures, f.target()?.lastAuditAt !== undefined], [1, 0, true])
  })
})

test('volatile 热更新：sentinelIntervalMinutes 变更重排 timer，无关更新不重置 timer', async () => {
  await withHotEnv(async f => {
    const raw = hotConfig({ progressHeartbeat: false, sentinelMinAgeMinutes: 1e5, sentinelRecheckMinutes: 1e5, sentinelStallMinutes: 1e5 })
    f.apply(raw)
    assert.equal(f.reads(), 0, '启动不立即扫描')
    raw.sentinelIntervalMinutes.set(0.02); f.hot()
    await sleep(250)
    assert.equal(f.reads(), 0, '拉长间隔后旧 120ms timer 已清除')
    raw.sentinelIntervalMinutes.set(0.001); f.hot()
    assert.equal(await waitFor(() => f.reads() > 0), true, '缩短间隔后按新间隔触发')
    await sleep(10)
    const readsAfterTick = f.reads()
    for (let i = 0; i < 8; i += 1) {
      await sleep(15)
      raw.sentinelDuplicateMinutes.set(30 + i); f.hot()
    }
    assert.ok(f.reads() > readsAfterTick, '无关更新不重置已排 timer')
    assert.equal(f.specs.length, 0, '未到门槛不调用模型')
  })
})

test('volatile 热更新：两开关全关 stop 清表取消在飞，重开新 runtime 首间隔后才审视', async () => {
  await withHotEnv(async f => {
    const raw = hotConfig({ progressHeartbeat: false })
    f.setPending()
    f.apply(raw)
    assert.equal(await waitFor(() => f.specs.length === 1), true, f.warnings.join(' | '))
    const signal = f.specs[0]!.signal as AbortSignal
    raw.sentinel.set(false); f.hot()
    assert.deepEqual([signal.aborted, f.disposed()], [true, 1], '全关取消在飞并释放 activation')
    assert.equal(await waitFor(() => f.target()?.lastAuditAt === undefined), true, '回滚审视状态')
    const readsStopped = f.reads()
    await sleep(250)
    assert.deepEqual([f.reads(), f.specs.length], [readsStopped, 1], '关闭后旧 timer 清表')
    raw.sentinel.set(true); f.hot()
    await sleep(40)
    assert.deepEqual([f.reads(), f.specs.length], [readsStopped, 1], '重开须等完整间隔不补审')
    assert.equal(await waitFor(() => f.specs.length === 2), true, '完整间隔后触发新审视')
  })
})

test('volatile 热更新：重核实与预写前读窗口关闭 sentinel 不投递；预写前不预写、不占额度不启动激活', async () => {
  for (const window of ['source', 'target', 'revalidate'] as const) {
    await withHotEnv(async f => {
      const raw = hotConfig()
      const g = f.gateReads((id, nth) => id === (window === 'target' ? HOT_TARGET : HOT_SOURCE) && nth === (window === 'revalidate' ? 3 : 2))
      f.apply(raw)
      assert.equal(await waitFor(g.entered), true, `${window} 窗口未进入：${f.warnings.join(' | ')}`)
      const signal = f.specs[0]?.signal as AbortSignal | undefined
      raw.sentinel.set(false); f.hot()
      g.release()
      await sleep(60)
      const t = f.target()
      assert.deepEqual([t?.lastAuditAt, t?.lastAuditedProgressSeq, t?.fingerprints.length ?? 0, t?.lastError], [undefined, undefined, 0, undefined], '不提交/不预写审视状态')
      const started = window === 'revalidate'
      assert.deepEqual([f.sentinelNotices(), f.audits(), f.specs.length, f.disposed(), signal?.aborted ?? false], [0, started ? 1 : 0, started ? 1 : 0, started ? 1 : 0, started], '投递/小时额度/activation/中止语义')
    })
  }
})
