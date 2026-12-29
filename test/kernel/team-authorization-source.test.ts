// 授权来源薄层：真实 tools/execute 链上，受管非 Lead 不能靠官方 team_task_update 自取写域。
import test from 'node:test'
import assert from 'node:assert/strict'
import { Context, Service } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolsService } from '@deepseek-ai/dsh-tools'
import type { ToolDispatchExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tools/pipeline'
import { createWriteGuard } from '../../src/guards.ts'
import { asContext } from '../helpers.ts'
import { fakeTeam } from '../team-fixtures.ts'

const MANAGED = ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier'] as const
const DENIED = 'ORCH_TEAM_WRITE_SCOPE_DENIED'

const callerOf = (id: string, preset: string) => ({
  id, session: { id, header: { agentPreset: preset, cwd: process.cwd() } },
})
const dispatchOf = (name: string, args: unknown, agent: unknown, parent?: object): ToolDispatchExecution =>
  ({ name, arguments: args, agent, parent, signal: new AbortController().signal } as unknown as ToolDispatchExecution)
const okResult = (text = 'official tool ran'): ToolExecutionResult => ({
  isError: false, value: {}, content: [{ type: 'text', text }],
})

const hookOf = (get: (name: string) => unknown) => {
  let execute: ((exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>) | undefined
  createWriteGuard(asContext({
    get,
    on(event: string, handler: typeof execute) { if (event === 'tools/execute') execute = handler; return () => {} },
    logger: { warn() {} },
  }))
  const registered = execute
  assert.ok(registered !== undefined)
  return async (exec: ToolDispatchExecution) => {
    let executed = false
    const result = await registered(exec, async () => { executed = true; return okResult() })
    return { executed, result, code: result.isError ? result.error.info?.code : undefined }
  }
}

const reasonOf = (result: ToolExecutionResult): string =>
  result.content.map(block => block.type === 'text' ? block.text : '').join('\n')

test('受管四角色非 Lead 的 claim 一律在 next() 前拒绝，保留清晰错误码与原因', async () => {
  for (const preset of MANAGED) {
    const team = fakeTeam()
    const caller = callerOf(`child-${preset}`, preset)
    team.setRoot(caller, { id: 'lead' })
    const run = hookOf(team.services.get)
    const r = await run(dispatchOf('team_task_update', {
      task_id: 'task-1', expected_revision: 1, action: 'claim',
    }, caller))
    assert.equal(r.executed, false, preset)
    assert.equal(r.code, DENIED, preset)
    assert.match(reasonOf(r.result), /Team Lead/, preset)
    assert.match(reasonOf(r.result), /claim/, preset)
    assert.equal(team.control.calls.list + team.control.calls.enabled, 0, '薄层不写也不投影任务板')
  }
})

test('受管非 Lead 的 edit 只要携带 write_scopes（含 []）即拒绝且工具体未执行；不携带时放行', async () => {
  const team = fakeTeam()
  const caller = callerOf('child-e', 'orch-executor')
  team.setRoot(caller, { id: 'lead' })
  const run = hookOf(team.services.get)
  for (const scopes of [[], ['**'], ['src']]) {
    const r = await run(dispatchOf('team_task_update', {
      task_id: 'task-1', expected_revision: 1, action: 'edit', subject: 'keep', write_scopes: scopes,
    }, caller))
    assert.equal(r.executed, false, JSON.stringify(scopes))
    assert.equal(r.code, DENIED)
    assert.match(reasonOf(r.result), /edit/)
  }
  const plainEdit = await run(dispatchOf('team_task_update', {
    task_id: 'task-1', expected_revision: 1, action: 'edit', description: 'updated',
  }, caller))
  assert.equal(plainEdit.executed, true)
  assert.equal(plainEdit.result.isError, false)
})

test('自授权拦截按当前有效 preset：受管非 Lead 的 edit 携带 write_scopes 被拒且不读写任务板', async () => {
  for (const [header, effective] of [['standard', 'orch-executor'], ['orch-coordinator', 'orch-explorer']] as const) {
    const team = fakeTeam()
    const id = `child-${header}-${effective}`
    const presets = new Map<string, unknown>([[id, effective]])
    const get = (name: string) => name === 'agentPresets'
      ? { presetForSession: (session: { id?: string } | undefined) => presets.get(session?.id ?? '') }
      : team.services.get(name)
    const caller = callerOf(id, header)
    team.setRoot(caller, { id: 'lead' })
    const run = hookOf(get)
    const r = await run(dispatchOf('team_task_update', { task_id: 'task-1', expected_revision: 1, action: 'edit', subject: 'keep', write_scopes: ['src'] }, caller))
    const label = `${header}→${effective}`
    assert.equal(r.executed, false, label)
    assert.equal(r.code, DENIED, label)
    assert.equal(team.control.calls.list + team.control.calls.enabled, 0, '拒绝不读写任务板')
  }
})

test('薄层不误伤：list/get/create 与无 write_scopes 的 complete/release/reopen/delete/set_dependencies 放行', async () => {
  const team = fakeTeam()
  const caller = callerOf('child-e', 'orch-executor')
  team.setRoot(caller, { id: 'lead' })
  const run = hookOf(team.services.get)
  for (const name of ['team_task_list', 'team_task_get', 'team_task_create']) {
    const r = await run(dispatchOf(name, { task_id: 'task-1', write_scopes: ['**'] }, caller))
    assert.equal(r.executed, true, name)
    assert.equal(r.result.isError, false, name)
  }
  for (const action of ['complete', 'release', 'reopen', 'delete', 'set_dependencies', 'reassign', 'edit']) {
    const args = action === 'edit' ? { task_id: 'task-1', expected_revision: 1, action, subject: 's' } : action === 'reassign' ? { task_id: 'task-1', expected_revision: 1, action } : action === 'set_dependencies' ? { task_id: 'task-1', expected_revision: 1, action, blocked_by: [] } : { task_id: 'task-1', expected_revision: 1, action }
    const r = await run(dispatchOf('team_task_update', args, caller))
    assert.equal(r.executed, true, action)
    assert.equal(r.result.isError, false, action)
  }
})

test('受管 Lead 以官方 rootOf(caller) 等于 caller 确认，可 claim 与编辑 write_scopes', async () => {
  for (const preset of MANAGED) {
    const team = fakeTeam()
    const lead = callerOf(`lead-${preset}`, preset)
    team.setRoot(lead, lead)
    const run = hookOf(team.services.get)
    for (const args of [
      { task_id: 'task-1', expected_revision: 1, action: 'claim' },
      { task_id: 'task-1', expected_revision: 1, action: 'edit', write_scopes: ['src'] },
    ]) {
      const r = await run(dispatchOf('team_task_update', args, lead))
      assert.equal(r.executed, true, `${preset} ${String(args.action)}`)
      assert.equal(r.result.isError, false)
    }
  }
})

test('无法确认官方 root 关系时按非 Lead：rootOf 抛错、无返回值或 subagents 服务缺失都拒绝受管 claim/edit', async () => {
  const modes = ['throws', 'undefined-root', 'missing-subagents'] as const
  for (const mode of modes) {
    const team = fakeTeam()
    const caller = callerOf('child-e', 'orch-executor')
    if (mode === 'undefined-root') team.subagents.rootOf = (() => undefined) as unknown as typeof team.subagents.rootOf
    const get = mode === 'missing-subagents'
      ? (name: string) => name === 'agentTeams' ? team.agentTeams : undefined
      : team.services.get
    const run = hookOf(get)
    for (const args of [
      { task_id: 'task-1', expected_revision: 1, action: 'claim' },
      { task_id: 'task-1', expected_revision: 1, action: 'edit', write_scopes: ['src'] },
    ]) {
      const r = await run(dispatchOf('team_task_update', args, caller))
      assert.equal(r.executed, false, `${mode} ${String(args.action)}`)
      assert.equal(r.code, DENIED, `${mode} ${String(args.action)}`)
    }
  }
})

test('非受管角色不经过授权来源薄层；嵌套 parent 调用也不能绕过受管非 Lead 拒绝', async () => {
  for (const preset of ['orch-coordinator', 'orch-assistant', 'standard']) {
    const team = fakeTeam()
    const caller = callerOf(`root-${preset}`, preset)
    const run = hookOf(team.services.get)
    for (const args of [
      { task_id: 'task-1', expected_revision: 1, action: 'claim' },
      { task_id: 'task-1', expected_revision: 1, action: 'edit', write_scopes: ['src'] },
    ]) {
      const r = await run(dispatchOf('team_task_update', args, caller))
      assert.equal(r.executed, true, `${preset} ${String(args.action)}`)
      assert.equal(r.result.isError, false)
    }
  }
  const team = fakeTeam()
  const caller = callerOf('nested-e', 'orch-executor')
  team.setRoot(caller, { id: 'lead' })
  const run = hookOf(team.services.get)
  const nested = await run(dispatchOf('team_task_update', { task_id: 'task-1', expected_revision: 1, action: 'claim' }, caller, {}))
  assert.equal(nested.executed, false)
  assert.equal(nested.code, DENIED)
})

class AgentTeamsStub extends Service {
  fixture: ReturnType<typeof fakeTeam>
  constructor(ctx: Context, fixture: ReturnType<typeof fakeTeam>) {
    super(ctx, 'agentTeams')
    this.fixture = fixture
  }
  isEnabled(caller: unknown): boolean { return this.fixture.agentTeams.isEnabled(caller) }
  listTasks(caller: unknown): unknown { return this.fixture.agentTeams.listTasks(caller) }
}

class SubagentsStub extends Service {
  fixture: ReturnType<typeof fakeTeam>
  constructor(ctx: Context, fixture: ReturnType<typeof fakeTeam>) {
    super(ctx, 'subagents')
    this.fixture = fixture
  }
  rootOf(caller: object): object { return this.fixture.subagents.rootOf(caller) }
}

class SystemPromptStub extends Service {
  constructor(ctx: Context) { super(ctx, 'systemPrompt') }
  tools(_provider: unknown): () => void { return () => {} }
}

test('真实 Cordis ToolsService 派发：同一 official 形状工具对受管非 Lead 拒绝、对确认的 Lead 放行', async () => {
  for (const lead of [false, true]) {
    const app = new Context()
    new SystemPromptStub(app)
    const tools = new ToolsService(app)
    tools.setRoot(new NativeToolRegistry())
    const team = fakeTeam()
    new AgentTeamsStub(app, team)
    new SubagentsStub(app, team)
    const caller = callerOf(lead ? 'lead-1' : 'child-1', 'orch-executor')
    team.setRoot(caller, lead ? caller : { id: 'lead' })
    let bodyCalls = 0
    tools.register({
      name: 'team_task_update',
      description: 'test double matching the official tool name',
      parameters: { type: 'object', properties: { action: { type: 'string' }, write_scopes: { type: 'array', items: { type: 'string' } } }, required: ['action'], additionalProperties: false },
      output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
      async execute() { bodyCalls++; return { updated: true } },
    })
    createWriteGuard(app)
    const batch = await tools.execute({
      calls: [{ type: 'tool-call', id: 'team-update-1', name: 'team_task_update', arguments: JSON.stringify({ action: lead ? 'edit' : 'claim', task_id: 'task-1', expected_revision: 1, write_scopes: ['src'] }) }] as unknown as Parameters<ToolsService['execute']>[0]['calls'],
      signal: new AbortController().signal,
      agent: caller as unknown as Agent,
    })
    const result = batch.results[0]?.result
    assert.ok(result !== undefined)
    if (lead) {
      assert.equal(result.isError, false)
      assert.equal(bodyCalls, 1)
    } else {
      assert.equal(result.isError, true)
      assert.equal(result.error.info?.code, DENIED)
      assert.equal(bodyCalls, 0)
    }
    await app.fiber.dispose()
  }
})
