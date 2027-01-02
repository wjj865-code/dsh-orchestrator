import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { MAIN_SESSION_KEY as KEY, openMain } from '../../client/src/launcher-model.ts'
import type { HostCtx } from '../../client/src/types.ts'

const PRESET = 'orch-assistant'; const CABIN = 'ws-cabin'
type State = 'idle' | 'loading' | 'ready' | 'error' | 'migration-required'
interface RowSpec { readonly id: string; readonly preset?: string | null; readonly state?: State; readonly origin?: string; readonly parentId?: string }
interface Created { readonly workspaceId?: string; readonly agentPreset?: string }
type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void; readonly value: string | undefined }
interface H {
  readonly ctx: HostCtx; readonly storage: Storage
  readonly writes: string[]; readonly opened: string[]; readonly created: Created[]; readonly projectionReads: string[]
  readonly setRows: (rows: readonly RowSpec[]) => void; readonly getRows: () => readonly RowSpec[]
  readonly setPhase: (phase: 'pending' | 'ready') => void
  readonly setArchived: (ids: readonly string[]) => void
}
interface Opts {
  readonly stored?: string; readonly rows?: readonly RowSpec[]; readonly pending?: boolean
  readonly archived?: readonly string[]; readonly failSet?: boolean
  readonly lookupCabin?: () => Response | Promise<Response>
  readonly archiveMode?: 'missing' | 'throw' | 'null' | 'empty' | 'non-array'
  readonly refresh?: (host: H) => Promise<void>; readonly projection?: (id: string, host: H) => Promise<void>
  readonly create?: (request: Created) => Promise<string>; readonly open?: (id: string, host: H) => unknown
}

function harness(options: Opts = {}): H {
  let rows = options.rows ?? [], phase: 'pending' | 'ready' = options.pending ? 'pending' : 'ready'
  let archived = options.archived ?? [], raw = options.stored
  const writes: string[] = []; const opened: string[] = []; const created: Created[] = []; const projectionReads: string[] = []
  const storage: Storage = {
    getItem: key => key === KEY ? raw ?? null : null,
    setItem: (key, value) => {
      if (key !== KEY) return
      if (options.failSet) throw new Error('quota exceeded')
      raw = value; writes.push(value)
    },
    get value() { return raw },
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { localStorage: storage } })
  globalThis.fetch = async () => options.lookupCabin?.() ?? Response.json({ workspaceId: CABIN })
  const createdIds = new Set<string>()
  let api!: H
  const snapshot = () => phase === 'pending'
    ? { phase, ids: [], byId: {}, projectionsBySession: {} }
    : {
        phase, ids: rows.map(row => row.id),
        byId: Object.fromEntries(rows.map(row => [row.id, {
          id: row.id, ...(row.origin === undefined ? {} : { origin: row.origin }), ...(row.parentId === undefined ? {} : { parentId: row.parentId }), ...(row.preset === undefined ? {} : { projectionValues: { agentPreset: row.preset } }),
        }])),
        projectionsBySession: Object.fromEntries(rows.map(row => [row.id, {
          state: row.state ?? (row.preset === undefined ? 'idle' : 'ready'), values: row.preset === undefined ? {} : { agentPreset: row.preset },
        }])),
      }
  let catalog = snapshot()
  const sessions = {
    list: { getSnapshot: () => catalog }, refresh: async () => { if (options.refresh !== undefined) await options.refresh(api); else api.setPhase('ready') }, refreshProjections: async (id: string) => { projectionReads.push(id); await options.projection?.(id, api) },
    create: async (request: Created = {}) => {
      created.push(request)
      const id = options.create !== undefined ? await options.create(request) : 'new-main'
      createdIds.add(id)
      return id
    },
  }
  const workspaces = options.archiveMode === 'missing' ? undefined : { list: { getSnapshot: () => {
    if (options.archiveMode === 'throw') throw new Error('workspaces unavailable')
    if (options.archiveMode === 'null') return null
    return options.archiveMode === 'empty' ? {} : { archivedSessionIds: options.archiveMode === 'non-array' ? null : archived }
  } } }
  api = {
    ctx: {
      get: (name: string): unknown => name === 'sessions' ? sessions : name === 'workspaces' ? workspaces : undefined,
      uiWorkspace: {
        openSession: (id: string): unknown => {
          opened.push(id)
          if (options.open !== undefined) return options.open(id, api)
          if (phase !== 'ready' || !(rows.some(row => row.id === id) || createdIds.has(id))) {
            throw new Error(`sessions.retain: unknown session ${id}`)
          }
          return undefined
        },
      },
    } as unknown as HostCtx,
    storage, writes, opened, created, projectionReads, setRows: next => { rows = next; catalog = snapshot() }, getRows: () => rows, setPhase: next => { phase = next; catalog = snapshot() }, setArchived: next => { archived = next },
  }
  return api
}

const assistant = (id: string, extra: Partial<RowSpec> = {}): RowSpec => ({ id, preset: PRESET, ...extra })
const deferred = <T,>() => {
  let resolve!: (value: T | PromiseLike<T>) => void
  return { promise: new Promise<T>(r => { resolve = r }), resolve }
}
const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
const assertPreserved = (h: H, stored: string | undefined, opened: string[] = []): void => {
  assert.equal(h.storage.value, stored); assert.deepEqual(h.writes, []); assert.equal(h.created.length, 0); assert.deepEqual(h.opened, opened)
}
const assertRetry = async (h: H, pattern = /重试/): Promise<void> => {
  const result = await openMain(h.ctx); assert.equal(result.ok, false); assert.match(result.reason ?? '', pattern)
}
const originalFetch = globalThis.fetch
afterEach(() => {
  Reflect.deleteProperty(globalThis, 'window')
  globalThis.fetch = originalFetch
})

test('pending 目录等 refresh 就绪后沿用旧 id；refresh 抛错或仍非 ready 只重试且锁释放后可恢复', async () => {
  const gate = deferred<void>()
  let calls = 0
  const h = harness({
    stored: 'old-main', pending: true, rows: [assistant('old-main')], refresh: async host => { calls += 1; if (calls === 1) throw new Error('down'); if (calls === 2) return; await gate.promise; host.setPhase('ready') },
  })
  await assertRetry(h); await assertRetry(h)
  assertPreserved(h, 'old-main')
  const opening = openMain(h.ctx); await flush()
  assertPreserved(h, 'old-main')
  gate.resolve()
  assert.deepEqual(await opening, { ok: true }); assert.deepEqual(h.opened, ['old-main']); assert.equal(h.created.length, 0); assert.equal(h.storage.value, 'old-main'); assert.deepEqual(h.writes, [])
})

test('冷会话先 refreshProjections 精确确认；投影失败或未知只重试不打开不新建', async () => {
  const cold = harness({
    stored: 'old-main', rows: [assistant('old-main', { state: 'idle' })], projection: async (id, host) => { host.setRows(host.getRows().map(row => row.id === id ? { ...row, state: 'ready' } : row)) },
  })
  assert.deepEqual(await openMain(cold.ctx), { ok: true }); assert.deepEqual(cold.projectionReads, ['old-main']); assert.deepEqual(cold.opened, ['old-main']); assert.equal(cold.created.length, 0); assert.equal(cold.storage.value, 'old-main')
  for (const state of ['idle', 'error', 'migration-required'] as const) {
    const h = harness({ stored: 'old-main', rows: [assistant('old-main', { state })] }); await assertRetry(h); assert.deepEqual(h.projectionReads, ['old-main']); assertPreserved(h, 'old-main')
  }
})

test('无法确认主会话时 fail-closed：归档元数据未知、旧 id 失效、歧义/未知候选、打开失败或指挥舱不可确认都只重试并保留原记录', async () => {
  const cases: Array<{ label: string; opts: Opts; pattern?: RegExp; opened?: string[] }> = []; const rejectedOpen = Promise.reject(new Error('async open failed')); rejectedOpen.catch(() => undefined)
  for (const archiveMode of ['missing', 'throw', 'null', 'empty', 'non-array'] as const) {
    cases.push({ label: `stored + 归档元数据 ${archiveMode}`, opts: { stored: 'old-main', rows: [assistant('old-main')], archiveMode } })
    cases.push({ label: `absent + 归档元数据 ${archiveMode}`, opts: { rows: [assistant('old-main')], archiveMode } })
  }
  cases.push(
    { label: '旧 id 缺失', opts: { stored: 'gone', rows: [assistant('assistant-other')] }, pattern: /重试|选择/ }, { label: '旧 id 已归档', opts: { stored: 'old-main', rows: [assistant('old-main'), assistant('assistant-active')], archived: ['old-main'] }, pattern: /重试|选择/ },
    { label: '旧 id 异 preset', opts: { stored: 'coord', rows: [{ id: 'coord', preset: 'orch-coordinator' }, assistant('assistant-old')] }, pattern: /重试|选择/ }, { label: '旧 id 是子会话', opts: { stored: 'child', rows: [assistant('child', { origin: 'subagent', parentId: 'root' })] }, pattern: /重试|选择/ },
    { label: '打开已有主会话同步抛错', opts: { stored: 'old-main', rows: [assistant('old-main')], open: () => { throw new Error('sync open failed') } }, opened: ['old-main'] }, { label: '打开已有主会话 rejected Promise', opts: { stored: 'old-main', rows: [assistant('old-main')], open: () => rejectedOpen }, opened: ['old-main'] },
    { label: '多候选歧义', opts: { rows: [assistant('a'), assistant('b')] }, pattern: /多个|选择/ }, { label: '候选无法确认', opts: { rows: [{ id: 'unknown-preset' }] } }, { label: '宿主不能确认指挥舱', opts: { lookupCabin: () => new Response(null, { status: 409 }) } },
  )
  for (const { label, opts, pattern, opened } of cases) {
    const h = harness(opts); await assertRetry(h, pattern)
    assertPreserved(h, opts.stored, opened)
    assert.equal(h.opened.length, opened?.length ?? 0, label)
  }
})

test('本地记录不可读、损坏或无存储时 fail-closed，不创建不写入', async () => {
  const blank = harness({ stored: '   ', rows: [assistant('old-main')] }); await assertRetry(blank); assertPreserved(blank, '   '); const broken = harness({ rows: [assistant('old-main')] })
  Object.defineProperty(globalThis, 'window', {
    configurable: true, value: { localStorage: { getItem: () => { throw new Error('security error') }, setItem: () => { throw new Error('must not write') } } },
  })
  await assertRetry(broken); assertPreserved(broken, undefined); const noWindow = harness({ rows: [assistant('old-main')] })
  Reflect.deleteProperty(globalThis, 'window')
  await assertRetry(noWindow); assertPreserved(noWindow, undefined)
})

test('无记录且目录 ready：唯一 orch-assistant 候选恢复并记住，不新建', async () => {
  const h = harness({ rows: [{ id: 'coord', preset: 'orch-coordinator' }, assistant('assistant-old')] }); assert.deepEqual(await openMain(h.ctx), { ok: true }); assert.deepEqual(h.opened, ['assistant-old']); assert.equal(h.created.length, 0)
  assert.equal(h.storage.value, 'assistant-old'); assert.deepEqual(h.writes, ['assistant-old'])
})

test('仅 absent+ready 且确认零候选才新建：打开成功并回读保存后才持久化', async () => {
  const h = harness({
    rows: [{ id: 'coord', preset: 'orch-coordinator' }, { id: 'cold-default' }],
    projection: async (id, host) => {
      host.setRows(host.getRows().map(row => row.id === id ? { ...row, preset: 'standard', state: 'ready' } : row))
    },
  })
  assert.deepEqual(await openMain(h.ctx), { ok: true }); assert.deepEqual(h.created, [{ workspaceId: CABIN, agentPreset: PRESET }]); assert.deepEqual(h.opened, ['new-main']); assert.deepEqual(h.projectionReads, ['cold-default'])
  assert.equal(h.storage.value, 'new-main'); assert.deepEqual(h.writes, ['new-main'])
})

test('查询指挥舱期间目录更新则退出，不重复新建；重试可以恢复已有会话', async () => {
  const response = deferred<Response>(); const h = harness({ lookupCabin: () => response.promise }); const opening = openMain(h.ctx); await flush(); h.setRows([assistant('just-created')])
  response.resolve(Response.json({ workspaceId: CABIN }))
  const conflict = await opening
  assert.equal(conflict.ok, false); assertPreserved(h, undefined); assert.deepEqual(await openMain(h.ctx), { ok: true }); assert.deepEqual(h.created, []); assert.deepEqual(h.opened, ['just-created'])
  const archivedResponse = deferred<Response>(); const archived = harness({ rows: [assistant('main')], archived: ['main'], lookupCabin: () => archivedResponse.promise }); const openingArchived = openMain(archived.ctx); await flush(); archived.setArchived([])
  archivedResponse.resolve(Response.json({ workspaceId: CABIN }))
  assert.equal((await openingArchived).ok, false); assertPreserved(archived, undefined)
})


test('新建后打开失败或尚未完成不写入口；打开成功后才持久化', async () => {
  const rejected = Promise.reject(new Error('open rejected')); rejected.catch(() => undefined)
  for (const open of [() => { throw new Error('open failed') }, () => rejected] as const) {
    const h = harness({ rows: [], open }); await assertRetry(h); assert.deepEqual(h.opened, ['new-main']); assert.equal(h.created.length, 1); assert.equal(h.storage.value, undefined); assert.deepEqual(h.writes, [])
  }
  const gate = deferred<void>()
  let seen: string | undefined
  const h = harness({ rows: [], open: (_id, host) => { seen = host.storage.value; return gate.promise } }); const opening = openMain(h.ctx); let settled = false; void opening.then(() => { settled = true }); await flush()
  assert.deepEqual(h.opened, ['new-main']); assert.equal(seen, undefined); assert.equal(h.storage.value, undefined); assert.deepEqual(h.writes, []); assert.equal(settled, false)
  gate.resolve()
  assert.deepEqual(await opening, { ok: true }); assert.equal(h.storage.value, 'new-main'); assert.deepEqual(h.writes, ['new-main'])
})

test('setItem 异常（新建或恢复候选）不报成功；他窗已写入口时绝不覆盖', async () => {
  const fresh = harness({ rows: [], failSet: true }); await assertRetry(fresh); assert.deepEqual(fresh.opened, ['new-main']); assert.equal(fresh.created.length, 1); assert.equal(fresh.storage.value, undefined); assert.deepEqual(fresh.writes, [])
  const recovered = harness({ rows: [assistant('assistant-old')], failSet: true }); await assertRetry(recovered); assert.deepEqual(recovered.opened, ['assistant-old']); assert.equal(recovered.created.length, 0)
  assert.equal(recovered.storage.value, undefined); assert.deepEqual(recovered.writes, []); const raced = harness({ rows: [], open: (_id, host) => { host.storage.setItem(KEY, 'other-window-main'); return undefined } }); await assertRetry(raced)
  assert.deepEqual(raced.opened, ['new-main']); assert.equal(raced.created.length, 1); assert.equal(raced.storage.value, 'other-window-main'); assert.deepEqual(raced.writes, ['other-window-main'])
})

test('唯一候选在扫描异步结束后被降级：打开前同判据复核，不打开旧候选', async () => {
  const h = harness({
    rows: [assistant('candidate'), { id: 'cold-later' }],
    projection: async (id, host) => {
      if (id !== 'cold-later') return
      host.setRows([
        { id: 'candidate', preset: 'orch-coordinator', state: 'ready' }, { id: 'cold-later', preset: 'orch-coordinator', state: 'ready' },
      ])
    },
  })
  await assertRetry(h, /重试|选择/); assert.deepEqual(h.projectionReads, ['cold-later']); assertPreserved(h, undefined)
})

test('并发重入共用一次恢复与创建，不重复新建或覆盖入口', async () => {
  const gate = deferred<string>(); const h = harness({ rows: [], create: () => gate.promise }); const first = openMain(h.ctx); const second = openMain(h.ctx); const third = openMain(h.ctx); await flush()
  assert.equal(h.created.length, 1); assert.deepEqual(h.opened, [])
  gate.resolve('new-main')
  assert.deepEqual(await Promise.all([first, second, third]), [{ ok: true }, { ok: true }, { ok: true }]); assert.equal(h.created.length, 1); assert.deepEqual(h.opened, ['new-main'])
  assert.equal(h.storage.value, 'new-main'); assert.deepEqual(h.writes, ['new-main'])
})
