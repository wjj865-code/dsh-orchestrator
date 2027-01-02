import test from 'node:test'
import assert from 'node:assert/strict'
import { packageOf } from '../../scripts/package-map.ts'
import type { PackageName } from '../../scripts/package-map.ts'
test('路径归类：src/** 归内核，入口与发布资产归根包，未知路径返回 undefined', () => {
  const cases: Array<[string, PackageName | undefined]> = [
    ['src/index.ts', 'kernel'], ['src/guard/state.ts', 'kernel'], ['src/guard/guards.ts', 'kernel'], ['preset-tools.ts', 'root'], ['cordis.patch.yml', 'root'], ['package.json', 'root'], ['skills/coordinator/orch-plan/SKILL.md', 'root'], ['scripts/check-docs.ts', 'root'], ['test/kernel/index.test.ts', 'root'], ['docs/ARCHITECTURE.md', 'root'],
    ['index.ts', undefined], ['packages/kernel/src/state.ts', undefined], ['client/src/logic.ts', undefined], ['../outside.ts', undefined],
  ]
  for (const [path, expected] of cases) assert.equal(packageOf(path), expected, path)
})
