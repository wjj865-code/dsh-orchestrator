import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { Config, apply, inject, name, sentinelConfigSchema } from '../../src/sentinel-plugin.ts'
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

test('入口契约：独立 dsh-orchestrator-sentinel，inject 为空，自有 Config 恰含哨兵 9 键与心跳 5 键且全部 volatile', () => {
  assert.equal(name, 'dsh-orchestrator-sentinel')
  assert.deepEqual(inject, [])
  assert.equal(typeof apply, 'function')
  const dict = Config.dict as Record<string, { meta?: { default?: unknown; volatile?: boolean } }>
  const expected = [
    'sentinel', 'sentinelIntervalMinutes', 'sentinelMinAgeMinutes', 'sentinelRecheckMinutes',
    'sentinelStallMinutes', 'sentinelDuplicateMinutes', 'sentinelMaxAuditsPerHour',
    'sentinelMaxNoticesPerHour', 'sentinelContextChars',
    'progressHeartbeat', 'progressHeartbeatMinutes', 'progressStallMinutes',
    'progressCooldownMinutes', 'progressSourceNotice',
  ]
  assert.deepEqual(Object.keys(dict).sort(), [...expected].sort())
  for (const key of expected) assert.equal(dict[key]?.meta?.volatile, true, `${key} 必须 volatile`)
  for (const key of ['protectDefaultBranch', 'idleWatchdog', 'idleWatchdogMinutes', 'idleWatchdogIntervalMinutes']) {
    assert.equal(key in dict, false, `哨兵 Config 不得持有 ${key}`)
  }
})

test('sentinelConfigSchema：默认值保持哨兵关、心跳开；正小数与正整数可配，非法配置回落默认并 warn 后仍建默认心跳运行时', () => {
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
    progressSourceNotice: false,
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
  assert.equal(progress.progressSourceNotice, true)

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

test('旧 profile 兼容：新行未显式配置时读取 orchestrator 旧覆盖里的 14 键并运行；无 configEditor 时只告警不丢配置', async () => {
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
