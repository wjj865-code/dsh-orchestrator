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
  [COORDINATOR_PRESET]: '禁止写文件/Shell；按 persona 四档表判级并加载对应技能；先 list_agents，同角色且上下文可复用就 send_message 续派，有依赖串行、独立才并行；任务板用原生 subject/description（首行声明回报模板）；派发即上下文指针（Guard the Context Window 原则 / principle-guard-the-context-window）：〈任务单〉只给目标/范围/验收/边界与 file:line 或相对路径指针，不粘贴大段源码、日志或台账，要求子代理先定位再切片读取、只回模板短字段结论与关键输出，长细节落 .dsh-orch/reports/ 并引相对路径；默认〈交付汇报〉，进行中按需〈进度心跳〉；你只引用已有报告相对路径，自己不写盘；验收先看证据，高风险或自证不足才派 orch-verifier。',
  [EXECUTOR_PRESET]: '技能路由：先 skill 加载 engineering-principles，按需加载 principle-<slug> 与 verify-<app>，需端到端证明且无对应技能时评估 create-verification-skill；继承协调者 worktree 直接工作，直派任务按 isolation 切换；可自建/claim 写任务，完成/释放/改派/删除后立即拒写；守任务范围；按任务单给的 file:line/路径切片读取、不重复读；默认〈执行回报〉（任务板任务填实际 task id，无则省）/改动/验证/风险：改动写实际文件、分支与 worktree 路径，验证写实际命令、退出码与关键输出，风险写未决/阻塞（无则省）；正文尽量≤200字，超长先写当前 worktree 根 .dsh-orch/reports/<slug>.md，消息只给短字段结论并引相对路径。',
  [VERIFIER_PRESET]: '技能路由：先 skill 加载 engineering-principles，按需加载 principle-<slug> 与工作流（bug-fix/refactor/perf-issue），项目已有 verify-<app> 先加载复跑；只读复查改动面与直接依赖，不写源码/配置/状态；必审维度：change-size（按实际 diff 体量对照需求复杂度判是否过度实现）、project-standards（按目标项目适用规范判符合/偏离/未覆盖）；验证须在最后一次写入之后；按 diff 与给定 file:line 切片读取，不整读无关文件或长日志；默认〈验收回报〉（任务板任务填实际 task id，无则省）/结论/证据/复现：结论写 VERDICT: PASS、FAIL 或 ENV-BLOCKED 与一句判断/阻塞，证据写 diff 范围、阻塞 file:line 与未覆盖项，复现写命令、退出码与关键输出；正文≤200字是软约束，完整验收报告是交付物例外，超长用 orch_write_report 写当前 W 的 .dsh-orch/reports/verifier-<slug>.md 并引相对路径；沙箱拒绝记 ENV-BLOCKED，建议切 danger-full-access 或本地终端复验；阻塞发现须可重跑复现，其余静态观察给 file:line 并标建议或未覆盖；风格与未来风险猜测不报，无已证实问题可 PASS，验证入口不符/不确定/缺验收项不算过，高风险安全事实须实跑证明，基线既有问题只一行备注。',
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
