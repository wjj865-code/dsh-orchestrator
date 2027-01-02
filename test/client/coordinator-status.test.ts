import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ASSISTANT_AGENT_PRESET, COORDINATOR_AGENT_PRESET, DAY_MS, EXECUTOR_AGENT_PRESET, EXPLORER_AGENT_PRESET, HOUR_MS, MAX_VISIBLE_COORDINATORS, MINUTE_MS,
} from '../../client/src/coordinator-status/constants.ts'
import { formatRelativeTime, isLatestTurn, selectCoordinatorChips } from '../../client/src/coordinator-status/selector.ts'
import type {
  CoordinatorChip, CoordinatorSources, SessionProjectionSnapshotLike, SessionRowLike, SessionStatusLike,
} from '../../client/src/coordinator-status/selector.ts'

const NOW = Date.UTC(2026, 11, 14, 8, 0, 0); const MAIN = 's-main'
const COORDINATOR = COORDINATOR_AGENT_PRESET

interface FixtureRow {
  readonly id: string
  readonly preset?: string | null
  readonly title?: string | null
  readonly lastPromptAt?: number | null
  readonly updatedAt?: number
  readonly parentId?: string
  readonly parentSessionId?: string
  readonly origin?: string
  readonly running?: boolean
  readonly children?: readonly string[]
  readonly status?: SessionStatusLike
  readonly blank?: boolean
  readonly blankSource?: 'projection' | 'summary' | 'row'
}

const build = (rows: readonly FixtureRow[]): CoordinatorSources => {
  const byId: Record<string, SessionRowLike> = {}
  const projectionsBySession: Record<string, SessionProjectionSnapshotLike> = {}
  const statuses = new Map<string, SessionStatusLike>()
  for (const row of rows) {
    const blankAt = row.blankSource ?? 'projection'
    const meta = row.lastPromptAt === undefined ? {} : { lastPromptAt: row.lastPromptAt }
    const summaryMeta = row.blank === true && blankAt === 'summary' ? { ...meta, blank: true } : meta
    const projectedMeta = row.blank === true && blankAt === 'projection' ? { ...meta, blank: true } : meta
    byId[row.id] = {
      ...(row.title !== undefined ? { title: row.title } : {}), ...(row.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {}), ...(row.parentId !== undefined ? { parentId: row.parentId } : {}), ...(row.parentSessionId !== undefined ? { parentSessionId: row.parentSessionId } : {}), ...(row.origin !== undefined ? { origin: row.origin } : {}),
      ...(row.running !== undefined ? { running: row.running } : {}), ...(row.blank === true && blankAt === 'row' ? { blank: true } : {}), ...(Object.keys(summaryMeta).length > 0 ? { projectionValues: { sessionListMetadata: summaryMeta } } : {}),
    }
    projectionsBySession[row.id] = {
      values: {
        ...(row.preset !== undefined ? { agentPreset: row.preset } : {}), ...(row.title !== undefined ? { title: row.title } : {}), ...(Object.keys(projectedMeta).length > 0 ? { sessionListMetadata: projectedMeta } : {}), ...(row.children !== undefined ? { subagentCatalog: row.children.map(id => ({ id })) } : {}),
      },
    }
    if (row.status !== undefined) statuses.set(row.id, row.status)
  }
  return { ids: rows.map(row => row.id), byId, projectionsBySession, statuses }
}

const coordinator = (id: string, extra: Omit<FixtureRow, 'id' | 'preset'> = {}): FixtureRow => ({ id, preset: COORDINATOR, ...extra })
const withMain = (rows: readonly FixtureRow[], main: Partial<FixtureRow> = {}): FixtureRow[] => [
  { id: MAIN, preset: ASSISTANT_AGENT_PRESET, title: '主会话', ...main }, ...rows,
]
const select = (rows: readonly FixtureRow[], main: Partial<FixtureRow> = {}) => selectCoordinatorChips(build(withMain(rows, main)), MAIN, NOW)
const ids = (chips: { visible: readonly CoordinatorChip[]; hidden: readonly CoordinatorChip[] }): [string[], string[]] =>
  [chips.visible.map(chip => chip.id), chips.hidden.map(chip => chip.id)]

test('准入与排序矩阵：直派会话按活跃分组与最后活动排序，空白/子会话/非直派排除，探索者与执行者进入，最多显示两个', () => {
  const cases: Array<{ label: string; rows: readonly FixtureRow[]; expected: [string[], string[]] }> = [
    { label: '活跃在前，空闲按时间，verifier 不出现', rows: [
      coordinator('c-old', { title: '发布 1.7', lastPromptAt: NOW - 2 * HOUR_MS, status: { pendingInteraction: { kind: 'approval' } } }), coordinator('c-new', { title: '修复登录', lastPromptAt: NOW - 5 * MINUTE_MS, status: { running: true } }), { id: 'worker', preset: EXECUTOR_AGENT_PRESET, title: '执行者', lastPromptAt: NOW - 1 * HOUR_MS },
      { id: 'verifier', preset: 'orch-verifier', title: '验收者', lastPromptAt: NOW - 1_000 },
    ], expected: [['c-new', 'c-old'], ['worker']] },
    { label: '投影、摘要或行标记任一为 true 的空白会话都排除', rows: [
      coordinator('blank-projected', { blank: true, lastPromptAt: NOW - 1_000 }), coordinator('blank-summary', { blank: true, blankSource: 'summary', lastPromptAt: NOW - 2_000 }), coordinator('blank-row', { blank: true, blankSource: 'row', lastPromptAt: NOW - 3_000 }), coordinator('c-real', { blank: false, lastPromptAt: NOW - 4 * MINUTE_MS }),
    ], expected: [['c-real'], []] },
    { label: '空列表不留占位', rows: [], expected: [[], []] },
    { label: '没有助理直派会话时返回空', rows: [
      { id: 'w1', preset: 'orch-planner', title: '计划者' }, { id: 'w2', preset: 'orch-verifier', title: '验收者' },
    ], expected: [[], []] },
    { label: '探索者与执行者按最后活动排序', rows: [
      { id: 'e1', preset: EXPLORER_AGENT_PRESET, title: '查版本', lastPromptAt: NOW - 2 * MINUTE_MS }, { id: 'x1', preset: EXECUTOR_AGENT_PRESET, title: '改函数名', lastPromptAt: NOW - 1 * MINUTE_MS },
    ], expected: [['x1', 'e1'], []] },
    { label: '最多显示两个，其余按排序进入 hidden', rows: [
      coordinator('c1', { lastPromptAt: NOW - 1 * MINUTE_MS }), coordinator('c2', { lastPromptAt: NOW - 2 * MINUTE_MS }), coordinator('c3', { lastPromptAt: NOW - 3 * MINUTE_MS }), coordinator('c4', { lastPromptAt: NOW - 4 * MINUTE_MS }),
    ], expected: [['c1', 'c2'], ['c3', 'c4']] },
    { label: '活跃态排在空闲之前，同组倒序且缺时间排最后', rows: [
      coordinator('i-new', { lastPromptAt: NOW - 1 * MINUTE_MS }), coordinator('i-unknown'), coordinator('a-unknown', { status: { running: true } }), coordinator('i-old', { lastPromptAt: NOW - 30 * MINUTE_MS }), coordinator('a-wait', { lastPromptAt: NOW - 6 * HOUR_MS, status: { pendingInteraction: { kind: 'approval' } } }),
      coordinator('a-run', { lastPromptAt: NOW - 3 * HOUR_MS, status: { running: true } }), coordinator('a-unread', { lastPromptAt: NOW - 5 * HOUR_MS, status: { completionUnread: true } }), coordinator('a-fail', { lastPromptAt: NOW - 4 * HOUR_MS, status: { completionFailed: true } }),
    ], expected: [['a-run', 'a-fail'], ['a-unread', 'a-wait', 'a-unknown', 'i-new', 'i-old', 'i-unknown']] },
    { label: '最后活动相同时按 id 稳定排序', rows: [
      coordinator('c-b', { lastPromptAt: NOW - 1_000 }), coordinator('c-a', { lastPromptAt: NOW - 1_000 }),
    ], expected: [['c-a', 'c-b'], []] },
    { label: '活跃组同样按 id 稳定排序', rows: [
      coordinator('a-b', { lastPromptAt: NOW - 1_000, status: { completionFailed: true } }), coordinator('a-a', { lastPromptAt: NOW - 1_000, status: { running: true } }),
    ], expected: [['a-a', 'a-b'], []] },
    { label: '子会话即使标了协调者 preset 也排除', rows: [
      coordinator('child-parent', { parentId: MAIN }), coordinator('child-parent-session', { parentSessionId: MAIN }), coordinator('child-origin', { origin: 'subagent' }), coordinator('c1', { lastPromptAt: NOW - 1_000 }),
    ], expected: [['c1'], []] },
  ]
  for (const { label, rows, expected } of cases) assert.deepEqual(ids(select(rows)), expected, label)

  const populated = select([
    coordinator('c-old', { title: '发布 1.7', lastPromptAt: NOW - 2 * HOUR_MS, status: { pendingInteraction: { kind: 'approval' } } }), coordinator('c-new', { title: '修复登录', lastPromptAt: NOW - 5 * MINUTE_MS, status: { running: true } }), { id: 'worker', preset: EXECUTOR_AGENT_PRESET, title: '执行者', lastPromptAt: NOW - 1 * HOUR_MS },
  ])
assert.deepEqual(populated.visible.map(chip => [chip.title, chip.statusLabel, chip.relative]), [['修复登录', '运行中', '5 分钟前'], ['发布 1.7', '待你处理', '2 小时前']])
  assert.deepEqual([populated.hidden[0]?.title, populated.hidden[0]?.relative], ['执行者', '1 小时前'])
  assert.equal(select(Array.from({ length: 4 }, (_, i) => coordinator(`k${i}`, { lastPromptAt: NOW - i * 60_000 }))).visible.length, MAX_VISIBLE_COORDINATORS)
})

test('五态逐条映射与优先级 running > completionFailed > pendingInteraction > completionUnread', () => {
  const cases: ReadonlyArray<{ label: string; status?: SessionStatusLike; expectedLabel: string; expectedTone: CoordinatorChip['tone'] }> = [
    { label: '运行中', status: { running: true }, expectedLabel: '运行中', expectedTone: 'running' }, { label: '待你处理（pendingInteraction）', status: { pendingInteraction: { kind: 'approval' } }, expectedLabel: '待你处理', expectedTone: 'waiting' }, { label: '失败（含未读）', status: { completionFailed: true, completionUnread: true }, expectedLabel: '失败', expectedTone: 'failed' },
    { label: '待查看（completionUnread）', status: { completionUnread: true }, expectedLabel: '待查看', expectedTone: 'unread' }, { label: '空闲（状态缺失）', expectedLabel: '空闲', expectedTone: 'idle' }, { label: '四态重叠时 running 最优先', status: { running: true, pendingInteraction: { kind: 'approval' }, completionFailed: true, completionUnread: true }, expectedLabel: '运行中', expectedTone: 'running' },
    { label: '失败/等待/未读重叠时失败优先', status: { pendingInteraction: { kind: 'approval' }, completionFailed: true, completionUnread: true }, expectedLabel: '失败', expectedTone: 'failed' }, { label: '等待/未读重叠时待你处理优先', status: { pendingInteraction: { kind: 'approval' }, completionUnread: true }, expectedLabel: '待你处理', expectedTone: 'waiting' },
    { label: '仅待查看（未读基线）', status: { completionUnread: true }, expectedLabel: '待查看', expectedTone: 'unread' },
  ]
  for (const { label, status, expectedLabel, expectedTone } of cases) {
    const chip = select([coordinator('c1', { lastPromptAt: NOW - 1_000, ...(status !== undefined ? { status } : {}) })]).visible[0]; assert.deepEqual([chip?.statusLabel, chip?.tone], [expectedLabel, expectedTone], label)
  }
})

test('父子聚合：父状态、子任务计数与状态详情按约定合成', () => {
  type ChildStatus = SessionStatusLike | undefined
  const cases: ReadonlyArray<{
    label: string
    parentStatus?: SessionStatusLike
    children?: readonly ChildStatus[]
    expected: { statusLabel: string; runningSubagentCount: number; failedSubagentCount: number; tone?: CoordinatorChip['tone']; statusDetail?: string }
  }> = [
    { label: '父会话空闲 + 一个子会话运行中：整体运行中并计数', children: [{ running: true }],
      expected: { statusLabel: '运行中', runningSubagentCount: 1, failedSubagentCount: 0, tone: 'running', statusDetail: '运行中（1 个子任务在跑）' } },
    { label: '父会话与子会话都空闲：整体空闲且计数为 0', children: [{}],
      expected: { statusLabel: '空闲', runningSubagentCount: 0, failedSubagentCount: 0 } },
    { label: '子会话状态缺失时回退父会话状态，不抛错', children: [undefined],
      expected: { statusLabel: '空闲', runningSubagentCount: 0, failedSubagentCount: 0 } },
    { label: '父会话运行中，无运行中子会话时无子任务后缀', parentStatus: { running: true }, children: [{}],
      expected: { statusLabel: '运行中', runningSubagentCount: 0, failedSubagentCount: 0, statusDetail: '运行中' } },
    { label: '父会话失败 + 子会话运行中：running 优先', parentStatus: { completionFailed: true }, children: [{ running: true }],
      expected: { statusLabel: '运行中', runningSubagentCount: 1, failedSubagentCount: 0 } },
    { label: '父会话失败 + 子会话空闲：整体失败', parentStatus: { completionFailed: true }, children: [{}],
      expected: { statusLabel: '失败', runningSubagentCount: 0, failedSubagentCount: 0 } },
    { label: '子会话失败 + 父会话空闲：失败子任务单独标注', children: [{ completionFailed: true }],
      expected: { statusLabel: '空闲', runningSubagentCount: 0, failedSubagentCount: 1, statusDetail: '空闲（1 个子任务失败）' } },
    { label: '缺 subagentCatalog 时按 0 处理', expected: { statusLabel: '空闲', runningSubagentCount: 0, failedSubagentCount: 0 } },
  ]
  for (const { label, parentStatus, children, expected } of cases) {
    const childIds = children?.map((_, index) => `sub-${index + 1}`) ?? []
    const chip = select([
      coordinator('c1', { lastPromptAt: NOW - 1_000, ...(parentStatus !== undefined ? { status: parentStatus } : {}), ...(children !== undefined ? { children: childIds } : {}) }),
      ...(children ?? []).map((status, index) => ({
        id: childIds[index] ?? '', preset: 'orch-executor', parentId: 'c1', ...(status !== undefined ? { status } : {}),
      })),
    ]).visible[0]
assert.deepEqual(chip === undefined ? undefined : { statusLabel: chip.statusLabel, runningSubagentCount: chip.runningSubagentCount, failedSubagentCount: chip.failedSubagentCount, ...(expected.tone !== undefined ? { tone: chip.tone } : {}), ...(expected.statusDetail !== undefined ? { statusDetail: chip.statusDetail } : {}), }, expected, label)
  }
})

test('字段缺失按约定降级且不抛错；缺 lastPromptAt 时回退 byId.updatedAt', () => {
  const [fallback] = select([coordinator('c1', { updatedAt: NOW - 3 * MINUTE_MS })]).visible
assert.deepEqual(fallback === undefined ? undefined : { title: fallback.title, statusLabel: fallback.statusLabel, lastActivity: fallback.lastActivity, relative: fallback.relative, }, { title: '—', statusLabel: '空闲', lastActivity: NOW - 3 * MINUTE_MS, relative: '3 分钟前' })
})

test('主会话门控：助理 preset 渲染，缺 preset 退化为 root，非助理不渲染；带父会话时不 root 退化', () => {
  const rows = [coordinator('c1', { lastPromptAt: NOW - 1_000 })]; assert.deepEqual(ids(select(rows)), [['c1'], []]); assert.deepEqual(ids(select(rows, { preset: undefined })), [['c1'], []])
  for (const preset of [null, COORDINATOR, 'standard']) assert.deepEqual(select(rows, { preset }).visible, [], String(preset))
  const sub = selectCoordinatorChips(build([
    { id: MAIN, title: '子会话', parentId: 's-parent' }, coordinator('c1', { lastPromptAt: NOW - 1_000 }),
  ]), MAIN, NOW)
  assert.deepEqual(ids(sub), [[], []])
})

test('formatRelativeTime 边界：59s/60s/59m/60m/23h/24h', () => {
assert.deepEqual([ formatRelativeTime(NOW, NOW - 59_000), formatRelativeTime(NOW, NOW - 60_000), formatRelativeTime(NOW, NOW - 59 * MINUTE_MS), formatRelativeTime(NOW, NOW - 60 * MINUTE_MS), formatRelativeTime(NOW, NOW - 23 * HOUR_MS), formatRelativeTime(NOW, NOW - 24 * HOUR_MS), formatRelativeTime(NOW, undefined), formatRelativeTime(NOW, null), formatRelativeTime(NOW, NOW + 5_000), ], ['刚刚', '1 分钟前', '59 分钟前', '1 小时前', '23 小时前', '1 天前', '—', '—', '刚刚'])
})

test('isLatestTurn 比较 TurnLocation.turn 与 timeline 末轮', () => {
assert.deepEqual([ isLatestTurn({ turn: 12 }, { turnOrder: [10, 11, 12] }), isLatestTurn({ turn: 11 }, { turnOrder: [10, 11, 12] }), isLatestTurn(12, { turnOrder: [10, 11, 12] }), isLatestTurn({ turn: 12 }, { turnOrder: [] }), isLatestTurn(undefined, { turnOrder: [12] }), isLatestTurn({ turn: 12 }, undefined), ], [true, false, true, false, false, false])
})
