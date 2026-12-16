import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectProblems } from '../../scripts/check-docs.ts'
import { tempDir } from '../helpers.ts'

const BUDGET = 1250

function budgetProblems(totalLines: number): string[] {
  const root = tempDir('orch-docs-budget-')
  try {
    mkdirSync(join(root, 'docs'))
    writeFileSync(join(root, 'package.json'), '{}')
    const preamble = [
      '# dsh-orchestrator',
      '',
      '让多个 AI 分工写代码。',
      '',
      '兼容基线 DSH 0.2.2-rc.5；安装 `@wjj865-code/dsh-orchestrator@2.0.0` 后三分钟跑通。',
    ]
    const filler = Array.from({ length: totalLines - preamble.length }, (_, index) => `正文 ${index + 1}`)
    writeFileSync(join(root, 'README.md'), `${[...preamble, ...filler].join('\n')}\n`)
    return collectProblems(root).problems
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('文档总行数恰好等于预算时通过', () => {
  assert.deepEqual(budgetProblems(BUDGET), [])
})

test('文档超出预算时报告总数、上限、超额量与最大篇，并指引发布评审而非临时抬额', () => {
  const problems = budgetProblems(BUDGET + 1)
  assert.equal(problems.length, 1)
  const problem = problems[0] ?? ''
  assert.match(problem, /文档总行数 1251 超过预算 1250（多 1 行）/)
  assert.match(problem, /README\.md（1251 行）/)
  assert.match(problem, /先删\/并重复段/)
  assert.match(problem, /发布评审时显式提额/)
  assert.match(problem, /别为过门禁临时抬预算/)
  assert.doesNotMatch(problem, /别抬预算/)
})
