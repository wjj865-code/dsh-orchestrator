// #36 的显式备用薄包装，不再由 bundle 的 orch-auto-memory 默认行加载（默认行直接加载上游整包，
// 让 server apply 与上游 web client 同源；只有显式引用 ./auto-memory 的消费者才获得以下回滚）。
// 包装已安装的 dsh-auto-memory：只把上游 apply 收到的 ctx.tools.register 包一层：
// 记录每次成功注册的 disposer；上游因同名工具冲突（宿主两条完整文案之一，普通 Error）中止时，
// 回滚本次已注册的全部工具并跳过整个插件（不注册任何记忆工具、面板路由或监听），不做逐工具降级。
import { Config as upstreamConfig, apply as upstreamApply, inject as upstreamInject } from 'dsh-auto-memory'
import type { Context, HostTool } from './context.ts'

export const name = 'dsh-orchestrator-auto-memory'
export const inject = upstreamInject
export const Config = upstreamConfig

const DUPLICATE_TOOL = /^tool "([^"\r\n]+)" is already registered(?: \(for a per-agent variant, register through that agent's `agent\.ctx` instead\)| in this scope)$/

const duplicateToolName = (error: unknown): string | undefined => {
  if (!(error instanceof Error) || error.constructor !== Error) return undefined
  if (error.message.includes('\n') || error.message.includes('\r')) return undefined
  return DUPLICATE_TOOL.exec(error.message)?.[1]
}

const forwarded = (target: object, prop: PropertyKey): unknown => {
  const value = Reflect.get(target, prop, target)
  return typeof value === 'function' ? value.bind(target) : value
}

export function apply(ctx: Context, config: Parameters<typeof upstreamApply>[1]): void {
  const undo: Array<() => void> = []
  const tools = new Proxy(ctx.tools, {
    get(target, prop) {
      if (prop !== 'register') return forwarded(target, prop)
      return (tool: HostTool, ...rest: unknown[]): (() => void) => {
        const dispose: () => void = Reflect.apply(target.register, target, [tool, ...rest])
        undo.push(dispose)
        return dispose
      }
    },
  })
  const wrapped = new Proxy(ctx, {
    get(target, prop) {
      return prop === 'tools' ? tools : forwarded(target, prop)
    },
    set(target, prop, value) {
      return Reflect.set(target, prop, value, target)
    },
  })
  try {
    upstreamApply(wrapped, config)
  } catch (error) {
    const toolName = duplicateToolName(error)
    if (toolName === undefined) throw error
    for (const dispose of undo.reverse()) dispose()
    ctx.logger.warn(`[dsh-orchestrator-auto-memory] dsh-auto-memory 的同名工具 "${toolName}" 已被其他插件占用，已跳过整个插件安装：不注册任何记忆工具、/api/auto-memory/* 面板接口或事件监听。`)
  }
}
