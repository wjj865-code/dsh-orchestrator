import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { Config, kernelConfigSchema } from '../../src/index.ts'
import type { PresetModelsConfig } from '../../src/prompt/preset-models.ts'
import { registerPrompt, renderStatusCard } from '../../src/prompt/prompt.ts'
import type { GuardAgent } from '../../src/guard/guards.ts'
import { defaultState, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import { asContext, tempDir } from '../helpers.ts'

const activeState = () => ({ ...defaultState(1), active: true, phase: 'execute' as const })
const repoWithState = (): string => { const repo = join(tempDir('orch-preset-models-'), 'repo'); mkdirSync(join(repo, '.git'), { recursive: true }); writeStateAt(stateFileForRoot(repo), activeState()); return repo }
const coordinatorOf = (repo: string): GuardAgent => ({ id: 'c-1', session: { id: 'c-1', header: { agentPreset: 'orch-coordinator', cwd: repo } } })
const registerText = (getModels?: () => PresetModelsConfig | undefined): ((agent: GuardAgent) => string) => {
  let text: (input: { agent?: GuardAgent }) => string = () => ''
  registerPrompt(asContext({ systemPrompt: { context: (entry: { text: typeof text }) => { text = entry.text; return () => {} } } }), getModels); return agent => text({ agent })
}
test('根配置：presetModels 默认空对象且是 volatile 键；合法条目 trim 保留，坏条目/非对象/未知预设不拖累其它根配置', () => {
  assert.deepEqual(kernelConfigSchema.parse({}).presetModels, {})
  const parsed = kernelConfigSchema.parse({ protectDefaultBranch: false, idleWatchdog: false, presetModels: {
    'orch-executor': { provider: ' acme ', model: ' large ', reasoningEffort: ' high ' }, 'orch-sentinel': { provider: 'acme', model: 'small' }, 'orch-planner': { provider: 'acme' }, 'orch-explorer': { provider: 42, model: 'm' }, 'standard': { provider: 'x', model: 'y' },
  } })
  assert.deepEqual(parsed.presetModels, { 'orch-executor': { provider: 'acme', model: 'large', reasoningEffort: 'high' }, 'orch-sentinel': { provider: 'acme', model: 'small' }, 'orch-planner': { provider: 'acme' } })
  assert.deepEqual([parsed.protectDefaultBranch, parsed.idleWatchdog], [false, false], '单条 presetModels 坏数据不得让其它根配置回落')
  const odd = kernelConfigSchema.parse({ protectDefaultBranch: false, presetModels: 'not-an-object' }); assert.deepEqual([odd.protectDefaultBranch, odd.presetModels], [false, {}], 'presetModels 非对象不得让整份配置回落默认')
  const dict = Config.dict as Record<string, { meta?: { default?: unknown; volatile?: boolean } }>; assert.deepEqual([dict.presetModels?.meta?.volatile, dict.presetModels?.meta?.default], [true, {}], 'presetModels 必须可热更新')
})
test('协调者指引：仅列 provider/model 成对的受管预设并省略空 effort，无/坏配置不改变既有 prompt，参数名用 snake_case', () => {
  const repo = repoWithState(), agent = coordinatorOf(repo), base = renderStatusCard(activeState(), 'orch-coordinator')
  assert.ok(base.length > 0)
  const unrelated = { 'orch-assistant': { provider: 'prov-assistant', model: 'model-assistant' }, 'orch-coordinator': { provider: 'prov-coord', model: 'model-coord' }, 'orch-sentinel': { provider: 'prov-sentinel', model: 'model-sentinel' }, 'standard': { provider: 'prov-standard', model: 'model-standard' }, 'orch-verifier': { provider: 'prov-verifier-only' }, 'orch-explorer': { provider: '   ', model: '   ', reasoningEffort: 'high' } }
  assert.deepEqual([registerText(undefined)(agent), registerText(() => ({}))(agent), registerText(() => unrelated)(agent)], [base, base, base], '未配置/空配置/不支持或不完整的路由不改变协调者 prompt')
  const models: PresetModelsConfig = { 'orch-explorer': { provider: 'prov-explorer', model: 'model-explorer', reasoningEffort: 'max' }, 'orch-planner': { provider: 'prov-planner', model: 'model-planner' }, 'orch-executor': { provider: 'prov-exec', model: 'model-exec', reasoningEffort: '  ' }, 'orch-verifier': { provider: 'prov-verifier-only' }, 'orch-sentinel': { provider: 'prov-sentinel', model: 'model-sentinel' } }
  const text = registerText(() => models)(agent); assert.ok(text.startsWith(base) && text.length > base.length, '既有状态卡保持不变，只在后附加路由指引')
  const guide = text.slice(base.length)
  for (const value of ['prov-explorer', 'model-explorer', 'max', 'prov-planner', 'model-planner', 'prov-exec', 'model-exec']) assert.ok(guide.includes(value), `指引缺少 ${value}`)
  assert.ok(guide.includes('subagent') && guide.includes('reasoning_effort') && guide.includes('provider') && guide.includes('model')); assert.equal(text.includes('reasoningEffort'), false, '不得把 camelCase 字段名当 subagent 工具参数')
  const lineOf = (value: string): string => guide.split('\n').find(line => line.includes(value)) ?? ''
  assert.ok(lineOf('prov-explorer').includes('reasoning_effort') && lineOf('prov-explorer').includes('max')); assert.equal(lineOf('prov-planner').includes('reasoning_effort'), false, 'effort 为空时该预设行不列 reasoning_effort')
  assert.equal(lineOf('prov-exec').includes('reasoning_effort'), false, 'effort 空白视为空，不列 reasoning_effort'); assert.equal(guide.includes('prov-verifier-only') || guide.includes('prov-sentinel'), false, '不成对预设按继承省略；sentinel 不由 subagent 派发')
})
test('协调者指引：只对协调者注入，不污染其它预设；每步重算，配置变化即时生效', () => {
  const repo = repoWithState(), coordinator = coordinatorOf(repo), base = renderStatusCard(activeState(), 'orch-coordinator')
  let models: PresetModelsConfig = {}; const textOf = registerText(() => models); assert.equal(textOf(coordinator), base)
  models = { 'orch-executor': { provider: 'dyn-prov-1', model: 'dyn-model-1', reasoningEffort: 'high' } }; const configured = textOf(coordinator); assert.ok(configured.includes('dyn-prov-1') && configured.includes('dyn-model-1') && configured.includes('high'))
  for (const preset of ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier', 'orch-sentinel', 'orch-assistant']) {
    const text = textOf({ id: `${preset}-1`, session: { id: `${preset}-1`, header: { agentPreset: preset, cwd: repo } } }); assert.equal(text.includes('dyn-prov-1') || text.includes('reasoning_effort'), false, `${preset} 不应拿到协调者模型指引`)
  }
  assert.equal(textOf({ id: 's-1', session: { id: 's-1', header: { agentPreset: 'standard', cwd: repo } } }), '')
  models = { 'orch-planner': { provider: 'dyn-prov-2', model: 'dyn-model-2' } }; const switched = textOf(coordinator); assert.ok(switched.includes('dyn-prov-2') && switched.includes('dyn-model-2') && !switched.includes('dyn-prov-1'), '去掉的配置不得残留')
  models = {}; assert.equal(textOf(coordinator), base, '清空配置后恢复原 prompt')
})
