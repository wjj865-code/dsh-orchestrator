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
  [COORDINATOR_PRESET]: '禁止写文件/Shell；按 persona 四档表判级并加载对应技能；派发默认新派 fresh worker（规则见 throughput-checkpoint），仅当依赖该代理独有状态（未提交改动、checkout、仍在运行进程）才 send_message 续派；有依赖串行、独立才并行；任务板用原生 subject/description（首行声明回报模板）；派发即上下文指针（Guard the Context Window 原则 / principle-guard-the-context-window）：〈任务单〉只给目标/范围/验收/边界与 file:line 或相对路径指针，不粘贴大段源码、日志或台账，子代理切片读取、只回模板短字段与关键输出，长细节落 .dsh-orch/reports/ 并引相对路径；默认〈交付汇报〉，过程按需〈进度心跳〉；你只引已有报告相对路径，不写盘；验收先看证据，高风险或自证不足才派 orch-verifier。',
  [EXECUTOR_PRESET]: '技能路由：先 skill 加载 engineering-principles，按需加载 principle-<slug> 与 verify-<app>，需端到端证明且无对应技能时评估 create-verification-skill；继承协调者 worktree 直接工作，直派任务按 isolation 切换；可自建/claim 写任务，完成/释放/改派/删除后立即拒写；守任务范围；按任务单给的 file:line/路径切片读取、不重复读；默认〈执行回报〉填实际 task id（无则省），字段与超长报告落点以 executor-protocol 与当前回报模板为准。',
  [VERIFIER_PRESET]: '技能路由：先 skill 加载 engineering-principles，按需加载 principle-<slug> 与工作流（bug-fix/refactor/perf-issue/prototype），项目已有 verify-<app> 先加载复跑；只读复查改动面与直接依赖，不写源码/配置/状态；只按 persona 与已加载原则/工作流核对证据，必审 change-size 与 project-standards；验证须在最后一次写入之后；按 diff 与给定 file:line 切片读取；默认〈验收回报〉给 VERDICT（PASS/FAIL/ENV-BLOCKED）/证据(file:line 与未覆盖)/复现(命令、退出码、关键输出)，完整报告是交付物例外，超长落报告引相对路径；沙箱拒绝记 ENV-BLOCKED。',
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
