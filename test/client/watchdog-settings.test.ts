import test from 'node:test'
import assert from 'node:assert/strict'
import {
  dirtyOps, draftOf, isConflict, messageOf, parseDraft, readFields,
} from '../../client/src/settings-panel/model.ts'
import type { WatchdogFields } from '../../client/src/settings-panel/model.ts'

const BASE: WatchdogFields = {
  idleWatchdog: true,
  idleWatchdogMinutes: 2,
  idleWatchdogIntervalMinutes: 0.25,
}

test('readFields：只取三个看门狗键，缺失或非正数按空态处理', () => {
  assert.deepEqual(readFields({
    protectDefaultBranch: false,
    idleWatchdog: false,
    idleWatchdogMinutes: 15,
    idleWatchdogIntervalMinutes: 5,
    rotateAfterDays: 7,
  }), { idleWatchdog: false, idleWatchdogMinutes: 15, idleWatchdogIntervalMinutes: 5 })
  assert.equal(readFields(undefined), undefined)
  assert.equal(readFields({ idleWatchdog: true }), undefined)
  assert.equal(readFields({ idleWatchdog: true, idleWatchdogMinutes: 0, idleWatchdogIntervalMinutes: 1 }), undefined)
  assert.equal(readFields({ idleWatchdog: 'on', idleWatchdogMinutes: 1, idleWatchdogIntervalMinutes: 1 }), undefined)
})

test('draftOf：保留小数，不把 0.25 四舍五入', () => {
  assert.deepEqual(draftOf(BASE), {
    idleWatchdog: true,
    idleWatchdogMinutes: '2',
    idleWatchdogIntervalMinutes: '0.25',
  })
})

test('parseDraft：正数小数合法，空值 / 0 / 负数 / 文本拒绝', () => {
  assert.deepEqual(parseDraft({
    idleWatchdog: true,
    idleWatchdogMinutes: '0.25',
    idleWatchdogIntervalMinutes: '15',
  }), { ok: true, fields: { idleWatchdog: true, idleWatchdogMinutes: 0.25, idleWatchdogIntervalMinutes: 15 } })
  for (const minutes of ['', '  ', '0', '-2', 'abc', 'Infinity']) {
    assert.equal(parseDraft({
      idleWatchdog: true,
      idleWatchdogMinutes: minutes,
      idleWatchdogIntervalMinutes: '1',
    }).ok, false, `${minutes} 应被拒绝`)
  }
})

test('dirtyOps：只提交变化字段，路径为单键 set', () => {
  assert.deepEqual(dirtyOps(BASE, draftOf(BASE)), [])
  assert.deepEqual(dirtyOps(BASE, {
    ...draftOf(BASE),
    idleWatchdog: false,
    idleWatchdogIntervalMinutes: '0.5',
  }), [
    { op: 'set', path: ['idleWatchdog'], value: false },
    { op: 'set', path: ['idleWatchdogIntervalMinutes'], value: 0.5 },
  ])
  assert.deepEqual(dirtyOps(BASE, {
    ...draftOf(BASE),
    idleWatchdogMinutes: '2.0',
  }), [])
  assert.deepEqual(dirtyOps(BASE, {
    ...draftOf(BASE),
    idleWatchdogMinutes: '',
  }), [])
})

test('isConflict：识别 SETTINGS_CONFLICT 与 Remote 改写的 settings/conflict', () => {
  assert.equal(isConflict({ code: 'SETTINGS_CONFLICT' }), true)
  assert.equal(isConflict({ code: 'settings/conflict' }), true)
  assert.equal(isConflict(new Error('settings/conflict: stale revision')), true)
  assert.equal(isConflict(new Error('network down')), false)
  assert.equal(isConflict(undefined), false)
  assert.equal(messageOf(new Error('boom')), 'boom')
})