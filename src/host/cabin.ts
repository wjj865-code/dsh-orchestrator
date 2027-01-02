// 指挥舱工作区：主会话的固定落脚点。启动时确保目录存在并登记成宿主工作区，
// 客户端只使用宿主确认的工作区 ID，不依赖标题或路径推断。
import type {} from '@deepseek-ai/dsh-client-connection'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from './context.ts'

export const name = 'dsh-orchestrator-cabin'
export const inject = ['workspaceRegistry']

const CABIN_TITLE = '指挥舱'
const CABIN_ROUTE = '/api/dsh-orchestrator/cabin'

export const cabinPath = (env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string =>
  join(env.DSH_HOME?.trim() || join(home, '.dsh'), 'state', 'orchestrator', 'workspace')

export async function apply(ctx: Context): Promise<void> {
  const path = cabinPath()
  try {
    await mkdir(path, { recursive: true })
    const found = await ctx.workspaceRegistry.resolveByPath(path)
    if (found === undefined) await ctx.workspaceRegistry.create(path, CABIN_TITLE)
  } catch (error) {
    ctx.logger?.warn?.(`orchestrator: 指挥舱工作区初始化失败：${error instanceof Error ? error.message : String(error)}`)
    return
  }
  // Connection 的绑定路由仅接受已认证的 owner；此查询不创建或修改工作区。
  ctx.inject?.(['connection'], scope => {
    scope.connection.fetch.register({
      path: CABIN_ROUTE,
      methods: ['GET'],
      requestBody: 'buffered',
      async fetch() {
        const registry = scope.workspaceRegistry
        try {
          // 0.4 起可有多个工作区共用同一个规范主目录，不能把 resolveByPath 的首项当成唯一项。
          const rows = await registry.findByMainDirectory?.(path)
          if (rows !== undefined && rows.length > 1) return new Response(null, { status: 409 })
          const workspace = rows === undefined ? await registry.resolveByPath(path) : rows[0]
          return workspace === undefined
            ? new Response(null, { status: 404 })
            : Response.json({ workspaceId: workspace.id }, { headers: { 'cache-control': 'no-store' } })
        } catch {
          return new Response(null, { status: 503 })
        }
      },
    })
  })
}
