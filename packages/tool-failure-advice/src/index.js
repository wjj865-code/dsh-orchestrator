// 子会话工具失败提醒（独立零依赖插件）：只读观察 tools/result，把结构化拒绝提醒给直接父会话。
// 不改写工具结果、不阻断调用、不自动重试或升级权限、不写文件/日志/任务状态。
import { randomUUID } from 'node:crypto'

export const name = 'tool-failure-advice'

const DENIED_CODES = new Set([
  'FS_SANDBOX_DENIED',
  'SANDBOX_DENIED',
  'APPROVAL_REJECTED',
  'APPROVAL_UNAVAILABLE',
  'SANDBOX_ESCALATION_REJECTED',
  'SANDBOX_ESCALATION_UNAVAILABLE',
])
const SHELL_TOOLS = new Set(['pwsh', 'bash'])
const DEDUPE_MS = 10 * 60_000
const MAX_SEEN = 500
const NOTICE_KIND = 'tool-failure-advice'
const TOOL_NAME_MAX = 64

const cleanToolName = value => value.replace(/[\u0000-\u001f\u007f-\u009f]/g, '').trim().slice(0, TOOL_NAME_MAX)

/** 唯一判定：失败结果的允许码，或 pwsh/bash 前台成功结果里宿主自认的 sandbox.denied。 */
function denialCode(tool, result) {
  if (result === null || typeof result !== 'object') return undefined
  if (result.isError === true) {
    const code = result.error?.info?.code
    return typeof code === 'string' && DENIED_CODES.has(code) ? code : undefined
  }
  if (result.isError !== false || !SHELL_TOOLS.has(tool)) return undefined
  const value = result.value
  if (value === null || typeof value !== 'object') return undefined
  if (value.kind !== 'foreground') return undefined
  if (value.timedOut === true || value.aborted === true) return undefined
  if (value.stopped !== undefined || (value.signal !== undefined && value.signal !== null)) return undefined
  return value.sandbox?.denied === true ? 'SANDBOX_DENIED' : undefined
}

function adviceMessage(tool, code) {
  const summary = `子代理调用 ${tool} 被拒绝（${code}）`
  return {
    id: randomUUID(),
    role: 'user',
    content: [{
      type: 'text',
      text: `[系统·工具失败提醒] ${summary}。该子代理的工具调用被拒绝；这是只读提醒，请查看该子代理的汇报并改用获批方式或向用户说明，不要原样重试。不自动重试，不改任务、权限或工具。`,
    }],
    source: { kind: NOTICE_KIND, form: 'notice', summary },
  }
}

export function apply(ctx) {
  if (typeof ctx?.on !== 'function') return

  const children = new Map()
  const seen = new Map()

  ctx.on('subagent/start', info => {
    try {
      if (
        typeof info?.id === 'string' && info.id !== ''
        && typeof info?.parentSessionId === 'string' && info.parentSessionId !== ''
      ) {
        children.set(info.id, info.parentSessionId)
      }
    } catch { /* 观察失败不影响宿主 */ }
  })

  ctx.on('subagent/end', info => {
    try {
      if (typeof info?.id === 'string') children.delete(info.id)
    } catch { /* 观察失败不影响宿主 */ }
  })

  ctx.on('tools/result', (exec, result) => {
    try {
      const childId = exec?.agent?.id
      if (typeof childId !== 'string' || !children.has(childId)) return
      const rawTool = exec?.name
      if (typeof rawTool !== 'string') return
      const tool = cleanToolName(rawTool)
      if (tool === '') return
      const code = denialCode(rawTool, result)
      if (code === undefined) return
      const parentSessionId = children.get(childId)
      if (typeof parentSessionId !== 'string') return

      const now = Date.now()
      const key = `${parentSessionId}\0${tool}\0${code}`
      const last = seen.get(key)
      if (last !== undefined && now - last < DEDUPE_MS) return
      if (!seen.has(key) && seen.size >= MAX_SEEN) {
        for (const [seenKey, seenAt] of seen) {
          if (now - seenAt >= DEDUPE_MS) seen.delete(seenKey)
        }
        while (seen.size >= MAX_SEEN) {
          const oldest = seen.keys().next().value
          if (oldest === undefined) break
          seen.delete(oldest)
        }
      }
      // 先记账再投递：投递失败也不回滚，窗口内不反复尝试。
      seen.set(key, now)

      const agents = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
      const parent = typeof agents?.get === 'function' ? agents.get(parentSessionId) : undefined
      if (typeof parent?.followup !== 'function') return
      parent.followup(adviceMessage(tool, code))
    } catch { /* 观察失败不影响工具链，也不重试 */ }
  })
}
