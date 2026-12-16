// 客户端插件入口：注册 main 面板、侧栏「主会话」入口、回复底部会话状态条与设置页「智能编排」。构建产物是 dist/client.js。
import { CoordinatorStatusChip } from './coordinator-status/component.tsx'
import { LauncherIcon, LauncherPanel, MAIN_PANEL_ID, openMain } from './launcher.tsx'
import { OrchestratorSettings } from './settings-panel/component.tsx'
import type { HostCtx } from './types.ts'

export const inject = ['slots', 'layout', 'uiWorkspace', 'configForms']

export function apply(ctx: HostCtx): void {
  const clearPanel = () => ctx.layout.selectPanel(null)

  ctx.slots.inject('main', () => ctx.slots.register({
    name: 'main',
    key: MAIN_PANEL_ID,
    inject: () => ({ openMain: () => openMain(ctx), clearPanel }),
  }, LauncherPanel))

  ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
    name: 'sidebar.panellist',
    id: MAIN_PANEL_ID,
    order: 5,
    label: () => '主会话',
  }, LauncherIcon))

  ctx.slots.inject('conversation.chat.turnTail', () => ctx.slots.register({
    name: 'conversation.chat.turnTail',
    id: 'orchestrator-coordinator-status',
    order: 20,
    inject: () => ({
      // 宿主切会话的唯一官方入口（uiWorkspace.openSession → replaceMain）；与侧栏「主会话」同一个调用。
      openSession: (sessionId: string) => ctx.uiWorkspace.openSession(sessionId),
    }),
  }, CoordinatorStatusChip))

  // configForms 的 entryId 就是 profile patch 里的插件行 id；没有 Config 的宿主不会暴露这个 namespace。
  // 看门狗 3 键属 orchestrator 行；哨兵 9 键与心跳 5 键属独立插件行 orch-sentinel-runtime，两张表单各自保存。
  const watchdogForm = ctx.configForms.get<unknown>('orchestrator')
  const sentinelForm = ctx.configForms.get<unknown>('orch-sentinel-runtime')
  ctx.slots.inject('settings.section', () => ctx.slots.register({
    name: 'settings.section',
    id: 'orchestrator-settings',
    order: 22,
    label: () => '智能编排',
    inject: () => ({ watchdogForm, sentinelForm }),
  }, OrchestratorSettings))
}
