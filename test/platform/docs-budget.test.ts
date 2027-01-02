import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { collectProblems } from '../../scripts/check-docs.ts'
import { tempDir } from '../helpers.ts'
const BUDGET = 1250
/** 生成指定总行数的 README 并返回文档门禁问题。 */
function budgetProblems(totalLines: number): string[] {
  const root = tempDir('orch-docs-budget-'); try {
    mkdirSync(join(root, 'docs')); writeFileSync(join(root, 'package.json'), '{}')
    const preamble = ['# dsh-orchestrator', '', '让多个 AI 分工写代码。', '', '兼容基线 DSH 0.4.0-rc.1；安装 `@wjj865-code/dsh-orchestrator@3.0.0` 后三分钟跑通。']; const filler = Array.from({ length: totalLines - preamble.length }, (_, index) => `正文 ${index + 1}`); writeFileSync(join(root, 'README.md'), `${[...preamble, ...filler].join('\n')}\n`)
    return collectProblems(root).problems
  } finally { rmSync(root, { recursive: true, force: true }) }
}
test('文档预算边界：恰好 1250 行通过，超 1 行报告总数、上限、超额量、最大篇与发布评审出口', () => {
  assert.deepEqual(budgetProblems(BUDGET), [])
  const problems = budgetProblems(BUDGET + 1); assert.equal(problems.length, 1)
  const problem = problems[0] ?? ''; assert.match(problem, /文档总行数 1251 超过预算 1250（多 1 行）/); assert.match(problem, /README\.md（1251 行）/); assert.match(problem, /发布评审/)
})
