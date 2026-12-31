// v1 Hook 提示词：向宿主提供一张极短状态卡（阶段 / 写域 / 证据新鲜度 / 本角色护栏）。
// 宿主每步重新调用 text 回调并重算整份 runtime context，但只在首次非空或整份快照相对上次保留值变化时
// 追加 runtime-context 消息；整份内容不变不重复注入。流程细节归 Skills，这里只保证压缩或重启后不丢当前编排约束。
import type { Context } from './context.ts'
import { workingDirectoryOf } from './context.ts'
import {
  COORDINATOR_PRESET, EXECUTOR_PRESET, MANAGED_PRESETS, VERIFIER_PRESET, cwdOf, isManagedPreset, presetOf,
} from './guards.ts'
import type { GuardAgent } from './guards.ts'
import { findStateRoot, readStateAt, stateFileForRoot } from './state.ts'
import type { OrchState } from './state.ts'
import { selectMessageTemplate } from './communication.ts'
import { renderPresetModelGuide } from './preset-models.ts'
import type { PresetModelsConfig } from './preset-models.ts'
import { invoke, writableScopesOf } from './team.ts'

const ORCH_PRESETS: ReadonlySet<string> = new Set([COORDINATOR_PRESET, ...MANAGED_PRESETS])

const ROLE_HINT: Record<string, string> = {
  [COORDINATOR_PRESET]: '禁止写文件/Shell；开工先用 workspace_active_branches 选 base、enter_worktree 进入唯一 worktree，再 orch_mode start（官方 Agent Teams 必须可用且无遗留 in_progress 任务；写域只由 Lead 写在官方 team_task_create/edit 的 write_scopes 上并通过 reassign 分配，受管非 Lead 不得 claim 或编辑 write_scopes）；常规子代理继承你的 worktree 无需再进入/退出（直派 executor 保留 worktree 工具）；派发先看 list_agents：同角色且上下文可复用就 send_message 续派不新建，有依赖串行，独立才并行；任务板按角色任务卡写原生 subject/description（任务卡首行声明回报模板，write_scopes 等由 Team 板维护），派发消息用〈任务单〉任务（可选 task id）/目标/范围/验收/边界；可按任务指定回报模板（id 或中文名，如通用回报；默认 explorer→探索回报、planner→计划摘要、executor→执行回报、verifier→验收回报），回报与进行中按需〈进度心跳〉首字段任务填实际 task id（无则省），向助理与用户最终总结用〈交付汇报〉交付/验证/风险/后续；正文尽量≤200字，长细节由 explorer/planner/verifier 用 orch_write_report 或 executor 用常规写盘落 .dsh-orch/reports/，你只引用已有报告相对路径并按需 present，自己不写盘；验收先看证据，高风险或自证不足才派 orch-verifier。',
  [EXECUTOR_PRESET]: '协调者已进入的工作目录由你继承时直接在其中工作（常规无需再 enter/exit；直派任务按 isolation 要求用官方 worktree 工具切换）；只改本人 in_progress 官方任务分配的 write_scopes，完成/释放后授权即时撤销；默认用〈执行回报〉任务（任务板任务填实际 task id，无则省）/改动/验证/风险：改动写实际改动、关键文件及分支与 worktree 路径（无改动或阻塞写明），验证写实际命令、退出码与关键输出（有验证动作必须写），风险写未决/阻塞/待确认（无则省略）；任务指定其他模板以任务为准，正文尽量≤200字；超长时你先把详细版写到当前 worktree 根下 .dsh-orch/reports/<slug>.md，消息只给短字段结论并引用该相对路径。',
  [VERIFIER_PRESET]: '只读复查改动面与直接依赖，不写源码/配置/状态；复核必审维度：change-size（改动量评估：以实际改动涉及的文件数、行数等体量对照需求或缺陷复杂度判断是否相称，过大时须重新评估是否过度实现）；project-standards（项目规范符合度：以目标项目实际适用的规范审查改动，区分符合、偏离与未覆盖）；验证必须发生在最后一次写入之后；默认用〈验收回报〉任务（任务板任务填实际 task id，无则省）/结论/证据/复现：结论写 VERDICT: PASS、FAIL 或 ENV-BLOCKED 并给一句话判断/阻塞，证据写 diff 范围、阻塞 file:line 与未覆盖项，复现写命令、退出码与关键输出；任务指定其他模板以任务为准，正文尽量≤200字，但完整独立验收报告是交付物例外可超出、保留完整证据，超长报告用 orch_write_report 写当前 W 的 .dsh-orch/reports/verifier-<slug>.md 并引相对路径；沙箱拒绝记 ENV-BLOCKED，建议切 danger-full-access 或本地终端复验。',
}

export function renderStatusCard(ctx: Context, state: OrchState, preset: string | undefined, agent?: GuardAgent): string {
  if (!state.active || preset === undefined || !ORCH_PRESETS.has(preset)) return ''
  const fresh = state.evidence.filter(item => !item.stale && (state.lastWriteAt === undefined || item.at >= state.lastWriteAt))
  const stale = state.evidence.filter(item => item.stale).length
  const managed = isManagedPreset(preset)
  const template = selectMessageTemplate({ preset })
  const lines = [
    '## 编排状态（v1 Hook）',
    `- 阶段：${state.phase}`,
    '- 写域：官方 Team 任务 write_scopes（仅 in_progress 且归属本人）',
    `- 验证证据：${fresh.length} 条新鲜 / ${stale} 条失效${state.lastWriteAt === undefined ? '' : '（最后一次写入后需重新验证）'}`,
    `- 当前回报模板：${template.name}（${template.fields.join(' / ')}）`,
  ]
  if (managed) {
    const paths = writableScopesOf(ctx, state, agent)
    lines.push(`- 有效写域：${paths.length === 0 ? '只读（无授权）' : paths.join('、')}`)
  }
  const hint = ROLE_HINT[preset]
  if (hint !== undefined) lines.push(`- 本角色护栏：${hint}`)
  if (managed) lines.push('- 工具可用≠有授权：越界改动会让调用失败，且不会回滚。')
  return lines.join('\n')
}

export const PROMPT_NAME = 'orchestrator:v1-status'
export const PROMPT_ORDER = 134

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
      const card = renderStatusCard(ctx, state, preset, agent)
      if (preset !== COORDINATOR_PRESET) return card
      // 每步重读最新模型配置；仅协调者拿到派发路由指引，无配置时不改变既有 prompt。
      const guide = renderPresetModelGuide(getPresetModels?.())
      if (guide === '') return card
      return card === '' ? guide : `${card}\n\n${guide}`
    },
  })
}
