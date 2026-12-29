import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { PROMPT_NAME, PROMPT_ORDER, registerPrompt, renderStatusCard } from '../../src/prompt.ts'
import { selectMessageTemplate, type MessageTemplateId } from '../../src/communication.ts'
import type { GuardAgent } from '../../src/guards.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/state.ts'
import { asContext, tempDir } from '../helpers.ts'
import { fakeTeam, teamTask } from '../team-fixtures.ts'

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

const scopePaths = (value: string | undefined): string[] =>
  (value ?? '').split(/[、,，\s]+/).filter(Boolean).sort()

const callerOf = (preset: string, id = `${preset}-1`, cwd?: string) => ({
  id, session: { id, header: { agentPreset: preset, ...cwd === undefined ? {} : { cwd } } },
})
const ctxWith = (team: ReturnType<typeof fakeTeam>) => asContext({ get: team.services.get })

test('状态卡：未开启编排或未知角色不注入', () => {
  const ctx = ctxWith(fakeTeam())
  assert.equal(renderStatusCard(ctx, defaultState(1), 'orch-coordinator', callerOf('orch-coordinator')), '')
  assert.equal(renderStatusCard(ctx, active(), undefined, callerOf('orch-executor')), '')
  assert.equal(renderStatusCard(ctx, active(), 'standard', callerOf('standard')), '')
  assert.equal(renderStatusCard(ctx, active(), 'orch-unknown', callerOf('orch-unknown')), '')
})

test('状态卡：呈现阶段、官方 Team 写域来源与互异证据数；受管角色带越界不回滚提示，协调者不带', () => {
  const ctx = ctxWith(fakeTeam({ tasks: [teamTask('orch-executor-1', ['src']), teamTask('orch-verifier-1', ['docs'])] }))
  const card = renderStatusCard(ctx, active(), 'orch-coordinator', callerOf('orch-coordinator'))
  const coordinator = fieldsOf(card)
  assert.equal(coordinator.get('阶段'), 'execute')
  assert.match(coordinator.get('写域') ?? '', /官方 Team/)
  assert.deepEqual(evidenceCounts(coordinator.get('验证证据')), [2, 3])
  assert.equal(coordinator.has('有效写域'), false)
  assert.doesNotMatch(card, /越界[^。\n]*不会回滚/)

  const executor = renderStatusCard(ctx, active(), 'orch-executor', callerOf('orch-executor', 'orch-executor-1'))
  const executorFields = fieldsOf(executor)
  assert.equal(executorFields.get('阶段'), 'execute')
  assert.deepEqual(scopePaths(executorFields.get('有效写域')), ['src'])
  assert.match(executor, /越界[^。\n]*不会回滚/)

  const verifier = renderStatusCard(ctx, active(), 'orch-verifier', callerOf('orch-verifier', 'orch-verifier-1'))
  assert.deepEqual(scopePaths(fieldsOf(verifier).get('有效写域')), ['docs'])
  assert.match(verifier, /越界[^。\n]*不会回滚/)

  const planner = renderStatusCard(ctx, active(), 'orch-planner', callerOf('orch-planner'))
  assert.equal(fieldsOf(planner).get('阶段'), 'execute')
  assert.match(fieldsOf(planner).get('有效写域') ?? '', /只读/)

  const explorer = renderStatusCard(ctx, active(), 'orch-explorer', callerOf('orch-explorer'))
  assert.match(fieldsOf(explorer).get('有效写域') ?? '', /只读/)
  assert.match(explorer, /越界[^。\n]*不会回滚/)
})

test('状态卡：有效写域只按官方 task ownerId 与 in_progress 即时派生；未开启编排不注入', () => {
  const team = fakeTeam({ tasks: [
    teamTask('e-1', ['src'], 'in_progress', 'task-1'), teamTask('e-1', ['docs'], 'in_progress', 'task-2'),
    teamTask('e-1', ['ignored'], 'completed', 'task-3'), teamTask('e-2', ['other'], 'in_progress', 'task-4'),
  ] })
  const state = active()
  const e1 = callerOf('orch-executor', 'e-1')
  assert.deepEqual(scopePaths(fieldsOf(renderStatusCard(ctxWith(team), state, 'orch-executor', e1)).get('有效写域')), ['docs', 'src'])
  assert.match(fieldsOf(renderStatusCard(ctxWith(team), state, 'orch-executor', callerOf('orch-executor', 'e-3'))).get('有效写域') ?? '', /只读/)
  team.control.tasks = [teamTask('e-2', ['other'], 'in_progress', 'task-4')]
  assert.deepEqual(scopePaths(fieldsOf(renderStatusCard(ctxWith(team), state, 'orch-executor', callerOf('orch-executor', 'e-2'))).get('有效写域')), ['other'])
  assert.equal(renderStatusCard(ctxWith(team), { ...state, active: false }, 'orch-executor', callerOf('orch-executor', 'e-2')), '')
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
    const cardFields = fieldsOf(renderStatusCard(ctxWith(fakeTeam()), active(), preset, callerOf(preset)))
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
  const hintOf = (preset: string): string => fieldsOf(renderStatusCard(ctxWith(fakeTeam()), active(), preset, callerOf(preset))).get('本角色护栏') ?? ''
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
  const ctx = ctxWith(fakeTeam())
  const verifierCard = renderStatusCard(ctx, active(), 'orch-verifier', callerOf('orch-verifier'))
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
    const card = renderStatusCard(ctx, active(), preset, callerOf(preset))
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

test('registerPrompt：阶段按宿主 workingDirectory 投影读当前 worktree 状态，有效写域由官方 Team 即时读取', () => {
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
  const team = fakeTeam({ tasks: [teamTask('e-1', ['main-src'])] })
  registerPrompt(asContext({
    get: (name: string) => {
      if (name === 'workingDirectory') return { get: (session: object) => session === agent.session ? projected : undefined }
      return team.services.get(name)
    },
    systemPrompt: { context: (entry: { text: (ctx: { agent?: GuardAgent }) => string }) => { entries.push(entry); return () => {} } },
  }))
  projected = wt
  const projectedFields = fieldsOf(entries[0].text({ agent }))
  assert.equal(projectedFields.get('阶段'), 'verify')
  assert.deepEqual(scopePaths(projectedFields.get('有效写域')), ['main-src'])
  projected = undefined
  team.control.tasks = [teamTask('e-1', ['main-src'], 'completed')]
  const fallbackFields = fieldsOf(entries[0].text({ agent }))
  assert.equal(fallbackFields.get('阶段'), 'execute')
  assert.match(fallbackFields.get('有效写域') ?? '', /只读/)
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
  assert.doesNotMatch(coordinator, /越界[^。\n]*不会回滚/)
  presets.set('card-2', 'standard')
  assert.equal(entries[0]!.text({ agent: { session: { id: 'card-2', header: { agentPreset: 'orch-coordinator', cwd: repo } } } }), '')
})
