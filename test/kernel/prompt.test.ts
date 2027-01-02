import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { registerPrompt, renderStatusCard } from '../../src/prompt/prompt.ts'
import type { GuardAgent } from '../../src/guard/guards.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import { asContext, tempDir } from '../helpers.ts'

const active = () => ({ ...defaultState(1), active: true, phase: 'execute' as const, lastWriteAt: 6, evidence: [
  { command: 'pnpm test', at: 1, exitCode: 1, stale: true }, { command: 'pnpm run lint', at: 2, exitCode: 0, stale: true },
  { command: 'pnpm run build', at: 3, exitCode: 0, stale: true }, { command: 'pnpm run typecheck', at: 7, exitCode: 0, stale: false },
  { command: 'pnpm run check', at: 9, exitCode: 0, stale: false },
] })
const fieldsOf = (card: string): Map<string, string> => new Map(card.split('\n').flatMap(line => {
  const match = /^\s*(?:[-*#]\s*)?([^:：\n]+?)\s*[:：]\s*(.*)$/.exec(line)
  return match === null ? [] : [[(match[1] ?? '').trim(), (match[2] ?? '').trim()] as const]
}))
const evidenceCounts = (value: string | undefined): [number, number] | undefined => {
  const match = /(\d+)[^\d]*新鲜[^\d]*(\d+)[^\d]*失效/.exec(value ?? '')
  return match === null ? undefined : [Number(match[1]), Number(match[2])]
}
type PromptEntry = { text: (ctx: { agent?: GuardAgent }) => string }
const registered = (services: object = {}): PromptEntry[] => {
  const entries: PromptEntry[] = []
  registerPrompt(asContext({ ...services, systemPrompt: { context: (entry: PromptEntry) => { entries.push(entry); return () => {} } } }))
  return entries
}

test('状态卡：未开启编排或未知角色不注入；阶段与互异证据数、仅 executor 带静态写门禁，均无派生有效写域', () => {
  assert.equal(renderStatusCard(defaultState(1), 'orch-coordinator'), '')
  for (const preset of [undefined, 'standard', 'orch-unknown']) assert.equal(renderStatusCard(active(), preset), '')
  const coordinatorCard = renderStatusCard(active(), 'orch-coordinator')
  const coordinator = fieldsOf(coordinatorCard)
  assert.deepEqual(
    [coordinator.get('阶段'), evidenceCounts(coordinator.get('验证证据')), coordinator.has('有效写域'), coordinator.has('写入门禁')],
    ['execute', [2, 3], false, false],
  )
  const executorCard = renderStatusCard(active(), 'orch-executor')
  const executor = fieldsOf(executorCard)
  assert.deepEqual([executor.get('阶段'), executor.has('有效写域')], ['execute', false])
  assert.ok((executor.get('写入门禁') ?? '').length > 0, 'executor 状态卡带写入门禁')
  assert.deepEqual(
    [active(), { ...active(), lastWriteAt: 10 }, { ...active(), evidence: [], lastWriteAt: undefined }].map(state => renderStatusCard(state, 'orch-executor').includes('需重新验证')),
    [false, true, false],
  )
})
test('registerPrompt：按 agent cwd 读状态，workingDirectory 投影覆盖 header cwd，投影缺失时回退；按当前有效 preset 选卡', () => {
  const repo = join(tempDir('orch-prompt-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeStateAt(stateFileForRoot(repo), active())
  const entries = registered()
  assert.equal(entries.length, 1)
  const agent = { id: 'c-1', session: { id: 'c-1', header: { agentPreset: 'orch-coordinator', cwd: repo } } }
  assert.equal(fieldsOf(entries[0]!.text({ agent })).get('阶段'), 'execute')
  assert.deepEqual([entries[0]!.text({ agent: { id: 'x', session: { header: { agentPreset: 'standard', cwd: repo } } } }), entries[0]!.text({})], ['', ''])
  const wt = join(repo, '.agents', 'worktrees', 'wt-a')
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(wt, '.git'), 'gitdir: ../../../.git/worktrees/wt-a\n', 'utf8')
  writeStateAt(stateFileForRoot(wt), { ...active(), phase: 'verify' })
  let projected: string | undefined
  const projectedEntries = registered({ get: (name: string) => name === 'workingDirectory' ? { get: (session: object) => session === agent.session ? projected : undefined } : undefined })
  projected = wt
  const projectedPhase = fieldsOf(projectedEntries[0]!.text({ agent })).get('阶段')
  projected = undefined
  assert.deepEqual([projectedPhase, fieldsOf(projectedEntries[0]!.text({ agent })).get('阶段')], ['verify', 'execute'])
  const presets = new Map<string, unknown>()
  const presetEntries = registered({ get: (name: string) => name === 'agentPresets' ? { presetForSession: (session: { id?: string } | undefined) => presets.get(session?.id ?? '') } : undefined })
  presets.set('card-1', 'orch-coordinator')
  const coordinator = presetEntries[0]!.text({ agent: { session: { id: 'card-1', header: { agentPreset: 'standard', cwd: repo } } } })
  assert.equal(fieldsOf(coordinator).get('当前回报模板'), '交付汇报（任务 / 交付 / 验证 / 风险 / 后续）')
  presets.set('card-2', 'standard')
  assert.equal(presetEntries[0]!.text({ agent: { session: { id: 'card-2', header: { agentPreset: 'orch-coordinator', cwd: repo } } } }), '')
})
test('registerPrompt：systemPrompt 缺失、logger 缺 warn 或 warn 抛错都安全降级，只 warn 一次且不抛', () => {
  const warnings: string[] = []
  assert.doesNotThrow(() => registerPrompt(asContext({ logger: { warn: (message: string) => { warnings.push(message) } } })))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /systemPrompt/)
  assert.doesNotThrow(() => registerPrompt(asContext({ logger: {} })))
  assert.doesNotThrow(() => registerPrompt(asContext({ logger: { warn() { throw new Error('logger offline') } } })))
})
