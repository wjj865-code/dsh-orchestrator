// 行为测试：只通过公开插件入口 apply(ctx) 驱动；事件与宿主服务形状对齐 DSH 0.4 契约。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Context, Service } from '@deepseek-ai/cordis'
import * as plugin from '../src/index.js'

const CHILD = 'child-1'
const PARENT = 'parent-1'
const DEDUPE_MS = 10 * 60_000
const ALLOWED_CODES = [
  'FS_SANDBOX_DENIED',
  'SANDBOX_DENIED',
  'APPROVAL_REJECTED',
  'APPROVAL_UNAVAILABLE',
  'SANDBOX_ESCALATION_REJECTED',
  'SANDBOX_ESCALATION_UNAVAILABLE',
]

class AgentsStub extends Service {
  constructor(ctx, agents) {
    super(ctx, 'agents')
    this.agents = agents
  }
  get(id) {
    return this.agents.get(id)
  }
}

const deepFreeze = value => {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

const execOf = (childId, name, args = {}) => ({ name, arguments: args, agent: { id: childId } })

const failure = (code, { message = 'denied by policy', content } = {}) => ({
  isError: true,
  error: { message, ...(code === undefined ? {} : { info: { name: 'ToolError', code } }) },
  content: content ?? [{ type: 'text', text: message }],
})

const shellResult = value => ({
  isError: false,
  value,
  content: [{ type: 'text', text: 'tool output' }],
})

const mount = async (t, { withAgents = true } = {}) => {
  const app = new Context()
  const agents = new Map()
  const notices = []
  if (withAgents) new AgentsStub(app, agents)
  const fiber = app.plugin(plugin)
  await fiber
  t.after(async () => { await app.fiber.dispose() })
  return {
    app,
    agents,
    notices,
    registerParent(id, followup) {
      agents.set(id, {
        id,
        followup: followup ?? (message => { notices.push({ target: id, message }) }),
      })
    },
    start(id, parentSessionId) {
      app.emit('subagent/start', { runId: `run-${id}`, provider: 'local', parentSessionId, id, local: true })
    },
    end(id, parentSessionId) {
      app.emit('subagent/end', {
        runId: `run-${id}`, provider: 'local', parentSessionId, id, local: true, stopReason: 'completed',
      })
    },
    result(exec, result) {
      app.emit('tools/result', exec, result)
    },
    disposePlugin() {
      return fiber.dispose()
    },
  }
}

const assertAdvice = (notice, tool, code) => {
  const { message } = notice
  assert.equal(message.role, 'user')
  assert.equal(typeof message.id, 'string')
  assert.ok(message.id.length > 0)
  assert.ok(Array.isArray(message.content))
  assert.equal(message.content.length, 1)
  assert.equal(message.content[0].type, 'text')
  const { text } = message.content[0]
  assert.equal(typeof message.source.summary, 'string')
  assert.equal(message.source.kind, 'tool-failure-advice')
  assert.equal(message.source.form, 'notice')
  assert.ok(message.source.summary.length > 0 && message.source.summary.length <= 120)
  assert.ok(message.source.summary.includes(tool))
  assert.ok(message.source.summary.includes(code))
  assert.ok(text.includes(tool))
  assert.ok(text.includes(code))
  return { summary: message.source.summary, text }
}

test('结构化拒绝向直接父会话投一条 notice，不含原始参数/输出/错误正文/路径，且不改写输入', async t => {
  const h = await mount(t)
  h.registerParent(PARENT)
  h.start(CHILD, PARENT)
  const exec = deepFreeze(execOf(CHILD, 'write', {
    path: 'C:/Users/alice/private/SECRET_ARGS.txt',
    content: 'SECRET_ARG_CONTENT',
  }))
  const result = deepFreeze(failure('FS_SANDBOX_DENIED', {
    message: 'EACCES: C:/Users/alice/private/.env SECRET_ERROR_MESSAGE',
    content: [{ type: 'text', text: 'EACCES: C:/Users/alice/private/.env SECRET_OUTPUT_TEXT' }],
  }))
  const execSnapshot = JSON.stringify(exec)
  const resultSnapshot = JSON.stringify(result)
  h.result(exec, result)
  assert.equal(JSON.stringify(exec), execSnapshot)
  assert.equal(JSON.stringify(result), resultSnapshot)
  assert.equal(h.notices.length, 1)
  const notice = h.notices[0]
  assert.equal(notice.target, PARENT)
  assertAdvice(notice, 'write', 'FS_SANDBOX_DENIED')
  const raw = JSON.stringify(notice.message)
  for (const sensitive of [
    'SECRET_ARGS', 'SECRET_ARG_CONTENT', 'SECRET_ERROR_MESSAGE', 'SECRET_OUTPUT_TEXT',
    'C:/Users/alice', '.env', 'EACCES', CHILD, PARENT,
  ]) {
    assert.ok(!raw.includes(sensitive), `notice 不应包含原始内容：${sensitive}`)
  }
})

test('六个允许的结构化拒绝码都会提醒各自的父会话', async t => {
  const h = await mount(t)
  ALLOWED_CODES.forEach((code, index) => {
    const parent = `parent-code-${index}`
    const child = `child-code-${index}`
    h.registerParent(parent)
    h.start(child, parent)
    h.result(execOf(child, 'write'), failure(code))
  })
  assert.equal(h.notices.length, ALLOWED_CODES.length)
  assert.equal(new Set(h.notices.map(notice => notice.message.id)).size, ALLOWED_CODES.length)
  ALLOWED_CODES.forEach((code, index) => {
    assert.equal(h.notices[index].target, `parent-code-${index}`)
    assertAdvice(h.notices[index], 'write', code)
  })
})

test('pwsh/bash 成功前景结果的 sandbox.denied 提醒，退出码不参与且不泄露输出', async t => {
  const h = await mount(t)
  h.registerParent(PARENT)
  h.start('child-pwsh', PARENT)
  h.start('child-bash', PARENT)
  h.result(
    execOf('child-pwsh', 'pwsh', { command: 'SECRET_COMMAND' }),
    shellResult({
      kind: 'foreground', exitCode: 0, stdout: 'SECRET_STDOUT', stderr: 'SECRET_STDERR',
      sandbox: { mode: 'workspace-write', denied: true },
    }),
  )
  h.result(
    execOf('child-bash', 'bash', { command: 'SECRET_COMMAND_BASH' }),
    shellResult({
      kind: 'foreground', exitCode: 1, stdout: '', stderr: '',
      sandbox: { mode: 'read-only', denied: true },
    }),
  )
  assert.equal(h.notices.length, 2)
  assert.equal(h.notices[0].target, PARENT)
  assert.equal(h.notices[1].target, PARENT)
  assertAdvice(h.notices[0], 'pwsh', 'SANDBOX_DENIED')
  assertAdvice(h.notices[1], 'bash', 'SANDBOX_DENIED')
  const raw = JSON.stringify(h.notices.map(notice => notice.message))
  for (const sensitive of ['SECRET_COMMAND', 'SECRET_STDOUT', 'SECRET_STDERR']) {
    assert.ok(!raw.includes(sensitive))
  }
})

test('普通非零退出、runnerFailed、文本拒绝与缺少结构化码都不提醒', async t => {
  const h = await mount(t)
  h.registerParent(PARENT)
  h.start(CHILD, PARENT)
  h.result(
    execOf(CHILD, 'pwsh'),
    shellResult({
      kind: 'foreground', exitCode: 1, stdout: 'permission denied: /home/alice/secret', stderr: '拒绝访问',
      sandbox: { mode: 'workspace-write', denied: false, runnerFailed: true },
    }),
  )
  h.result(
    execOf(CHILD, 'write', { path: '/home/alice/secret' }),
    failure(undefined, {
      message: 'permission denied C:/Users/alice/secret',
      content: [{ type: 'text', text: 'permission denied: 拒绝访问 /home/alice/secret' }],
    }),
  )
  h.result(
    execOf(CHILD, 'bash'),
    { isError: true, error: { message: 'Permission denied (publickey).' }, content: [{ type: 'text', text: 'Permission denied (publickey).' }] },
  )
  assert.equal(h.notices.length, 0)
})

test('环境类、取消、审批取消、未知码与旧文本伪码都不提醒', async t => {
  const h = await mount(t)
  h.registerParent(PARENT)
  h.start(CHILD, PARENT)
  const ignored = [
    'ABORTED', 'ABORTED_BEFORE_DISPATCH',
    'SANDBOX_UNAVAILABLE', 'SANDBOX_PREPARATION_FAILED',
    'SANDBOX_ESCALATION_CANCELLED', 'SANDBOX_ESCALATION_INVALID_ARGUMENT',
    'APPROVAL_CANCELLED', 'APPROVAL_INVALID',
    'TOOL_CONTEXT_UNAVAILABLE', 'UNKNOWN_TOOL', 'TOOL_TEXT_ENV', 'FS_SANDBOX_DENIED_BY_TEXT',
  ]
  ignored.forEach((code, index) => {
    h.result(execOf(CHILD, `tool-${index}`), failure(code, { message: 'permission denied /home/alice' }))
  })
  assert.equal(h.notices.length, 0)
})

test('shell 成功结果只认前台且无中断标志的 denied，runnerFailed-only/非 shell/未知工具不提醒', async t => {
  const h = await mount(t)
  const cases = [
    ['pwsh', { kind: 'background', exitCode: 0, sandbox: { mode: 'workspace-write', denied: true } }],
    ['pwsh', { kind: 'foreground', exitCode: 0, sandbox: { mode: 'workspace-write', denied: false, runnerFailed: true } }],
    ['pwsh', { kind: 'foreground', exitCode: 0, timedOut: true, sandbox: { mode: 'workspace-write', denied: true } }],
    ['bash', { kind: 'foreground', exitCode: 0, aborted: true, sandbox: { mode: 'workspace-write', denied: true } }],
    ['pwsh', { kind: 'foreground', exitCode: 0, stopped: 'cancelled', sandbox: { mode: 'workspace-write', denied: true } }],
    ['bash', { kind: 'foreground', exitCode: 0, signal: 'SIGTERM', sandbox: { mode: 'workspace-write', denied: true } }],
    ['read', { kind: 'foreground', exitCode: 0, sandbox: { mode: 'workspace-write', denied: true } }],
    ['cua_run_code', { kind: 'foreground', exitCode: 0, sandbox: { mode: 'workspace-write', denied: true } }],
    ['pwsh', { kind: 'foreground', exitCode: 0, sandbox: { mode: 'workspace-write', denied: 'true' } }],
  ]
  cases.forEach(([tool, value], index) => {
    const parent = `parent-shell-${index}`
    const child = `child-shell-${index}`
    h.registerParent(parent)
    h.start(child, parent)
    h.result(execOf(child, tool), shellResult(value))
  })
  assert.equal(h.notices.length, 0)
})

test('父子归属只来自 subagent/start：嵌套子只提醒直接父会话，根会话与未登记调用者被忽略', async t => {
  const h = await mount(t)
  for (const id of ['root', 'parent-1', 'child-1']) h.registerParent(id)
  h.start('child-1', 'parent-1')
  h.start('child-2', 'child-1')
  h.result(execOf('child-1', 'write'), failure('FS_SANDBOX_DENIED'))
  h.result(execOf('child-2', 'write'), failure('FS_SANDBOX_DENIED'))
  h.result(execOf('root', 'write'), failure('FS_SANDBOX_DENIED'))
  h.result(execOf('ghost', 'write'), failure('FS_SANDBOX_DENIED'))
  h.result({ name: 'write' }, failure('FS_SANDBOX_DENIED'))
  assert.equal(h.notices.length, 2)
  assert.equal(h.notices[0].target, 'parent-1')
  assert.equal(h.notices[1].target, 'child-1')
  assert.ok(!h.notices.some(notice => notice.target === 'root'))
})

test('subagent/end 只移除该子的归属，不再提醒它但其他子会话照常', async t => {
  const h = await mount(t)
  h.registerParent(PARENT)
  h.start('child-a', PARENT)
  h.start('child-b', PARENT)
  h.end('child-a', PARENT)
  h.result(execOf('child-a', 'write'), failure('FS_SANDBOX_DENIED'))
  h.result(execOf('child-b', 'write'), failure('FS_SANDBOX_DENIED'))
  assert.equal(h.notices.length, 1)
  assert.equal(h.notices[0].target, PARENT)
})

test('父会话非 live、缺 followup 或抛错时静默跳过，不抛出且后续事件仍可提醒', async t => {
  const h = await mount(t)
  let attempts = 0
  h.start('child-missing', 'parent-missing')
  h.agents.set('parent-nofollow', { id: 'parent-nofollow' })
  h.start('child-nofollow', 'parent-nofollow')
  h.registerParent('parent-throw', () => {
    attempts += 1
    throw new Error('parent torn down')
  })
  h.start('child-throw', 'parent-throw')
  h.registerParent('parent-ok')
  h.start('child-ok', 'parent-ok')
  assert.doesNotThrow(() => {
    h.result(execOf('child-missing', 'write'), failure('FS_SANDBOX_DENIED'))
    h.result(execOf('child-nofollow', 'write'), failure('FS_SANDBOX_DENIED'))
    h.result(execOf('child-throw', 'write'), failure('FS_SANDBOX_DENIED'))
  })
  assert.equal(attempts, 1)
  assert.equal(h.notices.length, 0)
  h.result(execOf('child-ok', 'write'), failure('FS_SANDBOX_DENIED'))
  assert.equal(h.notices.length, 1)
  assert.equal(h.notices[0].target, 'parent-ok')
  h.result(execOf('child-throw', 'write'), failure('FS_SANDBOX_DENIED'))
  assert.equal(attempts, 1, '投递失败也占用去重窗口，不反复尝试')
})

test('去重键为(父会话, 工具, 码)，10 分钟窗口内抑制且不刷新，过期后重新计算', async t => {
  const h = await mount(t)
  h.registerParent('parent-a')
  h.registerParent('parent-b')
  h.start('child-a', 'parent-a')
  h.start('child-b', 'parent-b')
  const originalNow = Date.now
  let now = 1_000_000
  Date.now = () => now
  try {
    const emit = (child, tool, code) => h.result(execOf(child, tool), failure(code))
    emit('child-a', 'write', 'FS_SANDBOX_DENIED')
    assert.equal(h.notices.length, 1)
    now += 1_000
    emit('child-a', 'write', 'FS_SANDBOX_DENIED')
    assert.equal(h.notices.length, 1)
    now += 1
    emit('child-a', 'write', 'SANDBOX_DENIED')
    assert.equal(h.notices.length, 2)
    emit('child-a', 'edit', 'FS_SANDBOX_DENIED')
    assert.equal(h.notices.length, 3)
    emit('child-b', 'write', 'FS_SANDBOX_DENIED')
    assert.equal(h.notices.length, 4)
    now = 1_000_000 + DEDUPE_MS
    emit('child-a', 'write', 'FS_SANDBOX_DENIED')
    assert.equal(h.notices.length, 5)
    now = 1_000_000 + DEDUPE_MS + DEDUPE_MS - 1
    emit('child-a', 'write', 'FS_SANDBOX_DENIED')
    assert.equal(h.notices.length, 5)
    now = 1_000_000 + 2 * DEDUPE_MS
    emit('child-a', 'write', 'FS_SANDBOX_DENIED')
    assert.equal(h.notices.length, 6)
  } finally {
    Date.now = originalNow
  }
})

test('notice 只含清洗并截断的工具名与允许码，summary 不超过 120 字符', async t => {
  const h = await mount(t)
  h.registerParent(PARENT)
  h.start(CHILD, PARENT)
  h.result(execOf(CHILD, `${'a'.repeat(80)}\n\u0000\u001b[31m`), failure('SANDBOX_ESCALATION_UNAVAILABLE'))
  h.result(execOf(CHILD, 'evil\n\tTOOL\u0007'), failure('APPROVAL_REJECTED'))
  assert.equal(h.notices.length, 2)
  const first = assertAdvice(h.notices[0], 'a'.repeat(64), 'SANDBOX_ESCALATION_UNAVAILABLE')
  assert.ok(!first.summary.includes('a'.repeat(65)))
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(first.summary + first.text))
  const second = assertAdvice(h.notices[1], 'evilTOOL', 'APPROVAL_REJECTED')
  assert.ok(!/[\u0000-\u001f\u007f-\u009f]/.test(second.summary + second.text))
})

test('去重表超过 500 个键时淘汰最旧键', async t => {
  const h = await mount(t)
  h.registerParent(PARENT)
  h.start(CHILD, PARENT)
  const originalNow = Date.now
  let now = 5_000_000
  Date.now = () => now
  try {
    for (let index = 0; index < 500; index += 1) {
      h.result(execOf(CHILD, `tool-${index}`), failure('FS_SANDBOX_DENIED'))
    }
    assert.equal(h.notices.length, 500)
    now += 1
    h.result(execOf(CHILD, 'tool-500'), failure('FS_SANDBOX_DENIED'))
    assert.equal(h.notices.length, 501)
    now += 1
    h.result(execOf(CHILD, 'tool-0'), failure('FS_SANDBOX_DENIED'))
    h.result(execOf(CHILD, 'tool-2'), failure('FS_SANDBOX_DENIED'))
    assert.equal(h.notices.length, 502)
    assert.ok(h.notices[501].message.source.summary.includes('tool-0'))
  } finally {
    Date.now = originalNow
  }
})

test('apply 对缺失 ctx.on、ctx.get 或 agents 服务只降级不崩', async t => {
  assert.doesNotThrow(() => plugin.apply({}))
  assert.doesNotThrow(() => plugin.apply(undefined))
  const handlers = new Map()
  const fakeCtx = {
    on(name, listener) {
      handlers.set(name, listener)
    },
  }
  assert.doesNotThrow(() => plugin.apply(fakeCtx))
  assert.deepEqual([...handlers.keys()].sort(), ['subagent/end', 'subagent/start', 'tools/result'])
  assert.doesNotThrow(() => {
    handlers.get('subagent/start')({ id: CHILD, parentSessionId: PARENT })
    handlers.get('tools/result')(execOf(CHILD, 'write'), failure('FS_SANDBOX_DENIED'))
  })
  const h = await mount(t, { withAgents: false })
  h.start(CHILD, PARENT)
  assert.doesNotThrow(() => h.result(execOf(CHILD, 'write'), failure('FS_SANDBOX_DENIED')))
})

test('畸形载荷与父回调异常不外溢，后续有效拒绝仍提醒', async t => {
  const h = await mount(t)
  h.registerParent(PARENT)
  h.start(CHILD, PARENT)
  assert.doesNotThrow(() => {
    h.app.emit('subagent/start', null)
    h.app.emit('subagent/start', { id: 42, parentSessionId: PARENT })
    h.app.emit('subagent/end', undefined)
    h.result(null, null)
    h.result({ agent: { id: CHILD }, get name() { throw new Error('boom') } }, failure('FS_SANDBOX_DENIED'))
    h.result(execOf(CHILD, 'write'), null)
  })
  assert.equal(h.notices.length, 0)
  h.result(execOf(CHILD, 'write'), failure('FS_SANDBOX_DENIED'))
  assert.equal(h.notices.length, 1)
  assertAdvice(h.notices[0], 'write', 'FS_SANDBOX_DENIED')
})

test('插件卸载后监听器随作用域释放，不再提醒且不抛错', async t => {
  const h = await mount(t)
  h.registerParent(PARENT)
  h.start(CHILD, PARENT)
  h.result(execOf(CHILD, 'write'), failure('FS_SANDBOX_DENIED'))
  assert.equal(h.notices.length, 1)
  await h.disposePlugin()
  assert.doesNotThrow(() => {
    h.start('child-after', PARENT)
    h.result(execOf('child-after', 'edit'), failure('APPROVAL_REJECTED'))
    h.result(execOf(CHILD, 'edit'), failure('APPROVAL_REJECTED'))
  })
  assert.equal(h.notices.length, 1)
})
