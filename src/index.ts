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
  COORDINATOR_PRESET, createWriteGuard, cwdOf, evidenceGate, isManagedPreset, presetOf,
} from './guards.ts'
import { registerPrompt } from './prompt.ts'
import { PROGRESS_HEARTBEAT_DEFAULTS } from './progress-watch.ts'
import { createSentinel } from './sentinel.ts'
import type { SentinelRuntime } from './sentinel.ts'
import { SENTINEL_DEFAULTS } from './sentinel-policy.ts'
import {
  defaultState, findStateRoot, isLinkedWorktreeRoot, readStateAt, stateFileForRoot, updateStateAt,
} from './state.ts'
import type { OrchState } from './state.ts'
import { createWatchdog, DEFAULT_WATCHDOG_INTERVAL_MS, DEFAULT_WATCHDOG_TIMEOUT_MS } from './watchdog.ts'
import { createActiveBranchesTool } from './worktree.ts'
import { inProgressTaskIds, invoke, teamBoardOf, writableScopesOf } from './team.ts'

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
  action: z.enum(['status', 'start', 'phase', 'complete', 'cancel']),
  phase: z.enum(['plan', 'execute', 'verify', 'deliver']).optional(),
}).strict()
type ToolArgs = z.infer<typeof toolArgsSchema>

const parameters: Record<string, unknown> = {
  type: 'object',
  properties: {
    action: { type: 'string', enum: ['status', 'start', 'phase', 'complete', 'cancel'], description: '要执行的编排动作；写动作仅 orch-coordinator 可用' },
    phase: { type: 'string', enum: ['plan', 'execute', 'verify', 'deliver'], description: 'action=phase 时的目标阶段' },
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
  evidence: state.evidence.map(item => ({ command: item.command, at: item.at, stale: item.stale })),
  violations: state.violations.length,
  lastWriteAt: state.lastWriteAt,
}, null, 2)

const managedStatusOf = (ctx: Context, state: OrchState, preset: string, agent: Agent | undefined): string => {
  const writablePaths = writableScopesOf(ctx, state, agent)
  return JSON.stringify({
    active: state.active,
    phase: state.phase,
    preset,
    agentId: typeof agent?.id === 'string' && agent.id !== '' ? agent.id : undefined,
    writeScopes: writablePaths,
    writablePaths,
    readOnly: writablePaths.length === 0,
    teamAvailable: teamBoardOf(ctx, agent).available,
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
    description: '查询/切换编排状态与结单门禁。写域不在此登记: 唯一来源是官方 Team 任务板的 team_task_update(write_scopes)，只有 state.active 且归属本人的 in_progress 任务才授权。写动作（start/phase/complete/cancel）仅 orch-coordinator 可执行；start/phase/complete 只能在协调者已进入的 linked worktree 根执行，start 还要求官方 Team 可用且本 Team 无 in_progress 遗留任务；status 在任意目录只读可用，cancel 是任意目录可用的清理逃生口；受管子代理只能 action="status" 查看自己的有效写域与近期违规摘要。',
    parameters,
    output,
    async execute(rawArgs, exec): Promise<string> {
      const target = stateTarget(ctx, exec?.agent), parsed = toolArgsSchema.safeParse(rawArgs ?? {})
      if (!parsed.success) {
        return `orch_mode 参数非法：${parsed.error.issues.map(issue => `${issue.path.join('.') || 'args'}: ${issue.message}`).join('；')}`
      }
      const args: ToolArgs = parsed.data, preset = presetOf(exec?.agent)
      if (preset !== COORDINATOR_PRESET) {
        if (args.action === 'status' && isManagedPreset(preset)) {
          return managedStatusOf(ctx, readStateAt(target.path), preset, exec?.agent)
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
        return `拒绝 orch_mode ${args.action}：写动作 start/phase/complete 只能在独立的 linked worktree 根执行，当前 ${target.root} 是主检出或普通目录。${WORKTREE_WRITE_HINT}`
      }
      try {
        await ensureGlobalIgnore({ baseDir: target.root })
      } catch (error) {
        return `拒绝 orch_mode ${args.action}：全局 git ignore 兜底失败，未写入编排状态：${errorMessageOf(error)}`
      }
      switch (args.action) {
        case 'start': {
          const board = teamBoardOf(ctx, exec?.agent)
          const leftovers = inProgressTaskIds(board.tasks)
          if (!board.available) return '拒绝 orch_mode start：官方 Team 不可用（需要在同一 root 开启 Agent Teams 且本 Team 任务板可读），未开启编排。'
          if (leftovers.length > 0) return `拒绝 orch_mode start：本 Team 仍有 ${leftovers.length} 个 in_progress 遗留任务（${leftovers.join('、')}），请先由 Team Lead 通过 team_task_update complete 或 release 处理，避免旧任务写域在重启后复活；未开启编排。`
          const next = updateStateAt(target.path, state => ({
            ...state,
            active: true,
            phase: 'plan',
            evidence: [],
            lastWriteAt: undefined,
          }))
          return `编排模式已开启（阶段 ${next.phase}，旧证据已清空，历史违规保留 ${next.violations.length} 条）。用 team_task_create 建 DAG，把写域写在官方任务 write_scopes 上并由 Lead 分配给负责人；受管子代理只对本人 in_progress 任务的写域有授权，越界改动执行后判失败且不回滚。`
        }
        case 'phase': {
          const phase = args.phase
          if (phase === undefined) return 'action=phase 需要 phase 参数（plan/execute/verify/deliver）。'
          const next = updateStateAt(target.path, state => state.active ? { ...state, phase } : state)
          return next.active ? `阶段已切换到 ${next.phase}。` : '编排模式未开启，先 action=start。'
        }
        case 'complete': {
          const state = readStateAt(target.path)
          const gate = evidenceGate(state)
          if (!gate.ok) return `拒绝结单：${gate.reason}`
          updateStateAt(target.path, current => ({ ...current, active: false, phase: 'deliver' }))
          const note = state.violations.length > 0 ? ` 注意：历史违规记录 ${state.violations.length} 条仍保留（不会自动清除）。` : ''
          return `结单通过：${gate.evidence.command}（${new Date(gate.evidence.at).toISOString()}）。可以 present 交付。${note}`
        }
      }
    },
  }
}

export function apply(ctx: Context, rawConfig: unknown = {}): void {
  const warn = (message: string): void => { invoke(ctx.logger, 'warn', message) }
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
