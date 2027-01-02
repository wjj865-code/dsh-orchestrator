import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { archiveProblems, collectProblems } from '../../scripts/check-docs.ts'
import { SOURCE_TEXT_READERS, collectTestHygieneProblems } from '../../scripts/check-tests.ts'
import { tempDir } from '../helpers.ts'

test('阶段产物目录被跟踪时报告，普通文档与源码不报', () => {
  assert.deepEqual(archiveProblems(['README.md', 'docs/CONFIG.md', 'src/index.ts']), [])
  const problems = archiveProblems(['reports/a.md', 'docs/probes/x.mjs', 'docs/superpowers/plans/p.md', 'docs/CONFIG.md'])
  assert.equal(problems.length, 1)
  assert.match(problems[0] ?? '', /3 个被跟踪的阶段产物/)
})

test('git 跟踪的 reports 文件让文档门禁失败，未跟踪的不算', () => {
  const root = tempDir('orch-hygiene-archive-')
  try {
    mkdirSync(join(root, 'docs'))
    mkdirSync(join(root, 'reports'))
    writeFileSync(join(root, 'package.json'), '{}')
    writeFileSync(join(root, 'README.md'), '# dsh-orchestrator\n\n让多个 AI 分工写代码。\n\n兼容基线 DSH 0.4.0-rc.1；安装 `@wjj865-code/dsh-orchestrator@4.1.0` 后三分钟跑通。\n')
    writeFileSync(join(root, 'reports', 'run.md'), 'x\n')
    assert.deepEqual(collectProblems(root).problems, [])
    execFileSync('git', ['init', '-q'], { cwd: root })
    execFileSync('git', ['add', 'reports/run.md'], { cwd: root })
    const problems = collectProblems(root).problems
    assert.equal(problems.length, 1)
    assert.match(problems[0] ?? '', /阶段产物/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('跳过、占位与白名单外源码读取会被报告，白名单与普通读取不报', () => {
  const problems = collectTestHygieneProblems([
    {
      path: 'test/kernel/x.test.ts',
      text: [
        ['test', ".skip('a', () => {})"].join(''),
        '// TODO: b',
        ['const t = readFile', "Sync(new URL('../../src/x.ts', import.meta.url), 'utf8')"].join(''),
        '',
      ].join('\n'),
    },
    {
      path: SOURCE_TEXT_READERS[0] ?? '',
      text: ['const s = readFile', "Sync(PATCH_FILE, 'utf8')", 'const k = readFile', "Sync(new URL('../../skills/a/SKILL.md', import.meta.url), 'utf8')"].join('\n') + '\n',
    },
    {
      path: 'test/kernel/clean.test.ts',
      text: "test('a', () => { assert.equal(1, 1) })\nconst j = readFileSync('package.json', 'utf8')\n",
    },
  ])
  assert.equal(problems.length, 3)
  assert.match(problems[0] ?? '', /test\/kernel\/x\.test\.ts:1/)
  assert.match(problems[1] ?? '', /test\/kernel\/x\.test\.ts:2/)
  assert.match(problems[2] ?? '', /test\/kernel\/x\.test\.ts:3/)
})
