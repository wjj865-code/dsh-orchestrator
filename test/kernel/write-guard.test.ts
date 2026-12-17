// 执行期守卫的行为测试：官方 agentTeam 投影 fake + 真实临时 Git 仓，只走 createWriteGuard 注册的公开 Hook 入口。
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PostToolDecision, ToolDispatchExecution, ToolErrorInfo, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createWriteGuard, evidenceGate, takeSnapshot, taskGateExempt } from '../../src/guards.ts'
import {
  defaultState, readStateAt, stateFileForRoot, violationsFileForRoot, writeStateAt,
} from '../../src/state.ts'
import type { OrchState } from '../../src/state.ts'
import { asContext, tempDir, withIsolatedGitEnv } from '../helpers.ts'
import { fakeTeam, teamTask } from '../team-fixtures.ts'
import type { FakeTeamTask } from '../team-fixtures.ts'

const git = (repo: string, args: readonly string[]): string => {
  const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
  return result.stdout
}

const gitCommit = (repo: string, message: string, extra: readonly string[] = []): void => {
  git(repo, ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-q', ...extra, '-m', message])
}

const makeRepo = (branch = 'feat/x'): string => {
  const repo = join(tempDir('orch-write-guard-'), 'repo')
  mkdirSync(repo, { recursive: true })
  git(repo, ['init', '-q', '-b', branch])
  writeFileSync(join(repo, '.gitignore'), '.dsh-orch/\ndist/\nlib/\n', 'utf8')
  writeFileSync(join(repo, 'README.md'), '# repo\n', 'utf8')
  git(repo, ['add', '.gitignore', 'README.md'])
  gitCommit(repo, 'init')
  return repo
}

const OLD_EVIDENCE: OrchState['evidence'] = [{ command: 'pnpm test', at: 5, exitCode: 0, stale: false }]

const seedState = (repo: string, patch: Partial<OrchState> = {}): void => {
  writeStateAt(stateFileForRoot(repo), {
    ...defaultState(1), active: true, phase: 'execute', evidence: OLD_EVIDENCE, ...patch,
  })
}

const stateOf = (repo: string): OrchState => readStateAt(stateFileForRoot(repo))

type Json = NonNullable<ToolExecutionResult['value']>

const ok = (text = 'ok', value: Json = {}): ToolExecutionResult => ({
  isError: false, value, content: [{ type: 'text', text }],
})

const failed = (text: string): ToolExecutionResult => ({
  isError: true, error: { message: text }, content: [{ type: 'text', text: `Error: ${text}` }],
})

const textOf = (result: ToolExecutionResult): string =>
  result.content.map(block => block.type === 'text' ? block.text : '').join('\n')

const agentOf = (repo: string, preset: string, id = `${preset}-1`) => ({
  id, session: { id, header: { agentPreset: preset, cwd: repo } },
})

const callOf = (name: string, args: unknown, agent: unknown): ToolDispatchExecution =>
  ({ name, arguments: args, agent, signal: new AbortController().signal } as unknown as ToolDispatchExecution)

type ExecuteHook = (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>
type PostHook = (exec: ToolExecution, result: ToolExecutionResult, next: () => Promise<PostToolDecision>) => Promise<PostToolDecision>
type PreDecision = { kind: 'allow' } | { kind: 'deny'; reason: string; info?: ToolErrorInfo }
type PreHook = (exec: ToolDispatchExecution, next: () => Promise<PreDecision>) => Promise<PreDecision>

const makeGuard = (
  workingDirs?: Map<object, string>, protectDefaultBranch = true,
  team: ReturnType<typeof fakeTeam> | null = null,
) => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const warnings: string[] = []
  const ctx = {
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); return () => {} },
    get: (name: string) => name === 'workingDirectory'
      ? { get: (session: object) => workingDirs?.get(session) }
      : team?.services.get(name),
    logger: { warn: (message: string) => { warnings.push(message) } },
  }
  createWriteGuard(asContext(ctx), { protectDefaultBranch: () => protectDefaultBranch })
  const pre = handlers.get('tools/pre-execute') as PreHook
  const execute = handlers.get('tools/execute') as ExecuteHook
  const post = handlers.get('tools/post-execute') as PostHook
  const run = async (exec: ToolDispatchExecution, body: () => Promise<ToolExecutionResult> | ToolExecutionResult) => {
    let executed = false
    const decision = await pre(exec, async () => ({ kind: 'allow' }))
    if (decision.kind === 'deny') {
      return {
        executed: false, decision, text: decision.reason, code: decision.info?.code,
        result: {
          isError: true, content: [{ type: 'text' as const, text: `Error: ${decision.reason}` }],
          error: { message: decision.reason, ...decision.info === undefined ? {} : { info: decision.info } },
        },
      }
    }
    const raw = await execute(exec, async () => { executed = true; return await body() })
    const postDecision = await post(exec, raw, async () => ({ kind: 'accept' }))
    const result: ToolExecutionResult = postDecision.kind === 'block'
      ? {
        isError: true, content: postDecision.feedback,
        error: {
          message: postDecision.feedback.map(block => block.type === 'text' ? block.text : '').join('\n'),
          ...postDecision.info === undefined ? {} : { info: postDecision.info },
        },
      }
      : raw
    return {
      executed, result, decision: postDecision, text: textOf(result),
      code: result.isError ? result.error.info?.code : undefined,
    }
  }
  return { run, warnings, team }
}

const ownTask = (id: string, ...paths: string[]): FakeTeamTask => teamTask(id, paths)

test('协调者、助理与未知角色直通：写工具照常执行，不抓状态也不判定', async () => {
  for (const preset of ['orch-coordinator', 'orch-assistant', 'standard']) {
    const repo = makeRepo()
    const g = makeGuard()
    const r = await g.run(callOf('write', { path: 'README.md' }, agentOf(repo, preset)), () => {
      writeFileSync(join(repo, 'README.md'), `changed by ${preset}`, 'utf8')
      return ok('wrote')
    })
    assert.equal(r.executed, true, preset)
    assert.equal(r.result.isError, false, preset)
    assert.equal(readFileSync(join(repo, 'README.md'), 'utf8'), `changed by ${preset}`)
    assert.equal(existsSync(stateFileForRoot(repo)), false, `${preset} 不应读/写编排状态`)
    assert.deepEqual(g.warnings, [])
  }
})

test('只读三角色不被写任务门禁拦截：无任何 Team 服务时写调用仍执行（静态只读挂载才是其写文件边界）', async () => {
  for (const preset of ['orch-explorer', 'orch-planner', 'orch-verifier']) {
    const repo = makeRepo()
    const g = makeGuard()
    const target = join(repo, 'src', `${preset}.ts`)
    mkdirSync(join(repo, 'src'), { recursive: true })
    const r = await g.run(callOf('write', { path: `src/${preset}.ts` }, agentOf(repo, preset)), () => {
      writeFileSync(target, preset, 'utf8')
      return ok('wrote')
    })
    assert.equal(r.executed, true, preset)
    assert.equal(r.result.isError, false, preset)
    assert.equal(readFileSync(target, 'utf8'), preset)
  }
})

const DENIED_TASKS: ReadonlyArray<{ label: string; tasks: FakeTeamTask[] }> = [
  { label: '无任务', tasks: [] },
  { label: '待领取 pending 无 owner', tasks: [teamTask('e-1', ['src'], 'pending')] },
  { label: '待领取 pending 已有 owner', tasks: [teamTask('e-1', ['src'], 'pending')] },
  { label: '空 write_scopes', tasks: [teamTask('e-1', [])] },
  { label: 'writeScopes 仅空字符串', tasks: [{ ...teamTask('e-1', []), writeScopes: ['', ''] }] },
  { label: 'writeScopes 仅非字符串项', tasks: [{ ...teamTask('e-1', []), writeScopes: [42, null] }] },
  { label: '仅他人 in_progress', tasks: [teamTask('other', ['src'])] },
  { label: '任务已 completed', tasks: [teamTask('e-1', ['src'], 'completed')] },
  { label: '任务已 deleted', tasks: [teamTask('e-1', ['src'], 'deleted')] },
]

test('无合格任务时 executor 的文件写工具被 tools/pre-execute 拒绝且本体未执行：提示建任务并 claim/reassign，写明 advisory 非锁', async () => {
  const tools = ['write', 'edit', 'apply_patch', 'multi_edit', 'applyPatch']
  for (const item of DENIED_TASKS) {
    for (const tool of tools) {
      const repo = makeRepo()
      seedState(repo)
      const g = makeGuard(undefined, true, fakeTeam({ tasks: item.tasks }))
      const before = readFileSync(stateFileForRoot(repo), 'utf8')
      const target = join(repo, 'src', 'must-not-exist.ts')
      const r = await g.run(callOf(tool, { path: target }, agentOf(repo, 'orch-executor', 'e-1')), () => {
        mkdirSync(join(repo, 'src'), { recursive: true })
        writeFileSync(target, 'written', 'utf8')
        return ok('wrote one file')
      })
      const label = `${item.label}/${tool}`
      assert.equal(r.executed, false, label)
      assert.equal(existsSync(target), false, `${label} 写工具本体不得执行`)
      assert.equal(r.code, 'ORCH_TASK_REQUIRED', label)
      assert.equal(r.result.isError, true, label)
      assert.match(r.text, /team_task_create/, label)
      assert.match(r.text, /write_scopes/, label)
      assert.match(r.text, /claim/, label)
      assert.match(r.text, /reassign/, label)
      assert.match(r.text, /advisory/, label)
      assert.match(r.text, /不是锁/, label)
      assert.equal(readFileSync(stateFileForRoot(repo), 'utf8'), before, `${label} 门禁不写插件状态`)
    }
  }
})

test('无合格任务时 Shell/程序执行/未知工具同样 fail-closed 拒绝且不执行；任务释放后可继续团队任务操作解除死锁', async () => {
  const tools = ['bash', 'pwsh', 'shell', 'run_code', 'cua_run_code', 'future_unknown_tool']
  for (const tool of tools) {
    const repo = makeRepo()
    seedState(repo)
    const team = fakeTeam({ tasks: [teamTask('other', ['src'])] })
    const g = makeGuard(undefined, true, team)
    const marker = join(repo, `${tool}.ran`)
    const r = await g.run(callOf(tool, { command: 'touch' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
      writeFileSync(marker, 'executed')
      return ok('ran')
    })
    assert.equal(r.executed, false, tool)
    assert.equal(existsSync(marker), false, tool)
    assert.equal(r.code, 'ORCH_TASK_REQUIRED', tool)
  }
  // 领取前后同一 guard：先被拒，官方任务变为本人 in_progress 后立即放行，不需要重建 hook 或插件状态。
  const repo = makeRepo()
  const team = fakeTeam({ tasks: [teamTask('e-1', ['src'], 'pending', 'task-1')] })
  const g = makeGuard(undefined, true, team)
  const agent = agentOf(repo, 'orch-executor', 'e-1')
  const before = await g.run(callOf('write', { path: 'src/a.ts' }, agent), () => {
    mkdirSync(join(repo, 'src'), { recursive: true }); writeFileSync(join(repo, 'src', 'a.ts'), 'a'); return ok('wrote')
  })
  assert.equal(before.code, 'ORCH_TASK_REQUIRED')
  team.control.tasks = [teamTask('e-1', ['src'], 'in_progress', 'task-1')]
  const after = await g.run(callOf('write', { path: 'src/a.ts' }, agent), () => {
    mkdirSync(join(repo, 'src'), { recursive: true }); writeFileSync(join(repo, 'src', 'a.ts'), 'a'); return ok('wrote')
  })
  assert.equal(after.executed, true)
  assert.equal(after.result.isError, false)
  assert.equal(readFileSync(join(repo, 'src', 'a.ts'), 'utf8'), 'a')
  assert.ok(team.control.calls.projections >= 2, '每次写调用都即时读官方投影，不缓存授权')
})

test('只读工具、team_task_*、orch_mode、worktree、协作与非写控制工具始终放行：没有合格任务也不拦截', async () => {
  const control = [
    'read', 'read_image', 'glob', 'grep', 'web_search', 'web_fetch', 'team_task_create', 'team_task_list', 'team_task_get',
    'team_task_update', 'orch_mode', 'orch_write_report', 'workspace_active_branches', 'enter_worktree', 'exit_worktree',
    'create_worktree', 'list_agents', 'send_message', 'session_send_message', 'skill', 'present', 'ask_user_question',
    'todo_write', 'memory_read', 'memory_write',
  ]
  for (const tool of control) assert.equal(taskGateExempt(tool), true, tool)
  const repo = makeRepo()
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [] }))
  for (const tool of ['read', 'glob', 'grep', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'orch_mode', 'list_agents', 'send_message', 'skill']) {
    const r = await g.run(callOf(tool, { action: 'claim', task_id: 'task-1', expected_revision: 1, write_scopes: ['src'] }, agentOf(repo, 'orch-executor', 'e-1')), () => ok(`${tool} ok`))
    assert.equal(r.executed, true, tool)
    assert.equal(r.result.isError, false, tool)
    assert.equal(r.text, `${tool} ok`, tool)
  }
  assert.equal(existsSync(stateFileForRoot(repo)), false, '放行的非写控制工具不触碰状态')
})

test('Team/投影缺失或抛错一律 fail-closed：缺服务、rootOf 抛错、getProjections 抛错、key 缺失、failure 或 snapshot error 都拒写', async () => {
  const modes = ['missing', 'root-throws', 'projection-throws', 'missing-key', 'failure', 'snapshot-error'] as const
  for (const mode of modes) {
    const repo = makeRepo()
    mkdirSync(join(repo, 'src'), { recursive: true })
    seedState(repo)
    const team = mode === 'missing' ? null : fakeTeam({ tasks: [ownTask('e-1', 'src')] })
    if (team !== null) {
      if (mode === 'root-throws') team.control.throwRoot = true
      if (mode === 'projection-throws') team.control.throwProjection = true
      if (mode === 'missing-key') team.control.missingKey = true
      if (mode === 'failure') team.control.failure = 'task board corrupted'
      if (mode === 'snapshot-error') team.control.snapshotError = new Error('unit transition failed')
    }
    const g = makeGuard(undefined, true, team)
    const rel = `src/${mode}.ts`
    const r = await g.run(callOf('write', { path: rel }, agentOf(repo, 'orch-executor', 'e-1')), () => {
      writeFileSync(join(repo, rel), mode, 'utf8')
      return ok('wrote')
    })
    assert.equal(r.executed, false, mode)
    assert.equal(r.code, 'ORCH_TASK_REQUIRED', mode)
    assert.match(r.text, /官方 Team 任务投影不可用/, mode)
    assert.equal(existsSync(join(repo, rel)), false, `${mode} 不执行工具体`)
    assert.equal(stateOf(repo).violations.length, 0, `${mode} 不记写域违规`)
    // 只读工具不受影响
    const read = await g.run(callOf('read', { path: 'README.md' }, agentOf(repo, 'orch-executor', 'e-1')), () => ok('read ok'))
    assert.equal(read.executed, true, `${mode} read 放行`)
  }
})

test('合格谓词只看官方投影：claim/Lead reassign 产生 in_progress 即放行，完成/释放/改派/删除立即拒绝；不要求声明的路径覆盖写入', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  mkdirSync(join(repo, 'docs'), { recursive: true })
  seedState(repo)
  const team = fakeTeam({ tasks: [teamTask('e-1', ['src'], 'pending', 'task-1')] })
  const g = makeGuard(undefined, true, team)
  const agent = agentOf(repo, 'orch-executor', 'e-1')
  const write = async (rel: string) => g.run(callOf('write', { path: rel }, agent), () => {
    mkdirSync(join(repo, rel, '..'), { recursive: true }); writeFileSync(join(repo, rel), rel); return ok('wrote')
  })
  assert.equal((await write('src/a.ts')).code, 'ORCH_TASK_REQUIRED')
  team.control.tasks = [teamTask('e-1', ['src'], 'in_progress', 'task-1')] // 自行 claim 或 Lead reassign 后的官方视图
  const allowed = await write('src/a.ts')
  assert.equal(allowed.executed, true)
  assert.equal(allowed.result.isError, false)
  assert.equal(readFileSync(join(repo, 'src', 'a.ts'), 'utf8'), 'src/a.ts')
  const outsideDeclared = await write('docs/not-declared.md')
  assert.equal(outsideDeclared.executed, true, '插件不校验路径是否落在 write_scopes 内')
  assert.equal(outsideDeclared.result.isError, false, '只由官方 advisory 提示重叠，不阻断')
  assert.equal(readFileSync(join(repo, 'docs', 'not-declared.md'), 'utf8'), 'docs/not-declared.md')
  for (const [label, task] of [
    ['release 回 pending', teamTask('e-1', ['src'], 'pending', 'task-1')],
    ['complete', teamTask('e-1', ['src'], 'completed', 'task-1')],
    ['delete', teamTask('e-1', ['src'], 'deleted', 'task-1')],
    ['改派他人', teamTask('e-2', ['docs'], 'in_progress', 'task-1')],
  ] as const) {
    team.control.tasks = [task]
    const before = readFileSync(join(repo, 'src', 'a.ts'), 'utf8')
    const r = await g.run(callOf('write', { path: 'src/a.ts' }, agent), () => {
      writeFileSync(join(repo, 'src', 'a.ts'), `mutated-${label}`); return ok('wrote')
    })
    assert.equal(r.executed, false, label)
    assert.equal(r.code, 'ORCH_TASK_REQUIRED', label)
    assert.equal(readFileSync(join(repo, 'src', 'a.ts'), 'utf8'), before, `${label} 后工具未执行`)
  }
  team.control.tasks = [teamTask('e-1', ['docs', 'tests'], 'in_progress', 'task-2')]
  const nextTask = await write('docs/c.md')
  assert.equal(nextTask.executed, true)
  assert.equal(nextTask.result.isError, false)
})

test('同一 owner 多个任务：任一 in_progress 且写域非空即放行；pending/completed/他人任务不参与判定；任务视图不被改写', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  seedState(repo)
  const tasks = [
    teamTask('e-1', ['src'], 'pending', 'task-1'), teamTask('e-1', ['docs'], 'completed', 'task-2'),
    teamTask('e-2', ['scripts'], 'in_progress', 'task-3'), teamTask('e-1', ['tests'], 'in_progress', 'task-4'),
  ]
  const team = fakeTeam({ tasks }), g = makeGuard(undefined, true, team)
  const snapshot = JSON.stringify(team.control.tasks)
  const r = await g.run(callOf('write', { path: 'src/a.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'a.ts'), 'a'); return ok('wrote')
  })
  assert.equal(r.executed, true)
  assert.equal(r.result.isError, false)
  assert.equal(JSON.stringify(team.control.tasks), snapshot, '不修改官方任务视图')
  assert.ok(team.control.calls.projections > 0, '经官方 sessionProjections.getProjections 读取')
  assert.ok(team.control.calls.root > 0, '经宿主 subagents.rootOf 定位 Team 根')
})

test('重启后凭官方投影识别既有 in_progress 任务：新 guard 实例无需插件状态或缓存即可放行', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  seedState(repo, { active: false })
  const team = fakeTeam({ tasks: [ownTask('e-1', 'src')] })
  const agent = agentOf(repo, 'orch-executor', 'e-1')
  const first = makeGuard(undefined, true, team)
  const written = await first.run(callOf('write', { path: 'src/a.ts' }, agent), () => {
    writeFileSync(join(repo, 'src', 'a.ts'), 'a'); return ok('wrote')
  })
  assert.equal(written.result.isError, false)
  const restarted = makeGuard(undefined, true, team)
  const again = await restarted.run(callOf('write', { path: 'src/b.ts' }, agent), () => {
    writeFileSync(join(repo, 'src', 'b.ts'), 'b'); return ok('wrote')
  })
  assert.equal(again.executed, true)
  assert.equal(again.result.isError, false)
  assert.equal(readFileSync(join(repo, 'src', 'b.ts'), 'utf8'), 'b')
})

test('preset 识别优先 agentPresets.presetForSession(session)，缺失/空值回退 header：决定是否走门禁', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  const team = fakeTeam({ tasks: [] }), g = makeGuard(undefined, true, team)
  const disguised = agentOf(repo, 'standard', 'e-1')
  team.setPreset(disguised.session, 'orch-executor')
  const denied = await g.run(callOf('write', { path: 'src/a.ts' }, disguised), () => ok('must not run'))
  assert.equal(denied.executed, false, 'header=standard 但宿主投影为 orch-executor 仍受门禁')
  assert.equal(denied.code, 'ORCH_TASK_REQUIRED')

  const readonly = agentOf(repo, 'orch-executor', 'e-2')
  team.setPreset(readonly.session, 'orch-verifier')
  const allowed = await g.run(callOf('write', { path: 'src/b.ts' }, readonly), () => {
    writeFileSync(join(repo, 'src', 'b.ts'), 'b'); return ok('wrote')
  })
  assert.equal(allowed.executed, true, 'header=orch-executor 但当前 preset 是只读角色，不走写任务门禁')
  assert.equal(allowed.result.isError, false)

  const fallback = agentOf(repo, 'orch-executor', 'e-3')
  team.setPreset(fallback.session, null)
  const deniedByHeader = await g.run(callOf('write', { path: 'src/c.ts' }, fallback), () => ok('must not run'))
  assert.equal(deniedByHeader.code, 'ORCH_TASK_REQUIRED', 'presetForSession 返回 null 时回退 header')

  team.control.throwPreset = true
  const deniedByThrow = await g.run(callOf('write', { path: 'src/c.ts' }, fallback), () => ok('must not run'))
  assert.equal(deniedByThrow.code, 'ORCH_TASK_REQUIRED', 'presetForSession 抛错时回退 header')
})

test('失败不回滚且旧证据失效：受保护分支 main 上合格 executor 写入判 protected-branch，违规历史保留；复验发布新证据', async () => {
  const repo = makeRepo('main')
  mkdirSync(join(repo, 'src'), { recursive: true })
  seedState(repo)
  const team = fakeTeam({ tasks: [ownTask('e-1', 'src'), ownTask('v-1', '')] })
  const g = makeGuard(undefined, true, team)
  const r = await g.run(callOf('write', { path: 'src/a.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'a.ts'), 'written', 'utf8')
    return ok('wrote one file')
  })
  assert.equal(r.executed, true)
  assert.equal(r.result.isError, true)
  assert.equal(r.code, 'ORCH_WRITE_VIOLATION')
  assert.match(r.text, /受保护分支改动/)
  assert.match(r.text, /工具已执行，改动未回滚/)
  assert.match(r.text, /wrote one file/, '保留原结果输出')
  assert.ok(r.text.includes('src/a.ts'), '反馈列出违规路径')
  assert.doesNotMatch(r.text, /outside-scope|有效写域|越界/)
  assert.equal(readFileSync(join(repo, 'src', 'a.ts'), 'utf8'), 'written', '不回滚')
  let state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.ok(Number(state.lastWriteAt) > 0)
  assert.equal(state.violations.length, 1)
  assert.deepEqual(state.violations[0]?.paths, ['src/a.ts'])
  assert.equal(state.violations[0]?.reason, 'protected-branch')
  assert.match(String(state.violations[0]?.agent), /e-1/)
  const logged = JSON.parse(readFileSync(violationsFileForRoot(repo), 'utf8').trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>
  assert.deepEqual(Object.keys(logged).sort(), ['agent', 'paths', 'reason', 'time'], '只存最小违规记录，不存命令')
  assert.equal(evidenceGate(state).ok, false)
  const verified = await g.run(callOf('bash', { command: 'pnpm test' }, agentOf(repo, 'orch-verifier', 'v-1')), () =>
    ok('pass', { kind: 'foreground', exitCode: 0 }))
  assert.equal(verified.result.isError, false)
  state = stateOf(repo)
  assert.equal(state.evidence.at(-1)?.command, 'pnpm test')
  assert.equal(state.evidence.at(-1)?.stale, false)
  assert.equal(evidenceGate(state).ok, true, '违规后成功只读验证恢复结单资格')
  assert.equal(state.violations.length, 1, '违规历史保留')
})

test('验收者 Shell 写入 feature 分支不再被写域路径拦截（只读角色 Shell 残余风险），但旧证据失效、不记违规', async () => {
  const repo = makeRepo()
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [] }))
  mkdirSync(join(repo, 'src'), { recursive: true })
  const r = await g.run(callOf('pwsh', { command: 'node -e "write src/fixed.ts"' }, agentOf(repo, 'orch-verifier', 'v-1')), () => {
    writeFileSync(join(repo, 'src', 'fixed.ts'), 'fixed')
    return ok('ran')
  })
  assert.equal(r.executed, true)
  assert.equal(r.result.isError, false)
  assert.equal(r.text, 'ran')
  assert.equal(readFileSync(join(repo, 'src', 'fixed.ts'), 'utf8'), 'fixed')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
})

test('删除受保护文件、写声明外路径都只是普通变更：feature 分支不回滚、不记 outside-scope，只作废旧证据', async () => {
  const repo = makeRepo()
  const pkg = join(repo, 'pkg')
  mkdirSync(pkg, { recursive: true })
  writeFileSync(join(pkg, 'tracked.ts'), 'v1')
  git(repo, ['add', 'pkg/tracked.ts'])
  gitCommit(repo, 'add pkg')
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'pkg')] }))
  const allowed = await g.run(callOf('write', { path: 'docs/elsewhere.md' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    mkdirSync(join(repo, 'docs'), { recursive: true }); writeFileSync(join(repo, 'docs', 'elsewhere.md'), 'outside declared prefixes')
    return ok('wrote')
  })
  assert.equal(allowed.executed, true)
  assert.equal(allowed.result.isError, false)
  assert.equal(readFileSync(join(repo, 'docs', 'elsewhere.md'), 'utf8'), 'outside declared prefixes')
  const removed = await g.run(callOf('bash', { command: 'rm README.md' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    rmSync(join(repo, 'README.md'))
    return ok('removed')
  })
  assert.equal(removed.executed, true)
  assert.equal(removed.result.isError, false)
  assert.equal(existsSync(join(repo, 'README.md')), false)
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
  assert.equal(existsSync(violationsFileForRoot(repo)), false)
})

test('ignored 产物豁免：未跟踪 dist 与已跟踪但匹配 .gitignore 的文件改动都不失败、不使旧证据失效', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'dist'), { recursive: true })
  writeFileSync(join(repo, 'dist', 'tracked.txt'), 'tracked-v1')
  git(repo, ['add', '-f', 'dist/tracked.txt'])
  gitCommit(repo, 'track ignored file')
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'dist')] }))
  const r = await g.run(callOf('pwsh', { command: 'build' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'dist', 'out.js'), 'bundle')
    writeFileSync(join(repo, 'dist', 'tracked.txt'), 'tracked-v2')
    return ok('built')
  })
  assert.equal(r.result.isError, false)
  assert.equal(readFileSync(join(repo, 'dist', 'out.js'), 'utf8'), 'bundle')
  assert.equal(readFileSync(join(repo, 'dist', 'tracked.txt'), 'utf8'), 'tracked-v2')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, false)
  assert.equal(state.lastWriteAt, undefined)
  assert.deepEqual(state.violations, [])
})

test('.dsh-orch 产物始终豁免：仓库未 ignore 时报告写入不失败，非白名单调用不被共享 state.json 更新误伤', async () => {
  await withIsolatedGitEnv(async () => {
    const repo = makeRepo()
    writeFileSync(join(repo, '.gitignore'), 'dist/\nlib/\n', 'utf8')
    git(repo, ['add', '.gitignore'])
    gitCommit(repo, 'stop ignoring .dsh-orch')
    seedState(repo)
    assert.match(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']), /\.dsh-orch\//, '前提：该目录确实未被 ignore')
    const g = makeGuard(); const report = join(repo, '.dsh-orch', 'reports', 'explorer.md')
    const written = await g.run(callOf('write', { path: report }, agentOf(repo, 'orch-explorer', 'x-1')), () => {
      mkdirSync(join(repo, '.dsh-orch', 'reports'), { recursive: true }); writeFileSync(report, 'report')
      return ok('wrote report')
    })
    assert.equal(written.result.isError, false)
    assert.equal(readFileSync(report, 'utf8'), 'report')
    const read = await g.run(callOf('custom_tool', { path: 'README.md' }, agentOf(repo, 'orch-explorer', 'x-1')), () => {
      seedState(repo, { evidence: [{ command: 'pnpm test', at: 99, exitCode: 0, stale: false }] })
      return ok('read')
    })
    assert.equal(read.result.isError, false)
    const state = stateOf(repo)
    assert.equal(state.evidence[0]?.stale, false, '共享 state.json 变化不算受管写入')
    assert.deepEqual(state.violations, [])
  })
})

test('内容指纹：已脏文件同内容重写不算变化、旧证据保持新鲜；内容再改动作废旧证据', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v1')
  git(repo, ['add', 'src/dirty.ts'])
  gitCommit(repo, 'add dirty')
  writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v2')
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const same = await g.run(callOf('write', { path: 'src/dirty.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v2')
    return ok('rewrote same bytes')
  })
  assert.equal(same.result.isError, false, '同内容重写不改变指纹')
  let state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, false)
  assert.deepEqual(state.violations, [])
  const modified = await g.run(callOf('write', { path: 'src/dirty.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'dirty.ts'), 'dirty-v3')
    return ok('rewrote again')
  })
  assert.equal(modified.result.isError, false)
  assert.equal(modified.code, undefined, 'feature 分支写不再按路径判违规')
  state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
})

test('成功前台验证记录新证据：executor 与 verifier 都按真实 exitCode 0 判定', async () => {
  const cases = [
    ['orch-executor', 'bash', 'pnpm test'],
    ['orch-verifier', 'pwsh', 'node --test test/x.test.ts'],
  ] as const
  for (const [preset, tool, command] of cases) {
    const repo = makeRepo()
    seedState(repo)
    const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('a-1', 'src')] }))
    const r = await g.run(callOf(tool, { command }, agentOf(repo, preset, 'a-1')), () =>
      ok('passed', { kind: 'foreground', exitCode: 0, timedOut: false }))
    assert.equal(r.result.isError, false, preset)
    const state = stateOf(repo)
    assert.equal(state.evidence.length, 2, preset)
    const added = state.evidence.at(-1)
    assert.equal(added?.command, command)
    assert.equal(added?.exitCode, 0)
    assert.equal(added?.stale, false)
    assert.deepEqual(state.violations, [])
  }
})

test('非零退出、超时、后台参数或工具失败都不记录证据、不吞原错误，旧证据保持有效', async () => {
  const cases: ReadonlyArray<{ label: string; args: Record<string, unknown>; result: () => ToolExecutionResult }> = [
    { label: 'exitCode 1', args: { command: 'pnpm test' }, result: () => ok('tests failed', { kind: 'foreground', exitCode: 1 }) },
    { label: 'timedOut', args: { command: 'pnpm test' }, result: () => ok('timeout', { kind: 'foreground', exitCode: 0, timedOut: true }) },
    { label: 'run_in_background', args: { command: 'pnpm test', run_in_background: true }, result: () => ok('bg', { kind: 'foreground', exitCode: 0 }) },
    { label: 'tool error', args: { command: 'pnpm test' }, result: () => failed('spawn failed') },
  ]
  for (const item of cases) {
    const repo = makeRepo()
    seedState(repo)
    const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
    const r = await g.run(callOf('bash', item.args, agentOf(repo, 'orch-executor', 'e-1')), item.result)
    assert.equal(r.code, undefined, `${item.label} 不应被后检拦截`)
    assert.equal(r.result.isError, item.label === 'tool error', item.label)
    if (item.label === 'tool error') assert.match(r.text, /spawn failed/, '原错误原样透传')
    const state = stateOf(repo)
    assert.equal(state.evidence.length, 1, `${item.label} 不追加证据`)
    assert.equal(state.evidence[0]?.stale, false, `${item.label} 无变化不失效`)
    assert.deepEqual(state.violations, [])
  }
})

test('验证命令产生真实改动时不发布证据，旧证据失效且不记违规', async () => {
  const repo = makeRepo()
  mkdirSync(join(repo, 'src'), { recursive: true })
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'pnpm test' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'generated.ts'), 'gen')
    return ok('passed', { kind: 'foreground', exitCode: 0 })
  })
  assert.equal(r.result.isError, false)
  const state = stateOf(repo)
  assert.equal(state.evidence.length, 1)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
})

test('保护分支 main：合格任务下的路径改动也被 protected-branch 判失败', async () => {
  const repo = makeRepo('main')
  mkdirSync(join(repo, 'src'), { recursive: true })
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('write', { path: 'src/a.ts' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'a.ts'), 'x')
    return ok('wrote')
  })
  assert.equal(r.result.isError, true)
  assert.equal(r.code, 'ORCH_WRITE_VIOLATION')
  assert.match(r.text, /protected-branch/)
  assert.equal(existsSync(join(repo, 'src', 'a.ts')), true)
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations[0]?.paths, ['src/a.ts'])
  assert.equal(state.violations[0]?.reason, 'protected-branch')
})

test('保护分支 main：commit --allow-empty 后工作树干净仍判 protected-branch', async () => {
  const repo = makeRepo('main')
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'git commit --allow-empty -m x' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    gitCommit(repo, 'x', ['--allow-empty'])
    return ok('committed')
  })
  assert.equal(r.result.isError, true)
  assert.equal(r.code, 'ORCH_WRITE_VIOLATION')
  assert.match(r.text, /HEAD/)
  assert.match(r.text, /protected-branch/)
  assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).trim(), '', '工作树最终干净')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations[0]?.paths, ['HEAD', 'refs/heads/main'], 'HEAD 与本地 main tip 都变了')
  assert.equal(state.violations[0]?.reason, 'protected-branch')
})

test('主分支保护不要求编排开启；protectDefaultBranch=false 时放行 main 写入且不记违规', async () => {
  const inactiveRepo = makeRepo('main')
  mkdirSync(join(inactiveRepo, 'src'), { recursive: true })
  seedState(inactiveRepo, { active: false })
  const team = fakeTeam({ tasks: [ownTask('e-inactive', 'src'), ownTask('e-off', 'src')] })
  const inactive = await makeGuard(undefined, true, team).run(callOf('write', { path: 'src/a.ts' }, agentOf(inactiveRepo, 'orch-executor', 'e-inactive')), () => {
    writeFileSync(join(inactiveRepo, 'src', 'a.ts'), 'x')
    return ok('wrote')
  })
  assert.equal(inactive.executed, true, '未开启编排时，合格任务仍可写')
  assert.equal(inactive.result.isError, true)
  assert.equal(inactive.code, 'ORCH_WRITE_VIOLATION')
  assert.match(inactive.text, /protected-branch/)

  const offRepo = makeRepo('main')
  mkdirSync(join(offRepo, 'src'), { recursive: true })
  seedState(offRepo)
  const allowed = await makeGuard(undefined, false, team).run(callOf('write', { path: 'src/a.ts' }, agentOf(offRepo, 'orch-executor', 'e-off')), () => {
    writeFileSync(join(offRepo, 'src', 'a.ts'), 'x')
    return ok('wrote')
  })
  assert.equal(allowed.result.isError, false)
  assert.deepEqual(stateOf(offRepo).violations, [])
})

test('feature 分支：合格任务提交成功但旧证据失效', async () => {
  const repo = makeRepo('feat/x')
  mkdirSync(join(repo, 'src'), { recursive: true })
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const r = await g.run(callOf('bash', { command: 'git commit -m wip' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(join(repo, 'src', 'a.ts'), 'x')
    git(repo, ['add', 'src/a.ts'])
    gitCommit(repo, 'wip')
    return ok('committed')
  })
  assert.equal(r.result.isError, false)
  assert.equal(git(repo, ['status', '--porcelain=v1', '--untracked-files=all']).trim(), '')
  const state = stateOf(repo)
  assert.equal(state.evidence[0]?.stale, true)
  assert.deepEqual(state.violations, [])
})

test('合格任务后所有工具放行：write/edit/apply_patch/multiedit/bash/pwsh/run_code/cua_run_code/未知工具本体都执行', async () => {
  const tools = ['write', 'edit', 'apply_patch', 'multiedit', 'bash', 'pwsh', 'run_code', 'cua_run_code', 'future_unknown_tool']
  for (const tool of tools) {
    const repo = makeRepo()
    seedState(repo)
    const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'docs')] }))
    const target = join(repo, `${tool}.ran`)
    const r = await g.run(callOf(tool, { path: target }, agentOf(repo, 'orch-executor', 'e-1')), () => {
      writeFileSync(target, tool)
      return ok(`${tool} ran`)
    })
    assert.equal(r.executed, true, tool)
    assert.equal(r.result.isError, false, tool)
    assert.equal(r.text, `${tool} ran`, tool)
    assert.equal(readFileSync(target, 'utf8'), tool, tool)
    assert.equal(stateOf(repo).evidence[0]?.stale, true, `${tool} 有净变化作废旧证据`)
    assert.deepEqual(stateOf(repo).violations, [], tool)
  }
})

test('linked worktree：状态与证据落在各自检出根，主仓状态不被读写', async () => {
  const main = makeRepo('main')
  const worktree = join(main, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true })
  git(main, ['worktree', 'add', '-q', '-b', 'feat/wt', worktree])
  mkdirSync(join(worktree, 'src'), { recursive: true })
  seedState(main)
  seedState(worktree)
  const mainBefore = readFileSync(stateFileForRoot(main), 'utf8')
  const workingDirs = new Map<object, string>()
  const g = makeGuard(workingDirs, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const agent = agentOf(main, 'orch-executor', 'e-1')
  workingDirs.set(agent.session, worktree)
  const allowed = await g.run(callOf('write', { path: 'src/a.ts' }, agent), () => {
    writeFileSync(join(worktree, 'src', 'a.ts'), 'wt')
    return ok('wrote in worktree')
  })
  assert.equal(allowed.result.isError, false)
  assert.equal(readFileSync(join(worktree, 'src', 'a.ts'), 'utf8'), 'wt')
  assert.equal(stateOf(worktree).evidence[0]?.stale, true)
  assert.equal(readFileSync(stateFileForRoot(main), 'utf8'), mainBefore, 'worktree 写入不触碰主仓状态')
  const second = await g.run(callOf('write', { path: 'docs/anywhere.md' }, agent), () => {
    mkdirSync(join(worktree, 'docs'), { recursive: true })
    writeFileSync(join(worktree, 'docs', 'anywhere.md'), 'any')
    return ok('wrote elsewhere')
  })
  assert.equal(second.result.isError, false)
  assert.equal(readFileSync(join(worktree, 'docs', 'anywhere.md'), 'utf8'), 'any')
  const state = stateOf(worktree)
  assert.equal(state.violations.length, 0)
  assert.equal(readFileSync(stateFileForRoot(main), 'utf8'), mainBefore)
})

test('两个 linked worktree 并行：evidence/state 各自独立互不覆盖', async () => {
  const main = makeRepo('main')
  const wtA = join(main, '.agents', 'worktrees', 'wt-a')
  const wtB = join(main, '.agents', 'worktrees', 'wt-b')
  mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true })
  git(main, ['worktree', 'add', '-q', '-b', 'feat/a', wtA])
  git(main, ['worktree', 'add', '-q', '-b', 'feat/b', wtB])
  mkdirSync(join(wtA, 'src'), { recursive: true })
  mkdirSync(join(wtB, 'src'), { recursive: true })
  seedState(main)
  seedState(wtA)
  seedState(wtB)
  const mainBefore = readFileSync(stateFileForRoot(main), 'utf8')
  const workingDirs = new Map<object, string>()
  const g = makeGuard(workingDirs, true, fakeTeam({ tasks: [ownTask('e-a', 'src/a'), ownTask('e-b', 'src/b')] }))
  const agentA = agentOf(main, 'orch-executor', 'e-a')
  const agentB = agentOf(main, 'orch-executor', 'e-b')
  workingDirs.set(agentA.session, wtA)
  workingDirs.set(agentB.session, wtB)
  const [writeA, writeB] = await Promise.all([
    g.run(callOf('write', { path: 'src/a/file.ts' }, agentA), async () => {
      mkdirSync(join(wtA, 'src', 'a'), { recursive: true })
      writeFileSync(join(wtA, 'src', 'a', 'file.ts'), 'a')
      return ok('wrote a')
    }),
    g.run(callOf('write', { path: 'src/b/file.ts' }, agentB), async () => {
      mkdirSync(join(wtB, 'src', 'b'), { recursive: true })
      writeFileSync(join(wtB, 'src', 'b', 'file.ts'), 'b')
      return ok('wrote b')
    }),
  ])
  assert.equal(writeA.result.isError, false)
  assert.equal(writeB.result.isError, false)
  assert.equal(stateOf(wtA).evidence[0]?.stale, true)
  assert.equal(stateOf(wtB).evidence[0]?.stale, true)
  assert.deepEqual(stateOf(wtA).violations, [])
  assert.deepEqual(stateOf(wtB).violations, [])
  const stateABeforeB = readFileSync(stateFileForRoot(wtA), 'utf8')
  const verifyB = await g.run(callOf('bash', { command: 'pnpm test' }, agentB), () =>
    ok('pass', { kind: 'foreground', exitCode: 0 }))
  assert.equal(verifyB.result.isError, false)
  assert.equal(stateOf(wtB).evidence.at(-1)?.stale, false)
  assert.equal(stateOf(wtA).evidence.every(item => item.stale), true)
  assert.equal(readFileSync(stateFileForRoot(wtA), 'utf8'), stateABeforeB, 'B 的验证不改变 A 的 evidence/state')
  assert.equal(readFileSync(stateFileForRoot(main), 'utf8'), mainBefore, '两个 worktree 都不写主仓状态')
})

test('后检不可用 fail-closed：before 快照失败时不执行工具体并作废旧证据', async () => {
  const dir = join(tempDir('orch-not-git-'), 'plain')
  mkdirSync(dir, { recursive: true })
  writeStateAt(stateFileForRoot(dir), { ...defaultState(1), active: true, phase: 'execute', evidence: OLD_EVIDENCE })
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const target = join(dir, 'should-not-exist.txt')
  const r = await g.run(callOf('write', { path: 'should-not-exist.txt' }, agentOf(dir, 'orch-executor', 'e-1')), () => {
    writeFileSync(target, 'x')
    return ok('wrote')
  })
  assert.equal(r.executed, false)
  assert.equal(r.result.isError, true)
  assert.equal(r.code, 'ORCH_POSTCHECK_UNAVAILABLE')
  assert.match(r.text, /before 快照失败/)
  assert.equal(existsSync(target), false)
  assert.equal(stateOf(dir).evidence[0]?.stale, true)
})

test('后检不可用 fail-closed：after 快照失败把已执行调用改成 ORCH_POSTCHECK_UNAVAILABLE，改动不回滚', async () => {
  const repo = makeRepo()
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  const target = join(repo, 'untracked.txt')
  const r = await g.run(callOf('write', { path: 'untracked.txt' }, agentOf(repo, 'orch-executor', 'e-1')), () => {
    writeFileSync(target, 'x')
    renameSync(join(repo, '.git'), join(repo, '.git-offline'))
    return ok('wrote before git vanished')
  })
  assert.equal(r.executed, true)
  assert.equal(r.result.isError, true)
  assert.equal(r.code, 'ORCH_POSTCHECK_UNAVAILABLE')
  assert.match(r.text, /after 快照失败/)
  assert.match(r.text, /wrote before git vanished/)
  assert.equal(readFileSync(target, 'utf8'), 'x')
  assert.equal(stateOf(repo).evidence[0]?.stale, true)
})

test('同一检出根串行执行受管调用，不同检出根并行', async () => {
  const repoA = makeRepo()
  const repoB = makeRepo()
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('a-1', 'src'), ownTask('b-1', 'src')] }))
  let releaseFirst: () => void = () => {}
  let markEntered: () => void = () => {}
  const firstGate = new Promise<void>(resolveGate => { releaseFirst = resolveGate })
  const firstEntered = new Promise<void>(resolveGate => { markEntered = resolveGate })
  const order: string[] = []
  const first = g.run(callOf('write', { path: 'a' }, agentOf(repoA, 'orch-executor', 'a-1')), async () => {
    order.push('A1-enter')
    markEntered()
    await firstGate
    order.push('A1-leave')
    return ok('A1')
  })
  await firstEntered
  const sameRoot = g.run(callOf('write', { path: 'a' }, agentOf(repoA, 'orch-explorer', 'a-2')), () => {
    order.push('A2')
    return ok('A2')
  })
  const otherRoot = g.run(callOf('unknown_tool', { path: 'b' }, agentOf(repoB, 'orch-executor', 'b-1')), () => {
    order.push('B1')
    return ok('B1')
  })
  await otherRoot
  assert.deepEqual(order, ['A1-enter', 'B1'], '不同根并行，同根第二次调用在等锁')
  releaseFirst()
  await Promise.all([first, sameRoot])
  assert.deepEqual(order, ['A1-enter', 'B1', 'A1-leave', 'A2'])
})

test('只读白名单豁免：read/glob/grep 在受管角色下直接执行，不取快照也不新建状态（空写域、非 git 目录也成功）', async () => {
  const plain = join(tempDir('orch-readonly-plain-'), 'plain')
  mkdirSync(plain, { recursive: true })
  for (const preset of ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier']) {
    const g = makeGuard()
    for (const tool of ['read', 'glob', 'grep']) {
      const r = await g.run(callOf(tool, { path: 'anything' }, agentOf(plain, preset, 'm-1')), () => ok(`${tool} ok`))
      assert.equal(r.executed, true, `${preset} ${tool}`)
      assert.equal(r.result.isError, false, `${preset} ${tool}`)
      assert.equal(r.text, `${tool} ok`)
      assert.equal(existsSync(stateFileForRoot(plain)), false, `${preset} ${tool} 不写状态`)
    }
    assert.deepEqual(g.warnings, [])
  }
})

test('只读白名单不取锁：慢写调用占锁时 read/glob/grep 仍立即完成', async () => {
  const repo = makeRepo()
  seedState(repo)
  const g = makeGuard(undefined, true, fakeTeam({ tasks: [ownTask('e-1', 'src')] }))
  let releaseWrite: () => void = () => {}
  let enteredWrite: () => void = () => {}
  const gate = new Promise<void>(resolveGate => { releaseWrite = resolveGate })
  const entered = new Promise<void>(resolveGate => { enteredWrite = resolveGate })
  const slowWrite = g.run(callOf('write', { path: 'src/a.ts' }, agentOf(repo, 'orch-executor', 'e-1')), async () => {
    enteredWrite()
    await gate
    return ok('slow write')
  })
  await entered
  const order: string[] = []
  const fastRead = g.run(callOf('read', { path: 'README.md' }, agentOf(repo, 'orch-explorer', 'x-1')), () => {
    order.push('read-ran')
    return ok('read done')
  })
  const fastGlob = g.run(callOf('glob', { pattern: '**/*' }, agentOf(repo, 'orch-planner', 'p-1')), () => {
    order.push('glob-ran')
    return ok('glob done')
  })
  const fastGrep = g.run(callOf('grep', { pattern: 'repo' }, agentOf(repo, 'orch-verifier', 'v-1')), () => {
    order.push('grep-ran')
    return ok('grep done')
  })
  order.push('calls-issued')
  const fast = await Promise.all([fastRead, fastGlob, fastGrep])
  assert.deepEqual(fast.map(item => item.result.isError), [false, false, false])
  assert.deepEqual(order.filter(item => item !== 'calls-issued'), ['read-ran', 'glob-ran', 'grep-ran'])
  releaseWrite()
  const slow = await slowWrite
  assert.equal(slow.result.isError, false)
})

const recordingGit = () => {
  const calls: string[][] = []
  const run = (root: string, args: readonly string[], input?: string) => {
    calls.push([...args])
    const result = spawnSync('git', ['-C', root, ...args], { encoding: 'utf8', input, windowsHide: true })
    return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
  }
  return { calls, run }
}

test('快照行为：干净仓给出当前分支与 HEAD，缺 main/master 时为 null；main 仓给出 mainTip', () => {
  const repo = makeRepo('feat/x')
  const snap = takeSnapshot(repo)
  assert.equal(snap.headRef, 'refs/heads/feat/x')
  assert.equal(snap.headOid, git(repo, ['rev-parse', 'HEAD']).trim())
  assert.equal(snap.mainTip, null)
  assert.equal(snap.masterTip, null)

  const mainRepo = makeRepo('main')
  const mainSnap = takeSnapshot(mainRepo)
  assert.equal(mainSnap.headRef, 'refs/heads/main')
  assert.equal(mainSnap.mainTip, git(mainRepo, ['rev-parse', 'refs/heads/main']).trim())
  assert.equal(mainSnap.masterTip, null)
})

test('快照行为：.dsh-orch 基础设施脏条目不计入受管路径，普通未跟踪文件进入快照', async () => {
  await withIsolatedGitEnv(() => {
    const infraRepo = makeRepo()
    writeFileSync(join(infraRepo, '.gitignore'), 'dist/\nlib/\n', 'utf8')
    git(infraRepo, ['add', '.gitignore'])
    gitCommit(infraRepo, 'stop ignoring .dsh-orch')
    mkdirSync(join(infraRepo, '.dsh-orch', 'reports'), { recursive: true })
    writeFileSync(join(infraRepo, '.dsh-orch', 'reports', 'r.md'), 'report')
    assert.match(git(infraRepo, ['status', '--porcelain=v1', '--untracked-files=all']), /\.dsh-orch\/reports\/r\.md/, '前提：status 确实列出了基础设施条目')
    const infraSnap = takeSnapshot(infraRepo)
    assert.equal(infraSnap.paths.size, 0)

    const dirtyRepo = makeRepo()
    mkdirSync(join(dirtyRepo, 'src'), { recursive: true })
    writeFileSync(join(dirtyRepo, 'src', 'new.ts'), 'new')
    const dirtySnap = takeSnapshot(dirtyRepo)
    assert.deepEqual([...dirtySnap.paths.keys()], ['src/new.ts'])
  })
})

test('快照调用量级：Git 调用次数有界，不随受管脏路径数线性或平方增长', () => {
  const snapshotOf = (fileCount: number) => {
    const repo = makeRepo()
    mkdirSync(join(repo, 'src'), { recursive: true })
    for (let index = 0; index < fileCount; index++) writeFileSync(join(repo, 'src', `f${index}.ts`), `${index}`)
    const recorder = recordingGit()
    const snap = takeSnapshot(repo, recorder.run)
    return { calls: recorder.calls.length, paths: snap.paths.size }
  }
  const single = snapshotOf(1)
  const many = snapshotOf(120)
  assert.equal(single.paths, 1)
  assert.equal(many.paths, 120)
  assert.ok(single.calls <= 12, `单路径快照 Git 调用 ${single.calls} 次，超过常数预算 12 次`)
  assert.ok(many.calls <= single.calls * 2 + 2, `120 条受管脏路径 Git 调用 ${many.calls} 次（单路径 ${single.calls} 次），不应随路径数线性或平方增长`)
})

test('快照优化保持 ref 语义：初始仓无 HEAD 全为 null；detached HEAD 有 oid 但 headRef 为 null；缺 main/master 为 null', () => {
  const unborn = join(tempDir('orch-unborn-'), 'empty')
  mkdirSync(unborn, { recursive: true })
  git(unborn, ['init', '-q', '-b', 'main'])
  const unbornSnap = takeSnapshot(unborn)
  assert.equal(unbornSnap.headRef, 'refs/heads/main')
  assert.equal(unbornSnap.headOid, null)
  assert.equal(unbornSnap.mainTip, null)
  assert.equal(unbornSnap.masterTip, null)
  assert.equal(unbornSnap.paths.size, 0)

  const detachedRepo = makeRepo('main')
  const mainOid = git(detachedRepo, ['rev-parse', 'HEAD']).trim()
  git(detachedRepo, ['checkout', '-q', '--detach'])
  const detached = takeSnapshot(detachedRepo)
  assert.equal(detached.headRef, null)
  assert.equal(detached.headOid, mainOid)
  assert.equal(detached.mainTip, mainOid)
  assert.equal(detached.masterTip, null)

  const trunkRepo = makeRepo('trunk')
  const trunk = takeSnapshot(trunkRepo)
  assert.equal(trunk.headRef, 'refs/heads/trunk')
  assert.equal(trunk.mainTip, null)
  assert.equal(trunk.masterTip, null)
})
