import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROMPT_NAME, PROMPT_ORDER, registerPrompt, renderStatusCard } from '../../src/prompt/prompt.ts'
import { selectMessageTemplate, type MessageTemplateId } from '../../src/roles/communication.ts'
import type { GuardAgent } from '../../src/guard/guards.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import { asContext, tempDir } from '../helpers.ts'

const active = () => ({
  ...defaultState(1), active: true, phase: 'execute' as const,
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

const evidenceCounts = (value: string | undefined): [number, number] | undefined => {
  const match = /(\d+)[^\d]*新鲜[^\d]*(\d+)[^\d]*失效/.exec(value ?? '')
  return match === null ? undefined : [Number(match[1]), Number(match[2])]
}

test('状态卡：未开启编排或未知角色不注入', () => {
  assert.equal(renderStatusCard(defaultState(1), 'orch-coordinator'), '')
  assert.equal(renderStatusCard(active(), undefined), '')
  assert.equal(renderStatusCard(active(), 'standard'), '')
  assert.equal(renderStatusCard(active(), 'orch-unknown'), '')
})

test('状态卡：呈现阶段与互异证据数；仅 executor 带静态写任务门禁提示，所有角色都不再派生有效写域', () => {
  const card = renderStatusCard(active(), 'orch-coordinator')
  const coordinator = fieldsOf(card)
  assert.equal(coordinator.get('阶段'), 'execute')
  assert.deepEqual(evidenceCounts(coordinator.get('验证证据')), [2, 3])
  assert.equal(coordinator.has('有效写域'), false)
  assert.equal(coordinator.has('写入门禁'), false)
  assert.doesNotMatch(card, /有效写域|越界|写域后检/)

  const executor = renderStatusCard(active(), 'orch-executor')
  const executorFields = fieldsOf(executor)
  assert.equal(executorFields.get('阶段'), 'execute')
  assert.equal(executorFields.has('有效写域'), false)
  const gate = executorFields.get('写入门禁') ?? ''
  assert.match(gate, /本人 in_progress 官方任务/)
  assert.match(gate, /write_scopes 仅 advisory/)
  assert.match(gate, /不按路径拦截/)
  assert.match(gate, /受保护分支与证据写后守卫/)

  for (const preset of ['orch-verifier', 'orch-planner', 'orch-explorer']) {
    const other = fieldsOf(renderStatusCard(active(), preset))
    assert.equal(other.has('有效写域'), false, preset)
    assert.equal(other.has('写入门禁'), false, preset)
  }
  const planner = renderStatusCard(active(), 'orch-planner')
  assert.equal(fieldsOf(planner).get('阶段'), 'execute')
})

test('状态卡：有新鲜证据时不提示重新验证，没有新鲜证据且写入过才提示', () => {
  const freshCard = renderStatusCard(active(), 'orch-executor')
  assert.equal(freshCard.includes('需重新验证'), false)

  const noFreshCard = renderStatusCard({ ...active(), lastWriteAt: 10 }, 'orch-executor')
  assert.equal(noFreshCard.includes('需重新验证'), true)

  const neverWritten = renderStatusCard({ ...active(), evidence: [], lastWriteAt: undefined }, 'orch-executor')
  assert.equal(neverWritten.includes('需重新验证'), false)
})

test('状态卡：写任务提示是静态规则，不读取 Team 投影或派生有效写域；未开启编排不注入', () => {
  const state = active()
  const card = renderStatusCard(state, 'orch-executor')
  assert.equal(card.includes('有效写域'), false)
  assert.equal(card.includes('只读（无授权）'), false)
  assert.match(fieldsOf(card).get('写入门禁') ?? '', /write_scopes 仅 advisory/)
  assert.equal(renderStatusCard({ ...state, active: false }, 'orch-executor'), '')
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
    const cardFields = fieldsOf(renderStatusCard(active(), preset))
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
  const hintOf = (preset: string): string => fieldsOf(renderStatusCard(active(), preset)).get('本角色护栏') ?? ''
  const coordinatorHint = hintOf('orch-coordinator')
  for (const name of [
    selectMessageTemplate({ preset: 'orch-coordinator' }).name,
    selectMessageTemplate({ stage: 'task' }).name,
    selectMessageTemplate({ stage: 'progress' }).name,
  ]) assert.ok(coordinatorHint.includes(name), `协调者护栏缺少模板语义 ${name}`)
  const executorHint = hintOf('orch-executor')
  assert.ok(executorHint.includes(selectMessageTemplate({ preset: 'orch-executor' }).name))
  const verifierHint = hintOf('orch-verifier')
  assert.ok(verifierHint.includes(selectMessageTemplate({ preset: 'orch-verifier' }).name))
})

test('状态卡：验收者运行时护栏必审 change-size 与 project-standards，其他预设不含', () => {
  const verifierCard = renderStatusCard(active(), 'orch-verifier')
  const hint = fieldsOf(verifierCard).get('本角色护栏') ?? ''
  assert.ok(hint.length > 0, '验收者状态卡应实际渲染本角色护栏')
  const dimensionOf = (id: string): string => {
    const start = hint.indexOf(`${id}（`)
    assert.ok(start >= 0, `验收者护栏缺少稳定维度 ${id}`)
    const end = hint.indexOf('）', start)
    assert.ok(end > start, `验收者护栏的 ${id} 维度缺少说明`)
    return hint.slice(start + id.length + 1, end)
  }
  const changeSize = dimensionOf('change-size')
  assert.match(changeSize, /改动量/, 'change-size 应评估改动量')
  assert.match(changeSize, /文件数/, 'change-size 应以文件数为事实')
  assert.match(changeSize, /行数/, 'change-size 应以行数为事实')
  assert.match(changeSize, /需求|缺陷/, 'change-size 应对照需求或缺陷')
  assert.match(changeSize, /复杂度/, 'change-size 应判断与需求或缺陷复杂度是否相称')
  assert.match(changeSize, /过度实现/, 'change-size 应要求过大时重评是否过度实现')
  const standards = dimensionOf('project-standards')
  assert.match(standards, /项目规范/, 'project-standards 应评估项目规范符合度')
  assert.match(standards, /符合/, 'project-standards 应给出符合判断')
  assert.match(standards, /偏离/, 'project-standards 应指出偏离')
  assert.match(standards, /未覆盖/, 'project-standards 应指出未覆盖')
  for (const preset of ['orch-coordinator', 'orch-explorer', 'orch-planner', 'orch-executor', 'orch-assistant', 'orch-sentinel', 'standard']) {
    const card = renderStatusCard(active(), preset)
    assert.equal(card.includes('change-size'), false, `${preset} 不应带验收者审查维度 change-size`)
    assert.equal(card.includes('project-standards'), false, `${preset} 不应带验收者审查维度 project-standards`)
  }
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

test('registerPrompt：logger 存在但缺 warn 或 warn 抛错时安全吞错，降级仍不抛', () => {
  assert.doesNotThrow(() => registerPrompt(asContext({ logger: {} })))
  assert.doesNotThrow(() => registerPrompt(asContext({ logger: { warn() { throw new Error('logger offline') } } })))
})

test('registerPrompt：阶段按宿主 workingDirectory 投影读当前 worktree 状态，状态卡不读取 Team 或派生有效写域', () => {
  const main = join(tempDir('orch-prompt-proj-'), 'main')
  mkdirSync(join(main, '.git'), { recursive: true })
  const wt = join(main, '.agents', 'worktrees', 'wt-a')
  mkdirSync(wt, { recursive: true })
  writeFileSync(join(wt, '.git'), 'gitdir: ../../../.git/worktrees/wt-a\n', 'utf8')
  writeStateAt(stateFileForRoot(main), active())
  writeStateAt(stateFileForRoot(wt), { ...active(), phase: 'verify' })
  const entries: Array<{ text: (ctx: { agent?: GuardAgent }) => string }> = []
  const agent = { id: 'e-1', session: { id: 'e-1', header: { agentPreset: 'orch-executor', cwd: main } } }
  let projected: string | undefined
  let teamReads = 0
  registerPrompt(asContext({
    get: (name: string) => {
      if (name === 'workingDirectory') return { get: (session: object) => session === agent.session ? projected : undefined }
      if (name === 'subagents' || name === 'sessionProjections') teamReads++
      return undefined
    },
    systemPrompt: { context: (entry: { text: (ctx: { agent?: GuardAgent }) => string }) => { entries.push(entry); return () => {} } },
  }))
  projected = wt
  const projectedFields = fieldsOf(entries[0].text({ agent }))
  assert.equal(projectedFields.get('阶段'), 'verify')
  assert.equal(projectedFields.has('有效写域'), false)
  assert.match(projectedFields.get('写入门禁') ?? '', /write_scopes 仅 advisory/)
  projected = undefined
  const fallbackFields = fieldsOf(entries[0].text({ agent }))
  assert.equal(fallbackFields.get('阶段'), 'execute')
  assert.equal(fallbackFields.has('有效写域'), false)
  assert.equal(teamReads, 0, '状态卡不读取 subagents/sessionProjections 服务')
})

test('registerPrompt：状态卡按当前有效 preset 选护栏，不随创建头', () => {
  const repo = join(tempDir('orch-prompt-preset-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeStateAt(stateFileForRoot(repo), active())
  const entries: Array<{ text: (ctx: { agent?: GuardAgent }) => string }> = []
  const presets = new Map<string, unknown>()
  registerPrompt(asContext({
    get: (name: string) => name === 'agentPresets'
      ? { presetForSession: (session: { id?: string } | undefined) => presets.get(session?.id ?? '') }
      : undefined,
    systemPrompt: { context: (entry: { text: (ctx: { agent?: GuardAgent }) => string }) => { entries.push(entry); return () => {} } },
  }))
  presets.set('card-1', 'orch-coordinator')
  const coordinator = entries[0]!.text({ agent: { session: { id: 'card-1', header: { agentPreset: 'standard', cwd: repo } } } })
  assert.match(coordinator, /禁止写文件\/Shell/)
  assert.doesNotMatch(coordinator, /有效写域|写入门禁|越界/)
  presets.set('card-2', 'standard')
  assert.equal(entries[0]!.text({ agent: { session: { id: 'card-2', header: { agentPreset: 'orch-coordinator', cwd: repo } } } }), '')
})
