import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, cabinPath, inject, name } from '../../src/host/cabin.ts'
import { asContext } from '../helpers.ts'

const useHome = (t: TestContext): string => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-cabin-')), previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    rmSync(root, { recursive: true, force: true })
  })
  return root
}

test('模块名与注入契约', () => {
  assert.equal(name, 'dsh-orchestrator-cabin'); assert.deepEqual(inject, ['workspaceRegistry'])
})

test('cabinPath 跟随 DSH_HOME，缺省落到 ~/.dsh', () => {
  assert.equal(cabinPath({ DSH_HOME: 'C:\\dsh-home' }, 'C:\\Users\\x'), join('C:\\dsh-home', 'state', 'orchestrator', 'workspace')); assert.equal(cabinPath({}, 'C:\\Users\\x'), join('C:\\Users\\x', '.dsh', 'state', 'orchestrator', 'workspace'))
})

test('apply 建目录并登记指挥舱，重复调用不重复创建；查询只返回唯一登记 ID，多工作区共用该目录时拒绝', async t => {
  const root = useHome(t), dir = join(root, 'state', 'orchestrator', 'workspace'); const rows: Array<{ id: string; title?: string; path: string }> = []
  let creates = 0, ambiguous = false, getCabin: (() => Promise<Response>) | undefined
  const registry = {
    async resolveByPath(path: string) { return rows.find(row => row.path === path) }, async create(path: string, title?: string) { creates += 1; const workspace = { id: 'ws-cabin', title, path }; rows.push(workspace); return workspace },
    findByMainDirectory: async (directory: string) => directory === dir
      ? [{ id: 'ws-cabin' }, ...(ambiguous ? [{ id: 'other-workspace' }] : [])] : [],
  }
  const connection = { fetch: { register: (route: { fetch: () => Promise<Response> }) => { getCabin = route.fetch } } }
  const ctx = { workspaceRegistry: registry, inject: (_services: string[], register: (scope: object) => void) => register({ connection, workspaceRegistry: registry }) }
  await apply(asContext(ctx)); assert.ok(existsSync(dir)); assert.deepEqual(rows, [{ id: 'ws-cabin', title: '指挥舱', path: dir }]); await apply(asContext(ctx)); assert.equal(creates, 1); assert.ok(getCabin); const response = await getCabin()
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { workspaceId: 'ws-cabin' })
  ambiguous = true
  assert.equal((await getCabin()).status, 409)
})

test('apply 失败只告警，不抛出', async t => {
  useHome(t)
  const warnings: string[] = []
  await apply(asContext({
    workspaceRegistry: { async resolveByPath() { return undefined }, async create() { throw new Error('storage offline') } }, logger: { warn: (message: string) => warnings.push(message) },
  }))
  assert.equal(warnings.length, 1); assert.match(warnings[0] ?? '', /storage offline/)
})
