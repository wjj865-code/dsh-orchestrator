// orch-sentinel 的空工具面：在预设 scope 内用空 allow 遮掉全部继承工具。
// 预设自身不挂任何注册工具的插件；allow 名单为空不是配置错误，平台会保留空集合并隐藏继承项（包括继承来的 run_code）。
import type { Context } from '../host/context.ts'

export const name = 'dsh-orchestrator-sentinel-surface'
export const inject = ['tools']

export function apply(ctx: Context): void {
  ctx.tools.restrict({ allow: [] })
}
