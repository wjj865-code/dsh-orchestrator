import test from 'node:test'
import assert from 'node:assert/strict'

import { changelogHeadVersion, collectVersionProblems } from '../../scripts/check-version.ts'

test('版本口径：README 漂移 / CHANGELOG 落后 / files 缺 CHANGELOG 都能被报出来', () => {
  const problems = collectVersionProblems({ pkg: { version: '0.20.1', files: ['index.js'] }, readme: '当前 `0.19.1`\n@wjj865-code/dsh-orchestrator@0.19.1', changelog: '# Changelog\n\n## 0.19.2（2026-11-17）\n' })
  assert.equal(problems.length, 4); const text = problems.join('\n')
  assert.match(text, /README\.md:1/); assert.match(text, /README\.md:2/); assert.match(text, /CHANGELOG\.md 首条版本/); assert.match(text, /files 没包含 CHANGELOG\.md/)
  assert.equal(changelogHeadVersion('# Changelog\n\n没有版本标题\n'), undefined)
})
