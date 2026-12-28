import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ROOT } from '../../scripts/lib.ts'

const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as {
  dependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
}

test('安装编排插件不要求安装独立记忆插件', () => {
  for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies'] as const) {
    assert.equal(pkg[field]?.['dsh-auto-memory'], undefined, field)
  }
})
