// 预设级报告写盘插件：只在 explorer/planner/verifier 的 preset scope 内注册 orch_write_report。
import type { Context } from '../host/context.ts'
import { createReportWriterTool } from './report-writer.ts'

export const name = 'dsh-orchestrator-report-write'
export const inject = ['tools']

export function apply(ctx: Context): void {
  ctx.effect(() => ctx.tools.register(createReportWriterTool(ctx)))
}
