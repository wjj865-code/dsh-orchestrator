import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { findDeadRefs } from '../../scripts/check-docrefs.ts'
import { tempDir } from '../helpers.ts'

/** 在临时仓库里写一篇 docs/guide.md（外加可选的已存在文件），返回失效引用。 */
function deadRefsFor(body: string, files: string[] = []): Array<{ doc: string; line: number; ref: string }> {
  const root = tempDir('orch-docrefs-')
  try {
    mkdirSync(join(root, 'docs'), { recursive: true })
    writeFileSync(join(root, 'README.md'), '# fixture\n')
    writeFileSync(join(root, 'AGENTS.md'), '# fixture\n')
    writeFileSync(join(root, 'docs', 'guide.md'), body)
    for (const file of files) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), '')
    }
    return findDeadRefs(root).map(({ doc, line, ref }) => ({ doc, line, ref }))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('失效的仓库根 .ts 引用会被报告，行号与行列表后缀不参与比较', () => {
  const body = [
    '# 指南',
    '',
    '见 `src/dead.ts`、`src/dead-range.ts:60-64,168-174` 与 [旧测试](test/client/old.test.ts:60-64,168-174)。',
    '存在：`src/live.ts:12`。',
    '',
  ].join('\n')
  const failures = deadRefsFor(body, ['src/live.ts'])
  assert.deepEqual(failures.map(({ ref }) => ref).sort(), ['src/dead-range.ts', 'src/dead.ts', 'test/client/old.test.ts'])
  assert.ok(failures.every(({ doc, line }) => doc === 'docs/guide.md' && line === 3))
})

test('上游包路径与裸文件名不是仓库文件，不检查', () => {
  const body = [
    '`dsh-api-session-controller/src/types.ts:211-282`、`dsh-tools/src/index.ts`、`@deepseek-ai/dsh-tools/src/index.ts`',
    '`watchdog.ts`、`index.ts` 与 [上游](dsh-tools/src/index.ts)',
    '',
  ].join('\n')
  assert.deepEqual(deadRefsFor(body), [])
})

test('docrefs:history 标记内的正文豁免，标记外仍检查', () => {
  const body = [
    '# 档案',
    '',
    '<!-- docrefs:history:start -->',
    '',
    '当时引用 `src/old.ts`、`scripts/old.mjs` 与 [旧文](test/old.test.ts)。',
    '',
    '<!-- docrefs:history:end -->',
    '',
    '当前引用 `src/still-dead.ts`。',
    '',
  ].join('\n')
  assert.deepEqual(deadRefsFor(body).map(({ line, ref }) => ({ line, ref })), [{ line: 9, ref: 'src/still-dead.ts' }])
})

test('同一行的成对 docrefs:history 标记只豁免这一行', () => {
  const body = [
    '旧 `test/client/old.test.ts:217-285` <!-- docrefs:history:start --><!-- docrefs:history:end -->',
    '当前 `src/current.ts`',
    '',
  ].join('\n')
  assert.deepEqual(deadRefsFor(body).map(({ line, ref }) => ({ line, ref })), [{ line: 2, ref: 'src/current.ts' }])
})

test('.js/.mjs 行为保持：失效的 .js 报告，存在的 .mjs 与 dist/lib 构建产物忽略', () => {
  const body = [
    '失效 `src/gone.js`；存在 `scripts/tool.mjs`；构建产物 `dist/client.js` 与 `lib/index.mjs`。',
    '',
  ].join('\n')
  assert.deepEqual(deadRefsFor(body, ['scripts/tool.mjs']).map(({ ref }) => ref), ['src/gone.js'])
})
