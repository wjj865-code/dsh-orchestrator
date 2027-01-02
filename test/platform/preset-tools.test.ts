import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { asContext, tempDir } from '../helpers.ts'
import { apply, inject, name } from '../../preset-tools.ts'
import type { PresetToolsConfig } from '../../preset-tools.ts'

// 审计日志目录注入临时目录，不碰真实 DSH_HOME；本文件只断言工具可见性这一可观察行为。
const logHome = tempDir('orch-preset-log-')
const logStateDir = join(logHome, 'state', 'orchestrator')
after(() => { rmSync(logHome, { recursive: true, force: true }) })
const requireFromTools = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
const { createScope } = await import(pathToFileURL(requireFromTools.resolve('@deepseek-ai/dsh-scope')).href) as { createScope: (ctx: Context, key: object) => { ctx: Context; dispose: () => Promise<void> } }
/** ToolsService 构造时只需要 systemPrompt.tools() 回调；最小桩服务让真实工具核跑起来。 */
class StubSystemPrompt extends Service { static inject: string[] = []; constructor(ctx: Context) { super(ctx, 'systemPrompt') } tools(): () => void { return () => {} } }
const definition = (toolName: string): ToolDefinition => ({ name: toolName, description: 'preset-tools test fixture', parameters: { type: 'object', properties: {} }, output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'ok' }] }, execute: async () => 'ok' })

interface RealScope { visible: () => string[]; mount: (config: PresetToolsConfig) => Promise<void>; unmount: () => Promise<void>; addGlobals: (names: readonly string[]) => void }

/** 每个场景一套真实 Cordis/ToolsService/scope，经公开 getAll(scope) 观察工具表；只卸载插件、释放注册表并销毁 scope。 */
const withRealScope = async (globals: readonly string[], owned: readonly string[], body: (surface: RealScope) => Promise<void>): Promise<void> => {
  const ctx = new Context(); await ctx.plugin(StubSystemPrompt); await ctx.plugin(ToolsService)
  const releaseRoot = ctx.tools.setRoot(new NativeToolRegistry()); const registered = new Set<string>()
  // run_code 不能直接 register，也不能被 restrict 点名；按真实宿主方式由继承注册表供给。
  const included = new Map<string, ToolDefinition>()
  const register = (names: readonly string[]): void => { for (const toolName of names) { if (registered.has(toolName) || included.has(toolName)) continue; if (toolName === 'run_code') included.set(toolName, definition(toolName)); else { ctx.tools.register(definition(toolName)); registered.add(toolName) } } }
  register(globals)
  const releaseIncluded = ctx.tools.include({ get: toolName => included.get(toolName), getAll: () => [...included.values()] })
  const scopeKey = { id: 'orch-preset-tools-test' }; const scope = createScope(ctx, scopeKey)
  // 预设自有工具注册在预设 scope 子插件上：它声明 inject tools，与真实预设挂载时的上下文一致。
  const ownedFiber = scope.ctx.plugin({ name: 'orch-preset-tools-owned-fixture', inject: ['tools'], apply: (ownedCtx: Context) => { for (const toolName of owned) ownedCtx.tools.register(definition(toolName)) } })
  await ownedFiber
  let fiber: { dispose: () => Promise<void> } | undefined
  const surface: RealScope = {
    visible: () => ctx.tools.getAll(scopeKey).map(tool => tool.name).sort(),
    mount: async config => { const mounted = scope.ctx.plugin({ name, inject, apply }, { stateDir: logStateDir, ...config }); await mounted; fiber = mounted },
    unmount: async () => { const mounted = fiber; fiber = undefined; if (mounted !== undefined) await mounted.dispose() },
    addGlobals: names => { register(names) },
  }
  try { await body(surface) } finally { await surface.unmount(); releaseIncluded(); releaseRoot(); await scope.dispose() }
}

interface RestrictFilter { deny?: string[] }
interface LegacyRule { deny: ReadonlySet<string>; active: boolean }
interface SurfaceStep { globals?: string[]; fire?: boolean; expected: string[] }
interface SurfaceCase { label: string; globals: string[]; owned?: string[]; config: PresetToolsConfig; steps: SurfaceStep[]; restored: string[] }
/** 旧宿主 ctx：只模拟 0.2.x 的 view().restrictableNames、deny 栈、tools/change 监听与清理恢复。 */
interface LegacyCtx {
  tools: { view: () => { restrictableNames: ReadonlySet<string> }; restrict: (filter: RestrictFilter) => () => void }; on: (event: string, listener: () => void) => () => void; effect: (register: () => () => void) => unknown; logger: { info: (message: string) => void }
  setGlobals: (next: string[]) => void; fire: () => void; visible: (presetOwned?: string[]) => string[]; listenerCount: () => number; cleanup: () => void
}

/** 真实现行平台已无 view()；这个版本边界替身只服务旧宿主兼容分支。 */
const makeLegacyCtx = (globals: string[] = []): LegacyCtx => {
  let names = [...globals]
  const listeners: Array<() => void> = []; const rules: LegacyRule[] = []; const cleanups: Array<() => void> = []
  const notify = (): void => { for (const listener of [...listeners]) listener() }
  return {
    tools: {
      view: () => ({ restrictableNames: new Set(names) }),
      restrict: filter => { const rule: LegacyRule = { deny: new Set(filter.deny ?? []), active: true }; rules.push(rule); notify(); return () => { if (!rule.active) return; rule.active = false; const index = rules.indexOf(rule); if (index >= 0) rules.splice(index, 1); notify() } },
    },
    on: (event, listener) => { if (event !== 'tools/change') return () => {}; listeners.push(listener); return () => { const index = listeners.indexOf(listener); if (index >= 0) listeners.splice(index, 1) } },
    effect: fn => { cleanups.push(fn()); return () => {} },
    logger: { info: () => {} }, setGlobals: next => { names = [...next] }, fire: notify,
    visible: (presetOwned: string[] = []) => { let shown = [...new Set([...names, ...presetOwned])]; for (const rule of rules) if (rule.active) shown = shown.filter(item => !rule.deny.has(item)); return shown.sort() },
    listenerCount: () => listeners.length, cleanup: () => { for (const fn of cleanups) fn() },
  }
}
const applyLegacy = (ctx: LegacyCtx, config: PresetToolsConfig = {}): void => apply(asContext(ctx), { stateDir: logStateDir, ...config })

const expectLegacySurface = (rows: readonly SurfaceCase[]): void => {
  for (const row of rows) {
    const ctx = makeLegacyCtx(row.globals); applyLegacy(ctx, row.config)
    row.steps.forEach((step, index) => {
      if (step.globals !== undefined) ctx.setGlobals(step.globals)
      if (step.fire === true) ctx.fire()
      assert.deepEqual(ctx.visible(row.owned), step.expected, `${row.label} · 步骤 ${index + 1}`)
    })
    ctx.cleanup(); assert.equal(ctx.listenerCount(), 0, `${row.label} · 卸载后监听清零`); assert.deepEqual(ctx.visible(row.owned), row.restored, `${row.label} · 卸载后恢复`)
  }
}

const expectRealSurface = async (rows: readonly SurfaceCase[]): Promise<void> => {
  for (const row of rows) await withRealScope(row.globals, row.owned ?? [], async surface => {
    await surface.mount(row.config)
    for (const [index, step] of row.steps.entries()) {
      // 晚注册由真实 ToolsService.register 发出 tools/change，不手工 fire。
      if (step.globals !== undefined) surface.addGlobals(step.globals)
      assert.deepEqual(surface.visible(), step.expected, `${row.label} · 步骤 ${index + 1}`)
    }
    await surface.unmount(); assert.deepEqual(surface.visible(), row.restored, `${row.label} · 卸载后恢复`)
  })
}

test('旧宿主（有 view）矩阵：allow/deny/keep/keep-only 的可见性、晚注册与卸载恢复', () => {
  const schedule = ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
  const rows: SurfaceCase[] = [
    { label: 'allow 既有全局只保留名单内，预设自有不受影响', globals: ['task_create', 'read', 'bash'], owned: ['ask_user_question'], config: { allow: ['task_create'] }, steps: [{ expected: ['ask_user_question', 'task_create'] }], restored: ['ask_user_question', 'bash', 'read', 'task_create'] },
    { label: 'allow mount 后动态注册的名单外全局保持隐藏，预设自有保留', globals: ['task_create', 'read'], owned: ['ask_user_question'], config: { allow: ['task_create'] }, steps: [{ expected: ['ask_user_question', 'task_create'] }, { globals: ['task_create', 'read', 'exec_shell'], fire: true, expected: ['ask_user_question', 'task_create'] }], restored: ['ask_user_question', 'exec_shell', 'read', 'task_create'] },
    { label: 'allow 名单内已注册保留，名单外晚注册仍隐藏，重复 tools/change 稳定', globals: ['task_create', 'task_query'], config: { allow: ['task_create', 'task_query'] }, steps: [{ expected: ['task_create', 'task_query'] }, { globals: ['task_create', 'task_query', 'show_view'], fire: true, expected: ['task_create', 'task_query'] }, { fire: true, expected: ['task_create', 'task_query'] }], restored: ['show_view', 'task_create', 'task_query'] },
    { label: 'allow 初始未注册的名单内工具晚注册后保留，其余新工具隐藏，预设自有不受影响', globals: [], owned: ['ask_user_question'], config: { allow: ['task_create'] }, steps: [{ expected: ['ask_user_question'] }, { globals: ['task_create', 'task_query'], fire: true, expected: ['ask_user_question', 'task_create'] }], restored: ['ask_user_question', 'task_create', 'task_query'] },
    { label: 'allow 点名未注册或预设自有工具不抛错，晚注册后仅名单内全局保留', globals: ['task_create', 'read', 'bash'], owned: ['ask_user_question'], config: { allow: ['task_create', 'ask_user_question', 'future_tool'] }, steps: [{ expected: ['ask_user_question', 'task_create'] }, { globals: ['task_create', 'read', 'bash', 'ask_user_question', 'future_tool', 'other_late'], fire: true, expected: ['ask_user_question', 'future_tool', 'task_create'] }], restored: ['ask_user_question', 'bash', 'future_tool', 'other_late', 'read', 'task_create'] },
    { label: 'allow 四个原生自动化工具已注册均保留，名单外晚注册 schedule_future 仍隐藏', globals: [...schedule, 'read', 'bash', 'task_report', 'spawn_teammate'], config: { allow: ['task_create', ...schedule] }, steps: [{ expected: [...schedule].sort() }, { globals: [...schedule, 'task_create', 'read', 'bash', 'task_report', 'spawn_teammate', 'schedule_future'], fire: true, expected: [...schedule, 'task_create'].sort() }], restored: [...schedule, 'task_create', 'read', 'bash', 'task_report', 'spawn_teammate', 'schedule_future'].sort() },
    { label: 'allow 下 run_code 不进入 deny 补集仍可见，允许的全局保留、其余隐藏', globals: ['run_code', 'task_create', 'read'], config: { allow: ['task_create'] }, steps: [{ expected: ['run_code', 'task_create'] }], restored: ['read', 'run_code', 'task_create'] },
    { label: 'deny 仅遮点名工具，其余全局与未点名预设自有保留', globals: ['context', 'memory_note', 'task_query', 'task_report', 'read'], owned: ['ask_user_question', 'bash'], config: { deny: ['memory_note'] }, steps: [{ expected: ['ask_user_question', 'bash', 'context', 'read', 'task_query', 'task_report'] }], restored: ['ask_user_question', 'bash', 'context', 'memory_note', 'read', 'task_query', 'task_report'] },
    { label: 'deny 未注册名字不报错，晚注册经 tools/change 被遮，重复触发稳定', globals: ['context'], owned: ['bash'], config: { deny: ['memory_note'] }, steps: [{ expected: ['bash', 'context'] }, { globals: ['context', 'memory_note'], fire: true, expected: ['bash', 'context'] }, { fire: true, expected: ['bash', 'context'] }], restored: ['bash', 'context', 'memory_note'] },
    { label: 'keep 未注册静默等待，晚注册目标可见且不被误遮，重复触发稳定', globals: ['memory_note', 'task_report'], owned: ['bash'], config: { deny: ['memory_note'], keep: ['context', 'task_query', 'task_report'] }, steps: [{ expected: ['bash', 'task_report'] }, { globals: ['memory_note', 'task_report', 'context', 'task_query'], fire: true, expected: ['bash', 'context', 'task_query', 'task_report'] }, { fire: true, expected: ['bash', 'context', 'task_query', 'task_report'] }], restored: ['bash', 'context', 'memory_note', 'task_query', 'task_report'] },
    { label: 'keep-only 不遮任何工具，晚注册仍可见，撤销后可见性不变', globals: ['context', 'memory_note', 'task_query', 'task_report'], owned: ['bash', 'ask_user_question'], config: { keep: ['context', 'task_query', 'task_report', 'memory_note'] }, steps: [{ expected: ['ask_user_question', 'bash', 'context', 'memory_note', 'task_query', 'task_report'] }, { globals: ['context', 'memory_note', 'task_query', 'task_report', 'task_detail'], fire: true, expected: ['ask_user_question', 'bash', 'context', 'memory_note', 'task_detail', 'task_query', 'task_report'] }], restored: ['ask_user_question', 'bash', 'context', 'memory_note', 'task_detail', 'task_query', 'task_report'] },
  ]
  assert.equal(name, 'dsh-orchestrator-preset-tools')
  expectLegacySurface(rows)
})

test('0.3.0 真实 ToolsService 矩阵：deny 覆盖晚注册、allow 过滤名单外与 run_code、预设自有保留、keep/keep-only 可见性不变且卸载恢复', async () => {
  const rows: SurfaceCase[] = [
    { label: 'deny 一次点名即覆盖晚注册工具，未点名工具与预设自有保留', globals: ['context'], owned: ['bash'], config: { deny: ['memory_note'] }, steps: [{ expected: ['bash', 'context'] }, { globals: ['memory_note'], expected: ['bash', 'context'] }], restored: ['bash', 'context', 'memory_note'] },
    { label: 'allow 只保留名单内全局工具，晚注册工具也按名单过滤', globals: ['read', 'bash', 'task_create'], config: { allow: ['read', 'task_create'] }, steps: [{ expected: ['read', 'task_create'] }, { globals: ['glob'], expected: ['read', 'task_create'] }], restored: ['bash', 'glob', 'read', 'task_create'] },
    { label: 'allow 中的 run_code 被剔除，名单内继承工具保留、其余隐藏、晚注册仍过滤', globals: ['read', 'run_code', 'bash'], config: { allow: ['read', 'run_code'] }, steps: [{ expected: ['read'] }, { globals: ['glob'], expected: ['read'] }], restored: ['bash', 'glob', 'read', 'run_code'] },
    { label: 'deny 中的 run_code 被剔除，只遮其余点名工具，run_code 与未点名工具保留', globals: ['run_code', 'read', 'bash'], config: { deny: ['run_code', 'read'] }, steps: [{ expected: ['bash', 'run_code'] }], restored: ['bash', 'read', 'run_code'] },
    { label: 'keep 不依赖名字视图也不改变可见性，晚注册 keep 目标可见，未点名的预设自有保留', globals: ['context', 'memory_note', 'task_report'], owned: ['bash'], config: { deny: ['memory_note'], keep: ['context', 'task_query'] }, steps: [{ expected: ['bash', 'context', 'task_report'] }, { globals: ['task_query'], expected: ['bash', 'context', 'task_query', 'task_report'] }], restored: ['bash', 'context', 'memory_note', 'task_query', 'task_report'] },
    { label: 'keep-only 不改变可见性，晚注册工具仍可见，撤销后可见性不变', globals: ['context', 'memory_note', 'task_report'], owned: ['bash'], config: { keep: ['context', 'task_report', 'task_query'] }, steps: [{ expected: ['bash', 'context', 'memory_note', 'task_report'] }, { globals: ['task_query', 'task_detail'], expected: ['bash', 'context', 'memory_note', 'task_detail', 'task_query', 'task_report'] }], restored: ['bash', 'context', 'memory_note', 'task_detail', 'task_query', 'task_report'] },
  ]
  await expectRealSurface(rows)
})

test('配置校验：空名单、allow 与 deny 同给、deny 与 keep 重叠、keep 用于 allow 都直接报错，不注册监听也不收窄工具', () => {
  const ctx = makeLegacyCtx(['read'])
  for (const config of [{}, { allow: [] }, { deny: [], keep: [] }]) assert.throws(() => applyLegacy(ctx, config), /allow|deny/)
  for (const [config, pattern] of [
    [{ allow: ['task_create'], deny: ['memory_note'] }, /二选一/],
    [{ deny: ['memory_note'], keep: ['memory_note'] }, /冲突/],
    [{ allow: ['task_create'], keep: ['context'] }, /keep/],
  ] as const) assert.throws(() => applyLegacy(makeLegacyCtx([]), config), pattern)
  assert.deepEqual([ctx.listenerCount(), ctx.visible()], [0, ['read']])
})

test('dispose 时移除 tools/change 监听并解除遮罩，原可见工具恢复，卸载后新注册工具不再被收窄，重复撤销幂等', () => {
  const ctx = makeLegacyCtx(['task_create', 'read', 'task_query'])
  applyLegacy(ctx, { allow: ['task_create'] })
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'task_create'])
  ctx.cleanup()
  assert.deepEqual([ctx.listenerCount(), ctx.visible(['bash'])], [0, ['bash', 'read', 'task_create', 'task_query']])
  // 卸载后新注册的全局工具不再被收窄。
  ctx.setGlobals(['task_create', 'read', 'task_query', 'exec_shell'])
  ctx.fire()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'exec_shell', 'read', 'task_create', 'task_query'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'exec_shell', 'read', 'task_create', 'task_query'])
})

test('0.3.0 真实 ToolsService：allow 点名未继承的全局工具或预设自有工具时平台抛 unknown inherited tool，工具表不受影响', async () => {
  await withRealScope(['read', 'task_create'], [], async surface => {
    await assert.rejects(surface.mount({ allow: ['read', 'future_tool'] }), /unknown inherited tool/)
    assert.deepEqual(surface.visible(), ['read', 'task_create'])
  })
  await withRealScope(['read', 'task_create'], ['ask_user_question'], async surface => {
    await assert.rejects(surface.mount({ allow: ['read', 'ask_user_question'] }), /unknown inherited tool/)
    assert.deepEqual(surface.visible(), ['ask_user_question', 'read', 'task_create'])
  })
})
