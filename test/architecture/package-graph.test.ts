import test from 'node:test'
import assert from 'node:assert/strict'
import { collectBoundaries } from '../../scripts/check-boundaries.ts'
import { PACKAGES, PACKAGE_DEPS } from '../../scripts/package-map.ts'
import type { PackageName } from '../../scripts/package-map.ts'

const report = collectBoundaries(); const rank = new Map<PackageName, number>(PACKAGES.map((name, index) => [name, index]))
type Edge = (typeof report.edges)[number] & { from: PackageName; to: PackageName }
const edges = report.edges.filter((edge): edge is Edge => edge.from !== undefined && edge.to !== undefined && edge.from !== edge.to)

test('值级 import 约束：root → kernel 单向、无越层、无 stale', () => {
  assert.ok(edges.length > 0, '扫描不到任何跨包 import，说明项目解析没跑起来')
  const violations = edges.filter(edge => !PACKAGE_DEPS[edge.from].includes(edge.to) || (rank.get(edge.to) ?? -1) >= (rank.get(edge.from) ?? -1)).map(edge => `${edge.file}:${edge.line} ${edge.from} → ${edge.to}（${edge.specifier}）不在允许依赖里或违反层级顺序`)
  assert.deepEqual(violations, []); assert.deepEqual(edges.filter(edge => edge.from === 'kernel' && edge.to === 'root'), [], 'kernel 不得反向依赖 root'); assert.deepEqual(report.stale, [], '没有解析不到的相对 import 或文件路径')
})
