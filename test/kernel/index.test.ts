import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply, inject, name, Config, kernelConfigSchema } from '../../src/index.ts'
import type { HostTool } from '../../src/context.ts'
import type { GuardExecution } from '../../src/guards.ts'
import { defaultState, readStateAt, stateFileForRoot, writeStateAt } from '../../src/state.ts'
import type { OrchState } from '../../src/state.ts'
import { asContext, tempDir } from '../helpers.ts'

const setup = () => {
  const repo = join(tempDir('orch-kernel-entry-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/feat/x\n', 'utf8')
  const tools: HostTool[] = []
  const prompts: string[] = []
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const warnings: string[] = []
  const cleanups: Array<() => void> = []
  const ctx = {
    tools: {
      register(tool: HostTool) { tools.push(tool); return () => {} },
    },
    systemPrompt: { context: (entry: { name: string }) => { prompts.push(entry.name); return () => {} } },
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); return () => {} },
    effect(register: () => () => void) { cleanups.push(register()) },
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  return { repo, tools, prompts, handlers, warnings, cleanups, ctx }
}

const agentOf = (repo: string, preset = 'orch-coordinator', id = `${preset}-1`): GuardExecution['agent'] => ({
  id, session: { id, header: { agentPreset: preset, cwd: repo } },
})

const call = async (tool: HostTool, repo: string, args: Record<string, unknown>, preset = 'orch-coordinator'): Promise<string> =>
  String(await tool.execute(args, { agent: agentOf(repo, preset) } as unknown as Parameters<HostTool['execute']>[1]))

const violations: OrchState['violations'] = [{ time: 1, agent: 'orch-executor（e-1）', paths: ['src/a.ts'], reason: 'outside-scope' }]

test('入口契约：注册 orch_mode、workspace_active_branches、状态卡、写域后检两个 Hook 与看门狗，不再有旧 guard/观察器', () => {
  assert.equal(name, 'dsh-orchestrator')
  assert.deepEqual(inject, ['tools', 'systemPrompt'])
  const f = setup()
  apply(asContext(f.ctx))
  assert.deepEqual(f.tools.map(tool => tool.name), ['orch_mode', 'workspace_active_branches'])
  assert.deepEqual(f.prompts, ['orchestrator:v1-status'])
  assert.equal(f.handlers.has('tools/execute'), true)
  assert.equal(f.handlers.has('tools/post-execute'), true)
  assert.equal(f.handlers.has('tools/result'), false)
  assert.equal(f.handlers.has('subagent/start'), true)
  assert.equal(f.handlers.has('subagent/end'), true)
  assert.equal(f.cleanups.length, 1)
  assert.deepEqual(f.warnings, [])
})

test('kernelConfigSchema：默认保护主分支并启用看门狗，非法配置回落默认并 warn', () => {
  assert.equal(kernelConfigSchema.parse({}).protectDefaultBranch, true)
  assert.equal(kernelConfigSchema.parse({}).idleWatchdog, true)
  assert.equal(kernelConfigSchema.parse({}).idleWatchdogMinutes, 15)
  assert.equal(kernelConfigSchema.parse({ protectDefaultBranch: false, idleWatchdog: false }).idleWatchdog, false)
  const f = setup()
  apply(asContext(f.ctx), { protectDefaultBranch: 'yes' })
  assert.match(f.warnings[0], /内核配置非法/)
})

test('Config：4 个内核键默认值正确、标记 volatile 且可按引用解析', () => {
  assert.equal(Config.meta.loose, true)
  const resolved = Config({}) as Record<string, { get(): unknown }>
  assert.equal(resolved.protectDefaultBranch.get(), true)
  assert.equal(resolved.idleWatchdog.get(), true)
  assert.equal(resolved.idleWatchdogMinutes.get(), 15)
  assert.equal(resolved.idleWatchdogIntervalMinutes.get(), 5)
  const fractional = Config({ idleWatchdogMinutes: 0.25 }) as Record<string, { get(): unknown }>
  assert.equal(fractional.idleWatchdogMinutes.get(), 0.25)
  assert.match(JSON.stringify(Config), /"volatile":true/)
})

test('volatile 配置热生效：解包引用并触发重解析；废弃状态位不随配置同步', async () => {
  const f = setup()
  const resolved = Config({ protectDefaultBranch: false, idleWatchdog: true }) as Record<string, unknown>
  apply(asContext(f.ctx), resolved)
  await call(f.tools[0], f.repo, { action: 'start' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).requireWorktreeOnParallel, true)
  assert.equal(f.handlers.has('loader/volatile-update'), true)
  const ref = resolved.protectDefaultBranch as Record<symbol, (value: unknown) => void>
  ref[Symbol.for('cosmokit.volatile.write')](true)
  f.handlers.get('loader/volatile-update')?.([['protectDefaultBranch']])
  await call(f.tools[0], f.repo, { action: 'cancel' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).requireWorktreeOnParallel, true)
})

test('废弃字段 requireWorktreeOnParallel：不在 status 返回，start 保留旧值、cancel 回落默认占位，均不按 config 同步', async () => {
  const f = setup()
  apply(asContext(f.ctx), { protectDefaultBranch: true })
  writeStateAt(stateFileForRoot(f.repo), {
    ...defaultState(1),
    requireWorktreeOnParallel: false,
    writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }],
  })
  const legacyStatus = JSON.parse(await call(f.tools[0], f.repo, { action: 'status' })) as Record<string, unknown>
  assert.equal('requireWorktreeOnParallel' in legacyStatus, false)
  await call(f.tools[0], f.repo, { action: 'start' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).requireWorktreeOnParallel, false)
  await call(f.tools[0], f.repo, { action: 'cancel' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).requireWorktreeOnParallel, true)
})

test('看门狗始终创建：idleWatchdog=false 时事件仍接线，运行期可再开启', () => {
  const f = setup()
  apply(asContext(f.ctx), { idleWatchdog: false })
  assert.equal(f.handlers.has('subagent/start'), true)
  assert.equal(f.cleanups.length, 1)
  assert.deepEqual(f.warnings, [])
})

test('orch_mode：start → phase → scope → 未验证结单拒绝 → 验证后结单通过；违规历史保留并提示', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  const tool = f.tools[0]
  await call(tool, f.repo, { action: 'start' })
  let state = readStateAt(stateFileForRoot(f.repo))
  assert.equal(state.active, true)
  assert.equal(state.phase, 'plan')
  await call(tool, f.repo, { action: 'phase', phase: 'execute' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).phase, 'execute')
  const scoped = await call(tool, f.repo, {
    action: 'scope',
    writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }, { agentPreset: 'orch-verifier', paths: [] }],
  })
  assert.match(scoped, /已登记 2 条写域/)
  assert.deepEqual(readStateAt(stateFileForRoot(f.repo)).writeScopes[1]?.paths, [])
  assert.match(await call(tool, f.repo, { action: 'complete' }), /拒绝结单/)
  writeStateAt(stateFileForRoot(f.repo), {
    ...readStateAt(stateFileForRoot(f.repo)),
    evidence: [{ command: 'pnpm test', at: Date.now(), exitCode: 0, stale: false }],
    violations,
  })
  const done = await call(tool, f.repo, { action: 'complete' })
  assert.match(done, /结单通过/)
  assert.match(done, /历史违规记录 1 条/)
  state = readStateAt(stateFileForRoot(f.repo))
  assert.equal(state.active, false)
  assert.equal(state.phase, 'deliver')
  assert.deepEqual(state.writeScopes, [])
  assert.equal(state.violations.length, 1)
  assert.match(await call(tool, f.repo, { action: 'cancel' }), /已取消/)
  state = readStateAt(stateFileForRoot(f.repo))
  assert.deepEqual(state.evidence, [])
  assert.deepEqual(state.violations, violations)
  assert.match(await call(tool, f.repo, { action: 'status' }), /"violations": 1/)
  assert.match(await call(tool, f.repo, { action: 'nope' }), /参数非法/)
})

test('orch_mode：start 清空上一次的写域与证据，但保留违规历史', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  writeStateAt(stateFileForRoot(f.repo), {
    ...defaultState(1),
    writeScopes: [{ agentPreset: 'orch-executor', paths: ['old-src'] }],
    violations,
  })
  const opened = await call(f.tools[0], f.repo, { action: 'start' })
  assert.match(opened, /历史违规保留 1 条/)
  const state = readStateAt(stateFileForRoot(f.repo))
  assert.deepEqual(state.writeScopes, [])
  assert.deepEqual(state.violations, violations)
})

test('orch_mode：未开启时拒绝登记写域，不留下会误导的拦截承诺', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  assert.match(await call(f.tools[0], f.repo, {
    action: 'scope', writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }],
  }), /未开启/)
  assert.deepEqual(readStateAt(stateFileForRoot(f.repo)).writeScopes, [])
})

test('orch_mode：非协调者的写动作与 cancel 被拒且状态不变；受管子代理只能 status 看自己的写域与近期违规', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  const tool = f.tools[0]
  const before: OrchState = {
    ...defaultState(1), active: true, phase: 'execute',
    writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }, { agentPreset: 'orch-verifier', paths: ['docs'] }],
    violations,
  }
  writeStateAt(stateFileForRoot(f.repo), before)
  const writes = [
    { action: 'start' },
    { action: 'phase', phase: 'verify' },
    { action: 'scope', writeScopes: [{ agentPreset: 'orch-executor', paths: ['**'] }] },
    { action: 'complete' },
    { action: 'cancel' },
  ]
  for (const preset of ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier', 'orch-assistant', 'standard']) {
    for (const args of writes) {
      assert.match(await call(tool, f.repo, args, preset), /仅 orch-coordinator 可执行/, `${preset} ${args.action}`)
    }
    assert.deepEqual(readStateAt(stateFileForRoot(f.repo)), before, `${preset} 不能改状态`)
  }
  const executor = JSON.parse(await call(tool, f.repo, { action: 'status' }, 'orch-executor')) as Record<string, unknown>
  assert.deepEqual(executor.writablePaths, ['src'])
  assert.equal(executor.readOnly, false)
  assert.equal((executor.violations as { total: number }).total, 1)
  const verifier = JSON.parse(await call(tool, f.repo, { action: 'status' }, 'orch-verifier')) as Record<string, unknown>
  assert.deepEqual(verifier.writablePaths, ['docs'])
  const explorer = JSON.parse(await call(tool, f.repo, { action: 'status' }, 'orch-explorer')) as Record<string, unknown>
  assert.deepEqual(explorer.writablePaths, [])
  assert.equal(explorer.readOnly, true)
})

test('缺少事件服务时降级：仍注册工具并 warn 后检与看门狗未注册', () => {
  const f = setup()
  const { on: _on, ...rest } = f.ctx
  apply(asContext({ ...rest, tools: { register: f.ctx.tools.register } }))
  assert.equal(f.tools.length, 2)
  assert.ok(f.warnings.some(message => /写域后检未注册/.test(message)))
  assert.ok(f.warnings.some(message => /空闲看门狗未注册/.test(message)))
})
