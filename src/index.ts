// v1 Hook 内核入口：只注入 tools + systemPrompt，注册 1 个 guard、1 张状态卡、1 个 orch_mode 工具。
import Schema from '@deepseek-ai/schemastery'
import { z } from 'zod'
import { autoMemoryLoaded } from './auto-memory.ts'
import type { Context, HostTool, HostToolOutput } from './context.ts'
import { workingDirectoryOf } from './context.ts'
import { cwdOf, guardExecution } from './guards.ts'
import type { GuardExecution } from './guards.ts'
import { createObserver, evidenceGate } from './observer.ts'
import { registerPrompt } from './prompt.ts'
import {
  defaultState, findStateRoot, readStateAt, stateFileForRoot, updateStateAt, writeScopeSchema,
} from './state.ts'
import type { OrchState } from './state.ts'
import { createWatchdog, DEFAULT_WATCHDOG_INTERVAL_MS, DEFAULT_WATCHDOG_TIMEOUT_MS } from './watchdog.ts'

export const name = 'dsh-orchestrator'
export const inject = ['tools', 'systemPrompt']

export const kernelConfigSchema = z.object({
  protectDefaultBranch: z.boolean().default(true),
  idleWatchdog: z.boolean().default(true),
  idleWatchdogMinutes: z.number().positive().default(DEFAULT_WATCHDOG_TIMEOUT_MS / 60_000),
  idleWatchdogIntervalMinutes: z.number().positive().default(DEFAULT_WATCHDOG_INTERVAL_MS / 60_000),
})
export type KernelConfig = z.infer<typeof kernelConfigSchema>

/** 宿主设置面板的 schema；volatile 字段允许 loader 在不重挂插件的情况下热更新。 */
export const Config = Schema.object({
  protectDefaultBranch: Schema.boolean().default(true).volatile(),
  idleWatchdog: Schema.boolean().default(true).volatile(),
  idleWatchdogMinutes: Schema.number().default(DEFAULT_WATCHDOG_TIMEOUT_MS / 60_000).volatile(),
  idleWatchdogIntervalMinutes: Schema.number().default(DEFAULT_WATCHDOG_INTERVAL_MS / 60_000).volatile(),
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
    action: { type: 'string', enum: ['status', 'start', 'phase', 'scope', 'complete', 'cancel'], description: '要执行的编排动作' },
    phase: { type: 'string', enum: ['plan', 'execute', 'verify', 'deliver'], description: 'action=phase 时的目标阶段' },
    writeScopes: {
      type: 'array',
      description: 'action=scope 时的写域登记；paths 相对仓库根',
      items: {
        type: 'object',
        properties: {
          agentPreset: { type: 'string' },
          agentId: { type: 'string' },
          paths: { type: 'array', items: { type: 'string' } },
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
  requireWorktreeOnParallel: state.requireWorktreeOnParallel,
  writeScopes: state.writeScopes,
  evidence: state.evidence.map(item => ({ command: item.command, at: item.at, stale: item.stale })),
  lastWriteAt: state.lastWriteAt,
}, null, 2)

const stateTarget = (exec: GuardExecution | undefined): { root: string; path: string } => {
  const root = findStateRoot(cwdOf(exec?.agent))
  return { root, path: stateFileForRoot(root) }
}

function createOrchModeTool(getConfig: () => KernelConfig): HostTool {
  return {
    name: 'orch_mode',
    description: '查询/开启/切换/结束编排模式，登记写域，并在结单前校验新鲜验证证据。',
    parameters,
    output,
    async execute(rawArgs, exec): Promise<string> {
      const target = stateTarget(exec)
      const parsed = toolArgsSchema.safeParse(rawArgs ?? {})
      if (!parsed.success) {
        return `orch_mode 参数非法：${parsed.error.issues.map(issue => `${issue.path.join('.') || 'args'}: ${issue.message}`).join('；')}`
      }
      const args: ToolArgs = parsed.data
      switch (args.action) {
        case 'status': {
          return summaryOf(readStateAt(target.path))
        }
        case 'start': {
          const next = updateStateAt(target.path, state => ({
            ...state,
            active: true,
            phase: 'plan',
            requireWorktreeOnParallel: getConfig().protectDefaultBranch,
            writeScopes: [],
            evidence: [],
            lastWriteAt: undefined,
          }))
          return `编排模式已开启（阶段 ${next.phase}，旧写域已清空）。用 team_task_* 建 DAG，subagent 派角色子代理；写域用 orch_mode({ action: "scope" }) 一次登记全部任务。`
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
              : `已登记 ${updateStateAt(target.path, current => ({ ...current, writeScopes: scopes })).writeScopes.length} 条写域（整表覆盖）；越界写会被 tools.guard 直接拒绝。`
        }
        case 'complete': {
          const state = readStateAt(target.path)
          const gate = evidenceGate(state)
          if (!gate.ok) return `拒绝结单：${gate.reason}`
          updateStateAt(target.path, current => ({ ...current, active: false, phase: 'deliver' }))
          return `结单通过：${gate.evidence.command}（${new Date(gate.evidence.at).toISOString()}）。可以 present 交付。`
        }
        case 'cancel': {
          updateStateAt(target.path, () => ({ ...defaultState(), requireWorktreeOnParallel: getConfig().protectDefaultBranch }))
          return '编排模式已取消，状态已重置。'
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
  if (ctx.on !== undefined) {
    ctx.on('loader/volatile-update', () => { getConfig() })
  }
  if (ctx.tools.guard === undefined) {
    warn('orchestrator: tools.guard 不可用，角色护栏未注册')
  } else {
    ctx.tools.guard(exec => {
      try {
        // 以会话当前有效工作目录为准：enter_worktree 只改 workingDirectory，不改 header.cwd。
        return guardExecution(exec, getConfig(), { cwd: workingDirectoryOf(ctx, exec.agent) })
      } catch (error) {
        warn(`orchestrator guard: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    })
  }
  const memoryMissing = !autoMemoryLoaded(ctx)
  if (memoryMissing) {
    warn('orchestrator: dsh-auto-memory 未加载，记忆能力未启用；安装：dsh plugin --profile <profile> add dsh-auto-memory')
  }
  registerPrompt(ctx, memoryMissing)
  if (ctx.on === undefined) {
    warn('orchestrator: 事件服务不可用，证据观察器未注册')
  } else {
    createObserver(ctx)
  }
  if (ctx.on === undefined) {
    warn('orchestrator: 事件服务不可用，空闲看门狗未注册')
  } else {
    createWatchdog(ctx, {
      enabled: () => getConfig().idleWatchdog,
      timeoutMs: () => getConfig().idleWatchdogMinutes * 60_000,
      intervalMs: () => getConfig().idleWatchdogIntervalMinutes * 60_000,
    })
  }
  ctx.tools.register(createOrchModeTool(getConfig))
}
