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
  const gate = executor.get('写入门禁') ?? ''
  for (const phrase of ['本人 in_progress 官方任务', 'write_scopes 仅 advisory', '不按路径拦截', '受保护分支与证据写后守卫']) {
    assert.ok(gate.includes(phrase), `写入门禁缺少「${phrase}」：${gate}`)
  }
  for (const preset of ['orch-verifier', 'orch-planner', 'orch-explorer']) {
    const other = fieldsOf(renderStatusCard(active(), preset))
    assert.deepEqual([other.has('有效写域'), other.has('写入门禁')], [false, false], preset)
  }
  assert.equal(fieldsOf(renderStatusCard(active(), 'orch-planner')).get('阶段'), 'execute')
  assert.deepEqual(
    [active(), { ...active(), lastWriteAt: 10 }, { ...active(), evidence: [], lastWriteAt: undefined }].map(state => renderStatusCard(state, 'orch-executor').includes('需重新验证')),
    [false, true, false],
  )
})
test('状态卡：五角色显示当前回报模板与角色护栏，验收者必审 change-size 与 project-standards，其他预设不含', () => {
  const roles: ReadonlyArray<[string, string, readonly string[]]> = [
    ['orch-coordinator', '交付汇报（任务 / 交付 / 验证 / 风险 / 后续）', ['交付汇报', '任务单', '进度心跳']],
    ['orch-explorer', '探索回报（任务 / 发现 / 证据 / 建议）', []],
    ['orch-planner', '计划摘要（任务 / 判断 / 依据 / 方案 / 待定）', []],
    ['orch-executor', '执行回报（任务 / 改动 / 验证 / 风险）', ['执行回报']],
    ['orch-verifier', '验收回报（任务 / 结论 / 证据 / 复现）', ['验收回报']],
  ]
  for (const [preset, templateLine, hintNames] of roles) {
    const card = fieldsOf(renderStatusCard(active(), preset))
    assert.equal(card.get('当前回报模板'), templateLine, preset)
    const hint = card.get('本角色护栏') ?? ''
    for (const name of hintNames) assert.ok(hint.includes(name), `${preset} 护栏缺少模板语义 ${name}`)
  }
  const verifierHint = fieldsOf(renderStatusCard(active(), 'orch-verifier')).get('本角色护栏') ?? ''
  assert.ok(verifierHint.length > 0, '验收者状态卡应实际渲染本角色护栏')
  for (const id of ['change-size', 'project-standards']) {
    const start = verifierHint.indexOf(`${id}（`)
    assert.ok(start >= 0 && verifierHint.indexOf('）', start) > start, `验收者护栏缺少维度 ${id} 及说明`)
  }
  for (const preset of ['orch-coordinator', 'orch-explorer', 'orch-planner', 'orch-executor', 'orch-assistant', 'orch-sentinel', 'standard']) {
    const card = renderStatusCard(active(), preset)
    assert.deepEqual([card.includes('change-size'), card.includes('project-standards')], [false, false], preset)
  }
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
