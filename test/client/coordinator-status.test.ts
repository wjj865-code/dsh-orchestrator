import test from 'node:test'
import assert from 'node:assert/strict'
import {
  ASSISTANT_AGENT_PRESET,
  COORDINATOR_AGENT_PRESET,
  DAY_MS,
  EXECUTOR_AGENT_PRESET,
  EXPLORER_AGENT_PRESET,
  HOUR_MS,
  MAX_VISIBLE_COORDINATORS,
  MINUTE_MS,
} from '../../client/src/coordinator-status/constants.ts'
import { formatRelativeTime, isLatestTurn, selectCoordinatorChips } from '../../client/src/coordinator-status/selector.ts'
import type {
  CoordinatorChip, CoordinatorSources, SessionProjectionSnapshotLike, SessionRowLike, SessionStatusLike,
} from '../../client/src/coordinator-status/selector.ts'

const NOW = Date.UTC(2026, 11, 14, 8, 0, 0)
const MAIN = 's-main'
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
}

const build = (rows: readonly FixtureRow[]): CoordinatorSources => {
  const ids = rows.map(row => row.id)
  const byId: Record<string, SessionRowLike> = {}
  const projectionsBySession: Record<string, SessionProjectionSnapshotLike> = {}
  const statuses = new Map<string, SessionStatusLike>()
  for (const row of rows) {
    byId[row.id] = {
      ...(row.title !== undefined ? { title: row.title } : {}),
      ...(row.updatedAt !== undefined ? { updatedAt: row.updatedAt } : {}),
      ...(row.parentId !== undefined ? { parentId: row.parentId } : {}),
      ...(row.parentSessionId !== undefined ? { parentSessionId: row.parentSessionId } : {}),
      ...(row.origin !== undefined ? { origin: row.origin } : {}),
      ...(row.running !== undefined ? { running: row.running } : {}),
      ...(row.lastPromptAt !== undefined
        ? { projectionValues: { sessionListMetadata: { lastPromptAt: row.lastPromptAt } } }
        : {}),
    }
    projectionsBySession[row.id] = {
      values: {
        ...(row.preset !== undefined ? { agentPreset: row.preset } : {}),
        ...(row.title !== undefined ? { title: row.title } : {}),
        ...(row.lastPromptAt !== undefined
          ? { sessionListMetadata: { lastPromptAt: row.lastPromptAt } }
          : {}),
        ...(row.children !== undefined
          ? { subagentCatalog: row.children.map(id => ({ id })) }
          : {}),
      },
    }
    if (row.status !== undefined) statuses.set(row.id, row.status)
  }
  return { ids, byId, projectionsBySession, statuses }
}

const coordinator = (id: string, extra: Omit<FixtureRow, 'id' | 'preset'> = {}): FixtureRow => ({
  id,
  preset: COORDINATOR,
  ...extra,
})

const withMain = (rows: readonly FixtureRow[], main: Partial<FixtureRow> = {}): FixtureRow[] => [
  { id: MAIN, preset: ASSISTANT_AGENT_PRESET, title: '主会话', ...main },
  ...rows,
]

test('助理直派会话按最后活动排序，其他 preset 不出现', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c-old', { title: '发布 1.7', lastPromptAt: NOW - 2 * HOUR_MS, status: { pendingInteraction: { kind: 'approval' } } }),
    coordinator('c-new', { title: '修复登录', lastPromptAt: NOW - 5 * MINUTE_MS, status: { running: true } }),
    { id: 'worker', preset: EXECUTOR_AGENT_PRESET, title: '执行者', lastPromptAt: NOW - 1 * HOUR_MS },
    { id: 'verifier', preset: 'orch-verifier', title: '验收者', lastPromptAt: NOW - 1_000 },
  ])), MAIN, NOW)
  assert.equal(chips.total, 3)
  assert.deepEqual(chips.visible.map(chip => chip.id), ['c-new', 'worker'])
  assert.equal(chips.visible[0]?.title, '修复登录')
  assert.equal(chips.visible[0]?.statusLabel, '运行中')
  assert.equal(chips.visible[0]?.relative, '5 分钟前')
  assert.equal(chips.visible[1]?.title, '执行者')
  assert.equal(chips.visible[1]?.relative, '1 小时前')
  assert.equal(chips.overflow, 1)
})

test('空列表与没有助理直派会话时都返回空，不留占位', () => {
  const empty = selectCoordinatorChips(build(withMain([])), MAIN, NOW)
  assert.equal(empty.total, 0)
  assert.deepEqual(empty.visible, [])
  const notDispatched = selectCoordinatorChips(build(withMain([
    { id: 'w1', preset: 'orch-planner', title: '计划者' },
    { id: 'w2', preset: 'orch-verifier', title: '验收者' },
  ])), MAIN, NOW)
  assert.equal(notDispatched.total, 0)
  assert.deepEqual(notDispatched.visible, [])
})

test('探索者与执行者会话也进入状态条', () => {
  const chips = selectCoordinatorChips(build(withMain([
    { id: 'e1', preset: EXPLORER_AGENT_PRESET, title: '查版本', lastPromptAt: NOW - 2 * MINUTE_MS },
    { id: 'x1', preset: EXECUTOR_AGENT_PRESET, title: '改函数名', lastPromptAt: NOW - 1 * MINUTE_MS },
  ])), MAIN, NOW)
  assert.equal(chips.total, 2)
  assert.deepEqual(chips.visible.map(chip => chip.id), ['x1', 'e1'])
})

test('最多显示两个协调者，其余折算为 +N', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { lastPromptAt: NOW - 1 * MINUTE_MS }),
    coordinator('c2', { lastPromptAt: NOW - 2 * MINUTE_MS }),
    coordinator('c3', { lastPromptAt: NOW - 3 * MINUTE_MS }),
  ])), MAIN, NOW)
  assert.equal(chips.total, 3)
  assert.equal(chips.visible.length, MAX_VISIBLE_COORDINATORS)
  assert.equal(chips.overflow, 1)
})

test('最后活动相同时按 id 稳定排序', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c-b', { lastPromptAt: NOW - 1_000 }),
    coordinator('c-a', { lastPromptAt: NOW - 1_000 }),
  ])), MAIN, NOW)
  assert.deepEqual(chips.visible.map(chip => chip.id), ['c-a', 'c-b'])
})

test('当前会话不作为 chip 出现', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { lastPromptAt: NOW - 1_000 }),
  ])), MAIN, NOW)
  assert.equal(chips.total, 1)
  assert.ok(chips.visible.every(chip => chip.id !== MAIN))
})

test('子会话即使标了协调者 preset 也被排除', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('child-parent', { parentId: MAIN }),
    coordinator('child-parent-session', { parentSessionId: MAIN }),
    coordinator('child-origin', { origin: 'subagent' }),
    coordinator('c1', { lastPromptAt: NOW - 1_000 }),
  ])), MAIN, NOW)
  assert.equal(chips.total, 1)
  assert.deepEqual(chips.visible.map(chip => chip.id), ['c1'])
})

test('五态逐条映射与优先级 running > completionFailed > pendingInteraction > completionUnread', () => {
  const cases: ReadonlyArray<{ label: string; status?: SessionStatusLike; expectedLabel: string }> = [
    { label: '运行中', status: { running: true }, expectedLabel: '运行中' },
    { label: '等待交互', status: { pendingInteraction: { kind: 'approval' } }, expectedLabel: '等待交互' },
    { label: '失败（含未读）', status: { completionFailed: true, completionUnread: true }, expectedLabel: '失败' },
    { label: '完成未读', status: { completionUnread: true }, expectedLabel: '完成未读' },
    { label: '空闲（状态缺失）', expectedLabel: '空闲' },
    { label: '四态重叠时 running 最优先', status: { running: true, pendingInteraction: { kind: 'approval' }, completionFailed: true, completionUnread: true }, expectedLabel: '运行中' },
    { label: '失败/等待/未读重叠时失败优先', status: { pendingInteraction: { kind: 'approval' }, completionFailed: true, completionUnread: true }, expectedLabel: '失败' },
    { label: '等待/未读重叠时等待交互优先', status: { pendingInteraction: { kind: 'approval' }, completionUnread: true }, expectedLabel: '等待交互' },
    { label: '仅完成未读（未读基线）', status: { completionUnread: true }, expectedLabel: '完成未读' },
  ]
  for (const { label, status, expectedLabel } of cases) {
    const chips = selectCoordinatorChips(build(withMain([
      coordinator('c1', { lastPromptAt: NOW - 1_000, ...(status !== undefined ? { status } : {}) }),
    ])), MAIN, NOW)
    assert.equal(chips.visible[0]?.statusLabel, expectedLabel, label)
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
    { label: '父会话运行中：整体运行中，无运行中子会话时不加子任务后缀', parentStatus: { running: true }, children: [{}],
      expected: { statusLabel: '运行中', runningSubagentCount: 0, failedSubagentCount: 0, statusDetail: '运行中' } },
    { label: '父会话失败 + 子会话运行中：running 优先整体显示运行中', parentStatus: { completionFailed: true }, children: [{ running: true }],
      expected: { statusLabel: '运行中', runningSubagentCount: 1, failedSubagentCount: 0 } },
    { label: '父会话失败 + 子会话空闲：整体仍为失败', parentStatus: { completionFailed: true }, children: [{}],
      expected: { statusLabel: '失败', runningSubagentCount: 0, failedSubagentCount: 0 } },
    { label: '子会话失败 + 父会话空闲：整体空闲，失败子任务单独标注', children: [{ completionFailed: true }],
      expected: { statusLabel: '空闲', runningSubagentCount: 0, failedSubagentCount: 1, statusDetail: '空闲（1 个子任务失败）' } },
    { label: '缺 subagentCatalog 时按 0 处理且不抛错',
      expected: { statusLabel: '空闲', runningSubagentCount: 0, failedSubagentCount: 0 } },
  ]
  for (const { label, parentStatus, children, expected } of cases) {
    const childIds = children?.map((_, index) => `sub-${index + 1}`) ?? []
    const chips = selectCoordinatorChips(build(withMain([
      coordinator('c1', {
        lastPromptAt: NOW - 1_000,
        ...(parentStatus !== undefined ? { status: parentStatus } : {}),
        ...(children !== undefined ? { children: childIds } : {}),
      }),
      ...(children ?? []).map((status, index) => ({
        id: childIds[index] ?? '',
        preset: 'orch-executor',
        parentId: 'c1',
        ...(status !== undefined ? { status } : {}),
      })),
    ])), MAIN, NOW)
    const chip = chips.visible[0]
    assert.deepEqual(chip === undefined ? undefined : {
      statusLabel: chip.statusLabel,
      runningSubagentCount: chip.runningSubagentCount,
      failedSubagentCount: chip.failedSubagentCount,
      ...(expected.tone !== undefined ? { tone: chip.tone } : {}),
      ...(expected.statusDetail !== undefined ? { statusDetail: chip.statusDetail } : {}),
    }, expected, label)
  }
})

test('字段缺失按约定降级且不抛错', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1'),
  ])), MAIN, NOW)
  assert.equal(chips.total, 1)
  assert.equal(chips.visible[0]?.title, '—')
  assert.equal(chips.visible[0]?.statusLabel, '空闲')
  assert.equal(chips.visible[0]?.lastActivity, undefined)
  assert.equal(chips.visible[0]?.relative, '—')
})

test('缺 lastPromptAt 时回退 byId.updatedAt', () => {
  const chips = selectCoordinatorChips(build(withMain([
    coordinator('c1', { updatedAt: NOW - 3 * MINUTE_MS }),
  ])), MAIN, NOW)
  assert.equal(chips.visible[0]?.lastActivity, NOW - 3 * MINUTE_MS)
  assert.equal(chips.visible[0]?.relative, '3 分钟前')
})

test('主会话门控：助理 preset 渲染，缺 preset 退化为 root，非助理不渲染', () => {
  const rows = [coordinator('c1', { lastPromptAt: NOW - 1_000 })]
  assert.equal(selectCoordinatorChips(build(withMain(rows)), MAIN, NOW).total, 1)
  assert.equal(selectCoordinatorChips(build(withMain(rows, { preset: undefined })), MAIN, NOW).total, 1)
  assert.equal(selectCoordinatorChips(build(withMain(rows, { preset: null })), MAIN, NOW).total, 0)
  assert.equal(selectCoordinatorChips(build(withMain(rows, { preset: COORDINATOR })), MAIN, NOW).total, 0)
  assert.equal(selectCoordinatorChips(build(withMain(rows, { preset: 'standard' })), MAIN, NOW).total, 0)
})

test('缺 preset 且当前会话带父会话时不做 root 退化', () => {
  const sources = build([
    { id: MAIN, title: '子会话', parentId: 's-parent' },
    coordinator('c1', { lastPromptAt: NOW - 1_000 }),
  ])
  assert.equal(selectCoordinatorChips(sources, MAIN, NOW).total, 0)
})

test('formatRelativeTime 边界：59s/60s/59m/60m/23h/24h', () => {
  assert.equal(formatRelativeTime(NOW, NOW - 59_000), '刚刚')
  assert.equal(formatRelativeTime(NOW, NOW - 60_000), '1 分钟前')
  assert.equal(formatRelativeTime(NOW, NOW - 59 * MINUTE_MS), '59 分钟前')
  assert.equal(formatRelativeTime(NOW, NOW - 60 * MINUTE_MS), '1 小时前')
  assert.equal(formatRelativeTime(NOW, NOW - 23 * HOUR_MS), '23 小时前')
  assert.equal(formatRelativeTime(NOW, NOW - 24 * HOUR_MS), '1 天前')
  assert.equal(formatRelativeTime(NOW, undefined), '—')
  assert.equal(formatRelativeTime(NOW, null), '—')
  assert.equal(formatRelativeTime(NOW, NOW + 5_000), '刚刚')
})

test('isLatestTurn 比较 TurnLocation.turn 与 timeline 末轮', () => {
  assert.equal(isLatestTurn({ turn: 12 }, { turnOrder: [10, 11, 12] }), true)
  assert.equal(isLatestTurn({ turn: 11 }, { turnOrder: [10, 11, 12] }), false)
  assert.equal(isLatestTurn(12, { turnOrder: [10, 11, 12] }), true)
  assert.equal(isLatestTurn({ turn: 12 }, { turnOrder: [] }), false)
  assert.equal(isLatestTurn(undefined, { turnOrder: [12] }), false)
  assert.equal(isLatestTurn({ turn: 12 }, undefined), false)
})
