// 插件 ctx：cordis 的 Context 就是宿主传入的官方上下文。
// 宿主服务与事件面由各官方插件包的声明合并提供（只做类型导入，构建产物里没有这些 import）：
//   tools / tools/result / tools/change、systemPrompt、sessionController、workspaceRegistry、
//   permissionPresets、agents / agent/status / agent/assistant-stream、subagent/start / subagent/end、loader。
// 类型以 DSH 0.4.0-rc.1 为基线；旧宿主的 tools.view 与 workspace.path 在这里兼容读取，
// 跨版本可能缺失的能力仍由各模块运行时检查后 warn 降级。
import type { Context } from '@deepseek-ai/cordis'
import type { Entry } from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type { ToolDefinition, ToolOutputDefinition } from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-working-directory'
import type { Workspace } from '@deepseek-ai/dsh-workspace'

export type {
  Context,
  Entry as LoaderEntry,
  SessionId,
  SessionRequestId,
  ToolDefinition as HostTool,
  ToolOutputDefinition as HostToolOutput,
  Workspace as HostWorkspace,
}

declare module '@deepseek-ai/dsh-tools' {
  interface ToolsService {
    /** DSH 0.2.x 的工具名视图；0.3.0 起移除，preset-tools 仍按 legacy 分支读取。 */
    view?: () => { restrictableNames: ReadonlySet<string> }
  }
}

/** 惰性取宿主 `agents` 服务：未挂载或宿主版本不带该服务时按 undefined 降级，不抛。 */
export const agentsOf = (ctx: Context): Context['agents'] | undefined => {
  try { return ctx.get('agents') } catch { return undefined }
}

/** 会话当前有效工作目录（宿主 `workingDirectory` 投影）；服务或会话缺失时返回 undefined。 */
export const workingDirectoryOf = (ctx: Context, agent: Agent | undefined): string | undefined => {
  const session = agent?.session
  if (session === undefined) return undefined
  try {
    const directory = ctx.get?.('workingDirectory')?.get?.(session)
    if (directory === undefined || directory === '') return undefined
    return directory
  } catch {
    return undefined
  }
}

/**
 * 工作区默认环境的主目录：0.4.0+ 从 `workspaceRegistry.environments.mainDirectory(defaultEnvironmentId)` 读取；
 * 0.2.x/0.3.x 旧宿主回退工作区记录上的 `path`。
 */
export const workspaceDirectoryOf = (
  registry: Context['workspaceRegistry'],
  workspace: Workspace,
): string | undefined => {
  if (registry.environments !== undefined) {
    try {
      const directory = registry.environments.mainDirectory(workspace.defaultEnvironmentId)
      return typeof directory === 'string' && directory !== '' ? directory : undefined
    } catch {
      return undefined
    }
  }
  const legacy = (workspace as Workspace & { path?: unknown }).path
  return typeof legacy === 'string' && legacy.trim() !== '' ? legacy.trim() : undefined
}

/** 品牌化字符串 id 在运行时就是普通字符串；模型或本插件自造的 id 在这里收口成宿主类型（有效性仍由宿主校验）。 */
export const brandId = <T extends string>(value: string): T => value as T
