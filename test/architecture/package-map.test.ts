import test from 'node:test'
import assert from 'node:assert/strict'
import { PACKAGES, PACKAGE_DEPS, packageOf } from '../../scripts/package-map.ts'
import type { PackageName } from '../../scripts/package-map.ts'
test('路径归类：src/** 归内核，入口与发布资产归根包，未知路径返回 undefined', () => {
  const cases: Array<[string, PackageName | undefined]> = [
    ['src/index.ts', 'kernel'], ['src/guard/state.ts', 'kernel'], ['src/guard/guards.ts', 'kernel'], ['preset-tools.ts', 'root'], ['cordis.patch.yml', 'root'], ['package.json', 'root'], ['skills/coordinator/orch-plan/SKILL.md', 'root'], ['scripts/check-docs.ts', 'root'], ['test/kernel/index.test.ts', 'root'], ['docs/ARCHITECTURE.md', 'root'],
    ['index.ts', undefined], ['packages/kernel/src/state.ts', undefined], ['client/src/logic.ts', undefined], ['../outside.ts', undefined],
  ]
  for (const [path, expected] of cases) assert.equal(packageOf(path), expected, path)
})
test('包依赖层级单调：依赖只指向更早的包', () => {
  const order = new Map(PACKAGES.map((name, index) => [name, index])); for (const name of PACKAGES) for (const dep of PACKAGE_DEPS[name]) assert.ok((order.get(dep) ?? -1) < (order.get(name) ?? -1), `${name} 不得依赖 ${dep}`)
})
