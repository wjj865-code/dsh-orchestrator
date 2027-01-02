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
    mkdirSync(join(root, 'docs'), { recursive: true }); writeFileSync(join(root, 'README.md'), '# fixture\n'); writeFileSync(join(root, 'AGENTS.md'), '# fixture\n'); writeFileSync(join(root, 'docs', 'guide.md'), body)
    for (const file of files) { mkdirSync(dirname(join(root, file)), { recursive: true }); writeFileSync(join(root, file), '') }
    return findDeadRefs(root).map(({ doc, line, ref }) => ({ doc, line, ref }))
  } finally { rmSync(root, { recursive: true, force: true }) }
}
const byLine = (body: string, files?: string[]) => deadRefsFor(body, files).map(({ line, ref }) => ({ line, ref }))

test('仓库根 .ts 引用：失效报告且行号后缀不参与比较；存在文件、上游包路径与裸文件名不误报', () => {
  const dead = deadRefsFor(['# 指南', '', '见 `src/dead.ts`、`src/dead-range.ts:60-64,168-174` 与 [旧测试](test/client/old.test.ts:60-64,168-174)。', '存在：`src/live.ts:12`。', ''].join('\n'), ['src/live.ts'])
  assert.deepEqual(dead.map(({ ref }) => ref).sort(), ['src/dead-range.ts', 'src/dead.ts', 'test/client/old.test.ts'])
  assert.ok(dead.every(({ doc, line }) => doc === 'docs/guide.md' && line === 3))
  assert.deepEqual(deadRefsFor(['`dsh-api-session-controller/src/types.ts:211-282`、`dsh-tools/src/index.ts`、`@deepseek-ai/dsh-tools/src/index.ts`', '`watchdog.ts`、`index.ts` 与 [上游](dsh-tools/src/index.ts)', ''].join('\n')), [])
})

test('docrefs:history 块与同一行的成对标记只豁免各自范围，其后失效引用仍报告', () => {
  assert.deepEqual(byLine(['# 档案', '', '<!-- docrefs:history:start -->', '', '当时引用 `src/old.ts`、`scripts/old.mjs` 与 [旧文](test/old.test.ts)。', '', '<!-- docrefs:history:end -->', '', '当前引用 `src/still-dead.ts`。', ''].join('\n')), [{ line: 9, ref: 'src/still-dead.ts' }])
  assert.deepEqual(byLine(['旧 `test/client/old.test.ts:217-285` <!-- docrefs:history:start --><!-- docrefs:history:end -->', '当前 `src/current.ts`', ''].join('\n')), [{ line: 2, ref: 'src/current.ts' }])
})

test('.js/.mjs 行为保持：失效的 .js 报告，存在的 .mjs 与 dist/lib 构建产物忽略', () => {
  assert.deepEqual(deadRefsFor(['失效 `src/gone.js`；存在 `scripts/tool.mjs`；构建产物 `dist/client.js` 与 `lib/index.mjs`。', ''].join('\n'), ['scripts/tool.mjs']).map(({ ref }) => ref), ['src/gone.js'])
})
