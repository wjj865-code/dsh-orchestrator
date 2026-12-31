import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Config, kernelConfigSchema } from '../../src/index.ts'
import type { PresetModelsConfig } from '../../src/preset-models.ts'
import { registerPrompt, renderStatusCard } from '../../src/prompt.ts'
import type { GuardAgent } from '../../src/guards.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/state.ts'
import { asContext, tempDir } from '../helpers.ts'

const activeState = () => ({ ...defaultState(1), active: true, phase: 'execute' as const })

const repoWithState = (): string => {
  const repo = join(tempDir('orch-preset-models-'), 'repo')
  mkdirSync(join(repo, '.git'), { recursive: true })
  writeStateAt(stateFileForRoot(repo), activeState())
  return repo
}

const coordinatorOf = (repo: string): GuardAgent => ({
  id: 'c-1', session: { id: 'c-1', header: { agentPreset: 'orch-coordinator', cwd: repo } },
})

const registerText = (getModels?: () => PresetModelsConfig | undefined): (agent: GuardAgent) => string => {
  const entries: Array<{ text: (input: { agent?: GuardAgent }) => string }> = []
  registerPrompt(asContext({
    systemPrompt: {
      context: (entry: { text: (input: { agent?: GuardAgent }) => string }) => {
        entries.push(entry)
        return () => {}
      },
    },
  }), getModels)
  assert.equal(entries.length, 1)
  return agent => entries[0]!.text({ agent })
}

test('根配置：presetModels 默认空对象且是 volatile 键；合法条目 trim 保留，坏条目/非对象/未知预设不拖累其它根配置', () => {
  const defaults = kernelConfigSchema.parse({})
  assert.deepEqual(defaults.presetModels, {})
  const parsed = kernelConfigSchema.parse({
    protectDefaultBranch: false,
    idleWatchdog: false,
    presetModels: {
      'orch-executor': { provider: ' acme ', model: ' large ', reasoningEffort: ' high ' },
      'orch-sentinel': { provider: 'acme', model: 'small' },
      'orch-planner': { provider: 'acme' },
      'orch-explorer': { provider: 42, model: 'm' },
      'standard': { provider: 'x', model: 'y' },
    },
  })
  assert.equal(parsed.protectDefaultBranch, false, '单条 presetModels 坏数据不得让其它根配置回落')
  assert.equal(parsed.idleWatchdog, false)
  assert.deepEqual(parsed.presetModels['orch-executor'], { provider: 'acme', model: 'large', reasoningEffort: 'high' })
  assert.deepEqual(parsed.presetModels['orch-sentinel'], { provider: 'acme', model: 'small' })
  assert.equal(parsed.presetModels['orch-explorer'], undefined, '字段类型不对的条目按继承忽略')
  assert.equal(Object.hasOwn(parsed.presetModels, 'standard'), false, '不支持的预设键不进入运行时配置')

  const odd = kernelConfigSchema.parse({ protectDefaultBranch: false, presetModels: 'not-an-object' })
  assert.equal(odd.protectDefaultBranch, false, 'presetModels 非对象不得让整份配置回落默认')
  assert.deepEqual(odd.presetModels, {})

  const dict = Config.dict as Record<string, { meta?: { default?: unknown; volatile?: boolean } }>
  assert.equal(dict.presetModels?.meta?.volatile, true, 'presetModels 必须可热更新')
  assert.deepEqual(dict.presetModels?.meta?.default, {})
})

test('协调者指引：无配置或只有空/不完整/不支持预设时不改变既有 prompt', () => {
  const repo = repoWithState()
  const agent = coordinatorOf(repo)
  const ctx = asContext({})
  const base = renderStatusCard(ctx, activeState(), 'orch-coordinator', agent)
  assert.ok(base.length > 0)
  const none = registerText(undefined)
  assert.equal(none(agent), base, '未提供模型配置读取时保持原状')
  const empty = registerText(() => ({}))
  assert.equal(empty(agent), base)
  const unrelated = registerText(() => ({
    'orch-assistant': { provider: 'prov-assistant', model: 'model-assistant' },
    'orch-coordinator': { provider: 'prov-coord', model: 'model-coord' },
    'orch-sentinel': { provider: 'prov-sentinel', model: 'model-sentinel' },
    'standard': { provider: 'prov-standard', model: 'model-standard' },
    'orch-verifier': { provider: 'prov-verifier-only' },
    'orch-explorer': { provider: '   ', model: '   ', reasoningEffort: 'high' },
  }))
  const text = unrelated(agent)
  assert.equal(text, base, '不支持/不完整的路由不得注入或泄漏进协调者 prompt')
  for (const leaked of ['prov-assistant', 'prov-coord', 'prov-sentinel', 'prov-standard', 'prov-verifier-only', 'reasoning_effort']) {
    assert.equal(text.includes(leaked), false, `不应泄漏 ${leaked}`)
  }
})

test('协调者指引：仅列已配置且 provider/model 成对的受管预设，effort 为空则省略并提示参数名与失败不得声称成功', () => {
  const repo = repoWithState()
  const agent = coordinatorOf(repo)
  const models: PresetModelsConfig = {
    'orch-explorer': { provider: 'prov-explorer', model: 'model-explorer', reasoningEffort: 'max' },
    'orch-planner': { provider: 'prov-planner', model: 'model-planner' },
    'orch-executor': { provider: 'prov-exec', model: 'model-exec', reasoningEffort: '  ' },
    'orch-verifier': { provider: 'prov-verifier-only' },
    'orch-sentinel': { provider: 'prov-sentinel', model: 'model-sentinel' },
  }
  const text = registerText(() => models)(agent)
  const base = renderStatusCard(asContext({}), activeState(), 'orch-coordinator', agent)
  assert.notEqual(text, base, '已配置受管预设时必须追加路由指引')
  assert.ok(text.startsWith(base), '既有状态卡保持不变，只在后附加路由指引')
  const guide = text.slice(base.length)
  for (const value of ['prov-explorer', 'model-explorer', 'max', 'prov-planner', 'model-planner', 'prov-exec', 'model-exec']) {
    assert.ok(guide.includes(value), `指引缺少 ${value}`)
  }
  assert.ok(guide.includes('subagent'))
  assert.ok(guide.includes('reasoning_effort'), '工具参数必须是 snake_case')
  assert.ok(guide.includes('provider') && guide.includes('model'))
  assert.equal(text.includes('reasoningEffort'), false, '不得把 camelCase 字段名当 subagent 工具参数')
  assert.match(guide, /授权/)
  assert.match(guide, /拒绝/)
  assert.match(guide, /(不得|不要|不能)[^。\n]*声称/)
  const lineOf = (value: string): string => guide.split('\n').find(line => line.includes(value)) ?? ''
  assert.ok(lineOf('prov-explorer').includes('reasoning_effort') && lineOf('prov-explorer').includes('max'))
  assert.equal(lineOf('prov-planner').includes('reasoning_effort'), false, 'effort 为空时该预设行不列 reasoning_effort')
  assert.equal(lineOf('prov-exec').includes('reasoning_effort'), false, 'effort 空白视为空，不列 reasoning_effort')
  assert.equal(guide.includes('prov-verifier-only'), false, 'provider/model 不成对的预设按继承省略')
  assert.equal(guide.includes('prov-sentinel'), false, 'sentinel 不由 subagent 派发，不应出现在协调者指引')
})

test('协调者指引：只对协调者注入，不污染其它预设；每步重算，配置变化即时生效', () => {
  const repo = repoWithState()
  let models: PresetModelsConfig = {}
  const textOf = registerText(() => models)
  const coordinator = coordinatorOf(repo)
  const base = renderStatusCard(asContext({}), activeState(), 'orch-coordinator', coordinator)
  assert.equal(textOf(coordinator), base)

  models = { 'orch-executor': { provider: 'dyn-prov-1', model: 'dyn-model-1', reasoningEffort: 'high' } }
  const configured = textOf(coordinator)
  assert.ok(configured.includes('dyn-prov-1') && configured.includes('dyn-model-1') && configured.includes('high'))

  for (const preset of ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier', 'orch-sentinel', 'orch-assistant']) {
    const other = { id: `${preset}-1`, session: { id: `${preset}-1`, header: { agentPreset: preset, cwd: repo } } }
    const text = textOf(other)
    assert.equal(text.includes('dyn-prov-1'), false, `${preset} 不应拿到协调者模型指引`)
    assert.equal(text.includes('reasoning_effort'), false, `${preset} 不应拿到协调者模型指引`)
  }
  const standard = textOf({ id: 's-1', session: { id: 's-1', header: { agentPreset: 'standard', cwd: repo } } })
  assert.equal(standard, '')

  models = { 'orch-planner': { provider: 'dyn-prov-2', model: 'dyn-model-2' } }
  const switched = textOf(coordinator)
  assert.ok(switched.includes('dyn-prov-2') && switched.includes('dyn-model-2'))
  assert.equal(switched.includes('dyn-prov-1'), false, '去掉的配置不得残留')
  models = {}
  assert.equal(textOf(coordinator), base, '清空配置后恢复原 prompt')
})
