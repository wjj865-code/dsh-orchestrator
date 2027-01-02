// 哨兵空工具面的行为护栏：走真实 @deepseek-ai/cordis + ToolsService.restrict 栈，
// 断言空 allow 遮住全部继承工具（含继承注册表提供的 run_code）、无自有工具、其他 scope 不受影响。
// 这里只验证 ToolsService 的限制语义；PTC 根选择由 cordis.patch.yml 的 native 根结构化用例与真机 probe 验证。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import * as sentinelSurface from '../../src/sentinel/sentinel-surface.ts'
import { MANAGED_PRESETS } from '../../src/guard/guards.ts'

interface ScopeHandle {
  ctx: Context
  dispose: () => Promise<void>
}

const requireFromTools = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
const { createScope } = await import(pathToFileURL(requireFromTools.resolve('@deepseek-ai/dsh-scope')).href) as {
  createScope: (ctx: Context, key: object) => ScopeHandle
}

/** ToolsService 构造时只需要 systemPrompt.tools() 回调；最小桩服务让真实工具核跑起来。 */
class StubSystemPrompt extends Service {
  static inject: string[] = []
  constructor(ctx: Context) {
    super(ctx, 'systemPrompt')
  }
  tools(): () => void {
    return () => {}
  }
}

const definition = (toolName: string): ToolDefinition => ({
  name: toolName,
  description: 'sentinel surface test fixture',
  parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'ok' }] },
  execute: async () => 'ok',
})

/** 平台把 visible/names 标成内部方法（TS private），运行时是只读观察 scope 工具表的正式入口。 */
interface ToolsProbe {
  visible(scope: object): Map<string, ToolDefinition>
  names(scope: object): { restrictable: ReadonlySet<string>; known: ReadonlySet<string> }
}

const setup = async () => {
  const ctx = new Context()
  await ctx.plugin(StubSystemPrompt)
  await ctx.plugin(ToolsService)
  ctx.tools.register(definition('glob'))
  const included = new Map(['read', 'write', 'bash', 'memory_note', 'team_task_create', 'run_code'].map(name => [name, definition(name)]))
  const releaseIncluded = ctx.tools.include({
    get: name => included.get(name),
    getAll: () => [...included.values()],
  })
  const sentinelKey = { id: 'orch-sentinel' }
  const controlKey = { id: 'orch-control' }
  const sentinelScope = createScope(ctx, sentinelKey)
  createScope(ctx, controlKey)
  return { ctx, sentinelKey, controlKey, sentinelScope, releaseIncluded }
}

const namesOf = (ctx: Context, scope: object): string[] =>
  [...(ctx.tools as unknown as ToolsProbe).visible(scope).keys()].sort()

test('空 allow 隐藏全部继承工具（含 run_code），控制 scope 仍可见全部，卸载后恢复', async () => {
  const { ctx, sentinelKey, controlKey, sentinelScope, releaseIncluded } = await setup()
  try {
    const inherited = ['bash', 'glob', 'memory_note', 'read', 'run_code', 'team_task_create', 'write']
    assert.deepEqual(namesOf(ctx, controlKey), inherited, '控制 scope 必须看到全部继承工具，负断言才有意义')
    assert.deepEqual(namesOf(ctx, sentinelKey), inherited, '挂载哨兵前哨兵 scope 继承同一工具表')
    const fiber = sentinelScope.ctx.plugin({ name: sentinelSurface.name, inject: sentinelSurface.inject, apply: sentinelSurface.apply })
    await fiber
    assert.deepEqual(namesOf(ctx, sentinelKey), [], '空 allow 后哨兵 scope 不得看到任何继承工具')
    assert.equal(namesOf(ctx, sentinelKey).includes('run_code'), false, '继承注册表提供的 run_code 也必须隐藏')
    assert.deepEqual(namesOf(ctx, controlKey), inherited, '哨兵限制不得影响其他 scope')
    await fiber.dispose()
    assert.deepEqual(namesOf(ctx, sentinelKey), inherited, '卸载哨兵后限制解除，继承工具恢复')
  } finally {
    releaseIncluded()
  }
})

test('空工具面插件不注册自有工具：仅空 allow 规则，scope 已知工具集合不含哨兵自有项', async () => {
  const { ctx, sentinelKey, sentinelScope, releaseIncluded } = await setup()
  try {
    const probe = ctx.tools as unknown as ToolsProbe
    const before = [...probe.names(sentinelKey).known].sort()
    const fiber = sentinelScope.ctx.plugin({ name: sentinelSurface.name, inject: sentinelSurface.inject, apply: sentinelSurface.apply })
    await fiber
    assert.equal(sentinelSurface.name, 'dsh-orchestrator-sentinel-surface')
    assert.deepEqual(sentinelSurface.inject, ['tools'])
    assert.deepEqual(Object.keys(sentinelSurface).sort(), ['apply', 'inject', 'name'], '根入口模块只导出插件三件套')
    const after = probe.names(sentinelKey)
    assert.deepEqual([...after.restrictable].sort(), before, '限制不改变可继承工具集合')
    assert.deepEqual([...after.known].sort(), before, '不得新增任何哨兵自有工具')
    assert.deepEqual([...after.known].filter(name => !after.restrictable.has(name)), [], '哨兵 scope 自有工具集合为空')
    await fiber.dispose()
  } finally {
    releaseIncluded()
  }
})

test('哨兵不进入写域受管角色列表 MANAGED_PRESETS', () => {
  assert.equal(MANAGED_PRESETS.has('orch-sentinel'), false)
  assert.deepEqual([...MANAGED_PRESETS].sort(), ['orch-executor', 'orch-explorer', 'orch-planner', 'orch-verifier'])
})
