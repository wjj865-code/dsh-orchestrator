// v1 Hook 内核入口：只注入 tools + systemPrompt，注册执行后写域后检、1 张状态卡、1 个 orch_mode 工具与看门狗。
import Schema from '@deepseek-ai/schemastery'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { z } from 'zod'
import { autoMemoryLoaded } from './auto-memory.ts'
import type { Context, HostTool, HostToolOutput } from './context.ts'
import { workingDirectoryOf } from './context.ts'
import { bindDispatchLimit, DEFAULT_MAX_ACTIVE_TASK_SESSIONS } from './dispatch-limit.ts'
import { ensureGlobalIgnore } from './gitignore.ts'
import {
  COORDINATOR_PRESET, createWriteGuard, cwdOf, effectiveScopes, evidenceGate, isManagedPreset, presetOf, writablePathsOf,
} from './guards.ts'
import { registerPrompt } from './prompt.ts'
import { PROGRESS_HEARTBEAT_DEFAULTS } from './progress-watch.ts'
import { createSentinel } from './sentinel.ts'
import type { SentinelRuntime } from './sentinel.ts'
import { SENTINEL_DEFAULTS } from './sentinel-policy.ts'
import {
  defaultState, findStateRoot, isLinkedWorktreeRoot, readStateAt, stateFileForRoot, updateStateAt, writeScopeSchema,
} from './state.ts'
import type { OrchState } from './state.ts'
import { createWatchdog, DEFAULT_WATCHDOG_INTERVAL_MS, DEFAULT_WATCHDOG_TIMEOUT_MS } from './watchdog.ts'
import { createActiveBranchesTool } from './worktree.ts'

export const name = 'dsh-orchestrator'
export const inject = ['tools', 'systemPrompt']

export const kernelConfigSchema = z.object({
  protectDefaultBranch: z.boolean().default(true),
  idleWatchdog: z.boolean().default(true),
  idleWatchdogMinutes: z.number().positive().default(DEFAULT_WATCHDOG_TIMEOUT_MS / 60_000),
  idleWatchdogIntervalMinutes: z.number().positive().default(DEFAULT_WATCHDOG_INTERVAL_MS / 60_000),
  sentinel: z.boolean().default(SENTINEL_DEFAULTS.sentinel),
  sentinelIntervalMinutes: z.number().positive().default(SENTINEL_DEFAULTS.sentinelIntervalMinutes),
  sentinelMinAgeMinutes: z.number().positive().default(SENTINEL_DEFAULTS.sentinelMinAgeMinutes),
  sentinelRecheckMinutes: z.number().positive().default(SENTINEL_DEFAULTS.sentinelRecheckMinutes),
  sentinelStallMinutes: z.number().positive().default(SENTINEL_DEFAULTS.sentinelStallMinutes),
  sentinelDuplicateMinutes: z.number().positive().default(SENTINEL_DEFAULTS.sentinelDuplicateMinutes),
  sentinelMaxAuditsPerHour: z.number().int().positive().default(SENTINEL_DEFAULTS.sentinelMaxAuditsPerHour),
  sentinelMaxNoticesPerHour: z.number().int().positive().default(SENTINEL_DEFAULTS.sentinelMaxNoticesPerHour),
  sentinelContextChars: z.number().int().positive().default(SENTINEL_DEFAULTS.sentinelContextChars),
  progressHeartbeat: z.boolean().default(PROGRESS_HEARTBEAT_DEFAULTS.progressHeartbeat),
  progressHeartbeatMinutes: z.number().positive().default(PROGRESS_HEARTBEAT_DEFAULTS.progressHeartbeatMinutes),
  progressStallMinutes: z.number().positive().default(PROGRESS_HEARTBEAT_DEFAULTS.progressStallMinutes),
  progressCooldownMinutes: z.number().positive().default(PROGRESS_HEARTBEAT_DEFAULTS.progressCooldownMinutes),
  progressSourceNotice: z.boolean().default(PROGRESS_HEARTBEAT_DEFAULTS.progressSourceNotice),
  maxActiveTaskSessions: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_ACTIVE_TASK_SESSIONS),
})
export type KernelConfig = z.infer<typeof kernelConfigSchema>

/** 宿主设置面板的 schema；volatile 字段允许 loader 在不重挂插件的情况下热更新。 */
export const Config = Schema.object({
  protectDefaultBranch: Schema.boolean().default(true).volatile(),
  idleWatchdog: Schema.boolean().default(true).volatile(),
  idleWatchdogMinutes: Schema.number().default(DEFAULT_WATCHDOG_TIMEOUT_MS / 60_000).volatile(),
  idleWatchdogIntervalMinutes: Schema.number().default(DEFAULT_WATCHDOG_INTERVAL_MS / 60_000).volatile(),
  sentinel: Schema.boolean().default(SENTINEL_DEFAULTS.sentinel).volatile(),
  sentinelIntervalMinutes: Schema.number().default(SENTINEL_DEFAULTS.sentinelIntervalMinutes).volatile(),
  sentinelMinAgeMinutes: Schema.number().default(SENTINEL_DEFAULTS.sentinelMinAgeMinutes).volatile(),
  sentinelRecheckMinutes: Schema.number().default(SENTINEL_DEFAULTS.sentinelRecheckMinutes).volatile(),
  sentinelStallMinutes: Schema.number().default(SENTINEL_DEFAULTS.sentinelStallMinutes).volatile(),
  sentinelDuplicateMinutes: Schema.number().default(SENTINEL_DEFAULTS.sentinelDuplicateMinutes).volatile(),
  sentinelMaxAuditsPerHour: Schema.number().default(SENTINEL_DEFAULTS.sentinelMaxAuditsPerHour).volatile(),
  sentinelMaxNoticesPerHour: Schema.number().default(SENTINEL_DEFAULTS.sentinelMaxNoticesPerHour).volatile(),
  sentinelContextChars: Schema.number().default(SENTINEL_DEFAULTS.sentinelContextChars).volatile(),
  progressHeartbeat: Schema.boolean().default(PROGRESS_HEARTBEAT_DEFAULTS.progressHeartbeat).volatile(),
  progressHeartbeatMinutes: Schema.number().default(PROGRESS_HEARTBEAT_DEFAULTS.progressHeartbeatMinutes).volatile(),
  progressStallMinutes: Schema.number().default(PROGRESS_HEARTBEAT_DEFAULTS.progressStallMinutes).volatile(),
  progressCooldownMinutes: Schema.number().default(PROGRESS_HEARTBEAT_DEFAULTS.progressCooldownMinutes).volatile(),
  progressSourceNotice: Schema.boolean().default(PROGRESS_HEARTBEAT_DEFAULTS.progressSourceNotice).volatile(),
  maxActiveTaskSessions: Schema.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_MAX_ACTIVE_TASK_SESSIONS).volatile(),
}).loose()

const VOLATILE_WRITE = Symbol.for('cosmokit.volatile.write')

/** 宿主可能把 volatile 字段解析成稳定引用；运行时校验前先取当前快照。 */
const unwrapVolatile = (value: unknown): unknown => {
  if (value === null || typeof value !== 'object' || !(VOLATILE_WRITE in value)) return value
  const get = (value as { get?: unknown }).get
  return typeof get === 'function' ? get.call(value) : undefined
}

const unwrapConfig = (raw: unknown): unknown => {
  const value = unwrapVolatile(raw)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, unwrapVolatile(item)]))
}

const parseConfig = (raw: unknown, warn: (message: string) => void): KernelConfig => {
  const parsed = kernelConfigSchema.safeParse(unwrapConfig(raw) ?? {})
  if (parsed.success) return parsed.data
  warn(`orchestrator: 内核配置非法，已回落默认值：${parsed.error.issues.map(issue => issue.message).join('；')}`)
  return kernelConfigSchema.parse({})
}

const toolArgsSchema = z.object({
  action: z.enum(['status', 'start', 'phase', 'scope', 'complete', 'cancel']),
  phase: z.enum(['plan', 'execute', 'verify', 'deliver']).optional(),
  writeScopes: z.array(writeScopeSchema).optional(),
})
type ToolArgs = z.infer<typeof toolArgsSchema>

const parameters: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['status', 'start', 'phase', 'scope', 'complete', 'cancel'], description: '要执行的编排动作；写动作仅 orch-coordinator 可用' },
    phase: { type: 'string', enum: ['plan', 'execute', 'verify', 'deliver'], description: 'action=phase 时的目标阶段' },
    writeScopes: {
      type: 'array',
      description: 'action=scope 时的写域登记；paths 相对目标检出根或为绝对路径，空数组表示只读',
      items: {
        type: 'object',
        properties: {
          agentPreset: { type: 'string', description: '按角色预设生效（agentId 缺省时的默认写域）' },
          agentId: { type: 'string', description: '精确 agentId（session id）；与 preset 默认取并集' },
          paths: { type: 'array', items: { type: 'string' }, description: '允许写入的相对/绝对路径；空数组=只读' },
        },
        required: ['paths'],
        additionalProperties: false,
      },
    },
  },
  required: ['action'],
  additionalProperties: false,
}

const output: HostToolOutput = {
  schema: { type: 'string' },
  render: (_args, value) =>
    [{ type: 'text', text: value === undefined ? '' : String(value) }],
}

const summaryOf = (state: OrchState): string => JSON.stringify({
  active: state.active,
  phase: state.phase,
  writeScopes: state.writeScopes,
  evidence: state.evidence.map(item => ({ command: item.command, at: item.at, stale: item.stale })),
  violations: state.violations.length,
  lastWriteAt: state.lastWriteAt,
}, null, 2)

const managedStatusOf = (state: OrchState, preset: string, agentId: string | undefined): string => {
  const scopes = effectiveScopes(state, preset, agentId)
  const writablePaths = writablePathsOf(scopes)
  return JSON.stringify({
    active: state.active,
    phase: state.phase,
    preset,
    agentId,
    writeScopes: scopes,
    writablePaths,
    readOnly: writablePaths.length === 0,
    violations: { total: state.violations.length, recent: state.violations.slice(-5) },
  }, null, 2)
}

const stateTarget = (ctx: Context, agent: Agent | undefined): { root: string; path: string } => {
  const root = findStateRoot(workingDirectoryOf(ctx, agent) ?? cwdOf(agent))
  return { root, path: stateFileForRoot(root) }
}

const WORKTREE_WRITE_HINT = '先调用 workspace_active_branches 查看该工作区近 7 日活跃分支并选定 base（用户指定优先，多候选或不确定先问用户，不猜），再用 enter_worktree({ name: "<type>/<slug>", from: "<base>" }) 进入独立 linked worktree 后重试；status 始终只读可用，cancel 可在任意目录清理旧状态（含升级前主仓 active）。'

const errorMessageOf = (error: unknown): string => error instanceof Error ? error.message : String(error)

function createOrchModeTool(getConfig: () => KernelConfig, ctx: Context): HostTool {
  return {
    name: 'orch_mode',
    description: '查询/切换编排状态、登记写域与结单门禁。写动作（start/phase/scope/complete/cancel）仅 orch-coordinator 可执行；start/phase/scope/complete 只能在协调者已进入的 linked worktree 根执行，status 在任意目录只读可用，cancel 是任意目录可用的清理逃生口；受管子代理只能 action="status" 查看自己的有效写域与近期违规摘要。',
    parameters,
    output,
    async execute(rawArgs, exec): Promise<string> {
      const target = stateTarget(ctx, exec?.agent)
      const parsed = toolArgsSchema.safeParse(rawArgs ?? {})
      if (!parsed.success) {
        return `orch_mode 参数非法：${parsed.error.issues.map(issue => `${issue.path.join('.') || 'args'}: ${issue.message}`).join('；')}`
      }
      const args: ToolArgs = parsed.data
      const preset = presetOf(exec?.agent)
      if (preset !== COORDINATOR_PRESET) {
        if (args.action === 'status' && isManagedPreset(preset)) {
          const id = exec?.agent?.id
          return managedStatusOf(readStateAt(target.path), preset, typeof id === 'string' && id !== '' ? id : undefined)
        }
        return 'orch_mode 写动作仅 orch-coordinator 可执行；受管子代理只能 action="status" 查看自己的有效写域与近期违规摘要。'
      }
      if (args.action === 'status') return summaryOf(readStateAt(target.path))
      if (args.action === 'cancel') {
        updateStateAt(target.path, state => ({
          ...defaultState(),
          violations: state.violations,
        }))
        return '编排模式已取消，状态已重置（历史违规记录保留）。'
      }
      if (!isLinkedWorktreeRoot(target.root)) {
        return `拒绝 orch_mode ${args.action}：写动作 start/phase/scope/complete 只能在独立的 linked worktree 根执行，当前 ${target.root} 是主检出或普通目录。${WORKTREE_WRITE_HINT}`
      }
      try {
        await ensureGlobalIgnore({ baseDir: target.root })
      } catch (error) {
        return `拒绝 orch_mode ${args.action}：全局 git ignore 兜底失败，未写入编排状态：${errorMessageOf(error)}`
      }
      switch (args.action) {
        case 'start': {
          const next = updateStateAt(target.path, state => ({
            ...state,
            active: true,
            phase: 'plan',
            writeScopes: [],
            evidence: [],
            lastWriteAt: undefined,
          }))
          return `编排模式已开启（阶段 ${next.phase}，旧写域与旧证据已清空，历史违规保留 ${next.violations.length} 条）。用 team_task_* 建 DAG，subagent 派角色子代理；写域用 orch_mode({ action: "scope" }) 一次登记全部任务。`
        }
        case 'phase': {
          const phase = args.phase
          if (phase === undefined) return 'action=phase 需要 phase 参数（plan/execute/verify/deliver）。'
          const next = updateStateAt(target.path, state => state.active ? { ...state, phase } : state)
          return next.active ? `阶段已切换到 ${next.phase}。` : '编排模式未开启，先 action=start。'
        }
        case 'scope': {
          const scopes = args.writeScopes
          const state = readStateAt(target.path)
          return scopes === undefined
            ? 'action=scope 需要 writeScopes 数组。'
            : !state.active
              ? '编排模式未开启，先 action=start 再登记写域。'
              : `已登记 ${updateStateAt(target.path, current => ({ ...current, writeScopes: scopes })).writeScopes.length} 条写域（整表覆盖，空 paths 表示只读）；越界改动会在执行后被判失败且不回滚。`
        }
        case 'complete': {
          const state = readStateAt(target.path)
          const gate = evidenceGate(state)
          if (!gate.ok) return `拒绝结单：${gate.reason}`
          updateStateAt(target.path, current => ({ ...current, active: false, phase: 'deliver', writeScopes: [] }))
          const note = state.violations.length > 0 ? ` 注意：历史违规记录 ${state.violations.length} 条仍保留（不会自动清除）。` : ''
          return `结单通过：${gate.evidence.command}（${new Date(gate.evidence.at).toISOString()}）。可以 present 交付。${note}`
        }
      }
    },
  }
}

export function apply(ctx: Context, rawConfig: unknown = {}): void {
  const warn = (message: string): void => { try { ctx.logger?.warn?.(message) } catch { /* 忽略 */ } }
  let config = parseConfig(rawConfig, warn)
  const getConfig = (): KernelConfig => {
    config = parseConfig(rawConfig, warn)
    return config
  }
  ctx.effect(() => bindDispatchLimit(ctx, () => getConfig().maxActiveTaskSessions))
  let sentinelRuntime: SentinelRuntime | undefined
  const syncSentinel = (): void => {
    const current = getConfig()
    if (!current.sentinel && !current.progressHeartbeat) {
      if (sentinelRuntime !== undefined) {
        sentinelRuntime.stop()
        sentinelRuntime = undefined
      }
      return
    }
    if (ctx.on === undefined) {
      warn('orchestrator: 事件服务不可用，哨兵与进度心跳未启用（无法热更新关闭与卸载清理）')
      return
    }
    if (sentinelRuntime !== undefined) return
    try {
      sentinelRuntime = createSentinel(ctx, {
        enabled: () => getConfig().sentinel,
        heartbeatEnabled: () => getConfig().progressHeartbeat,
        intervalMs: () => getConfig().sentinelIntervalMinutes * 60_000,
        minAgeMs: () => getConfig().sentinelMinAgeMinutes * 60_000,
        recheckMs: () => getConfig().sentinelRecheckMinutes * 60_000,
        stallMs: () => getConfig().sentinelStallMinutes * 60_000,
        duplicateMs: () => getConfig().sentinelDuplicateMinutes * 60_000,
        maxAuditsPerHour: () => getConfig().sentinelMaxAuditsPerHour,
        maxNoticesPerHour: () => getConfig().sentinelMaxNoticesPerHour,
        contextChars: () => getConfig().sentinelContextChars,
        progressHeartbeatMs: () => getConfig().progressHeartbeatMinutes * 60_000,
        progressStallMs: () => getConfig().progressStallMinutes * 60_000,
        progressCooldownMs: () => getConfig().progressCooldownMinutes * 60_000,
        progressSourceNotice: () => getConfig().progressSourceNotice,
      })
    } catch (error) {
      warn(`orchestrator: 哨兵运行时初始化失败，已降级关闭：${errorMessageOf(error)}`)
    }
  }
  if (ctx.on !== undefined) {
    ctx.on('loader/volatile-update', () => { getConfig(); syncSentinel() })
  }
  if (ctx.on === undefined) {
    warn('orchestrator: 事件服务不可用，写域后检未注册（受管子代理的工具调用不会被拦截）')
  } else {
    createWriteGuard(ctx, { protectDefaultBranch: () => getConfig().protectDefaultBranch })
  }
  const memoryMissing = !autoMemoryLoaded(ctx)
  if (memoryMissing) {
    warn('orchestrator: dsh-auto-memory 未加载，记忆能力未启用；安装：dsh plugin --profile <profile> add dsh-auto-memory')
  }
  registerPrompt(ctx, memoryMissing)
  if (ctx.on === undefined) {
    warn('orchestrator: 事件服务不可用，空闲看门狗未注册')
  } else {
    createWatchdog(ctx, {
      enabled: () => getConfig().idleWatchdog,
      timeoutMs: () => getConfig().idleWatchdogMinutes * 60_000,
      intervalMs: () => getConfig().idleWatchdogIntervalMinutes * 60_000,
    })
  }
  ctx.tools.register(createOrchModeTool(getConfig, ctx))
  ctx.tools.register(createActiveBranchesTool(ctx))
  syncSentinel()
}
