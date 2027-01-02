import test from 'node:test'
import assert from 'node:assert/strict'
import { Config as KernelConfig, kernelConfigSchema } from '../../src/index.ts'
import { sentinelConfigSchema } from '../../src/sentinel/sentinel-plugin.ts'
import { DEFAULT_SENTINEL_FIELDS, DEFAULT_WATCHDOG_FIELDS } from '../../client/src/settings-panel/defaults.ts'
import { isConflict, messageOf, SENTINEL_MODEL, WATCHDOG_MODEL } from '../../client/src/settings-panel/model.ts'
import type { DraftOf, SentinelFields, WatchdogFields } from '../../client/src/settings-panel/model.ts'

const WATCHDOG_BASE: WatchdogFields = {
  idleWatchdog: true, idleWatchdogMinutes: 2, idleWatchdogIntervalMinutes: 0.25, maxActiveTaskSessions: 3,
}

const SENTINEL_BASE: SentinelFields = {
  sentinel: false, sentinelIntervalMinutes: 5, sentinelMinAgeMinutes: 10, sentinelRecheckMinutes: 15, sentinelStallMinutes: 20, sentinelDuplicateMinutes: 60, sentinelMaxAuditsPerHour: 6, sentinelMaxNoticesPerHour: 3, sentinelContextChars: 16000, progressHeartbeat: true, progressHeartbeatMinutes: 10, progressStallMinutes: 20, progressCooldownMinutes: 15,
}

const withWatchdogDraft = (patch: Partial<DraftOf<WatchdogFields>>): DraftOf<WatchdogFields> =>
  ({ ...WATCHDOG_MODEL.draftOf(WATCHDOG_BASE), ...patch })
const withSentinelDraft = (patch: Partial<DraftOf<SentinelFields>>): DraftOf<SentinelFields> =>
  ({ ...SENTINEL_MODEL.draftOf(SENTINEL_BASE), ...patch })

test('默认值与各自服务端 Config schema、运行时默认值一致：根 4 可编辑键 + 哨兵行 13 键，共 17 键且互不重叠', () => {
  assert.deepEqual(DEFAULT_WATCHDOG_FIELDS, { idleWatchdog: true, idleWatchdogMinutes: 15, idleWatchdogIntervalMinutes: 5, maxActiveTaskSessions: 4 })
assert.deepEqual(DEFAULT_SENTINEL_FIELDS, { sentinel: false, sentinelIntervalMinutes: 5, sentinelMinAgeMinutes: 10, sentinelRecheckMinutes: 15, sentinelStallMinutes: 20, sentinelDuplicateMinutes: 60, sentinelMaxAuditsPerHour: 6, sentinelMaxNoticesPerHour: 3, sentinelContextChars: 16000, progressHeartbeat: true, progressHeartbeatMinutes: 10, progressStallMinutes: 20, progressCooldownMinutes: 15, })
  assert.deepEqual(Object.keys(DEFAULT_WATCHDOG_FIELDS).sort(), [...WATCHDOG_MODEL.editableKeys].sort()); assert.deepEqual(Object.keys(DEFAULT_SENTINEL_FIELDS).sort(), [...SENTINEL_MODEL.editableKeys].sort())
  assert.equal(WATCHDOG_MODEL.editableKeys.length, 4); assert.equal(SENTINEL_MODEL.editableKeys.length, 13); const all = [...WATCHDOG_MODEL.editableKeys, ...SENTINEL_MODEL.editableKeys]; assert.equal(new Set(all).size, 17)
  assert.equal((all as readonly string[]).includes('progressSourceNotice'), false, '退役键不可编辑'); assert.equal((all as readonly string[]).includes('protectDefaultBranch'), false)

  const kernelDefaults = kernelConfigSchema.parse({})
  assert.deepEqual(Object.fromEntries(WATCHDOG_MODEL.editableKeys.map(key => [key, kernelDefaults[key]])), DEFAULT_WATCHDOG_FIELDS)
  const dict = KernelConfig.dict as Record<string, { meta?: { default?: unknown; volatile?: boolean } }>
  for (const key of WATCHDOG_MODEL.editableKeys) {
    assert.deepEqual([dict[key]?.meta?.default, dict[key]?.meta?.volatile], [DEFAULT_WATCHDOG_FIELDS[key], true], `根 Config.${key} 默认值与 volatile`)
  }
  const sentinelDefaults = sentinelConfigSchema.parse({})
  assert.deepEqual(Object.fromEntries(SENTINEL_MODEL.editableKeys.map(key => [key, sentinelDefaults[key]])), DEFAULT_SENTINEL_FIELDS)
})

test('readFields：两张表单只取本行键，忽略旧行/退役/另一行键，缺失或不符合运行端口径的数值按空态处理', () => {
assert.deepEqual(WATCHDOG_MODEL.readFields({ protectDefaultBranch: false, ...WATCHDOG_BASE, ...SENTINEL_BASE, rotateAfterDays: 7, nested: { idleWatchdog: false }, }), WATCHDOG_BASE)
assert.deepEqual(SENTINEL_MODEL.readFields({ protectDefaultBranch: false, ...WATCHDOG_BASE, ...SENTINEL_BASE, rotateAfterDays: 7, nested: { sentinel: true }, }), SENTINEL_BASE)
  for (const bad of [undefined, null, [], 'x']) {
    assert.equal(WATCHDOG_MODEL.readFields(bad), undefined); assert.equal(SENTINEL_MODEL.readFields(bad), undefined)
  }
  assert.equal(WATCHDOG_MODEL.readFields({ ...WATCHDOG_BASE, idleWatchdog: 'yes' }), undefined); assert.equal(SENTINEL_MODEL.readFields({ ...SENTINEL_BASE, sentinel: 'yes' }), undefined)
  assert.equal(SENTINEL_MODEL.readFields({ ...SENTINEL_BASE, progressHeartbeat: 'yes' }), undefined); assert.deepEqual(SENTINEL_MODEL.readFields({ ...SENTINEL_BASE, progressSourceNotice: true }), SENTINEL_BASE, '退役键被忽略，不阻断其余字段回显')

  for (const key of WATCHDOG_MODEL.editableKeys) {
    const missing: Record<string, unknown> = { ...WATCHDOG_BASE }; delete missing[key]; assert.equal(WATCHDOG_MODEL.readFields(missing), undefined, `${key} 缺失应拒绝`)
  }
  for (const key of SENTINEL_MODEL.editableKeys) {
    const missing: Record<string, unknown> = { ...SENTINEL_BASE }; delete missing[key]; assert.equal(SENTINEL_MODEL.readFields(missing), undefined, `${key} 缺失应拒绝`)
  }
  const numericBad = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5', null]
  for (const key of WATCHDOG_MODEL.editableKeys.filter(key => typeof WATCHDOG_BASE[key] === 'number')) {
    for (const bad of numericBad) assert.equal(WATCHDOG_MODEL.readFields({ ...WATCHDOG_BASE, [key]: bad }), undefined, `${key}=${String(bad)} 应拒绝`)
  }
  for (const key of SENTINEL_MODEL.editableKeys.filter(key => typeof SENTINEL_BASE[key] === 'number')) {
    for (const bad of numericBad) assert.equal(SENTINEL_MODEL.readFields({ ...SENTINEL_BASE, [key]: bad }), undefined, `${key}=${String(bad)} 应拒绝`)
  }
  for (const key of ['sentinelMaxAuditsPerHour', 'sentinelMaxNoticesPerHour', 'sentinelContextChars'] as const) {
    assert.equal(SENTINEL_MODEL.readFields({ ...SENTINEL_BASE, [key]: 1.5 }), undefined, `${key} 非整数应拒绝`)
  }
  assert.equal(WATCHDOG_MODEL.readFields({ ...WATCHDOG_BASE, maxActiveTaskSessions: 1.5 }), undefined, 'maxActiveTaskSessions 非整数应拒绝')
})

test('draftOf：数值保存为文本草稿，保留小数而不舍入；两张表单各自只含本行键', () => {
assert.deepEqual(WATCHDOG_MODEL.draftOf({ ...WATCHDOG_BASE, idleWatchdogIntervalMinutes: 0.25 }), { idleWatchdog: true, idleWatchdogMinutes: '2', idleWatchdogIntervalMinutes: '0.25', maxActiveTaskSessions: '3', })
  assert.deepEqual(WATCHDOG_MODEL.draftOf(DEFAULT_WATCHDOG_FIELDS).maxActiveTaskSessions, '4'); const sentinel = SENTINEL_MODEL.draftOf({ ...SENTINEL_BASE, sentinelIntervalMinutes: 0.125, progressCooldownMinutes: 1.75 })
assert.deepEqual(sentinel, { sentinel: false, sentinelIntervalMinutes: '0.125', sentinelMinAgeMinutes: '10', sentinelRecheckMinutes: '15', sentinelStallMinutes: '20', sentinelDuplicateMinutes: '60', sentinelMaxAuditsPerHour: '6', sentinelMaxNoticesPerHour: '3', sentinelContextChars: '16000', progressHeartbeat: true, progressHeartbeatMinutes: '10', progressStallMinutes: '20', progressCooldownMinutes: '1.75', })
  assert.equal('idleWatchdog' in sentinel, false)
})

test('parseDraft：分钟允许正小数，整数字段接受正整数并返回数值；草稿文本不被覆盖', () => {
  const watchdog = WATCHDOG_MODEL.parseDraft(withWatchdogDraft({ idleWatchdogMinutes: '0.25', idleWatchdogIntervalMinutes: '7.5', idleWatchdog: false, maxActiveTaskSessions: '7' })); assert.equal(watchdog.ok, true)
  if (watchdog.ok) {
    assert.deepEqual(watchdog.fields, { idleWatchdog: false, idleWatchdogMinutes: 0.25, idleWatchdogIntervalMinutes: 7.5, maxActiveTaskSessions: 7 })
  }
  const draft = withSentinelDraft({
    sentinelIntervalMinutes: '0.5', sentinelMinAgeMinutes: '2.125', sentinelRecheckMinutes: '0.0001', sentinelStallMinutes: '7.5', sentinelDuplicateMinutes: '90.5', progressHeartbeatMinutes: '3.25', progressStallMinutes: '0.5', progressCooldownMinutes: '4.75', sentinelMaxAuditsPerHour: '7', sentinelMaxNoticesPerHour: '2.0', sentinelContextChars: '1e4', sentinel: true, progressHeartbeat: false,
  })
  const parsed = SENTINEL_MODEL.parseDraft(draft); assert.equal(parsed.ok, true)
  if (parsed.ok) {
assert.deepEqual(parsed.fields, { sentinel: true, sentinelIntervalMinutes: 0.5, sentinelMinAgeMinutes: 2.125, sentinelRecheckMinutes: 0.0001, sentinelStallMinutes: 7.5, sentinelDuplicateMinutes: 90.5, sentinelMaxAuditsPerHour: 7, sentinelMaxNoticesPerHour: 2, sentinelContextChars: 10000, progressHeartbeat: false, progressHeartbeatMinutes: 3.25, progressStallMinutes: 0.5, progressCooldownMinutes: 4.75, })
  }
  assert.equal(draft.sentinelIntervalMinutes, '0.5', '草稿文本不应被解析结果覆盖')
})

test('parseDraft：每个数值字段独立报错，空值 / 0 / 负数 / 非有限值 / 文本全部拒绝', () => {
  const onlyError = (parsed: { ok: true } | { ok: false; errors: Record<string, string> }, key: string, label: string): string => {
    assert.equal(parsed.ok, false, label); if (parsed.ok) return ''; const message = parsed.errors[key] ?? ''; assert.deepEqual(Object.keys(parsed.errors), [key], label); assert.notEqual(message, '', label)
    return message
  }
  const decimalBad = ['', '  ', '0', '-1', 'abc', 'Infinity', '-Infinity', 'NaN', '1e309']
  for (const key of WATCHDOG_MODEL.editableKeys.filter(item => item !== 'idleWatchdog' && item !== 'maxActiveTaskSessions')) {
    for (const bad of decimalBad) onlyError(WATCHDOG_MODEL.parseDraft(withWatchdogDraft({ [key]: bad })), key, `watchdog ${key}=${bad} 应拒绝`)
  }
  for (const key of SENTINEL_MODEL.editableKeys.filter(item => !['sentinel', 'progressHeartbeat', 'sentinelMaxAuditsPerHour', 'sentinelMaxNoticesPerHour', 'sentinelContextChars'].includes(item))) {
    for (const bad of decimalBad) onlyError(SENTINEL_MODEL.parseDraft(withSentinelDraft({ [key]: bad })), key, `sentinel ${key}=${bad} 应拒绝`)
  }
  const integerBad = [...decimalBad, '1.5', '0.25', '2.0001', '9007199254740993']
  for (const key of ['sentinelMaxAuditsPerHour', 'sentinelMaxNoticesPerHour', 'sentinelContextChars'] as const) {
    for (const bad of integerBad) assert.match(onlyError(SENTINEL_MODEL.parseDraft(withSentinelDraft({ [key]: bad })), key, `sentinel ${key}=${bad} 应拒绝`), /正整数/)
  }
  for (const bad of integerBad) {
    const message = onlyError(WATCHDOG_MODEL.parseDraft(withWatchdogDraft({ maxActiveTaskSessions: bad })), 'maxActiveTaskSessions', `maxActiveTaskSessions=${bad} 应拒绝`); assert.match(message, /上限.*正整数/)
  }
  const sentinelBoth = SENTINEL_MODEL.parseDraft(withSentinelDraft({ sentinelStallMinutes: '0', sentinelMaxAuditsPerHour: '1.2', progressHeartbeatMinutes: '' })); assert.equal(sentinelBoth.ok, false)
  if (!sentinelBoth.ok) {
    assert.deepEqual(Object.keys(sentinelBoth.errors).sort(), ['progressHeartbeatMinutes', 'sentinelMaxAuditsPerHour', 'sentinelStallMinutes']); assert.match(sentinelBoth.errors.sentinelStallMinutes ?? '', /停滞审视阈值/)
    assert.match(sentinelBoth.errors.sentinelMaxAuditsPerHour ?? '', /每小时审视上限/)
  }
  const watchdogBoth = WATCHDOG_MODEL.parseDraft(withWatchdogDraft({ idleWatchdogMinutes: '0', idleWatchdogIntervalMinutes: 'NaN' })); assert.equal(watchdogBoth.ok, false)
  if (!watchdogBoth.ok) {
    assert.deepEqual(Object.keys(watchdogBoth.errors).sort(), ['idleWatchdogIntervalMinutes', 'idleWatchdogMinutes']); assert.match(watchdogBoth.errors.idleWatchdogMinutes ?? '', /空闲阈值/)
  }
})

test('saveOps（无重置意图）：每张表单只提交自己行内与快照不同的字段，数值等值写法不算脏', () => {
  assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, WATCHDOG_MODEL.draftOf(WATCHDOG_BASE)), []); assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, SENTINEL_MODEL.draftOf(SENTINEL_BASE)), [])
assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, withWatchdogDraft({ idleWatchdog: false, idleWatchdogMinutes: '0.5' })), [ { op: 'set', path: ['idleWatchdog'], value: false }, { op: 'set', path: ['idleWatchdogMinutes'], value: 0.5 }, ])
assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, withWatchdogDraft({ maxActiveTaskSessions: '5' })), [ { op: 'set', path: ['maxActiveTaskSessions'], value: 5 }, ])
  const sentinelOps = SENTINEL_MODEL.saveOps(SENTINEL_BASE, withSentinelDraft({
    sentinel: true, progressHeartbeat: false, sentinelIntervalMinutes: '0.5', sentinelMaxNoticesPerHour: '4',
  }))
assert.deepEqual(sentinelOps, [ { op: 'set', path: ['sentinel'], value: true }, { op: 'set', path: ['sentinelIntervalMinutes'], value: 0.5 }, { op: 'set', path: ['sentinelMaxNoticesPerHour'], value: 4 }, { op: 'set', path: ['progressHeartbeat'], value: false }, ])
  assert.equal(sentinelOps.some(op => op.path[0]?.startsWith('idleWatchdog')), false, '哨兵表单不得提交看门狗键'); assert.equal(sentinelOps.some(op => op.path[0] === 'maxActiveTaskSessions'), false, '哨兵表单不得提交派发并发键')
  assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, withWatchdogDraft({ idleWatchdogMinutes: '2.0' })), [])
  assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, withSentinelDraft({ sentinelContextChars: '16000.0', progressCooldownMinutes: '15.000' })), [])
  assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, withSentinelDraft({ sentinelStallMinutes: '0' })), [])
})

test('保存操作拒绝非法草稿，不产生任何 set/unset', () => {
  for (const bad of ['', '0', '-1', 'Infinity', 'abc']) {
    const sentinelDraft = withSentinelDraft({ sentinelMinAgeMinutes: bad, progressHeartbeatMinutes: '5' }); const watchdogDraft = withWatchdogDraft({ idleWatchdogMinutes: bad })
    assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, sentinelDraft), []); assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, sentinelDraft, SENTINEL_MODEL.editableKeys), [])
    assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, watchdogDraft), []); assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, watchdogDraft, WATCHDOG_MODEL.editableKeys), [])
  }
  for (const bad of ['0', '1.5', '-2', 'abc']) {
    const draft = withSentinelDraft({ sentinelMaxAuditsPerHour: bad, sentinel: true }); assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, draft), [])
    assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, draft, SENTINEL_MODEL.editableKeys), []); const watchdogDraft = withWatchdogDraft({ maxActiveTaskSessions: bad }); assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, watchdogDraft), [])
    assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, watchdogDraft, WATCHDOG_MODEL.editableKeys), [])
  }
})

test('saveOps：恢复默认只 unset 各自插件行的全部键——根 4 键、哨兵行 13 键，不触碰另一行或 protectDefaultBranch', () => {
  const watchdogBase: WatchdogFields = { ...DEFAULT_WATCHDOG_FIELDS, idleWatchdog: false, idleWatchdogMinutes: 7.5 }
  const watchdogOps = WATCHDOG_MODEL.saveOps(watchdogBase, WATCHDOG_MODEL.draftOf(DEFAULT_WATCHDOG_FIELDS), WATCHDOG_MODEL.editableKeys); assert.deepEqual(watchdogOps, WATCHDOG_MODEL.editableKeys.map(key => ({ op: 'unset', path: [key] })))
  const sentinelBase: SentinelFields = { ...DEFAULT_SENTINEL_FIELDS, sentinel: true, sentinelContextChars: 8000, progressHeartbeat: false }
  const sentinelOps = SENTINEL_MODEL.saveOps(sentinelBase, SENTINEL_MODEL.draftOf(DEFAULT_SENTINEL_FIELDS), SENTINEL_MODEL.editableKeys); assert.deepEqual(sentinelOps, SENTINEL_MODEL.editableKeys.map(key => ({ op: 'unset', path: [key] })))
})

test('saveOps：恢复默认后重新改过的键回普通脏键规则，其余重置键继续 unset', () => {
  const sentinelBase: SentinelFields = { ...DEFAULT_SENTINEL_FIELDS, sentinel: true }
  const resetExceptEdited = SENTINEL_MODEL.editableKeys.filter(key => key !== 'progressHeartbeat' && key !== 'progressCooldownMinutes')
  const ops = SENTINEL_MODEL.saveOps(sentinelBase, withSentinelDraft({ progressHeartbeat: false, progressCooldownMinutes: '12.5' }), resetExceptEdited); assert.equal(ops.filter(op => op.op === 'unset').length, 11)
assert.deepEqual(ops.filter(op => op.op === 'set'), [ { op: 'set', path: ['progressHeartbeat'], value: false }, { op: 'set', path: ['progressCooldownMinutes'], value: 12.5 }, ])
  assert.equal(ops.some(op => op.path[0] === 'idleWatchdogMinutes' || op.path[0] === 'idleWatchdog'), false); assert.equal(ops.some(op => op.op === 'set' && op.path[0] === 'sentinel'), false, '未重新改动的哨兵键仍走 unset')

  const watchdogBase: WatchdogFields = { ...DEFAULT_WATCHDOG_FIELDS, idleWatchdog: false }
  const watchdogReset = WATCHDOG_MODEL.editableKeys.filter(key => key !== 'idleWatchdogMinutes'); const watchdogOps = WATCHDOG_MODEL.saveOps(watchdogBase, withWatchdogDraft({ idleWatchdogMinutes: '12.5' }), watchdogReset)
  assert.deepEqual(watchdogOps.filter(op => op.op === 'unset').map(op => op.path[0]).sort(), ['idleWatchdog', 'idleWatchdogIntervalMinutes', 'maxActiveTaskSessions'])
  assert.deepEqual(watchdogOps.filter(op => op.op === 'set'), [{ op: 'set', path: ['idleWatchdogMinutes'], value: 12.5 }])
})

test('isConflict：识别 SETTINGS_CONFLICT 与 Remote 改写的 settings/conflict', () => {
assert.deepEqual([ isConflict({ code: 'SETTINGS_CONFLICT' }), isConflict({ code: 'settings/conflict' }), isConflict(new Error('settings/conflict: stale revision')), isConflict(new Error('network down')), isConflict(undefined), messageOf(new Error('boom')), ], [true, true, true, false, false, 'boom'])
})
