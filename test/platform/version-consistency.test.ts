import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { changelogHeadVersion, collectVersionProblems, readmeVersionPoints } from '../../scripts/check-version.ts'
const read = (name: string) => readFile(new URL(`../../${name}`, import.meta.url), 'utf8')
const pkg = async () => JSON.parse(await read('package.json'))
test('版本口径：仓库当前三处一致，且 CHANGELOG 随包发布', async () => {
  assert.deepEqual(collectVersionProblems({ pkg: await pkg(), readme: await read('README.md'), changelog: await read('CHANGELOG.md') }), [])
})
test('版本口径：README 定位行与每处安装命令都纳入点位，CHANGELOG 首条只认版本标题', () => {
  const points = readmeVersionPoints('当前 `1.2.3`\n装 @wjj865-code/dsh-orchestrator@1.2.3\n再装 @wjj865-code/dsh-orchestrator@1.2.4')
  assert.deepEqual(points.map(point => [point.version, point.line]), [['1.2.3', 1], ['1.2.3', 2], ['1.2.4', 3]]); assert.deepEqual([changelogHeadVersion('# Changelog\n\n## 0.20.1（2026-11-17）\n'), changelogHeadVersion('# Changelog\n\n没有版本标题\n')], ['0.20.1', undefined])
})
test('版本口径：README 漂移 / CHANGELOG 落后 / files 缺 CHANGELOG 都能被报出来', () => {
  const problems = collectVersionProblems({ pkg: { version: '0.20.1', files: ['index.js'] }, readme: '当前 `0.19.1`\n@wjj865-code/dsh-orchestrator@0.19.1', changelog: '# Changelog\n\n## 0.19.2（2026-11-17）\n' })
  assert.equal(problems.length, 4); const text = problems.join('\n')
  assert.match(text, /README\.md:1/); assert.match(text, /README\.md:2/); assert.match(text, /CHANGELOG\.md 首条版本/); assert.match(text, /files 没包含 CHANGELOG\.md/)
})
