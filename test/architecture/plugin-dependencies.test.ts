import test from 'node:test'
import assert from 'node:assert/strict'; import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../../scripts/lib.ts'
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>
test('安装编排插件不要求安装独立记忆插件', () => {
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies']) assert.equal(pkg[field]?.['dsh-auto-memory'], undefined, field)
})
