import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROMPT_NAME, PROMPT_ORDER, registerPrompt, renderStatusCard } from '../../src/prompt.ts'
import { selectMessageTemplate, type MessageTemplateId } from '../../src/communication.ts'
import type { GuardAgent } from '../../src/guards.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/state.ts'
import { asContext, tempDir } from '../helpers.ts'

const active = () => ({
  ...defaultState(1), active: true, phase: 'execute' as const,
  writeScopes: [{ agentPreset: 'orch-executor', paths: ['src'] }],
  evidence: [
    { command: 'pnpm test', at: 1, exitCode: 1, stale: true },
    { command: 'pnpm run lint', at: 2, exitCode: 0, stale: true },
    { command: 'pnpm run build', at: 3, exitCode: 0, stale: true },
    { command: 'pnpm run typecheck', at: 7, exitCode: 0, stale: false },
    { command: 'pnpm run check', at: 9, exitCode: 0, stale: false },
  ],
  lastWriteAt: 6,
})

const fieldsOf = (card: string): Map<string, string> => new Map(card.split('\n').flatMap(line => {
  const match = /^\s*(?:[-*#]\s*)?([^:：\n]+?)\s*[:：]\s*(.*)$/.exec(line)
  return match === null ? [] : [[(match[1] ?? '').trim(), (match[2] ?? '').trim()] as const]
}))

const firstNumber = (value: string | undefined): number | undefined => {
  const match = /\d+/.exec(value ?? '')
  return match === null ? undefined : Number(match[0])
}

const evidenceCounts = (value: string | undefined): [number, number] | undefined => {
  const match = /(\d+)[^\d]*新鲜[^\d]*(\d+)[^\d]*失效/.exec(value ?? '')
  return match === null ? undefined : [Number(match[1]), Number(match[2])]
}

const scopePaths = (value: string | undefined): string[] =>
  (value ?? '').split(/[、,，\s]+/).filter(Boolean).sort()

test('状态卡：未开启编排或未知角色不注入', () => {
  assert.equal(renderStatusCard(defaultState(1), 'orch-coordinator'), '')
  assert.equal(renderStatusCard(active(), undefined), '')
  assert.equal(renderStatusCard(active(), 'standard'), '')
  assert.equal(renderStatusCard(active(), 'orch-unknown'), '')
})

test('状态卡：呈现阶段、写域数量与互异证据数；受管角色带越界不回滚提示，协调者不带', () => {
  const card = renderStatusCard(active(), 'orch-coordinator')
  const coordinator = fieldsOf(card)
  assert.equal(coordinator.get('阶段'), 'execute')
  assert.equal(firstNumber(coordinator.get('写域')), 1)
  assert.deepEqual(evidenceCounts(coordinator.get('验证证据')), [2, 3])
  assert.equal(coordinator.has('有效写域'), false)
  assert.doesNotMatch(card, /越界[^。\n]*不会回滚/)

  const executor = renderStatusCard(active(), 'orch-executor', 'e-1')
  const executorFields = fieldsOf(executor)
  assert.equal(executorFields.get('阶段'), 'execute')
  assert.deepEqual(scopePaths(executorFields.get('有效写域')), ['src'])
  assert.match(executor, /越界[^。\n]*不会回滚/)

  const verifier = renderStatusCard(active(), 'orch-verifier', 'v-1')
  assert.match(fieldsOf(verifier).get('有效写域') ?? '', /只读/)
  assert.match(verifier, /越界[^。\n]*不会回滚/)

  assert.equal(fieldsOf(renderStatusCard(active(), 'orch-planner')).get('阶段'), 'execute')

  const explorer = renderStatusCard(active(), 'orch-explorer')
  assert.match(fieldsOf(explorer).get('有效写域') ?? '', /只读/)
  assert.match(explorer, /越界[^。\n]*不会回滚/)
})

test('状态卡：受管角色按 agentId 取并集有效写域，未开启编排不注入', () => {
  const state = {
    ...active(),
    writeScopes: [
      { agentPreset: 'orch-executor', paths: ['src'] },
      { agentId: 'e-1', paths: ['docs'] },
    ],
  }
  assert.deepEqual(scopePaths(fieldsOf(renderStatusCard(state, 'orch-executor', 'e-1')).get('有效写域')), ['docs', 'src'])
  assert.deepEqual(scopePaths(fieldsOf(renderStatusCard(state, 'orch-executor', 'e-2')).get('有效写域')), ['src'])
  assert.equal(renderStatusCard({ ...state, active: false }, 'orch-executor', 'e-1'), '')
})

test('状态卡：五个编排角色按模板目录显示当前回报模板，ROLE_HINT 保留角色默认与流程例外', () => {
  const roles: ReadonlyArray<[string, MessageTemplateId]> = [
    ['orch-coordinator', 'delivery-report'],
    ['orch-explorer', 'exploration-report'],
    ['orch-planner', 'plan-summary'],
    ['orch-executor', 'execution-report'],
    ['orch-verifier', 'verification-report'],
  ]
  for (const [preset, expectedId] of roles) {
    const template = selectMessageTemplate({ preset })
    assert.equal(template.id, expectedId)
    const cardFields = fieldsOf(renderStatusCard(active(), preset, `${preset}-1`))
    const line = cardFields.get('当前回报模板') ?? ''
    assert.ok(line.includes(template.name), `${preset} 状态卡应显示默认模板名 ${template.name}：${line}`)
    assert.ok(line.startsWith(`${template.name}（任务 / `), `${preset} 状态卡模板首个字段应为可省略任务：${line}`)
    assert.ok(template.optionalFields.some(field => field === '任务'))
    let last = -1
    for (const field of template.fields) {
      const at = line.indexOf(field, last + 1)
      assert.ok(at > last, `${preset} 状态卡默认模板字段缺失或顺序错误：${line}`)
      last = at
    }
  }
  const hintOf = (preset: string): string => fieldsOf(renderStatusCard(active(), preset, `${preset}-1`)).get('本角色护栏') ?? ''
  const coordinatorHint = hintOf('orch-coordinator')
  for (const name of [
    selectMessageTemplate({ preset: 'orch-coordinator' }).name,
    selectMessageTemplate({ stage: 'task' }).name,
    selectMessageTemplate({ stage: 'progress' }).name,
  ]) assert.ok(coordinatorHint.includes(name), `协调者护栏缺少模板语义 ${name}`)
  const executorHint = hintOf('orch-executor')
  assert.ok(executorHint.includes(selectMessageTemplate({ preset: 'orch-executor' }).name))
  assert.match(executorHint, /任务指定其他模板以任务为准/)
  const verifierHint = hintOf('orch-verifier')
  assert.ok(verifierHint.includes(selectMessageTemplate({ preset: 'orch-verifier' }).name))
  assert.match(verifierHint, /VERDICT/)
  assert.match(verifierHint, /danger-full-access/)
})

test('registerPrompt：注册固定名称/顺序，并按 agent 的 cwd 读取状态文件', () => {
  const repo = join(tempDir('orch-prompt-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeStateAt(stateFileForRoot(repo), active())
  const entries: Array<{ name: string; order?: number; interpolate?: boolean; text: (ctx: { agent?: GuardAgent }) => string }> = []
  registerPrompt(asContext({
    systemPrompt: {
      context: (entry: { name: string; order?: number; interpolate?: boolean; text: (ctx: { agent?: GuardAgent }) => string }) => {
        entries.push(entry)
        return () => {}
      },
    },
  }))
  assert.equal(entries.length, 1)
  assert.equal(entries[0].name, PROMPT_NAME)
  assert.equal(entries[0].order, PROMPT_ORDER)
  assert.equal(entries[0].interpolate, false)
  const agent = { id: 'c-1', session: { id: 'c-1', header: { agentPreset: 'orch-coordinator', cwd: repo } } }
  assert.equal(fieldsOf(entries[0].text({ agent })).get('阶段'), 'execute')
  assert.equal(entries[0].text({ agent: { id: 'x', session: { header: { agentPreset: 'standard', cwd: repo } } } }), '')
  assert.equal(entries[0].text({}), '')
})

test('registerPrompt：systemPrompt 缺失时只 warn，不抛错', () => {
  const warnings: string[] = []
  assert.doesNotThrow(() => registerPrompt(asContext({ logger: { warn: (message: string) => { warnings.push(message) } } })))
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /systemPrompt/)
})

test('registerPrompt：状态卡按宿主 workingDirectory 投影读当前 worktree 状态，而不是 session.header.cwd 的主仓状态', () => {
  const main = join(tempDir('orch-prompt-proj-'), 'main')
  mkdirSync(join(main, '.git'), { recursive: true })
  const wt = join(main, '.agents', 'worktrees', 'wt-a')
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(wt, '.git'), 'gitdir: ../../../.git/worktrees/wt-a\n', 'utf8')
  writeStateAt(stateFileForRoot(main), active())
  writeStateAt(stateFileForRoot(wt), { ...active(), phase: 'verify', writeScopes: [{ agentPreset: 'orch-executor', paths: ['wt-src'] }] })
  const entries: Array<{ text: (ctx: { agent?: GuardAgent }) => string }> = []
  const agent = { id: 'e-1', session: { id: 'e-1', header: { agentPreset: 'orch-executor', cwd: main } } }
  let projected: string | undefined
  registerPrompt(asContext({
    get: (name: string) => name === 'workingDirectory' ? { get: (session: object) => session === agent.session ? projected : undefined } : undefined,
    systemPrompt: { context: (entry: { text: (ctx: { agent?: GuardAgent }) => string }) => { entries.push(entry); return () => {} } },
  }))
  projected = wt
  const projectedFields = fieldsOf(entries[0].text({ agent }))
  assert.equal(projectedFields.get('阶段'), 'verify')
  assert.deepEqual(scopePaths(projectedFields.get('有效写域')), ['wt-src'])
  projected = undefined
  const fallbackFields = fieldsOf(entries[0].text({ agent }))
  assert.equal(fallbackFields.get('阶段'), 'execute')
  assert.deepEqual(scopePaths(fallbackFields.get('有效写域')), ['src'])
})
