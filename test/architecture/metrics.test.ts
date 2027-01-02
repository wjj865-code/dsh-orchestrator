import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import {
  BaselineSchema, checkAgainstBaseline, classifyJsonSites, collectMetrics, jsonParseProblems, writeBaselineUpdate,
} from '../../scripts/check-metrics.ts'
import { ROOT } from '../../scripts/lib.ts'
import { tempDir } from '../helpers.ts'

const real = collectMetrics().baseline
const snippetA = 'const parsed = stateSchema.safeParse(JSON.parse(text))'
const snippetB = 'const value = JSON.parse(line)'

test('当前源码与已提交度量基线一致且 JSON.parse 全部已分类', () => {
  const baseline = BaselineSchema.parse(JSON.parse(readFileSync(join(ROOT, 'test/architecture/metrics-baseline.json'), 'utf8')))
  assert.ok(baseline.jsonParse.sites.every(site => site.snippet.trim() !== ''))
  assert.equal(real.jsonParse.unvalidatedCount, 0)
  assert.deepEqual(checkAgainstBaseline(real, baseline), [])
})

test('上方插行只改行号时按 snippet 一对一继承原分类与审核理由', () => {
  const previous = [
    { file: 'src/a.ts', line: 10, snippet: snippetA, classification: 'validated' as const, reason: 'zod 校验' },
    { file: 'src/a.ts', line: 20, snippet: snippetB, classification: 'best-effort' as const, reason: '失败降级' },
  ]
  const sites = classifyJsonSites([
    { file: 'src/a.ts', line: 35, snippet: snippetB },
    { file: 'src/a.ts', line: 25, snippet: snippetA },
  ], previous)
  assert.deepEqual(sites.map(site => [site.line, site.classification, site.reason]), [
    [35, 'best-effort', '失败降级'],
    [25, 'validated', 'zod 校验'],
  ])
  assert.deepEqual(jsonParseProblems(sites), [])
})

test('同一行改成未校验 JSON.parse（snippet 变化）不继承原 validated 分类', () => {
  const previous = [{ file: 'src/a.ts', line: 107, snippet: snippetA, classification: 'validated' as const, reason: 'zod 校验' }]
  const sites = classifyJsonSites([{ file: 'src/a.ts', line: 107, snippet: 'const parsed = { data: JSON.parse(text) }' }], previous)
  assert.equal(sites[0]?.classification, 'unclassified')
  assert.equal(jsonParseProblems(sites).length, 1)
})

test('同一 snippet 新增第二处时只有第一处继承分类，其余保持未分类', () => {
  const previous = [{ file: 'src/a.ts', line: 20, snippet: snippetB, classification: 'validated' as const, reason: 'zod 校验' }]
  const sites = classifyJsonSites([
    { file: 'src/a.ts', line: 20, snippet: snippetB },
    { file: 'src/a.ts', line: 20, snippet: snippetB },
  ], previous)
  assert.deepEqual(sites.map(site => site.classification), ['validated', 'unclassified'])
  assert.equal(jsonParseProblems(sites).length, 1)
})

test('check-metrics 基线写入拒绝未分类 JSON.parse 且不破坏已有文件', () => {
  const dir = tempDir('orch-metrics-gate-')
  try {
    const target = join(dir, 'metrics-baseline.json')
    assert.equal(writeBaselineUpdate(real, target), true)
    const before = readFileSync(target, 'utf8')
    const unclassified = { ...real.jsonParse.sites[0]!, classification: 'unclassified' as const, line: 999 }
    const tampered = { ...real, jsonParse: { sites: [unclassified, ...real.jsonParse.sites.slice(1)], unvalidatedCount: 0 } }
    assert.equal(writeBaselineUpdate(tampered, target), false)
    assert.equal(readFileSync(target, 'utf8'), before)
    const absent = join(dir, 'absent.json')
    assert.equal(writeBaselineUpdate(tampered, absent), false)
    assert.equal(existsSync(absent), false)
    assert.ok(checkAgainstBaseline(tampered, real).some(problem => problem.includes('JSON.parse 未分类')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
