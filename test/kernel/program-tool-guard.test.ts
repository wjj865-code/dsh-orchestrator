import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { PostToolDecision, ToolDispatchExecution, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { createWriteGuard } from '../../src/guard/guards.ts'
import { asContext, tempDir } from '../helpers.ts'
const ok = (text = 'ok'): ToolExecutionResult => ({ isError: false, value: {}, content: [{ type: 'text', text }] })
const agentOf = (cwd: string, preset: string, id = `${preset}-1`) => ({ id, session: { id, header: { agentPreset: preset, cwd } } })
const textOf = (result: ToolExecutionResult): string => result.content.map(block => block.type === 'text' ? block.text : '').join('\n')
const makeGuard = (presets?: Map<string, unknown>) => {
  const handlers = new Map<string, (...args: never[]) => unknown>()
  createWriteGuard(asContext({
    on(event: string, handler: (...args: never[]) => unknown) { handlers.set(event, handler); return () => {} },
    get: (name: string) => name === 'agentPresets' && presets !== undefined
      ? { presetForSession: (session: { id?: string } | undefined) => presets.get(session?.id ?? '') } : undefined,
    logger: { warn: () => {} },
  }))
  const execute = handlers.get('tools/execute') as unknown as (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>
  const post = handlers.get('tools/post-execute') as unknown as (exec: ToolExecution, result: ToolExecutionResult, next: () => Promise<PostToolDecision>) => Promise<PostToolDecision>
  return async (name: string, agent: unknown, body: () => ToolExecutionResult) => {
    let executed = false
    const exec = { name, arguments: {}, agent, signal: new AbortController().signal } as unknown as ToolDispatchExecution
    const raw = await execute(exec, async () => { executed = true; return body() })
    const decision = await post(exec, raw, async () => ({ kind: 'accept' }))
    return { executed, raw, decision }
  }
}
const makeRepo = (): string => {
  const repo = tempDir('orch-program-guard-')
  assert.equal(spawnSync('git', ['-C', repo, 'init', '-q', '-b', 'main'], { windowsHide: true }).status, 0)
  return repo
}
const RESTRICTED = ['orch-assistant', 'orch-coordinator', 'orch-explorer', 'orch-planner', 'orch-verifier', 'orch-sentinel']
const PROGRAM_TOOLS = ['run_code', 'cua_run_code']
test('程序工具守卫按有效预设：受限预设拒绝且不执行 next，executor 与非编排预设放行', async () => {
  const repo = makeRepo()
  const rows = [
    ...RESTRICTED.flatMap(preset => PROGRAM_TOOLS.map(tool => ({ preset, tool, header: preset, deny: true }))),
    { preset: 'orch-coordinator', tool: 'run_code', header: 'standard', deny: true },
    { preset: 'orch-verifier', tool: 'cua_run_code', header: 'standard', deny: true },
    ...PROGRAM_TOOLS.map(tool => ({ preset: 'orch-executor', tool, header: 'orch-executor', deny: false })),
    ...['standard', 'readonly', 'custom-preset'].flatMap(preset => ['cua_run_code', 'run_code'].map(tool => ({ preset, tool, header: preset, deny: false }))),
    { preset: 'orch-executor', tool: 'cua_run_code', header: 'orch-coordinator', deny: false },
  ]
  for (const { preset, tool, header, deny } of rows) {
    const label = `${header}->${preset} ${tool}`
    const marker = join(repo, `${header}-${preset}-${tool}.must-not-exist`)
    const run = makeGuard(header === preset ? undefined : new Map([[`${header}-1`, preset]]))
    const { executed, raw, decision } = await run(tool, agentOf(repo, header), () => {
      if (deny) writeFileSync(marker, 'executed', 'utf8')
      return ok(deny ? 'program executed' : `${tool}-ran`)
    })
    assert.equal(executed, !deny, label)
    assert.equal(raw.isError, deny, label)
    assert.equal(decision.kind, 'accept', label)
    if (!deny) { assert.equal(textOf(raw), `${tool}-ran`, label); continue }
    assert.equal(existsSync(marker), false, label)
    assert.equal(raw.error?.info?.code, 'ORCH_PROGRAM_TOOL_DENIED', label)
    assert.equal(raw.error?.info?.name, 'OrchestratorProgramToolDenied', label)
    assert.match(textOf(raw), /受限预设 .* 不得直接调用程序执行工具/, label)
    assert.ok(textOf(raw).includes(preset) && textOf(raw).includes(tool), label)
  }
})
