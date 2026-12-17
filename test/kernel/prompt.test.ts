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

const callerOf = (preset: string, id = `${preset}-1`, cwd?: string) => ({
  id, session: { id, header: { agentPreset: preset, ...cwd === undefined ? {} : { cwd } } },
})

test('状态卡：未开启编排或未知角色不注入', () => {
  const ctx = asContext({})
  assert.equal(renderStatusCard(ctx, defaultState(1), 'orch-coordinator', callerOf('orch-coordinator')), '')
  assert.equal(renderStatusCard(ctx, active(), undefined, callerOf('orch-executor')), '')
  assert.equal(renderStatusCard(ctx, active(), 'standard', callerOf('standard')), '')
  assert.equal(renderStatusCard(ctx, active(), 'orch-unknown', callerOf('orch-unknown')), '')
})

test('状态卡：呈现阶段、新写域规则与互异证据数；只有有写能力的 executor 带写入门禁提示，旧有效写域/越界不回滚文案消失', () => {
  const ctx = asContext({})
  const card = renderStatusCard(ctx, active(), 'orch-coordinator', callerOf('orch-coordinator'))
  const coordinator = fieldsOf(card)
  assert.equal(coordinator.get('阶段'), 'execute')
  assert.match(coordinator.get('写域') ?? '', /官方 Team 任务 write_scopes/)
  assert.match(coordinator.get('写域') ?? '', /advisory/)
  assert.deepEqual(evidenceCounts(coordinator.get('验证证据')), [2, 3])
  assert.equal(coordinator.has('有效写域'), false)
  assert.equal(coordinator.has('写入门禁'), false)
  assert.doesNotMatch(card, /越界[^。\n]*不会回滚|工具可用≠有授权/)

  const executor = renderStatusCard(ctx, active(), 'orch-executor', callerOf('orch-executor', 'orch-executor-1'))
  const executorFields = fieldsOf(executor)
  assert.equal(executorFields.get('阶段'), 'execute')
  assert.equal(executorFields.has('有效写域'), false)
  const gate = executorFields.get('写入门禁') ?? ''
  for (const token of ['team_task_create', 'write_scopes', 'claim', 'reassign', 'team_task_*']) assert.ok(gate.includes(token), `写入门禁提示缺少 ${token}：${gate}`)
  assert.doesNotMatch(executor, /越界[^。\n]*不会回滚|工具可用≠有授权|有效写域/)

  for (const [preset, id] of [['orch-verifier', 'orch-verifier-1'], ['orch-planner', 'orch-planner-1'], ['orch-explorer', 'orch-explorer-1']] as const) {
    const managedCard = renderStatusCard(ctx, active(), preset, callerOf(preset, id))
    const fields = fieldsOf(managedCard)
    assert.equal(fields.get('阶段'), 'execute', preset)
    assert.equal(fields.has('有效写域'), false, preset)
    assert.equal(fields.has('写入门禁'), false, `${preset} 不在有写能力预设集合，不显示写入门禁`)
    assert.match(fields.get('写域') ?? '', /advisory/, preset)
    assert.doesNotMatch(managedCard, /越界[^。\n]*不会回滚|工具可用≠有授权/, preset)
  }
})

test('状态卡：写域规则是静态说明，不读取宿主 Team 服务、不按任务归属派生；关闭编排不注入', () => {
  const ctx = asContext({})
  const state = active()
  const e1 = renderStatusCard(ctx, state, 'orch-executor', callerOf('orch-executor', 'e-1'))
  const e2 = renderStatusCard(ctx, state, 'orch-executor', callerOf('orch-executor', 'e-2'))
  assert.equal(e1.replaceAll('e-1', 'e-x'), e2.replaceAll('e-2', 'e-x'), '不同调用者看到同一规则，不再展示派生写域或只读状态')
  assert.match(fieldsOf(e1).get('写域') ?? '', /仅 advisory，不是路径锁/)
  assert.equal(renderStatusCard(ctx, { ...state, active: false }, 'orch-executor', callerOf('orch-executor', 'e-2')), '')
})

test('状态卡：五个编排角色按模板目录显示当前回报模板，ROLE_HINT 保留角色默认与流程例外', () => {
  const ctx = asContext({})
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
    const cardFields = fieldsOf(renderStatusCard(ctx, active(), preset, callerOf(preset)))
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
  const hintOf = (preset: string): string => fieldsOf(renderStatusCard(ctx, active(), preset, callerOf(preset))).get('本角色护栏') ?? ''
  const coordinatorHint = hintOf('orch-coordinator')
  for (const name of [
    selectMessageTemplate({ preset: 'orch-coordinator' }).name,
    selectMessageTemplate({ stage: 'task' }).name,
    selectMessageTemplate({ stage: 'progress' }).name,
  ]) assert.ok(coordinatorHint.includes(name), `协调者护栏缺少模板语义 ${name}`)
  assert.match(coordinatorHint, /执行者可自行创建\/claim/)
  assert.match(coordinatorHint, /write_scopes 仅 advisory/)
  assert.doesNotMatch(coordinatorHint, /受管非 Lead 不得/)
  const executorHint = hintOf('orch-executor')
  assert.ok(executorHint.includes(selectMessageTemplate({ preset: 'orch-executor' }).name))
  assert.match(executorHint, /任务指定其他模板以任务为准/)
  assert.match(executorHint, /写入前须持有本人 in_progress 且 write_scopes 非空的官方团队任务/)
  assert.match(executorHint, /插件不按路径拦截/)
  assert.doesNotMatch(executorHint, /越界|不回滚|只改本人/)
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

test('registerPrompt：logger 存在但缺 warn 或 warn 抛错时安全吞错，降级仍不抛', () => {
  assert.doesNotThrow(() => registerPrompt(asContext({ logger: {} })))
  assert.doesNotThrow(() => registerPrompt(asContext({ logger: { warn() { throw new Error('logger offline') } } })))
})

test('registerPrompt：阶段按宿主 workingDirectory 投影读当前 worktree 状态，无投影回退 header.cwd', () => {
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
  registerPrompt(asContext({
    get: (name: string) => name === 'workingDirectory'
      ? { get: (session: object) => session === agent.session ? projected : undefined } : undefined,
    systemPrompt: { context: (entry: { text: (ctx: { agent?: GuardAgent }) => string }) => { entries.push(entry); return () => {} } },
  }))
  projected = wt
  const projectedFields = fieldsOf(entries[0].text({ agent }))
  assert.equal(projectedFields.get('阶段'), 'verify')
  assert.equal(projectedFields.has('有效写域'), false)
  projected = undefined
  const fallbackFields = fieldsOf(entries[0].text({ agent }))
  assert.equal(fallbackFields.get('阶段'), 'execute')
  assert.equal(fallbackFields.has('有效写域'), false)
  assert.match(fallbackFields.get('写入门禁') ?? '', /team_task_create/)
})
