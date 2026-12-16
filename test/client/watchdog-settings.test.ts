import test from 'node:test'
import assert from 'node:assert/strict'
import { Config, kernelConfigSchema } from '../../src/index.ts'
import { DEFAULT_FIELDS } from '../../client/src/settings-panel/defaults.ts'
import {
  BOOLEAN_KEYS, DECIMAL_KEYS, EDITABLE_KEYS, INTEGER_KEYS,
  dirtyOps, draftOf, isConflict, messageOf, parseDraft, readFields, saveOps,
} from '../../client/src/settings-panel/model.ts'
import type { SettingsDraft, SettingsFields } from '../../client/src/settings-panel/model.ts'

const BASE: SettingsFields = {
  idleWatchdog: true,
  idleWatchdogMinutes: 2,
  idleWatchdogIntervalMinutes: 0.25,
  sentinel: false,
  sentinelIntervalMinutes: 5,
  sentinelMinAgeMinutes: 10,
  sentinelRecheckMinutes: 15,
  sentinelStallMinutes: 20,
  sentinelDuplicateMinutes: 60,
  sentinelMaxAuditsPerHour: 6,
  sentinelMaxNoticesPerHour: 3,
  sentinelContextChars: 16000,
  progressHeartbeat: true,
  progressHeartbeatMinutes: 10,
  progressStallMinutes: 20,
  progressCooldownMinutes: 15,
  progressSourceNotice: false,
  maxActiveTaskSessions: 3,
}

const EXPECTED_DEFAULTS: SettingsFields = {
  idleWatchdog: true,
  idleWatchdogMinutes: 15,
  idleWatchdogIntervalMinutes: 5,
  sentinel: false,
  sentinelIntervalMinutes: 5,
  sentinelMinAgeMinutes: 10,
  sentinelRecheckMinutes: 15,
  sentinelStallMinutes: 20,
  sentinelDuplicateMinutes: 60,
  sentinelMaxAuditsPerHour: 6,
  sentinelMaxNoticesPerHour: 3,
  sentinelContextChars: 16000,
  progressHeartbeat: true,
  progressHeartbeatMinutes: 10,
  progressStallMinutes: 20,
  progressCooldownMinutes: 15,
  progressSourceNotice: false,
  maxActiveTaskSessions: 4,
}

const withDraft = (patch: Partial<SettingsDraft>): SettingsDraft => ({ ...draftOf(BASE), ...patch })

test('默认值与服务端 Config schema、运行时默认值一致，且恰好暴露 18 个可编辑键', () => {
  assert.deepEqual(DEFAULT_FIELDS, EXPECTED_DEFAULTS)
  assert.deepEqual(Object.keys(DEFAULT_FIELDS).sort(), [...EDITABLE_KEYS].sort())
  assert.equal(EDITABLE_KEYS.length, 18)
  assert.equal(new Set(EDITABLE_KEYS).size, 18)
  assert.equal(EDITABLE_KEYS.includes('protectDefaultBranch' as never), false)
  assert.deepEqual([...BOOLEAN_KEYS, ...DECIMAL_KEYS, ...INTEGER_KEYS].sort(), [...EDITABLE_KEYS].sort())

  const dict = Config.dict as Record<string, { meta?: { default?: unknown } }>
  assert.equal(Object.keys(dict).length, 19)
  assert.deepEqual(Object.keys(dict).filter(key => key !== 'protectDefaultBranch').sort(), [...EDITABLE_KEYS].sort())
  for (const key of EDITABLE_KEYS) {
    assert.equal(dict[key]?.meta?.default, DEFAULT_FIELDS[key], `Config.${key} 默认值与客户端不一致`)
  }
  const runtimeDefaults = kernelConfigSchema.parse({})
  for (const key of EDITABLE_KEYS) {
    assert.equal(runtimeDefaults[key], DEFAULT_FIELDS[key], `运行端口径 ${key} 默认值与客户端不一致`)
  }
})

test('readFields：读取全部 18 键并忽略未知键与 protectDefaultBranch', () => {
  assert.deepEqual(readFields({
    protectDefaultBranch: false,
    ...BASE,
    rotateAfterDays: 7,
    nested: { idleWatchdog: false },
  }), BASE)
  assert.equal(readFields(undefined), undefined)
  assert.equal(readFields(null), undefined)
  assert.equal(readFields([]), undefined)
  assert.equal(readFields({ ...BASE, sentinel: 'yes' }), undefined)
  assert.equal(readFields({ ...BASE, progressSourceNotice: 1 }), undefined)
})

test('readFields：任一数值缺失或不符合运行端口径都按空态处理', () => {
  const withoutSentinel: Record<string, unknown> = { ...BASE }
  delete withoutSentinel.sentinel
  assert.equal(readFields(withoutSentinel), undefined)
  const withoutLimit: Record<string, unknown> = { ...BASE }
  delete withoutLimit.maxActiveTaskSessions
  assert.equal(readFields(withoutLimit), undefined)
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5', null]) {
    for (const key of [...DECIMAL_KEYS, ...INTEGER_KEYS]) {
      assert.equal(readFields({ ...BASE, [key]: bad }), undefined, `${key}=${String(bad)} 应拒绝`)
    }
  }
  for (const key of INTEGER_KEYS) {
    assert.equal(readFields({ ...BASE, [key]: 1.5 }), undefined, `${key} 非整数应拒绝`)
  }
})

test('draftOf：数值保存为文本草稿，保留小数而不舍入', () => {
  const fields: SettingsFields = {
    ...BASE,
    idleWatchdogIntervalMinutes: 0.25,
    sentinelIntervalMinutes: 0.125,
    progressCooldownMinutes: 1.75,
  }
  const draft = draftOf(fields)
  assert.equal(draft.idleWatchdog, true)
  assert.equal(draft.idleWatchdogIntervalMinutes, '0.25')
  assert.equal(draft.sentinelIntervalMinutes, '0.125')
  assert.equal(draft.progressCooldownMinutes, '1.75')
  assert.equal(draft.sentinelContextChars, '16000')
  assert.equal(typeof draft.sentinelContextChars, 'string')
  assert.equal(draft.maxActiveTaskSessions, '3')
  assert.equal(draftOf(DEFAULT_FIELDS).maxActiveTaskSessions, '4')
})

test('parseDraft：分钟允许正小数，整数字段接受正整数并返回数值', () => {
  const draft = withDraft({
    idleWatchdogMinutes: '0.25',
    sentinelIntervalMinutes: '0.5',
    sentinelMinAgeMinutes: '2.125',
    sentinelRecheckMinutes: '0.0001',
    sentinelStallMinutes: '7.5',
    sentinelDuplicateMinutes: '90.5',
    progressHeartbeatMinutes: '3.25',
    progressStallMinutes: '0.5',
    progressCooldownMinutes: '4.75',
    sentinelMaxAuditsPerHour: '7',
    sentinelMaxNoticesPerHour: '2.0',
    sentinelContextChars: '1e4',
    maxActiveTaskSessions: '6',
    sentinel: true,
    progressSourceNotice: true,
  })
  const parsed = parseDraft(draft)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
  assert.equal(parsed.fields.idleWatchdogMinutes, 0.25)
  assert.equal(parsed.fields.sentinelIntervalMinutes, 0.5)
  assert.equal(parsed.fields.sentinelMinAgeMinutes, 2.125)
  assert.equal(parsed.fields.sentinelRecheckMinutes, 0.0001)
  assert.equal(parsed.fields.sentinelStallMinutes, 7.5)
  assert.equal(parsed.fields.sentinelDuplicateMinutes, 90.5)
  assert.equal(parsed.fields.progressHeartbeatMinutes, 3.25)
  assert.equal(parsed.fields.progressStallMinutes, 0.5)
  assert.equal(parsed.fields.progressCooldownMinutes, 4.75)
  assert.equal(parsed.fields.sentinelMaxAuditsPerHour, 7)
  assert.equal(parsed.fields.sentinelMaxNoticesPerHour, 2)
  assert.equal(parsed.fields.sentinelContextChars, 10000)
  assert.equal(parsed.fields.maxActiveTaskSessions, 6)
  assert.equal(parsed.fields.sentinel, true)
  assert.equal(parsed.fields.progressSourceNotice, true)
  assert.equal(draft.sentinelIntervalMinutes, '0.5', '草稿文本不应被解析结果覆盖')
})

test('parseDraft：每个数值字段独立报错，空值 / 0 / 负数 / 非有限值 / 文本全部拒绝', () => {
  const decimalBad = ['', '  ', '0', '-1', 'abc', 'Infinity', '-Infinity', 'NaN', '1e309']
  for (const key of DECIMAL_KEYS) {
    for (const bad of decimalBad) {
      const parsed = parseDraft(withDraft({ [key]: bad }))
      assert.equal(parsed.ok, false, `${key}=${bad} 应拒绝`)
      if (parsed.ok) continue
      assert.deepEqual(Object.keys(parsed.errors), [key], `${key}=${bad} 只应报该字段`)
      assert.equal(typeof parsed.errors[key], 'string')
      assert.notEqual(parsed.errors[key], '')
    }
  }
  for (const key of INTEGER_KEYS) {
    for (const bad of [...decimalBad, '1.5', '0.25', '2.0001', '9007199254740993']) {
      const parsed = parseDraft(withDraft({ [key]: bad }))
      assert.equal(parsed.ok, false, `${key}=${bad} 应拒绝`)
      if (parsed.ok) continue
      assert.deepEqual(Object.keys(parsed.errors), [key], `${key}=${bad} 只应报该字段`)
      assert.match(parsed.errors[key] ?? '', /正整数/)
    }
  }
  for (const bad of ['', '0', '-1', '1.5', 'abc', '9007199254740993']) {
    const parsed = parseDraft(withDraft({ maxActiveTaskSessions: bad }))
    assert.equal(parsed.ok, false, `maxActiveTaskSessions=${bad} 应拒绝`)
    if (!parsed.ok) assert.equal(parsed.errors.maxActiveTaskSessions, '并行任务会话上限需为正整数。')
  }
  const both = parseDraft(withDraft({ sentinelStallMinutes: '0', sentinelMaxAuditsPerHour: '1.2', progressHeartbeatMinutes: '' }))
  assert.equal(both.ok, false)
  if (!both.ok) {
    assert.deepEqual(Object.keys(both.errors).sort(), ['progressHeartbeatMinutes', 'sentinelMaxAuditsPerHour', 'sentinelStallMinutes'])
  }
})

test('dirtyOps：只提交与快照不同的字段，数值等值写法不算脏', () => {
  assert.deepEqual(dirtyOps(BASE, draftOf(BASE)), [])
  assert.deepEqual(dirtyOps(BASE, withDraft({ maxActiveTaskSessions: '5' })), [
    { op: 'set', path: ['maxActiveTaskSessions'], value: 5 },
  ])
  assert.deepEqual(dirtyOps(BASE, withDraft({
    sentinel: true,
    sentinelIntervalMinutes: '0.5',
    sentinelMaxNoticesPerHour: '4',
    progressSourceNotice: true,
  })), [
    { op: 'set', path: ['sentinel'], value: true },
    { op: 'set', path: ['sentinelIntervalMinutes'], value: 0.5 },
    { op: 'set', path: ['sentinelMaxNoticesPerHour'], value: 4 },
    { op: 'set', path: ['progressSourceNotice'], value: true },
  ])
  assert.deepEqual(dirtyOps(BASE, withDraft({
    idleWatchdogMinutes: '2.0',
    sentinelContextChars: '16000.0',
    progressCooldownMinutes: '15.000',
  })), [])
  assert.deepEqual(dirtyOps(BASE, withDraft({ sentinelStallMinutes: '0' })), [])
})

test('保存操作拒绝非法草稿，不产生任何 set/unset', () => {
  for (const bad of ['', '0', '-1', 'Infinity', 'abc']) {
    const draft = withDraft({ sentinelMinAgeMinutes: bad, progressHeartbeatMinutes: '5' })
    assert.deepEqual(dirtyOps(BASE, draft), [])
    assert.deepEqual(saveOps(BASE, draft, EDITABLE_KEYS), [])
  }
  for (const bad of ['0', '1.5', '-2', 'abc']) {
    const draft = withDraft({ sentinelMaxAuditsPerHour: bad, sentinel: true })
    assert.deepEqual(dirtyOps(BASE, draft), [])
    assert.deepEqual(saveOps(BASE, draft, EDITABLE_KEYS), [])
  }
})

test('saveOps：恢复默认暂存后保存，对全部未再改动的 18 键发 unset', () => {
  const base: SettingsFields = {
    ...DEFAULT_FIELDS,
    idleWatchdog: false,
    idleWatchdogMinutes: 7.5,
    sentinel: true,
    sentinelContextChars: 8000,
    progressSourceNotice: true,
  }
  const ops = saveOps(base, draftOf(DEFAULT_FIELDS), EDITABLE_KEYS)
  assert.deepEqual(ops, EDITABLE_KEYS.map(key => ({ op: 'unset', path: [key] })))
  assert.equal(ops.length, 18)
  assert.deepEqual(ops.find(op => op.path[0] === 'maxActiveTaskSessions'), { op: 'unset', path: ['maxActiveTaskSessions'] })
  assert.equal(ops.some(op => op.op === 'set'), false)
  assert.equal(ops.some(op => op.path[0] === 'protectDefaultBranch'), false)
  assert.equal('value' in ops[0]!, false)
})

test('saveOps：恢复默认后重新改过的键回普通脏键规则，其余重置键继续 unset', () => {
  const base: SettingsFields = { ...DEFAULT_FIELDS, idleWatchdog: false, sentinel: true }
  const resetExceptEdited = EDITABLE_KEYS.filter(key => key !== 'progressSourceNotice' && key !== 'idleWatchdogMinutes' && key !== 'progressCooldownMinutes')
  const draft = withDraft({
    progressSourceNotice: true,
    idleWatchdogMinutes: '15',
    progressCooldownMinutes: '12.5',
  })
  const ops = saveOps(base, draft, resetExceptEdited)
  assert.equal(ops.filter(op => op.op === 'unset').length, 15)
  assert.deepEqual(ops.filter(op => op.op === 'set'), [
    { op: 'set', path: ['progressCooldownMinutes'], value: 12.5 },
    { op: 'set', path: ['progressSourceNotice'], value: true },
  ])
  assert.equal(ops.some(op => op.path[0] === 'idleWatchdogMinutes'), false, '改回与快照相同的值不提交 set')
  assert.equal(ops.some(op => op.op === 'set' && op.path[0] === 'sentinel'), false, '未重新改动的哨兵键仍走 unset')
})

test('saveOps：无重置意图时等价于只提交脏键', () => {
  const draft = withDraft({ sentinel: true, progressStallMinutes: '25.5' })
  assert.deepEqual(saveOps(BASE, draft, []), dirtyOps(BASE, draft))
  assert.deepEqual(saveOps(BASE, draft), dirtyOps(BASE, draft))
})

test('isConflict：识别 SETTINGS_CONFLICT 与 Remote 改写的 settings/conflict', () => {
  assert.equal(isConflict({ code: 'SETTINGS_CONFLICT' }), true)
  assert.equal(isConflict({ code: 'settings/conflict' }), true)
  assert.equal(isConflict(new Error('settings/conflict: stale revision')), true)
  assert.equal(isConflict(new Error('network down')), false)
  assert.equal(isConflict(undefined), false)
  assert.equal(messageOf(new Error('boom')), 'boom')
})
