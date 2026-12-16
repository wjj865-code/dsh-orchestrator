// #36：经本包包装入口调用真实 dsh-auto-memory@1.13.0。任一记忆工具与已注册全局工具同名时，
// 回滚本次已注册工具并跳过整个插件（零工具、零面板路由、零监听，fiber 不失败）；
// 正常路径与卸载不变，其他错误原样重抛。
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import { ToolsService, type ToolRegistry } from '@deepseek-ai/dsh-tools'
import { Config, apply, inject, name } from '../../src/auto-memory-plugin.ts'
import type { HostTool } from '../../src/context.ts'
import { asContext, tempDir } from '../helpers.ts'

const MEMORY_TOOLS = [
  'memory_delete', 'memory_delete_all', 'memory_list', 'memory_prune',
  'memory_read', 'memory_search', 'memory_write',
]
const ROUTE_PREFIX = '/api/auto-memory/'
const REQUIRED_ENDPOINTS = [
  'config.get', 'config.set', 'memory.read', 'memory.write', 'memory.delete',
  'library.search', 'groups.list', 'export.agents', 'session.memory-mode', 'health.report',
]
const FIBER_FAILED = 3
const rootDuplicate = (toolName: string): string =>
  `tool "${toolName}" is already registered (for a per-agent variant, register through that agent's \`agent.ctx\` instead)`
const scopeDuplicate = (toolName: string): string => `tool "${toolName}" is already registered in this scope`

const configFor = (dir: string) => {
  const homeDir = join(dir, 'home')
  const memoryDir = join(dir, 'memory')
  mkdirSync(homeDir, { recursive: true })
  mkdirSync(memoryDir, { recursive: true })
  return {
    maxBytes: 16384,
    memoryDir,
    homeDir,
    enableUserScope: false,
    autoSummarize: false,
    autoSummarizeMaxMemories: 5,
    autoSummarizeMaxTokens: 2048,
    minImportance: 4,
    staleAfterDays: 0,
  }
}

const isSkipWarning = (message: string, toolName = 'memory_'): boolean =>
  message.includes(toolName) && message.includes('占用') && message.includes('跳过')

// 冲突在记忆工具注册阶段就中止上游 apply，所以 fakeHost 只需覆盖注册、warn 与「后续接线未被调用」的观测。
const fakeHost = (register: (tool: HostTool) => () => void) => {
  const warnings: string[] = []
  const calls = { listeners: 0, routes: 0, promptSections: 0 }
  const ctx = {
    tools: { register },
    logger: { warn: (message: string) => { warnings.push(message) } },
    get: () => undefined,
    on: () => { calls.listeners += 1; return () => {} },
    effect: (body: () => unknown) => {
      const result = body()
      return typeof result === 'function' ? result as () => void : () => {}
    },
    systemPrompt: { section: () => { calls.promptSections += 1; return () => {} } },
    inject: (_deps: string[], callback: (fiberCtx: { get: () => undefined; effect: (body: () => unknown) => unknown }) => void) => {
      callback({ get: () => undefined, effect: (body) => body() })
    },
  }
  return { ctx, warnings, calls }
}

class StubSystemPrompt extends Service {
  constructor(ctx: Context) { super(ctx, 'systemPrompt') }
  tools(_provider: unknown): () => void { return () => {} }
  section(_definition: unknown): () => void { return () => {} }
}

class StubConnection extends Service {
  readonly routes = new Set<string>()
  constructor(ctx: Context) { super(ctx, 'connection') }
  get fetch() {
    return {
      register: (route: { path: string }): (() => void) => this.ctx.effect(() => {
        this.routes.add(route.path)
        return () => { this.routes.delete(route.path) }
      }, 'connection.fetch.register()'),
    }
  }
}

// 最小透传 root：只把 ToolsService 的注册读回来，验证公开的 getAll/get 与生命周期。
const passthroughRoot = (): ToolRegistry => {
  let source: Pick<ToolRegistry, 'get' | 'getAll'> | undefined
  return {
    register: () => { throw new Error('测试 root 只透传 ToolsService 的注册，不直接注册工具') },
    include: (registry) => {
      source = registry
      return () => { if (source === registry) source = undefined }
    },
    get: (toolName, scope) => source?.get(toolName, scope),
    getAll: (scope) => source?.getAll(scope) ?? [],
  }
}

const realHost = () => {
  const dir = tempDir('orch-am-cordis-')
  const config = configFor(dir)
  const app = new Context()
  new StubSystemPrompt(app)
  const tools = new ToolsService(app)
  const connection = new StubConnection(app)
  const releaseRoot = tools.setRoot(passthroughRoot())
  return { app, tools, connection, config, releaseRoot }
}

const warnTexts = (logger: Context['logger']): string[] =>
  logger.buffer
    .filter(message => message.type === 'warn')
    .flatMap(message => message.args)
    .filter((arg): arg is string => typeof arg === 'string')

const hostMemoryRead: HostTool = {
  name: 'memory_read',
  description: '第三方插件已占用的同名工具',
  parameters: { type: 'object', properties: {} },
  output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value === undefined ? '' : String(value) }] },
  execute: async () => 'third-party memory_read',
}

test('包装入口以独立插件名和自有 Config/inject 经真实 Cordis 装配：依赖齐备成功，缺少 ToolsService 不 FAILED 且零路由', async () => {
  assert.equal(name, 'dsh-orchestrator-auto-memory')

  const host = realHost()
  const fiber = host.app.plugin({ name, inject, Config, apply }, host.config)
  await fiber
  assert.equal(fiber.state, host.app.fiber.state, '依赖齐备时包装插件必须成功装配')
  assert.equal(host.tools.get('memory_read')?.name, 'memory_read')
  await fiber.dispose()
  host.releaseRoot()

  const app = new Context()
  new StubSystemPrompt(app)
  const connection = new StubConnection(app)
  const pending = app.plugin({ name, inject, Config, apply }, configFor(tempDir('orch-am-no-tools-')))
  await pending
  assert.notEqual(pending.state, FIBER_FAILED, '缺少 ToolsService 时插件应等待注入，而不是进入 FAILED')
  assert.equal(connection.routes.size, 0, '依赖不全时不得注册任何面板路由')
  await pending.dispose()
})

test('scope 文案的同名冲突在最后一个工具：回滚已注册的 6 个工具并跳过整个插件', () => {
  const registered = new Map<string, HostTool>()
  let maxRegistered = 0
  const host = fakeHost((tool) => {
    if (tool.name === 'memory_delete_all') throw new Error(scopeDuplicate(tool.name))
    registered.set(tool.name, tool)
    maxRegistered = Math.max(maxRegistered, registered.size)
    return () => { registered.delete(tool.name) }
  })
  assert.doesNotThrow(() => apply(asContext(host.ctx), configFor(tempDir('orch-am-fake-'))))
  assert.equal(maxRegistered, 6, '前 6 个工具已注册，冲突后必须全部回滚')
  assert.equal(registered.size, 0)
  assert.equal(host.calls.listeners + host.calls.routes + host.calls.promptSections, 0)
  const warnings = host.warnings.filter(message => isSkipWarning(message))
  assert.equal(warnings.length, 1)
  assert.ok(isSkipWarning(warnings[0] ?? '', 'memory_delete_all'), `跳过 warn 必须点名冲突工具：${warnings[0] ?? ''}`)
})

test('非同名冲突错误原样重抛且不记为跳过', () => {
  const cases: Array<[string, unknown]> = [
    ['TypeError（即使文案与同名冲突模板相同）', new TypeError(rootDuplicate('memory_read'))],
    ['has several definitions', new Error(`tool "memory_read" has several definitions in the scope that decides it (described as "a", "b"); register or include one definition per name`)],
    ['EACCES', Object.assign(new Error('EACCES: permission denied, open memory.sqlite'), { code: 'EACCES' })],
    ['带前缀的相似文案', new Error(`dsh-auto-memory: ${scopeDuplicate('memory_read')}`)],
    ['带后缀的相似文案', new Error(`${rootDuplicate('memory_read')}.`)],
    ['非 Error 抛出物', scopeDuplicate('memory_read')],
  ]
  for (const [label, thrown] of cases) {
    const host = fakeHost((tool) => {
      if (tool.name === 'memory_read') throw thrown
      return () => {}
    })
    let caught: unknown
    try {
      apply(asContext(host.ctx), configFor(tempDir('orch-am-fake-')))
    } catch (error) {
      caught = error
    }
    assert.equal(caught, thrown, `${label}：必须原样重抛`)
    assert.deepEqual(host.warnings.filter(message => isSkipWarning(message)), [], `${label}：不应记为跳过`)
  }
})

test('真实 Cordis + ToolsService：memory_read 真实冲突时跳过整个插件，fiber 保持 ACTIVE，零工具零路由，第三方工具保留', async () => {
  const host = realHost()
  host.tools.register(hostMemoryRead)
  const fiber = host.app.plugin({ name, inject, Config, apply }, host.config)
  await fiber
  assert.equal(fiber.state, host.app.fiber.state, '跳过整个插件不应让 fiber 进入 FAILED')
  assert.deepEqual(host.tools.getAll().map(tool => tool.name), ['memory_read'])
  assert.equal(host.tools.get('memory_read'), hostMemoryRead, '已占用工具不能被覆盖或注销')
  assert.equal(host.connection.routes.size, 0)
  const warnings = warnTexts(host.app.logger).filter(message => isSkipWarning(message))
  assert.equal(warnings.length, 1)
  assert.ok(isSkipWarning(warnings[0] ?? '', 'memory_read'), `跳过 warn 必须点名 memory_read 且说明占用与跳过：${warnings[0] ?? ''}`)
  await fiber.dispose()
  assert.deepEqual(host.tools.getAll().map(tool => tool.name), ['memory_read'])
  assert.equal(host.tools.get('memory_read'), hostMemoryRead, '卸载包装插件不能影响第三方同名工具')
  assert.equal(host.connection.routes.size, 0)
  host.releaseRoot()
})

test('真实 Cordis + ToolsService：无冲突时七类记忆工具与关键端点族均在、无跳过 warn，卸载后工具与路由清空', async () => {
  const host = realHost()
  const fiber = host.app.plugin({ name, inject, Config, apply }, host.config)
  await fiber
  assert.equal(fiber.state, host.app.fiber.state, '包装插件 fiber 必须保持 ACTIVE')
  const toolNames = host.tools.getAll().map(tool => tool.name)
  for (const toolName of MEMORY_TOOLS) {
    assert.ok(toolNames.includes(toolName), `缺少记忆工具 ${toolName}：${toolNames.join(', ')}`)
    assert.equal(host.tools.get(toolName)?.name, toolName, `无法按名称查到记忆工具 ${toolName}`)
  }
  const routes = [...host.connection.routes]
  for (const endpoint of REQUIRED_ENDPOINTS) {
    const path = `${ROUTE_PREFIX}${endpoint}`
    assert.ok(routes.includes(path), `缺少面板端点 ${path}`)
  }
  assert.ok(routes.some(path => path.startsWith(`${ROUTE_PREFIX}import.claude.`)), `缺少 import.claude.* 端点族：${routes.join(', ')}`)
  assert.ok(routes.every(path => path.startsWith(ROUTE_PREFIX)), `存在不在 ${ROUTE_PREFIX} 下的路由：${routes.join(', ')}`)
  assert.deepEqual(warnTexts(host.app.logger).filter(message => isSkipWarning(message)), [])
  await fiber.dispose()
  assert.deepEqual(host.tools.getAll(), [], '卸载后不应再可见任何工具')
  assert.equal(host.tools.get('memory_read'), undefined, '卸载后按名称也查不到记忆工具')
  assert.equal(host.connection.routes.size, 0, '卸载后应清空全部面板路由')
  host.releaseRoot()
})
