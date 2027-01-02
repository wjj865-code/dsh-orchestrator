import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../../scripts/lib.ts'
import { ContractBaselineSchema, collectContract, compareContracts, loadContractMigrations, parseContractMigrations, partitionWaived } from '../../scripts/check-contracts.ts'
import type { ContractBaseline } from '../../scripts/check-contracts.ts'

const baseline = ContractBaselineSchema.parse(JSON.parse(readFileSync(join(ROOT, 'test/architecture/contract-baseline.json'), 'utf8'))); const current = collectContract()

test('篡改契约会被逐项检出', () => {
  const cases: Array<[string, ContractBaseline, string[]]> = [
    ['exports 键消失', { ...current, exports: { ...current.exports, keys: current.exports.keys.filter(key => key !== '.') } }, ['exports 键']],
    ['plugin inject 变化', { ...current, plugin: { ...current.plugin, inject: [...current.plugin.inject, 'unexpected'] } }, ['plugin.inject']],
    ['独立哨兵插件 inject 变化', { ...current, sentinelPlugin: { ...current.sentinelPlugin, inject: ['loader'] } }, ['sentinelPlugin.inject']],
    ['独立哨兵插件 Config 变化', { ...current, sentinelPlugin: { ...current.sentinelPlugin, configExport: 'missing' } }, ['sentinelPlugin.Config']],
    ['必备资产缺失', { ...current, files: { ...current.files, entries: current.files.entries.filter(entry => entry !== 'icon.svg') }, assetsMissing: [...current.assetsMissing, 'icon.svg'] }, ['必备资产', '不存在']],
  ]
  for (const [label, tampered, fragments] of cases) { const problems = compareContracts(baseline, tampered); for (const fragment of fragments) assert.ok(problems.some(problem => problem.includes(fragment)), `${label}：${fragment}`) }
})

test('登记修订只豁免对应契约面，不可修订面不能登记', () => {
  const tampered: ContractBaseline = { ...current, skills: { names: current.skills.names.filter(name => name !== 'coordinator/orch-plan') }, plugin: { ...current.plugin, inject: [...current.plugin.inject, 'unexpected'] } }
  const { problems, waived } = partitionWaived(compareContracts(baseline, tampered), loadContractMigrations())
  assert.deepEqual(waived.map(entry => entry.label), ['随包技能名']); assert.ok(problems.some(problem => problem.includes('plugin.inject')))
  assert.throws(() => parseContractMigrations({ version: 1, entries: [{ label: 'package.name', reason: '想靠登记豁免改包名' }] }), /不可修订/)
})
