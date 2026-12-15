import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { apply, inject, name, Config, kernelConfigSchema } from '../../src/index.ts'
import type { HostTool } from '../../src/context.ts'
import type { GuardExecution } from '../../src/guards.ts'
import { defaultState, readStateAt, stateFileForRoot, writeStateAt } from '../../src/state.ts'
import { asContext, tempDir } from '../helpers.ts'

const setup = () => {
  const repo = join(tempDir('orch-kernel-entry-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeFileSync(join(repo, '.git', 'HEAD'), 'ref: refs/heads/feat/x\n', 'utf8')
  const tools: HostTool[] = []
  const judges: Array<(exec: GuardExecution) => string | undefined> = []
  const prompts: string[] = []
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const warnings: string[] = []
  const cleanups: Array<() => void> = []
  const ctx = {
    tools: {
      register(tool: HostTool) { tools.push(tool); return () => {} },
      guard(judge: (exec: GuardExecution) => string | undefined) { judges.push(judge); return () => {} },
    },
    systemPrompt: { context: (entry: { name: string }) => { prompts.push(entry.name); return () => {} } },
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); return () => {} },
    effect(register: () => () => void) { cleanups.push(register()) },
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  return { repo, tools, judges, prompts, handlers, warnings, cleanups, ctx }
}

const agentOf = (repo: string, preset = 'orch-coordinator'): GuardExecution['agent'] => ({
  id: 's-1', session: { id: 's-1', header: { agentPreset: preset, cwd: repo } },
})

const call = async (tool: HostTool, repo: string, args: Record<string, unknown>, preset = 'orch-coordinator'): Promise<string> =>
  String(await tool.execute(args, { agent: agentOf(repo, preset) } as unknown as Parameters<HostTool['execute']>[1]))

const toolNamed = (f: ReturnType<typeof setup>, toolName: string): HostTool => {
  const tool = f.tools.find(item => item.name === toolName)
  assert.ok(tool, `missing tool: ${toolName}`)
  return tool
}

test('入口契约：inject 保持 tools / systemPrompt，注册一个 guard / 一张状态卡 / orch_mode 与 workspace_active_branches / 观察器与看门狗', () => {
  assert.equal(name, 'dsh-orchestrator')
  assert.deepEqual(inject, ['tools', 'systemPrompt'])
  const f = setup()
  apply(asContext(f.ctx))
  assert.equal(f.judges.length, 1)
  assert.equal(f.tools.length, 2)
  assert.deepEqual(f.tools.map(tool => tool.name), ['orch_mode', 'workspace_active_branches'])
  assert.deepEqual(f.prompts, ['orchestrator:v1-status'])
  assert.equal(f.handlers.has('tools/result'), true)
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

test('volatile 配置热生效：解包引用、事件重解析后 guard 与 orch_mode 读取最新值', async () => {
  const f = setup()
  writeFileSync(join(f.repo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  const resolved = Config({ protectDefaultBranch: false, idleWatchdog: true }) as Record<string, unknown>
  apply(asContext(f.ctx), resolved)
  writeStateAt(stateFileForRoot(f.repo), { ...defaultState(1), active: true, requireWorktreeOnParallel: false })
  const exec = { name: 'write', arguments: { path: 'a.ts' }, agent: agentOf(f.repo, 'orch-executor') }
  assert.equal(f.judges[0](exec), undefined)
  assert.equal(f.handlers.has('loader/volatile-update'), true)
  const ref = resolved.protectDefaultBranch as Record<symbol, (value: unknown) => void>
  ref[Symbol.for('cosmokit.volatile.write')](true)
  f.handlers.get('loader/volatile-update')?.([['protectDefaultBranch']])
  assert.match(String(f.judges[0](exec)), /受保护分支/)
  await call(toolNamed(f, 'orch_mode'), f.repo, { action: 'start' })
  // 废弃持久化位保留旧值 false，不再按 protectDefaultBranch 同步；public status 不再返回它。
  assert.equal(readStateAt(stateFileForRoot(f.repo)).requireWorktreeOnParallel, false)
  assert.equal(JSON.parse(await call(toolNamed(f, 'orch_mode'), f.repo, { action: 'status' })).requireWorktreeOnParallel, undefined)
})

test('看门狗始终创建：idleWatchdog=false 时事件仍接线，运行期可再开启', () => {
  const f = setup()
  apply(asContext(f.ctx), { idleWatchdog: false })
  assert.equal(f.handlers.has('subagent/start'), true)
  assert.equal(f.cleanups.length, 1)
  assert.deepEqual(f.warnings, [])
})

test('orch_mode：start → phase → scope → 未验证结单拒绝 → 验证后结单通过', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  const tool = toolNamed(f, 'orch_mode')
  await call(tool, f.repo, { action: 'start' })
  let state = readStateAt(stateFileForRoot(f.repo))
  assert.equal(state.active, true)
  assert.equal(state.phase, 'plan')
  await call(tool, f.repo, { action: 'phase', phase: 'execute' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).phase, 'execute')
  await call(tool, f.repo, { action: 'scope', writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).writeScopes.length, 1)
  assert.match(await call(tool, f.repo, { action: 'complete' }), /拒绝结单/)
  // 写入一次新鲜验证证据（观察器同一份状态文件），再结单。
  writeStateAt(stateFileForRoot(f.repo), {
    ...readStateAt(stateFileForRoot(f.repo)),
    evidence: [{ command: 'pnpm test', at: Date.now(), exitCode: 0, stale: false }],
  })
  assert.match(await call(tool, f.repo, { action: 'complete' }), /结单通过/)
  state = readStateAt(stateFileForRoot(f.repo))
  assert.equal(state.active, false)
  assert.equal(state.phase, 'deliver')
  assert.match(await call(tool, f.repo, { action: 'cancel' }), /已取消/)
  assert.deepEqual(readStateAt(stateFileForRoot(f.repo)).evidence, [])
  assert.match(await call(tool, f.repo, { action: 'status' }), /"active": false/)
  assert.match(await call(tool, f.repo, { action: 'nope' }), /参数非法/)
})

test('orch_mode：start 清空上一次的写域，避免新任务继承旧范围', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  writeStateAt(stateFileForRoot(f.repo), {
    ...defaultState(1), writeScopes: [{ agentPreset: 'orch-executor', paths: ['old-src'] }],
  })
  await call(toolNamed(f, 'orch_mode'), f.repo, { action: 'start' })
  assert.deepEqual(readStateAt(stateFileForRoot(f.repo)).writeScopes, [])
})

test('orch_mode：未开启时拒绝登记写域，不留下会误导的拦截承诺', async () => {
  const f = setup()
  apply(asContext(f.ctx))
  assert.match(await call(toolNamed(f, 'orch_mode'), f.repo, {
    action: 'scope', writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }],
  }), /未开启/)
  assert.deepEqual(readStateAt(stateFileForRoot(f.repo)).writeScopes, [])
})

test('protectDefaultBranch=false：start 后执行者可直接在主分支写入', async () => {
  const f = setup()
  apply(asContext(f.ctx), { protectDefaultBranch: false })
  writeFileSync(join(f.repo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  await call(toolNamed(f, 'orch_mode'), f.repo, { action: 'start' })
  // 新 state 由 defaultState 带 true 占位；config false 不再同步写入废弃位。
  assert.equal(readStateAt(stateFileForRoot(f.repo)).requireWorktreeOnParallel, true)
  const status = JSON.parse(await call(toolNamed(f, 'orch_mode'), f.repo, { action: 'status' })) as Record<string, unknown>
  assert.equal('requireWorktreeOnParallel' in status, false)
  assert.equal(f.judges[0]({
    name: 'write', arguments: { path: 'a.ts' }, agent: agentOf(f.repo, 'orch-executor'),
  }), undefined)
})

test('废弃字段 requireWorktreeOnParallel：start 保留旧值、cancel 回落默认占位，均不按 config 同步也不在 status 返回', async () => {
  const f = setup()
  apply(asContext(f.ctx), { protectDefaultBranch: true })
  writeStateAt(stateFileForRoot(f.repo), { ...defaultState(1), requireWorktreeOnParallel: false, writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }] })
  const legacyStatus = JSON.parse(await call(toolNamed(f, 'orch_mode'), f.repo, { action: 'status' })) as Record<string, unknown>
  assert.equal('requireWorktreeOnParallel' in legacyStatus, false)
  await call(toolNamed(f, 'orch_mode'), f.repo, { action: 'start' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).requireWorktreeOnParallel, false)
  await call(toolNamed(f, 'orch_mode'), f.repo, { action: 'cancel' })
  assert.equal(readStateAt(stateFileForRoot(f.repo)).requireWorktreeOnParallel, true)
})

test('guard 接线：验收者破坏性命令被拒，名称级边界不在 guard 里重复；judge 内部异常只 warn', () => {
  const f = setup()
  apply(asContext(f.ctx))
  const judge = f.judges[0]
  writeStateAt(stateFileForRoot(f.repo), { ...defaultState(1), active: true })
  assert.match(String(judge({ name: 'pwsh', arguments: { command: 'git commit -m x' }, agent: agentOf(f.repo, 'orch-verifier') })), /只允许读命令/)
  assert.equal(judge({ name: 'write', agent: agentOf(f.repo) }), undefined)
  assert.equal(judge({ name: 'wait_agent', agent: agentOf(f.repo) }), undefined)
  assert.equal(judge({ name: 'read', agent: agentOf(f.repo) }), undefined)
  const broken = { get name(): string { throw new Error('boom') } } as unknown as GuardExecution
  assert.equal(judge(broken), undefined)
  assert.match(f.warnings.at(-1) ?? '', /guard/)
})

test('guard 接线：优先用宿主 workingDirectory 当前目录解析相对写入，取不到回退 header.cwd', () => {
  const f = setup()
  writeFileSync(join(f.repo, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8')
  const worktree = join(f.repo, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(f.repo, '.git', 'worktrees', 'wt-1'), { recursive: true })
  mkdirSync(worktree, { recursive: true })
  writeFileSync(join(f.repo, '.git', 'worktrees', 'wt-1', 'HEAD'), 'ref: refs/heads/feat/wt\n', 'utf8')
  writeFileSync(join(worktree, '.git'), 'gitdir: ../../../.git/worktrees/wt-1\n', 'utf8')
  writeStateAt(stateFileForRoot(f.repo), { ...defaultState(1), active: true })
  const execution = {
    name: 'apply_patch',
    arguments: { patch: '*** Begin Patch\n*** Update File: src/a.ts\n*** End Patch' },
    agent: agentOf(f.repo, 'orch-executor'),
  }
  apply(asContext(f.ctx))
  const fallback = f.judges.at(-1)
  assert.ok(fallback)
  assert.match(String(fallback(execution)), /受保护分支 main/)
  apply(asContext({
    ...f.ctx,
    get: (name: string) => name === 'workingDirectory' ? { get: () => worktree } : undefined,
  }))
  const judge = f.judges.at(-1)
  assert.ok(judge)
  assert.equal(judge(execution), undefined)
  for (const get of [() => '', () => { throw new Error('boom') }]) {
    apply(asContext({
      ...f.ctx,
      get: (name: string) => name === 'workingDirectory' ? { get } : undefined,
    }))
    const denied = f.judges.at(-1)
    assert.ok(denied)
    assert.match(String(denied(execution)), /受保护分支 main/)
  }
})

test('缺少 tools.guard 或事件服务时降级：仍注册工具并 warn', () => {
  const f = setup()
  const ctx = { ...f.ctx, tools: { register: f.ctx.tools.register }, on: undefined }
  apply(asContext(ctx))
  assert.equal(f.tools.length, 2)
  assert.ok(f.warnings.some(message => /tools\.guard 不可用/.test(message)))
  assert.ok(f.warnings.some(message => /证据观察器未注册/.test(message)))
  assert.ok(f.warnings.some(message => /空闲看门狗未注册/.test(message)))
})
