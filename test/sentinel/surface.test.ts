// 哨兵空工具面的行为护栏：走真实 @deepseek-ai/cordis + ToolsService.restrict 栈。
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Context, Service } from '@deepseek-ai/cordis'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import * as sentinelSurface from '../../src/sentinel/sentinel-surface.ts'

const INHERITED = ['bash', 'glob', 'memory_note', 'read', 'run_code', 'team_task_create', 'write']
const requireFromTools = createRequire(import.meta.resolve('@deepseek-ai/dsh-tools'))
const { createScope } = await import(pathToFileURL(requireFromTools.resolve('@deepseek-ai/dsh-scope')).href) as {
  createScope: (ctx: Context, key: object) => { ctx: Context; dispose: () => Promise<void> }
}
/** ToolsService 构造时只需要 systemPrompt.tools() 回调；最小桩服务让真实工具核跑起来。 */
class StubSystemPrompt extends Service {
  static inject: string[] = []
  constructor(ctx: Context) { super(ctx, 'systemPrompt') }
  tools(): () => void { return () => {} }
}
const definition = (name: string): ToolDefinition => ({
  name, description: 'sentinel surface test fixture', parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'string' }, render: () => [{ type: 'text', text: 'ok' }] }, execute: async () => 'ok',
})
const namesOf = (ctx: Context, scope: object): string[] =>
  [...(ctx.tools as unknown as { visible(scope: object): Map<string, ToolDefinition> }).visible(scope).keys()].sort()
test('空 allow 隐藏全部继承工具（含 run_code），控制 scope 不受影响，卸载后恢复', async () => {
  const ctx = new Context()
  await ctx.plugin(StubSystemPrompt)
  await ctx.plugin(ToolsService)
  ctx.tools.register(definition('glob'))
  const included = new Map(INHERITED.filter(name => name !== 'glob').map(name => [name, definition(name)]))
  const releaseIncluded = ctx.tools.include({ get: name => included.get(name), getAll: () => [...included.values()] })
  try {
    const sentinelKey = { id: 'orch-sentinel' }, controlKey = { id: 'orch-control' }
    const sentinelScope = createScope(ctx, sentinelKey)
    createScope(ctx, controlKey)
    assert.deepEqual(namesOf(ctx, controlKey), INHERITED, '控制 scope 必须看到全部继承工具，负断言才有意义')
    assert.deepEqual(namesOf(ctx, sentinelKey), INHERITED, '挂载哨兵前哨兵 scope 继承同一工具表')
    const fiber = sentinelScope.ctx.plugin({ name: sentinelSurface.name, inject: sentinelSurface.inject, apply: sentinelSurface.apply })
    await fiber
    assert.deepEqual(namesOf(ctx, sentinelKey), [], '空 allow 后哨兵 scope 不得看到任何继承工具（含 run_code）')
    assert.deepEqual(namesOf(ctx, controlKey), INHERITED, '哨兵限制不得影响其他 scope')
    await fiber.dispose()
    assert.deepEqual(namesOf(ctx, sentinelKey), INHERITED, '卸载哨兵后限制解除，继承工具恢复')
  } finally {
    releaseIncluded()
  }
})
