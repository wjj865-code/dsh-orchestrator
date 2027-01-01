// 行为测试：通过公开插件入口 apply(ctx)（含 Cordis app.plugin）与事件驱动，对齐 DSH 0.4 契约。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.js'

const PARENT = 'parent-1', CHILD = 'child-1', DEDUPE_MS = 10 * 60_000
const ALLOWED_CODES = ['FS_SANDBOX_DENIED', 'SANDBOX_DENIED', 'APPROVAL_REJECTED',
  'APPROVAL_UNAVAILABLE', 'SANDBOX_ESCALATION_REJECTED', 'SANDBOX_ESCALATION_UNAVAILABLE']

class AgentsStub extends Service {
  constructor(ctx, map) { super(ctx, 'agents'); this.map = map }
  get(id) { return this.map.get(id) }
}

const deepFreeze = v => {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) Object.values(Object.freeze(v)).forEach(deepFreeze)
  return v
}
const execOf = (childId, name, args = {}) => ({ name, arguments: args, agent: { id: childId } })
const failure = (code, { message = 'denied', content } = {}) => ({
  isError: true, error: { message, ...(code === undefined ? {} : { info: { code } }) }, content: content ?? [{ type: 'text', text: message }],
})
const shellResult = value => ({ isError: false, value, content: [{ type: 'text', text: 'ok' }] })
const fg = (extra = {}) => ({ kind: 'foreground', exitCode: 0, ...extra, sandbox: { mode: 'workspace-write', denied: true, ...extra.sandbox } })

const mount = async (t, withAgents = true) => {
  const app = new Context(), agents = new Map(), notices = []
  if (withAgents) new AgentsStub(app, agents)
  const fiber = app.plugin(plugin)
  await fiber
  t.after(() => app.fiber.dispose())
  const life = (event, info) => app.emit(event, { runId: `run-${info.id}`, provider: 'local', local: true, ...info })
  return {
    app, agents, notices,
    parent: (id, followup = message => notices.push({ target: id, message })) => agents.set(id, { id, followup }),
    start: (id, parentSessionId) => life('subagent/start', { id, parentSessionId }),
    end: (id, parentSessionId) => life('subagent/end', { id, parentSessionId, stopReason: 'completed' }),
    result: (exec, result) => app.emit('tools/result', exec, result), disposePlugin: () => fiber.dispose() }
}

const assertAdvice = ({ message: m }, tool, code) => {
  const keys = [Object.keys(m).sort(), Object.keys(m.source).sort(), Object.keys(m.content[0]).sort()]
  assert.deepEqual(keys, [['content', 'id', 'role', 'source'], ['form', 'kind', 'summary'], ['text', 'type']])
  assert.deepEqual([m.role, m.source.kind, m.source.form, ...m.content.map(p => p.type)], ['user', 'tool-failure-advice', 'notice', 'text'])
  const { summary } = m.source, { text } = m.content[0]
  assert.ok(typeof m.id === 'string' && m.id.length > 0 && typeof summary === 'string' && summary.length > 0 && summary.length <= 120)
  assert.ok(summary.includes(tool) && summary.includes(code) && text.includes(tool) && text.includes(code))
}

test('允许码与前台 shell denied 投合法 notice，不泄露原文或会话 ID，工具名清洗截断且不改写输入', async t => {
  const h = await mount(t)
  const cases = [
    ...ALLOWED_CODES.map(code => ['write', failure(code, { message: 'EACCES SECRET_ERROR', content: [{ type: 'text', text: 'SECRET_OUTPUT' }] }), 'write', code]),
    ['pwsh', shellResult(fg({ exitCode: 0, stdout: 'SECRET_STDOUT', stderr: 'SECRET_STDERR' })), 'pwsh', 'SANDBOX_DENIED'],
    ['bash', shellResult(fg({ exitCode: 7 })), 'bash', 'SANDBOX_DENIED'],
    [`${'a'.repeat(80)}\n\u0000\u001b[31m\u007f\u009b`, failure('SANDBOX_ESCALATION_UNAVAILABLE'), 'a'.repeat(64), 'SANDBOX_ESCALATION_UNAVAILABLE'],
    ['  evil\n\tTOOL\u0007  ', failure('APPROVAL_REJECTED'), 'evilTOOL', 'APPROVAL_REJECTED']]
  const parents = cases.map(([tool, result], i) => {
    const parent = `parent-code-${i}`, child = `child-code-${i}`
    h.parent(parent)
    h.start(child, parent)
    const exec = execOf(child, tool, { command: 'SECRET_CMD', path: 'C:/Users/alice/.env', content: 'SECRET_ARG' })
    h.result(deepFreeze(exec), deepFreeze(result))
    return parent
  })
  assert.deepEqual(h.notices.map(n => n.target), parents)
  assert.equal(new Set(h.notices.map(n => n.message.id)).size, cases.length)
  h.notices.forEach((n, i) => assertAdvice(n, cases[i][2], cases[i][3]))
  const raw = JSON.stringify(h.notices.map(n => n.message)), secrets = ['SECRET_', 'C:/Users/alice', '.env', 'EACCES', ...parents.flatMap((p, i) => [p, `child-code-${i}`])]
  for (const s of secrets) assert.ok(!raw.includes(s), `不应泄露 ${s}`)
  const text = h.notices.map(n => n.message.source.summary + n.message.content[0].text).join('')
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(text) && !text.includes('a'.repeat(65)))
})

test('非允许码、文本拒绝与非前台/中断/非 shell 等不满足条件时不提醒，正向对照仍提醒', async t => {
  const h = await mount(t)
  const codes = ['ABORTED', 'ABORTED_BEFORE_DISPATCH', 'SANDBOX_UNAVAILABLE', 'SANDBOX_PREPARATION_FAILED',
    'SANDBOX_ESCALATION_CANCELLED', 'SANDBOX_ESCALATION_INVALID_ARGUMENT', 'APPROVAL_CANCELLED', 'APPROVAL_INVALID',
    'TOOL_CONTEXT_UNAVAILABLE', 'UNKNOWN_TOOL', 'TOOL_TEXT_ENV', 'FS_SANDBOX_DENIED_BY_TEXT', 'SANDBOX_DENIED ']
  const shellCases = [['pwsh', { kind: 'background' }], ['pwsh', { timedOut: true }], ['bash', { aborted: true }], ['pwsh', { stopped: 'cancelled' }],
    ['bash', { signal: 'SIGTERM' }], ['pwsh', { sandbox: { denied: false, runnerFailed: true } }], ['pwsh', { sandbox: { denied: 'true' } }],
    ['read', {}], ['cua_run_code', {}]]
  const cases = [
    ...codes.map(code => ['write', failure(code, { message: 'permission denied /home/alice' })]),
    ...shellCases.map(([tool, extra]) => [tool, shellResult(fg(extra))]),
    ['write', failure(undefined, { message: 'permission denied C:/Users/alice/secret' })],
    ['bash', { isError: true, value: fg(), error: { message: 'Permission denied (publickey).' } }],
    ['pwsh', { value: fg() }], ['write', failure(42)], ['\n\u0000', failure('FS_SANDBOX_DENIED')]]
  h.parent(PARENT)
  h.start(CHILD, PARENT)
  for (const [tool, result] of cases) h.result(execOf(CHILD, tool, { path: '/home/alice/secret' }), result)
  assert.equal(h.notices.length, 0)
  h.result(execOf(CHILD, 'write'), failure('FS_SANDBOX_DENIED'))
  assert.deepEqual(h.notices.map(n => n.target), [PARENT])
})

test('只提醒直接父会话，不冒泡根或提醒未登记调用者，subagent/end 只移除该子', async t => {
  const h = await mount(t)
  for (const id of ['root', PARENT, CHILD, 'sib-parent']) h.parent(id)
  for (const [id, p] of [[CHILD, PARENT], ['grandchild', CHILD], ['sib-child', 'sib-parent']]) h.start(id, p)
  for (const id of [CHILD, 'grandchild', 'root', 'ghost']) h.result(execOf(id, 'write'), failure('FS_SANDBOX_DENIED'))
  h.result({ name: 'write' }, failure('FS_SANDBOX_DENIED'))
  assert.deepEqual(h.notices.map(n => n.target), [PARENT, CHILD])
  h.end(CHILD, PARENT)
  for (const id of [CHILD, 'sib-child']) h.result(execOf(id, 'edit'), failure('FS_SANDBOX_DENIED'))
  assert.deepEqual(h.notices.map(n => n.target), [PARENT, CHILD, 'sib-parent'])
})

test('父缺失、无 followup 或抛错时静默跳过，失败投递占用 10 分钟窗口且过期可重试', async t => {
  const h = await mount(t)
  let now = 1_000_000, attempts = 0
  t.mock.method(Date, 'now', () => now)
  h.parent('p-nofollow', null)
  h.parent('p-throw', () => { attempts += 1; throw new Error('torn down') })
  h.parent('p-ok')
  for (const id of ['missing', 'nofollow', 'throw', 'ok']) h.start(`c-${id}`, `p-${id}`)
  const emitFailed = () => ['missing', 'nofollow', 'throw'].forEach(id => h.result(execOf(`c-${id}`, 'write'), failure('FS_SANDBOX_DENIED')))
  emitFailed()
  assert.ok(attempts === 1 && h.notices.length === 0)
  h.parent('p-missing')
  h.agents.get('p-nofollow').followup = message => h.notices.push({ target: 'p-nofollow', message })
  emitFailed()
  assert.ok(attempts === 1 && h.notices.length === 0, '投递失败已占用去重窗口')
  now += DEDUPE_MS
  emitFailed()
  assert.equal(attempts, 2, '窗口过期后允许重试')
  h.result(execOf('c-ok', 'write'), failure('FS_SANDBOX_DENIED'))
  assert.deepEqual(h.notices.map(n => n.target), ['p-missing', 'p-nofollow', 'p-ok'])
})

test('去重键为(父会话, 工具, 码)，10 分钟窗口不刷新且过期后重算', async t => {
  const h = await mount(t)
  for (const id of ['parent-a', 'parent-b']) h.parent(id)
  h.start('child-a', 'parent-a')
  h.start('child-b', 'parent-b')
  const t0 = 1_000_000, A = 'FS_SANDBOX_DENIED', B = 'SANDBOX_DENIED'
  let now = t0
  t.mock.method(Date, 'now', () => now)
  const steps = [
    [0, 'child-a', 'write', A, 1], [1_000, 'child-a', 'write', A, 1], [1_001, 'child-a', 'write', B, 2],
    [1_001, 'child-a', 'edit', A, 3], [1_001, 'child-b', 'write', A, 4], [DEDUPE_MS - 1, 'child-a', 'write', A, 4],
    [DEDUPE_MS, 'child-a', 'write', A, 5], [2 * DEDUPE_MS - 1, 'child-a', 'write', A, 5], [2 * DEDUPE_MS, 'child-a', 'write', A, 6]]
  for (const [offset, child, tool, code, expected] of steps) {
    now = t0 + offset; h.result(execOf(child, tool), failure(code)); assert.equal(h.notices.length, expected, `t+${offset}ms`)
  }
})

test('去重表满 500 键时按最旧顺序淘汰并保留未过期键', async t => {
  const h = await mount(t)
  h.parent(PARENT)
  h.start(CHILD, PARENT)
  let now = 5_000_000
  t.mock.method(Date, 'now', () => now)
  for (let i = 0; i < 500; i += 1) h.result(execOf(CHILD, `tool-${i}`), failure('FS_SANDBOX_DENIED'))
  now += 1
  h.result(execOf(CHILD, 'tool-500'), failure('FS_SANDBOX_DENIED'))
  h.result(execOf(CHILD, 'tool-0'), failure('FS_SANDBOX_DENIED'))
  h.result(execOf(CHILD, 'tool-2'), failure('FS_SANDBOX_DENIED'))
  assert.equal(h.notices.length, 502)
  assertAdvice(h.notices[500], 'tool-500', 'FS_SANDBOX_DENIED')
  assertAdvice(h.notices[501], 'tool-0', 'FS_SANDBOX_DENIED')
})

test('apply 对缺失 ctx.on、ctx.get 或 agents 服务只降级不崩', async t => {
  for (const bad of [undefined, {}, { on: 1 }]) plugin.apply(bad)
  for (const extra of [{}, { get: () => ({}) }]) {
    const handlers = new Map()
    plugin.apply({ on: (name, fn) => handlers.set(name, fn), ...extra })
    assert.deepEqual([...handlers.keys()].sort(), ['subagent/end', 'subagent/start', 'tools/result'])
    handlers.get('subagent/start')({ id: CHILD, parentSessionId: PARENT })
    handlers.get('tools/result')(execOf(CHILD, 'write'), failure('FS_SANDBOX_DENIED'))
  }
  const h = await mount(t, false)
  h.start(CHILD, PARENT)
  h.result(execOf(CHILD, 'write'), failure('FS_SANDBOX_DENIED'))
  assert.equal(h.notices.length, 0)
})

test('畸形事件载荷不抛错也不污染归属与去重状态，后续有效拒绝仍提醒', async t => {
  const h = await mount(t)
  h.parent(PARENT)
  h.start(CHILD, PARENT)
  const badStarts = [null, undefined, {}, { id: 42, parentSessionId: PARENT }, { id: CHILD, parentSessionId: '' },
    { id: '', parentSessionId: PARENT }, { get id() { throw new Error('boom') } }]
  const badResults = [[null, null], [{ name: 'write' }, failure('FS_SANDBOX_DENIED')], [execOf(CHILD, 'write'), null],
    [{ agent: { id: 42 }, name: 'write' }, failure('FS_SANDBOX_DENIED')], [execOf(CHILD, 'write'), { isError: true, error: { info: { code: 42 } } }],
    [{ agent: { id: CHILD }, name: 42 }, failure('FS_SANDBOX_DENIED')],
    [{ agent: { id: CHILD }, get name() { throw new Error('boom') } }, failure('FS_SANDBOX_DENIED')]]
  for (const info of badStarts) h.app.emit('subagent/start', info)
  for (const info of [undefined, null, { id: 42 }]) h.app.emit('subagent/end', info)
  for (const [exec, result] of badResults) h.result(exec, result)
  assert.equal(h.notices.length, 0)
  h.result(execOf(CHILD, 'write'), failure('FS_SANDBOX_DENIED'))
  assert.deepEqual(h.notices.map(n => n.target), [PARENT])
  assertAdvice(h.notices[0], 'write', 'FS_SANDBOX_DENIED')
})

test('插件卸载释放监听，不再提醒且不抛错', async t => {
  const h = await mount(t)
  h.parent(PARENT)
  h.start(CHILD, PARENT)
  h.result(execOf(CHILD, 'write'), failure('FS_SANDBOX_DENIED'))
  assert.equal(h.notices.length, 1)
  await h.disposePlugin()
  h.start('child-after', PARENT)
  h.result(execOf('child-after', 'edit'), failure('APPROVAL_REJECTED'))
  h.result(execOf(CHILD, 'edit'), failure('APPROVAL_REJECTED'))
  assert.equal(h.notices.length, 1)
})
