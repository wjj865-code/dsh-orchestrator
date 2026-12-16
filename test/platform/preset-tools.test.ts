import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { tempDir } from '../helpers.ts'
import { apply, name } from '../../preset-tools.ts'
import type { PresetToolsConfig } from '../../preset-tools.ts'
import { asContext } from '../helpers.ts'
// 审计日志目录注入临时目录，不碰真实 DSH_HOME；本文件只断言工具可见性这一可观察行为。
const logHome = tempDir('orch-preset-log-')
const logStateDir = join(logHome, 'state', 'orchestrator')
const applyIsolated = (ctx: FakeCtx, config: PresetToolsConfig = {}): void => apply(asContext(ctx), { stateDir: logStateDir, ...config })
after(() => { rmSync(logHome, { recursive: true, force: true }) })
/** 平台 `restrict` 接受的过滤条件。 */
interface RestrictFilter {
  allow?: string[]
  deny?: string[]
}
/** 一条已生效的 restriction；lift 后从栈里移除。 */
interface Restriction {
  allow?: ReadonlySet<string>
  deny?: ReadonlySet<string>
  active: boolean
}
/** 假 ctx：只暴露测试要观察的最终可见工具集合与卸载入口。 */
interface FakeCtx {
  tools: {
    view?: () => { restrictableNames: ReadonlySet<string> }
    restrict: (filter: RestrictFilter) => () => void
  }
  on: (event: string, listener: () => void) => () => void
  effect: (register: () => () => void) => unknown
  logger: { info: (message: string) => void }
  setGlobals: (next: string[]) => void
  fire: () => void
  visible: (presetOwned?: string[]) => string[]
  listenerCount: () => number
  cleanup: () => void
}
/**
 * 假 ctx：按平台 ToolsService.restrict 的可观察语义维护生效规则。
 * - `restrict` 校验后立即入栈并同步发 `tools/change`；lift 幂等，只撤销自己那条规则。
 * - `allow` 名字必须是当前已继承的全局工具（预设自有工具不在其中）；任何名单含 `run_code` 都拒绝。
 * - `deny` 可点名尚未注册的工具；`view()` 只在旧宿主存在，列当前已注册的全局工具。
 * - `visible` 是预设下子会话最终看到的工具表：(全局工具 ∪ 预设自有工具) 同时满足全部活跃规则，allow 取交集、deny 剔除。
 */
const makeCtx = (globals: string[] = [], legacy = true): FakeCtx => {
  let names = [...globals]
  const listeners: Array<() => void> = []
  const restrictions: Restriction[] = []
  const cleanups: Array<() => void> = []
  const notify = (): void => { for (const listener of [...listeners]) listener() }
  return {
    tools: {
      ...legacy ? { view: () => ({ restrictableNames: new Set(names) }) } : {},
      restrict: filter => {
        if (filter.allow === undefined && filter.deny === undefined) throw new Error('tools.restrict({}) is a no-op: pass `allow` and/or `deny`')
        const named = [...filter.allow ?? [], ...filter.deny ?? []]
        if (named.includes('run_code')) throw new Error('tools.restrict() cannot name reserved PTC program entry "run_code"; restrict the tools programs call instead')
        const unknown = (filter.allow ?? []).filter(item => !names.includes(item))
        if (unknown.length > 0) throw new Error(`tools.restrict() names unknown inherited tool${unknown.length > 1 ? 's' : ''} ${unknown.map(item => `"${item}"`).join(', ')}`)
        const restriction: Restriction = {
          ...filter.allow !== undefined ? { allow: new Set(filter.allow) } : {},
          ...filter.deny !== undefined ? { deny: new Set(filter.deny) } : {},
          active: true,
        }
        restrictions.push(restriction)
        notify()
        return () => {
          if (!restriction.active) return
          restriction.active = false
          const index = restrictions.indexOf(restriction)
          if (index >= 0) restrictions.splice(index, 1)
          notify()
        }
      },
    },
    on: (event, listener) => {
      assert.equal(event, 'tools/change')
      listeners.push(listener)
      return () => {
        const index = listeners.indexOf(listener)
        if (index >= 0) listeners.splice(index, 1)
      }
    },
    effect: fn => { cleanups.push(fn()); return () => {} },
    logger: { info: () => {} },
    setGlobals: next => { names = [...next] },
    fire: notify,
    visible: (presetOwned: string[] = []) => {
      let shown = [...new Set([...names, ...presetOwned])]
      for (const restriction of restrictions) {
        if (!restriction.active) continue
        const allow = restriction.allow
        const deny = restriction.deny
        if (allow !== undefined) shown = shown.filter(item => allow.has(item))
        if (deny !== undefined) shown = shown.filter(item => !deny.has(item))
      }
      return shown.sort()
    },
    listenerCount: () => listeners.length,
    cleanup: () => { for (const fn of cleanups) fn() },
  }
}

test('旧宿主 allow：名单内全局工具与预设自有工具保留，名单外全局工具隐藏，卸载后恢复', () => {
  const ctx = makeCtx(['task_create', 'read', 'bash'])
  applyIsolated(ctx, { allow: ['task_create'] })
  assert.equal(name, 'dsh-orchestrator-preset-tools')
  assert.deepEqual(ctx.visible(['ask_user_question']), ['ask_user_question', 'task_create'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(['ask_user_question']), ['ask_user_question', 'bash', 'read', 'task_create'])
})

test('旧宿主 allow：mount 后动态注册的名单外全局工具保持隐藏，预设自有工具保留，卸载后恢复', () => {
  const ctx = makeCtx(['task_create', 'read'])
  applyIsolated(ctx, { allow: ['task_create'] })
  assert.deepEqual(ctx.visible(['ask_user_question']), ['ask_user_question', 'task_create'])
  // 模拟别的插件后注册新工具（不写死工具名，按「不在 allow 的全局工具」判定）。
  ctx.setGlobals(['task_create', 'read', 'exec_shell'])
  ctx.fire()
  assert.deepEqual(ctx.visible(['ask_user_question']), ['ask_user_question', 'task_create'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(['ask_user_question']), ['ask_user_question', 'exec_shell', 'read', 'task_create'])
})

test('旧宿主 allow：mount 时名单外全局工具立即隐藏，晚注册工具也不可见，卸载后恢复全部原始工具', () => {
  const ctx = makeCtx(['task_create', 'read', 'bash', 'glob'])
  applyIsolated(ctx, { allow: ['task_create'] })
  assert.deepEqual(ctx.visible(), ['task_create'])
  ctx.setGlobals(['task_create', 'read', 'bash', 'glob', 'web_search'])
  ctx.fire()
  assert.deepEqual(ctx.visible(), ['task_create'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(), ['bash', 'glob', 'read', 'task_create', 'web_search'])
})

test('旧宿主 allow：名单内已注册工具保留，名单外晚注册仍隐藏，重复 tools/change 稳定，卸载后恢复', () => {
  const ctx = makeCtx(['task_create', 'task_query'])
  applyIsolated(ctx, { allow: ['task_create', 'task_query'] })
  assert.deepEqual(ctx.visible(), ['task_create', 'task_query'])
  ctx.setGlobals(['task_create', 'task_query', 'show_view'])
  ctx.fire()
  assert.deepEqual(ctx.visible(), ['task_create', 'task_query'])
  ctx.fire()
  assert.deepEqual(ctx.visible(), ['task_create', 'task_query'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(), ['show_view', 'task_create', 'task_query'])
})

test('旧宿主 allow：初始未注册的名单内全局工具晚注册后保留，其余新工具被隐藏，预设自有工具不受影响', () => {
  const ctx = makeCtx([])
  applyIsolated(ctx, { allow: ['task_create'] })
  assert.deepEqual(ctx.visible(['ask_user_question']), ['ask_user_question'])
  ctx.setGlobals(['task_create', 'task_query'])
  ctx.fire()
  assert.deepEqual(ctx.visible(['ask_user_question']), ['ask_user_question', 'task_create'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(['ask_user_question']), ['ask_user_question', 'task_create', 'task_query'])
})

test('旧宿主 allow：四个原生自动化工具初始及晚注册均保留，未知的后续工具继续隐藏，卸载后清理监听并恢复', () => {
  const schedule = ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
  const finalGlobals = [...schedule, 'task_create', 'read', 'bash', 'task_report', 'spawn_teammate', 'schedule_future']
  for (const initial of [schedule, []]) {
    const ctx = makeCtx([...initial, 'read', 'bash', 'task_report', 'spawn_teammate'])
    applyIsolated(ctx, { allow: ['task_create', ...schedule] })
    assert.deepEqual(ctx.visible(), [...initial].sort())
    ctx.setGlobals(finalGlobals)
    ctx.fire()
    assert.deepEqual(ctx.visible(), [...schedule, 'task_create'].sort())
    ctx.cleanup()
    assert.equal(ctx.listenerCount(), 0)
    assert.deepEqual(ctx.visible(), [...finalGlobals].sort())
  }
})

test('旧宿主 allow 是保留名单：点名未注册或预设自有工具不抛错，晚注册后仅名单内全局工具保留', () => {
  const ctx = makeCtx(['task_create', 'read', 'bash'])
  applyIsolated(ctx, { allow: ['task_create', 'ask_user_question', 'future_tool'] })
  assert.deepEqual(ctx.visible(['ask_user_question']), ['ask_user_question', 'task_create'])
  ctx.setGlobals(['task_create', 'read', 'bash', 'ask_user_question', 'future_tool', 'other_late'])
  ctx.fire()
  assert.deepEqual(ctx.visible(), ['ask_user_question', 'future_tool', 'task_create'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(), ['ask_user_question', 'bash', 'future_tool', 'other_late', 'read', 'task_create'])
})

test('旧宿主 allow：run_code 不进入 deny 补集，仍可见；允许的全局保留、其余全局隐藏，卸载后恢复', () => {
  const ctx = makeCtx(['run_code', 'task_create', 'read'])
  applyIsolated(ctx, { allow: ['task_create'] })
  assert.deepEqual(ctx.visible(), ['run_code', 'task_create'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(), ['read', 'run_code', 'task_create'])
})

test('空配置与空 allow 直接报错，不注册监听也不收窄工具', () => {
  const ctx = makeCtx(['read'])
  assert.throws(() => applyIsolated(ctx, {}), /allow/)
  assert.throws(() => applyIsolated(ctx, { allow: [] }), /allow/)
  assert.equal(ctx.listenerCount(), 0)
  assert.deepEqual(ctx.visible(), ['read'])
})

test('遮挡式 deny：只遮点名工具，其余全局工具与未点名的预设自有工具保留，卸载后恢复', () => {
  const ctx = makeCtx(['context', 'memory_note', 'task_query', 'task_report', 'read'])
  applyIsolated(ctx, { deny: ['memory_note'] })
  assert.deepEqual(ctx.visible(['ask_user_question', 'bash']), ['ask_user_question', 'bash', 'context', 'read', 'task_query', 'task_report'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(['ask_user_question', 'bash']), ['ask_user_question', 'bash', 'context', 'memory_note', 'read', 'task_query', 'task_report'])
})

test('遮挡式 deny：未注册的 name 不报错，晚注册的 deny 目标经 tools/change 被遮，重复触发稳定，卸载后恢复', () => {
  const ctx = makeCtx(['context'])
  applyIsolated(ctx, { deny: ['memory_note'] })
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context'])
  ctx.setGlobals(['context', 'memory_note'])
  ctx.fire()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context'])
  ctx.fire()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context', 'memory_note'])
})

test('keep：未注册时静默等待，不改变可见性；晚注册的 keep 目标可见且不被误遮，卸载后恢复', () => {
  const ctx = makeCtx(['memory_note', 'task_report'])
  applyIsolated(ctx, { deny: ['memory_note'], keep: ['context', 'task_query', 'task_report'] })
  // 只注册了 task_report；context / task_query 还没注册 → 不抛、不误报、不遮。
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'task_report'])
  ctx.setGlobals(['memory_note', 'task_report', 'context', 'task_query'])
  ctx.fire()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context', 'task_query', 'task_report'])
  ctx.fire()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context', 'task_query', 'task_report'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context', 'memory_note', 'task_query', 'task_report'])
})

test('keep-only（deny 为空）：不遮任何工具，晚注册工具仍可见，撤销后移除监听且可见性不变', () => {
  // 子会话预设 0.29.x 起就是这一形态：不再遮 memory_note（子会话可写项目记忆），只 keep 声明。
  const ctx = makeCtx(['context', 'memory_note', 'task_query', 'task_report'])
  applyIsolated(ctx, { keep: ['context', 'task_query', 'task_report', 'memory_note'] })
  assert.deepEqual(ctx.visible(['bash', 'ask_user_question']), ['ask_user_question', 'bash', 'context', 'memory_note', 'task_query', 'task_report'])
  ctx.setGlobals(['context', 'memory_note', 'task_query', 'task_report', 'task_detail'])
  ctx.fire()
  // memory_note 不被遮：子会话工具表里保留它（写权限由执行层按任务归属校验）。
  assert.deepEqual(ctx.visible(), ['context', 'memory_note', 'task_detail', 'task_query', 'task_report'])
  ctx.cleanup()
  assert.equal(ctx.listenerCount(), 0)
  assert.deepEqual(ctx.visible(), ['context', 'memory_note', 'task_detail', 'task_query', 'task_report'])
})

test('配置互斥：allow 与 deny 只能二选一，deny 与 keep 不许重叠，keep 只用于遮挡式，三名单全空报错', () => {
  assert.throws(() => applyIsolated(makeCtx([]), { allow: ['task_create'], deny: ['memory_note'] }), /二选一/)
  assert.throws(() => applyIsolated(makeCtx([]), { deny: ['memory_note'], keep: ['memory_note'] }), /冲突/)
  assert.throws(() => applyIsolated(makeCtx([]), { allow: ['task_create'], keep: ['context'] }), /keep/)
  // 三份名单全空是配置错误（工具表要么全空要么全开）；keep-only 合法，见上一条。
  assert.throws(() => applyIsolated(makeCtx([]), {}), /allow|deny/)
  assert.throws(() => applyIsolated(makeCtx([]), { deny: [], keep: [] }), /allow|deny/)
})

test('dispose 时移除 tools/change 监听并解除遮罩，原可见工具恢复，卸载后新注册工具不再被收窄，重复撤销幂等', () => {
  const ctx = makeCtx(['task_create', 'read', 'task_query'])
  applyIsolated(ctx, { allow: ['task_create'] })
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'task_create'])
  assert.equal(ctx.listenerCount(), 1)
  ctx.cleanup()
  assert.equal(ctx.listenerCount(), 0)
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'read', 'task_create', 'task_query'])
  // 卸载后新注册的全局工具不再被收窄。
  ctx.setGlobals(['task_create', 'read', 'task_query', 'exec_shell'])
  ctx.fire()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'exec_shell', 'read', 'task_create', 'task_query'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'exec_shell', 'read', 'task_create', 'task_query'])
})

test('0.3.0（无 view）：deny 一次点名即覆盖晚注册工具，未点名工具与预设自有工具保留，撤销后恢复', () => {
  const ctx = makeCtx(['context'], false)
  applyIsolated(ctx, { deny: ['memory_note'] })
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context'])
  ctx.setGlobals(['context', 'memory_note'])
  // 一条规则在查看时对当时全部工具生效：晚注册的 memory_note 即使不补发 tools/change 也被遮。
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context'])
  ctx.fire()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context', 'memory_note'])
})

test('0.3.0：allow 只保留名单内全局工具、隐藏名单外全局工具，晚注册工具也按名单过滤，撤销后恢复', () => {
  const ctx = makeCtx(['read', 'bash', 'task_create'], false)
  applyIsolated(ctx, { allow: ['read', 'task_create'] })
  assert.deepEqual(ctx.visible(), ['read', 'task_create'])
  ctx.setGlobals(['read', 'bash', 'task_create', 'glob'])
  ctx.fire()
  assert.deepEqual(ctx.visible(), ['read', 'task_create'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(), ['bash', 'glob', 'read', 'task_create'])
})

test('0.3.0：平台 restrict 拒绝 allow 含 run_code，插件传给平台前剔除它；假宿主按 allow 隐藏 run_code 只验证不改名过滤，不是 PTC 禁用证据', () => {
  const ctx = makeCtx(['read', 'run_code', 'bash'], false)
  // 假宿主与平台一致：原始 allow 含保留入口 run_code 会抛错，preset-tools 必须先过滤再下发。
  // 真实 PTC 根下 run_code 是唯一程序入口，预设层 restrict 不能命名也不能隐藏它；禁用靠受限预设显式挂 native 根，见 cordis-patch-yaml 的 PTC 边界用例与 probe。
  assert.throws(() => ctx.tools.restrict({ allow: ['run_code'] }), /run_code/)
  assert.throws(() => ctx.tools.restrict({ allow: ['read', 'run_code'] }), /run_code/)
  assert.deepEqual(ctx.visible(), ['bash', 'read', 'run_code'])
  applyIsolated(ctx, { allow: ['read', 'run_code'] })
  assert.deepEqual(ctx.visible(), ['read'])
  ctx.setGlobals(['read', 'run_code', 'bash', 'glob'])
  ctx.fire()
  assert.deepEqual(ctx.visible(), ['read'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(), ['bash', 'glob', 'read', 'run_code'])
})

test('0.3.0：allow 点名未继承的全局工具或预设自有工具时平台抛 unknown inherited tool，工具表不受影响', () => {
  const unknown = makeCtx(['read', 'task_create'], false)
  assert.throws(() => applyIsolated(unknown, { allow: ['read', 'future_tool'] }), /unknown inherited tool/)
  assert.deepEqual(unknown.visible(), ['read', 'task_create'])
  unknown.cleanup()
  const own = makeCtx(['read', 'task_create'], false)
  assert.throws(() => applyIsolated(own, { allow: ['read', 'ask_user_question'] }), /unknown inherited tool/)
  assert.deepEqual(own.visible(['ask_user_question']), ['ask_user_question', 'read', 'task_create'])
  own.cleanup()
})

test('0.3.0：keep 不依赖名字视图，也不改变可见性；晚注册的 keep 目标可见，未点名的预设自有工具保留，撤销后恢复', () => {
  const ctx = makeCtx(['context', 'memory_note', 'task_report'], false)
  applyIsolated(ctx, { deny: ['memory_note'], keep: ['context', 'task_query'] })
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context', 'task_report'])
  ctx.setGlobals(['context', 'memory_note', 'task_report', 'task_query'])
  ctx.fire()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context', 'task_query', 'task_report'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context', 'memory_note', 'task_query', 'task_report'])
})

test('0.3.0：keep-only 不改变可见性，晚注册工具仍可见，撤销后移除监听且可见性不变', () => {
  const ctx = makeCtx(['context', 'memory_note', 'task_report'], false)
  applyIsolated(ctx, { keep: ['context', 'task_report', 'task_query'] })
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context', 'memory_note', 'task_report'])
  ctx.setGlobals(['context', 'memory_note', 'task_report', 'task_query', 'task_detail'])
  ctx.fire()
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context', 'memory_note', 'task_detail', 'task_query', 'task_report'])
  ctx.cleanup()
  assert.equal(ctx.listenerCount(), 0)
  assert.deepEqual(ctx.visible(['bash']), ['bash', 'context', 'memory_note', 'task_detail', 'task_query', 'task_report'])
})

test('restrict 内同步触发 tools/change 时不重入，deny 与 allow 均保持正确可见性，撤销后恢复', () => {
  const denyCtx = makeCtx(['context', 'memory_note'], false)
  applyIsolated(denyCtx, { deny: ['memory_note'], keep: ['context'] })
  assert.deepEqual(denyCtx.visible(['bash']), ['bash', 'context'])
  denyCtx.setGlobals(['context', 'memory_note', 'task_report'])
  denyCtx.fire()
  assert.deepEqual(denyCtx.visible(['bash']), ['bash', 'context', 'task_report'])
  denyCtx.cleanup()
  assert.deepEqual(denyCtx.visible(['bash']), ['bash', 'context', 'memory_note', 'task_report'])
  const allowCtx = makeCtx(['read', 'bash'], false)
  applyIsolated(allowCtx, { allow: ['read'] })
  assert.deepEqual(allowCtx.visible(), ['read'])
  allowCtx.setGlobals(['read', 'bash', 'glob'])
  allowCtx.fire()
  assert.deepEqual(allowCtx.visible(), ['read'])
  allowCtx.cleanup()
  assert.deepEqual(allowCtx.visible(), ['bash', 'glob', 'read'])
})

test('0.3.0：run_code 仍不可 deny，插件跳过它；被点名的其余工具隐藏，run_code 与其他未点名工具保留，撤销后恢复', () => {
  const ctx = makeCtx(['run_code', 'read', 'bash'], false)
  assert.throws(() => ctx.tools.restrict({ deny: ['run_code', 'read'] }), /run_code/)
  assert.deepEqual(ctx.visible(), ['bash', 'read', 'run_code'])
  applyIsolated(ctx, { deny: ['run_code', 'read'] })
  assert.deepEqual(ctx.visible(), ['bash', 'run_code'])
  ctx.cleanup()
  assert.deepEqual(ctx.visible(), ['bash', 'read', 'run_code'])
})
