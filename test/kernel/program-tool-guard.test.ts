import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PostToolDecision, ToolDispatchExecution, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createWriteGuard } from '../../src/guard/guards.ts'
import { asContext, tempDir } from '../helpers.ts'

const ok = (text = 'ok'): ToolExecutionResult => ({ isError: false, value: {}, content: [{ type: 'text', text }] })
const agentOf = (cwd: string, preset: string, id = `${preset}-1`) => ({
  id, session: { id, header: { agentPreset: preset, cwd } },
})
const callOf = (name: string, agent: unknown): ToolDispatchExecution =>
  ({ name, arguments: {}, agent, signal: new AbortController().signal } as unknown as ToolDispatchExecution)
type ExecuteHook = (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>
type PostHook = (exec: ToolExecution, result: ToolExecutionResult, next: () => Promise<PostToolDecision>) => Promise<PostToolDecision>

const makeGuard = (presets?: Map<string, unknown>) => {
  const handlers = new Map<string, (...args: unknown[]) => unknown>()
  const ctx = {
    on(event: string, handler: (...args: unknown[]) => unknown) { handlers.set(event, handler); return () => {} },
    get: (name: string) => name === 'agentPresets' && presets !== undefined
      ? { presetForSession: (session: { id?: string } | undefined) => presets.get(session?.id ?? '') }
      : undefined,
    logger: { warn: () => {} },
  }
  createWriteGuard(asContext(ctx))
  const execute = handlers.get('tools/execute') as ExecuteHook
  const post = handlers.get('tools/post-execute') as PostHook
  const run = async (exec: ToolDispatchExecution, body: () => Promise<ToolExecutionResult> | ToolExecutionResult) => {
    let executed = false
    const raw = await execute(exec, async () => { executed = true; return await body() })
    const decision = await post(exec, raw, async () => ({ kind: 'accept' }))
    return { executed, raw, decision }
  }
  return { run }
}

const makeRepo = (): string => {
  const repo = join(tempDir('orch-program-guard-'), 'repo')
  mkdirSync(repo, { recursive: true })
  const git = (args: string[]) => {
    const result = spawnSync('git', ['-C', repo, ...args], { encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 0, `${args.join(' ')}: ${result.stderr}`)
  }
  git(['init', '-q', '-b', 'main'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'test'])
  writeFileSync(join(repo, 'README.md'), '# repo\n', 'utf8')
  git(['add', 'README.md'])
  git(['commit', '-q', '-m', 'init'])
  return repo
}

const RESTRICTED = ['orch-assistant', 'orch-coordinator', 'orch-explorer', 'orch-planner', 'orch-verifier', 'orch-sentinel']
const PROGRAM_TOOLS = ['run_code', 'cua_run_code']

test('六个受限预设直接调用 run_code 或 cua_run_code：拒绝且不执行 next、不产生副作用', async () => {
  const repo = makeRepo()
  for (const preset of RESTRICTED) {
    for (const tool of PROGRAM_TOOLS) {
      const g = makeGuard()
      const marker = join(repo, `${preset}-${tool}.must-not-exist`)
      const { executed, raw, decision } = await g.run(callOf(tool, agentOf(repo, preset)), () => {
        writeFileSync(marker, 'executed', 'utf8')
        return ok('program executed')
      })
      const label = `${preset} ${tool}`
      assert.equal(executed, false, label)
      assert.equal(existsSync(marker), false, label)
      assert.equal(raw.isError, true, label)
      assert.equal(raw.error.info?.code, 'ORCH_PROGRAM_TOOL_DENIED', label)
      assert.equal(raw.error.info?.name, 'OrchestratorProgramToolDenied', label)
      const text = raw.content.map(block => block.type === 'text' ? block.text : '').join('\n')
      assert.match(text, /受限预设 .* 不得直接调用程序执行工具/, label)
      assert.ok(text.includes(preset) && text.includes(tool), label)
      assert.equal(decision.kind, 'accept', `${label} 拒绝结果不进入执行后写域检查`)
    }
  }
})

test('executor 的 run_code 与 cua_run_code 不被程序工具守卫拒绝', async () => {
  for (const tool of PROGRAM_TOOLS) {
    const repo = makeRepo()
    const g = makeGuard()
    const { executed, raw, decision } = await g.run(callOf(tool, agentOf(repo, 'orch-executor')), () => ok(`${tool}-ran`))
    assert.equal(executed, true, tool)
    assert.equal(raw.isError, false, tool)
    assert.match(JSON.stringify(raw.content), new RegExp(`${tool}-ran`))
    assert.equal(decision.kind, 'accept', tool)
  }
})

test('非编排预设不受程序工具守卫影响：standard 与未知预设原样透传', async () => {
  for (const preset of ['standard', 'readonly', 'custom-preset']) {
    for (const tool of ['cua_run_code', 'run_code']) {
      const repo = makeRepo()
      const g = makeGuard()
      const { executed, raw, decision } = await g.run(callOf(tool, agentOf(repo, preset)), () => ok('passthrough'))
      assert.equal(executed, true, `${preset} ${tool}`)
      assert.equal(raw.isError, false, `${preset} ${tool}`)
      assert.match(JSON.stringify(raw.content), /passthrough/)
      assert.equal(decision.kind, 'accept', `${preset} ${tool}`)
    }
  }
})

test('程序工具守卫按当前有效 preset：旧 standard 头切到受限角色被拒且不执行 next', async () => {
  const cases = [
    ['orch-coordinator', 'run_code'],
    ['orch-verifier', 'cua_run_code'],
  ] as const
  for (const [effective, tool] of cases) {
    const repo = makeRepo()
    const g = makeGuard(new Map([['standard-1', effective]]))
    const { executed, raw } = await g.run(callOf(tool, agentOf(repo, 'standard')), () => ok('程序已执行'))
    const label = `${effective} ${tool}`
    assert.equal(executed, false, label)
    assert.equal(raw.error?.info?.code, 'ORCH_PROGRAM_TOOL_DENIED', label)
  }
})

test('程序工具守卫：旧协调者头切到有效 executor 后放行', async () => {
  const repo = makeRepo()
  const g = makeGuard(new Map([['orch-coordinator-1', 'orch-executor']]))
  const { executed, raw } = await g.run(callOf('cua_run_code', agentOf(repo, 'orch-coordinator')), () => ok('ran'))
  assert.equal(executed, true)
  assert.equal(raw.isError, false)
})
