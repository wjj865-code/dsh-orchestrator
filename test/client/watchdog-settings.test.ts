import test from 'node:test'
import assert from 'node:assert/strict'
import { Config as KernelConfig, kernelConfigSchema } from '../../src/index.ts'
import { Config as SentinelConfig, sentinelConfigSchema } from '../../src/sentinel-plugin.ts'
import { DEFAULT_SENTINEL_FIELDS, DEFAULT_WATCHDOG_FIELDS } from '../../client/src/settings-panel/defaults.ts'
import { isConflict, messageOf, SENTINEL_MODEL, WATCHDOG_MODEL } from '../../client/src/settings-panel/model.ts'
import type { DraftOf, SentinelFields, WatchdogFields } from '../../client/src/settings-panel/model.ts'

const WATCHDOG_BASE: WatchdogFields = {
  idleWatchdog: true,
  idleWatchdogMinutes: 2,
  idleWatchdogIntervalMinutes: 0.25,
  maxActiveTaskSessions: 3,
}

const SENTINEL_BASE: SentinelFields = {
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
}

const withWatchdogDraft = (patch: Partial<DraftOf<WatchdogFields>>): DraftOf<WatchdogFields> =>
  ({ ...WATCHDOG_MODEL.draftOf(WATCHDOG_BASE), ...patch })

const withSentinelDraft = (patch: Partial<DraftOf<SentinelFields>>): DraftOf<SentinelFields> =>
  ({ ...SENTINEL_MODEL.draftOf(SENTINEL_BASE), ...patch })

const watchdogDict = KernelConfig.dict as Record<string, { meta?: { default?: unknown; volatile?: boolean } }>
const sentinelDict = SentinelConfig.dict as Record<string, { meta?: { default?: unknown; volatile?: boolean } }>

test('默认值与各自服务端 Config schema、运行时默认值一致：根 4 可编辑键 + 哨兵行 13 键，共 17 键且互不重叠', () => {
  assert.deepEqual(DEFAULT_WATCHDOG_FIELDS, { idleWatchdog: true, idleWatchdogMinutes: 15, idleWatchdogIntervalMinutes: 5, maxActiveTaskSessions: 4 })
  assert.deepEqual(DEFAULT_SENTINEL_FIELDS, {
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
  })
  assert.deepEqual(Object.keys(DEFAULT_WATCHDOG_FIELDS).sort(), [...WATCHDOG_MODEL.editableKeys].sort())
  assert.deepEqual(Object.keys(DEFAULT_SENTINEL_FIELDS).sort(), [...SENTINEL_MODEL.editableKeys].sort())
  assert.equal(WATCHDOG_MODEL.editableKeys.length, 4)
  assert.equal(SENTINEL_MODEL.editableKeys.length, 13)
  const all = [...WATCHDOG_MODEL.editableKeys, ...SENTINEL_MODEL.editableKeys]
  assert.equal(new Set(all).size, 17)
  assert.equal((all as readonly string[]).includes('progressSourceNotice'), false, '退役键不可编辑')
  assert.equal((all as readonly string[]).includes('protectDefaultBranch'), false)

  assert.deepEqual(Object.keys(watchdogDict).sort(), ['idleWatchdog', 'idleWatchdogIntervalMinutes', 'idleWatchdogMinutes', 'maxActiveTaskSessions', 'protectDefaultBranch'])
  assert.deepEqual(Object.keys(sentinelDict).sort(), [...SENTINEL_MODEL.editableKeys].sort())
  assert.equal('sentinel' in watchdogDict, false, '根 Config 不再声明哨兵/心跳键')
  assert.equal('idleWatchdog' in sentinelDict, false, '哨兵行不持有看门狗键')
  for (const key of WATCHDOG_MODEL.editableKeys) {
    assert.equal(watchdogDict[key]?.meta?.default, DEFAULT_WATCHDOG_FIELDS[key], `根 Config.${key} 默认值与客户端不一致`)
    assert.equal(watchdogDict[key]?.meta?.volatile, true, `根 Config.${key} 必须 volatile`)
  }
  for (const key of SENTINEL_MODEL.editableKeys) {
    assert.equal(sentinelDict[key]?.meta?.default, DEFAULT_SENTINEL_FIELDS[key], `哨兵 Config.${key} 默认值与客户端不一致`)
    assert.equal(sentinelDict[key]?.meta?.volatile, true, `哨兵 Config.${key} 必须 volatile`)
  }
  const kernelDefaults = kernelConfigSchema.parse({})
  for (const key of WATCHDOG_MODEL.editableKeys) {
    assert.equal(kernelDefaults[key], DEFAULT_WATCHDOG_FIELDS[key], `根运行端口径 ${key} 默认值与客户端不一致`)
  }
  const sentinelDefaults = sentinelConfigSchema.parse({})
  for (const key of SENTINEL_MODEL.editableKeys) {
    assert.equal(sentinelDefaults[key], DEFAULT_SENTINEL_FIELDS[key], `哨兵运行端口径 ${key} 默认值与客户端不一致`)
  }
})

test('readFields：根表单只取看门狗与派发并发 4 键，哨兵行只取自己的 13 键；旧行遗留键、退役键与另一行键都忽略', () => {
  assert.deepEqual(WATCHDOG_MODEL.readFields({
    protectDefaultBranch: false,
    ...WATCHDOG_BASE,
    ...SENTINEL_BASE,
    rotateAfterDays: 7,
    nested: { idleWatchdog: false },
  }), WATCHDOG_BASE)
  assert.deepEqual(SENTINEL_MODEL.readFields({
    protectDefaultBranch: false,
    ...WATCHDOG_BASE,
    ...SENTINEL_BASE,
    rotateAfterDays: 7,
    nested: { sentinel: true },
  }), SENTINEL_BASE)
  for (const bad of [undefined, null, [], 'x']) {
    assert.equal(WATCHDOG_MODEL.readFields(bad), undefined)
    assert.equal(SENTINEL_MODEL.readFields(bad), undefined)
  }
  assert.equal(WATCHDOG_MODEL.readFields({ ...WATCHDOG_BASE, idleWatchdog: 'yes' }), undefined)
  assert.equal(SENTINEL_MODEL.readFields({ ...SENTINEL_BASE, sentinel: 'yes' }), undefined)
  assert.equal(SENTINEL_MODEL.readFields({ ...SENTINEL_BASE, progressHeartbeat: 'yes' }), undefined)
  assert.deepEqual(SENTINEL_MODEL.readFields({ ...SENTINEL_BASE, progressSourceNotice: true }), SENTINEL_BASE, '退役键被忽略，不阻断其余字段回显')
})

test('readFields：任一数值缺失或不符合运行端口径都按空态处理', () => {
  const withoutSentinel: Record<string, unknown> = { ...SENTINEL_BASE }
  delete withoutSentinel.sentinel
  assert.equal(SENTINEL_MODEL.readFields(withoutSentinel), undefined)
  const withoutInterval: Record<string, unknown> = { ...SENTINEL_BASE }
  delete withoutInterval.progressCooldownMinutes
  assert.equal(SENTINEL_MODEL.readFields(withoutInterval), undefined)
  const withoutWatchdog: Record<string, unknown> = { ...WATCHDOG_BASE }
  delete withoutWatchdog.idleWatchdogIntervalMinutes
  assert.equal(WATCHDOG_MODEL.readFields(withoutWatchdog), undefined)
  const withoutLimit: Record<string, unknown> = { ...WATCHDOG_BASE }
  delete withoutLimit.maxActiveTaskSessions
  assert.equal(WATCHDOG_MODEL.readFields(withoutLimit), undefined)
  const cases: Array<[Record<string, unknown>, readonly string[]]> = [
    [WATCHDOG_BASE as unknown as Record<string, unknown>, ['idleWatchdogMinutes', 'idleWatchdogIntervalMinutes', 'maxActiveTaskSessions']],
    [SENTINEL_BASE as unknown as Record<string, unknown>, ['sentinelIntervalMinutes', 'sentinelMinAgeMinutes', 'sentinelRecheckMinutes', 'sentinelStallMinutes', 'sentinelDuplicateMinutes', 'sentinelMaxAuditsPerHour', 'sentinelMaxNoticesPerHour', 'sentinelContextChars', 'progressHeartbeatMinutes', 'progressStallMinutes', 'progressCooldownMinutes']],
  ]
  for (const [base, keys] of cases) {
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5', null]) {
      for (const key of keys) {
        const model = key.startsWith('idleWatchdog') || key === 'maxActiveTaskSessions' ? WATCHDOG_MODEL : SENTINEL_MODEL
        assert.equal((model.readFields as (value: unknown) => unknown)({ ...base, [key]: bad }), undefined, `${key}=${String(bad)} 应拒绝`)
      }
    }
  }
  for (const key of ['sentinelMaxAuditsPerHour', 'sentinelMaxNoticesPerHour', 'sentinelContextChars'] as const) {
    assert.equal(SENTINEL_MODEL.readFields({ ...SENTINEL_BASE, [key]: 1.5 }), undefined, `${key} 非整数应拒绝`)
  }
  assert.equal(WATCHDOG_MODEL.readFields({ ...WATCHDOG_BASE, maxActiveTaskSessions: 1.5 }), undefined, 'maxActiveTaskSessions 非整数应拒绝')
})

test('draftOf：数值保存为文本草稿，保留小数而不舍入', () => {
  const watchdog = WATCHDOG_MODEL.draftOf({ ...WATCHDOG_BASE, idleWatchdogIntervalMinutes: 0.25 })
  assert.equal(watchdog.idleWatchdog, true)
  assert.equal(watchdog.idleWatchdogIntervalMinutes, '0.25')
  assert.equal(typeof watchdog.idleWatchdogMinutes, 'string')
  const sentinel = SENTINEL_MODEL.draftOf({
    ...SENTINEL_BASE,
    sentinelIntervalMinutes: 0.125,
    progressCooldownMinutes: 1.75,
  })
  assert.equal(sentinel.sentinel, false)
  assert.equal(sentinel.sentinelIntervalMinutes, '0.125')
  assert.equal(sentinel.progressCooldownMinutes, '1.75')
  assert.equal(sentinel.sentinelContextChars, '16000')
  assert.equal(typeof sentinel.sentinelContextChars, 'string')
  assert.equal('idleWatchdog' in sentinel, false)
  assert.equal(watchdog.maxActiveTaskSessions, '3')
  assert.equal(WATCHDOG_MODEL.draftOf(DEFAULT_WATCHDOG_FIELDS).maxActiveTaskSessions, '4')
})

test('parseDraft：分钟允许正小数，整数字段接受正整数并返回数值；两张表单各自校验自己的键', () => {
  const watchdog = WATCHDOG_MODEL.parseDraft(withWatchdogDraft({ idleWatchdogMinutes: '0.25', idleWatchdogIntervalMinutes: '7.5', idleWatchdog: false, maxActiveTaskSessions: '7' }))
  assert.equal(watchdog.ok, true)
  if (!watchdog.ok) return
  assert.equal(watchdog.fields.idleWatchdogMinutes, 0.25)
  assert.equal(watchdog.fields.idleWatchdogIntervalMinutes, 7.5)
  assert.equal(watchdog.fields.idleWatchdog, false)
  assert.equal(watchdog.fields.maxActiveTaskSessions, 7)
  assert.deepEqual(Object.keys(watchdog.fields).sort(), [...WATCHDOG_MODEL.editableKeys].sort())

  const draft = withSentinelDraft({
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
    sentinel: true,
    progressHeartbeat: false,
  })
  const parsed = SENTINEL_MODEL.parseDraft(draft)
  assert.equal(parsed.ok, true)
  if (!parsed.ok) return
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
  assert.equal(parsed.fields.sentinel, true)
  assert.equal(parsed.fields.progressHeartbeat, false)
  assert.equal(draft.sentinelIntervalMinutes, '0.5', '草稿文本不应被解析结果覆盖')
  assert.deepEqual(Object.keys(parsed.fields).sort(), [...SENTINEL_MODEL.editableKeys].sort())
})

test('parseDraft：每个数值字段独立报错，空值 / 0 / 负数 / 非有限值 / 文本全部拒绝', () => {
  const decimalBad = ['', '  ', '0', '-1', 'abc', 'Infinity', '-Infinity', 'NaN', '1e309']
  for (const key of WATCHDOG_MODEL.editableKeys.filter(item => item !== 'idleWatchdog' && item !== 'maxActiveTaskSessions')) {
    for (const bad of decimalBad) {
      const parsed = WATCHDOG_MODEL.parseDraft(withWatchdogDraft({ [key]: bad }))
      assert.equal(parsed.ok, false, `watchdog ${key}=${bad} 应拒绝`)
      if (parsed.ok) continue
      assert.deepEqual(Object.keys(parsed.errors), [key], `watchdog ${key}=${bad} 只应报该字段`)
      assert.notEqual(parsed.errors[key], '')
    }
  }
  for (const key of SENTINEL_MODEL.editableKeys.filter(item => !['sentinel', 'progressHeartbeat', 'sentinelMaxAuditsPerHour', 'sentinelMaxNoticesPerHour', 'sentinelContextChars'].includes(item))) {
    for (const bad of decimalBad) {
      const parsed = SENTINEL_MODEL.parseDraft(withSentinelDraft({ [key]: bad }))
      assert.equal(parsed.ok, false, `sentinel ${key}=${bad} 应拒绝`)
      if (parsed.ok) continue
      assert.deepEqual(Object.keys(parsed.errors), [key], `sentinel ${key}=${bad} 只应报该字段`)
      assert.equal(typeof parsed.errors[key], 'string')
      assert.notEqual(parsed.errors[key], '')
    }
  }
  for (const key of ['sentinelMaxAuditsPerHour', 'sentinelMaxNoticesPerHour', 'sentinelContextChars'] as const) {
    for (const bad of [...decimalBad, '1.5', '0.25', '2.0001', '9007199254740993']) {
      const parsed = SENTINEL_MODEL.parseDraft(withSentinelDraft({ [key]: bad }))
      assert.equal(parsed.ok, false, `sentinel ${key}=${bad} 应拒绝`)
      if (parsed.ok) continue
      assert.deepEqual(Object.keys(parsed.errors), [key], `sentinel ${key}=${bad} 只应报该字段`)
      assert.match(parsed.errors[key] ?? '', /正整数/)
    }
  }
  for (const bad of [...decimalBad, '1.5', '0.25', '2.0001', '9007199254740993']) {
    const parsed = WATCHDOG_MODEL.parseDraft(withWatchdogDraft({ maxActiveTaskSessions: bad }))
    assert.equal(parsed.ok, false, `maxActiveTaskSessions=${bad} 应拒绝`)
    if (!parsed.ok) assert.equal(parsed.errors.maxActiveTaskSessions, '并行任务会话上限需为正整数。')
  }
  const sentinelBoth = SENTINEL_MODEL.parseDraft(withSentinelDraft({ sentinelStallMinutes: '0', sentinelMaxAuditsPerHour: '1.2', progressHeartbeatMinutes: '' }))
  assert.equal(sentinelBoth.ok, false)
  if (!sentinelBoth.ok) {
    assert.deepEqual(Object.keys(sentinelBoth.errors).sort(), ['progressHeartbeatMinutes', 'sentinelMaxAuditsPerHour', 'sentinelStallMinutes'])
    assert.match(sentinelBoth.errors.sentinelStallMinutes ?? '', /停滞审视阈值/)
    assert.match(sentinelBoth.errors.sentinelMaxAuditsPerHour ?? '', /每小时审视上限/)
  }
  const watchdogBoth = WATCHDOG_MODEL.parseDraft(withWatchdogDraft({ idleWatchdogMinutes: '0', idleWatchdogIntervalMinutes: 'NaN' }))
  assert.equal(watchdogBoth.ok, false)
  if (!watchdogBoth.ok) {
    assert.deepEqual(Object.keys(watchdogBoth.errors).sort(), ['idleWatchdogIntervalMinutes', 'idleWatchdogMinutes'])
    assert.match(watchdogBoth.errors.idleWatchdogMinutes ?? '', /空闲阈值/)
  }
})

test('saveOps（无重置意图）：每张表单只提交自己行内与快照不同的字段，数值等值写法不算脏', () => {
  assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, WATCHDOG_MODEL.draftOf(WATCHDOG_BASE)), [])
  assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, SENTINEL_MODEL.draftOf(SENTINEL_BASE)), [])
  assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, withWatchdogDraft({ idleWatchdog: false, idleWatchdogMinutes: '0.5' })), [
    { op: 'set', path: ['idleWatchdog'], value: false },
    { op: 'set', path: ['idleWatchdogMinutes'], value: 0.5 },
  ])
  assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, withWatchdogDraft({ maxActiveTaskSessions: '5' })), [
    { op: 'set', path: ['maxActiveTaskSessions'], value: 5 },
  ])
  const sentinelOps = SENTINEL_MODEL.saveOps(SENTINEL_BASE, withSentinelDraft({
    sentinel: true,
    progressHeartbeat: false,
    sentinelIntervalMinutes: '0.5',
    sentinelMaxNoticesPerHour: '4',
  }))
  assert.deepEqual(sentinelOps, [
    { op: 'set', path: ['sentinel'], value: true },
    { op: 'set', path: ['sentinelIntervalMinutes'], value: 0.5 },
    { op: 'set', path: ['sentinelMaxNoticesPerHour'], value: 4 },
    { op: 'set', path: ['progressHeartbeat'], value: false },
  ])
  assert.equal(sentinelOps.some(op => op.path[0]?.startsWith('idleWatchdog')), false, '哨兵表单不得提交看门狗键')
  assert.equal(sentinelOps.some(op => op.path[0] === 'maxActiveTaskSessions'), false, '哨兵表单不得提交派发并发键')
  assert.equal(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, withWatchdogDraft({ idleWatchdogMinutes: '2.0' })).length, 0)
  assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, withSentinelDraft({
    sentinelContextChars: '16000.0',
    progressCooldownMinutes: '15.000',
  })), [])
  assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, withSentinelDraft({ sentinelStallMinutes: '0' })), [])
})

test('保存操作拒绝非法草稿，不产生任何 set/unset', () => {
  for (const bad of ['', '0', '-1', 'Infinity', 'abc']) {
    const sentinelDraft = withSentinelDraft({ sentinelMinAgeMinutes: bad, progressHeartbeatMinutes: '5' })
    const watchdogDraft = withWatchdogDraft({ idleWatchdogMinutes: bad })
    assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, sentinelDraft), [])
    assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, sentinelDraft, SENTINEL_MODEL.editableKeys), [])
    assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, watchdogDraft), [])
    assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, watchdogDraft, WATCHDOG_MODEL.editableKeys), [])
  }
  for (const bad of ['0', '1.5', '-2', 'abc']) {
    const draft = withSentinelDraft({ sentinelMaxAuditsPerHour: bad, sentinel: true })
    assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, draft), [])
    assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, draft, SENTINEL_MODEL.editableKeys), [])
    const watchdogDraft = withWatchdogDraft({ maxActiveTaskSessions: bad })
    assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, watchdogDraft), [])
    assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, watchdogDraft, WATCHDOG_MODEL.editableKeys), [])
  }
})

test('saveOps：恢复默认只 unset 各自插件行的全部键——根 4 键、哨兵行 13 键，不触碰另一行或 protectDefaultBranch', () => {
  const watchdogBase: WatchdogFields = { ...DEFAULT_WATCHDOG_FIELDS, idleWatchdog: false, idleWatchdogMinutes: 7.5 }
  const watchdogOps = WATCHDOG_MODEL.saveOps(watchdogBase, WATCHDOG_MODEL.draftOf(DEFAULT_WATCHDOG_FIELDS), WATCHDOG_MODEL.editableKeys)
  assert.deepEqual(watchdogOps, WATCHDOG_MODEL.editableKeys.map(key => ({ op: 'unset', path: [key] })))
  assert.equal(watchdogOps.length, 4)
  assert.deepEqual(watchdogOps.find(op => op.path[0] === 'maxActiveTaskSessions'), { op: 'unset', path: ['maxActiveTaskSessions'] })
  assert.equal(watchdogOps.some(op => op.path[0] === 'protectDefaultBranch'), false)

  const sentinelBase: SentinelFields = { ...DEFAULT_SENTINEL_FIELDS, sentinel: true, sentinelContextChars: 8000, progressHeartbeat: false }
  const sentinelOps = SENTINEL_MODEL.saveOps(sentinelBase, SENTINEL_MODEL.draftOf(DEFAULT_SENTINEL_FIELDS), SENTINEL_MODEL.editableKeys)
  assert.deepEqual(sentinelOps, SENTINEL_MODEL.editableKeys.map(key => ({ op: 'unset', path: [key] })))
  assert.equal(sentinelOps.length, 13)
  assert.equal(sentinelOps.some(op => op.path[0] === 'protectDefaultBranch' || op.path[0] === 'idleWatchdog'), false)
  assert.equal(sentinelOps.some(op => op.op === 'set' || 'value' in op), false)
})

test('saveOps：恢复默认后重新改过的键回普通脏键规则，其余重置键继续 unset', () => {
  const sentinelBase: SentinelFields = { ...DEFAULT_SENTINEL_FIELDS, sentinel: true }
  const resetExceptEdited = SENTINEL_MODEL.editableKeys.filter(key => key !== 'progressHeartbeat' && key !== 'progressCooldownMinutes')
  const draft = withSentinelDraft({
    progressHeartbeat: false,
    progressCooldownMinutes: '12.5',
  })
  const ops = SENTINEL_MODEL.saveOps(sentinelBase, draft, resetExceptEdited)
  assert.equal(ops.filter(op => op.op === 'unset').length, 11)
  assert.deepEqual(ops.filter(op => op.op === 'set'), [
    { op: 'set', path: ['progressHeartbeat'], value: false },
    { op: 'set', path: ['progressCooldownMinutes'], value: 12.5 },
  ])
  assert.equal(ops.some(op => op.path[0] === 'idleWatchdogMinutes' || op.path[0] === 'idleWatchdog'), false)
  assert.equal(ops.some(op => op.op === 'set' && op.path[0] === 'sentinel'), false, '未重新改动的哨兵键仍走 unset')

  const watchdogBase: WatchdogFields = { ...DEFAULT_WATCHDOG_FIELDS, idleWatchdog: false }
  const watchdogReset = WATCHDOG_MODEL.editableKeys.filter(key => key !== 'idleWatchdogMinutes')
  const watchdogOps = WATCHDOG_MODEL.saveOps(watchdogBase, withWatchdogDraft({ idleWatchdogMinutes: '12.5' }), watchdogReset)
  assert.deepEqual(watchdogOps.filter(op => op.op === 'unset').map(op => op.path[0]).sort(), ['idleWatchdog', 'idleWatchdogIntervalMinutes', 'maxActiveTaskSessions'])
  assert.deepEqual(watchdogOps.filter(op => op.op === 'set'), [{ op: 'set', path: ['idleWatchdogMinutes'], value: 12.5 }])
})

test('saveOps：无重置意图时等价于只提交脏键', () => {
  const draft = withSentinelDraft({ sentinel: true, progressStallMinutes: '25.5' })
  assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, draft, []), SENTINEL_MODEL.saveOps(SENTINEL_BASE, draft))
  assert.deepEqual(SENTINEL_MODEL.saveOps(SENTINEL_BASE, draft), [
    { op: 'set', path: ['sentinel'], value: true },
    { op: 'set', path: ['progressStallMinutes'], value: 25.5 },
  ])
  const watchdogDraft = withWatchdogDraft({ idleWatchdog: false, idleWatchdogIntervalMinutes: '0.125' })
  assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, watchdogDraft, []), WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, watchdogDraft))
  assert.deepEqual(WATCHDOG_MODEL.saveOps(WATCHDOG_BASE, withWatchdogDraft({ maxActiveTaskSessions: '8' })), [
    { op: 'set', path: ['maxActiveTaskSessions'], value: 8 },
  ])
})

test('isConflict：识别 SETTINGS_CONFLICT 与 Remote 改写的 settings/conflict', () => {
  assert.equal(isConflict({ code: 'SETTINGS_CONFLICT' }), true)
  assert.equal(isConflict({ code: 'settings/conflict' }), true)
  assert.equal(isConflict(new Error('settings/conflict: stale revision')), true)
  assert.equal(isConflict(new Error('network down')), false)
  assert.equal(isConflict(undefined), false)
  assert.equal(messageOf(new Error('boom')), 'boom')
})
