// v1 Hook 提示词：向宿主提供一张极短状态卡（阶段 / 写任务门禁 / 证据新鲜度 / 本角色护栏）。
// 宿主每步重新调用 text 回调并重算整份 runtime context，但只在首次非空或整份快照相对上次保留值变化时
// 追加 runtime-context 消息；整份内容不变不重复注入。流程细节归 Skills，这里只保证压缩或重启后不丢当前编排约束。
import type { Context } from '../host/context.ts'
import { workingDirectoryOf } from '../host/context.ts'
import {
  COORDINATOR_PRESET, EXECUTOR_PRESET, MANAGED_PRESETS, VERIFIER_PRESET, cwdOf, presetOf,
} from '../guard/guards.ts'
import { findStateRoot, readStateAt, stateFileForRoot } from '../guard/state.ts'
import type { OrchState } from '../guard/state.ts'
import { selectMessageTemplate } from '../roles/communication.ts'
import { renderPresetModelGuide } from './preset-models.ts'
import type { PresetModelsConfig } from './preset-models.ts'
import { invoke } from '../guard/team.ts'

const ORCH_PRESETS: ReadonlySet<string> = new Set([COORDINATOR_PRESET, ...MANAGED_PRESETS])

const ROLE_HINT: Record<string, string> = {
  [COORDINATOR_PRESET]: '只读；判级、fresh worker/续派与指针规则按 persona；任务板与波次按 orch-execute 与 throughput-checkpoint，回报模板见上。',
  [EXECUTOR_PRESET]: '写入门禁见下行；隔离、自测与回报结算按 executor-protocol，模板见上。',
  [VERIFIER_PRESET]: '只读复查改动面与直接依赖；审查维度、证明底线与回报模板按 persona 与已加载原则/工作流。',
}

export function renderStatusCard(state: OrchState, preset: string | undefined): string {
  if (!state.active || preset === undefined || !ORCH_PRESETS.has(preset)) return ''
  const fresh = state.evidence.filter(item => !item.stale && (state.lastWriteAt === undefined || item.at >= state.lastWriteAt))
  const stale = state.evidence.filter(item => item.stale).length
  const template = selectMessageTemplate({ preset })
  const lines = [
    '## 编排状态（v1 Hook）',
    `- 阶段：${state.phase}`,
    `- 验证证据：${fresh.length} 条新鲜 / ${stale} 条失效${fresh.length === 0 && state.lastWriteAt !== undefined ? '（最后一次改动或违规后需重新验证）' : ''}`,
    `- 当前回报模板：${template.name}（${template.fields.join(' / ')}）`,
  ]
  const hint = ROLE_HINT[preset]
  if (hint !== undefined) lines.push(`- 本角色护栏：${hint}`)
  if (preset === EXECUTOR_PRESET) {
    lines.push('- 写入门禁：调用非豁免写工具前须持有本人 in_progress 官方任务且任务 id 高于当前任务水位（边界 Team 根一致；缺边界/旧任务/Team 根不一致由当前执行者所属 Team 的协调者用自身 root 调 orch_mode start/cancel 重建；目标被其他 Team active 占用先结束占用 Team）；write_scopes 仅 advisory，不按路径拦截；受保护分支与证据写后守卫仍生效。')
  }
  return lines.join('\n')
}

const PROMPT_NAME = 'orchestrator:v1-status'
const PROMPT_ORDER = 134

export function registerPrompt(ctx: Context, getPresetModels?: () => PresetModelsConfig | undefined): void {
  const systemPrompt = ctx.systemPrompt
  if (systemPrompt === undefined) {
    invoke(ctx.logger, 'warn', 'orchestrator: systemPrompt 不可用，状态卡未注册')
    return
  }
  systemPrompt.context({
    name: PROMPT_NAME,
    order: PROMPT_ORDER,
    interpolate: false,
    text: ({ agent }) => {
      const preset = presetOf(ctx, agent)
      if (preset === undefined) return ''
      const cwd = workingDirectoryOf(ctx, agent) ?? cwdOf(agent)
      const state = readStateAt(stateFileForRoot(findStateRoot(cwd)))
      const card = renderStatusCard(state, preset)
      if (preset !== COORDINATOR_PRESET) return card
      // 每步重读最新模型配置；仅协调者拿到派发路由指引，无配置时不改变既有 prompt。
      const guide = renderPresetModelGuide(getPresetModels?.())
      if (guide === '') return card
      return card === '' ? guide : `${card}\n\n${guide}`
    },
  })
}
