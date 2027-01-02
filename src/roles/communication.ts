// 轻量结构化消息模板目录：纯选择与提示渲染，不解析消息、不校验、不截断、不提供新服务。
export type MessageTemplateId =
  | 'task-brief'
  | 'exploration-report'
  | 'plan-summary'
  | 'execution-report'
  | 'verification-report'
  | 'progress-heartbeat'
  | 'delivery-report'
  | 'general-report'

export type MessageStage = 'task' | 'progress' | 'plan' | 'explore' | 'execute' | 'verify' | 'delivery'

export interface MessageTemplate {
  readonly id: MessageTemplateId
  readonly name: string
  readonly fields: readonly string[]
  readonly optionalFields: readonly string[]
}

export interface MessageTemplateSelection {
  readonly explicit?: string | undefined
  readonly stage?: MessageStage | undefined
  readonly preset?: string | undefined
}

export const MESSAGE_TEMPLATES = [
  { id: 'task-brief', name: '任务单', fields: ['任务', '目标', '范围', '验收', '边界'], optionalFields: ['任务'] },
  { id: 'exploration-report', name: '探索回报', fields: ['任务', '发现', '证据', '建议'], optionalFields: ['任务', '建议'] },
  { id: 'plan-summary', name: '计划摘要', fields: ['任务', '判断', '依据', '方案', '待定'], optionalFields: ['任务', '待定'] },
  { id: 'execution-report', name: '执行回报', fields: ['任务', '改动', '验证', '风险'], optionalFields: ['任务', '风险'] },
  { id: 'verification-report', name: '验收回报', fields: ['任务', '结论', '证据', '复现'], optionalFields: ['任务'] },
  { id: 'progress-heartbeat', name: '进度心跳', fields: ['任务', '阶段', '进度', '阻塞'], optionalFields: ['任务', '阻塞'] },
  { id: 'delivery-report', name: '交付汇报', fields: ['任务', '交付', '验证', '风险', '后续'], optionalFields: ['任务', '风险', '后续'] },
  { id: 'general-report', name: '通用回报', fields: ['任务', '结论', '改动', '验证', '风险'], optionalFields: ['任务', '改动', '风险'] },
] as const satisfies readonly MessageTemplate[]

const STAGE_TEMPLATES: Readonly<Record<MessageStage, MessageTemplateId>> = {
  task: 'task-brief',
  progress: 'progress-heartbeat',
  plan: 'plan-summary',
  explore: 'exploration-report',
  execute: 'execution-report',
  verify: 'verification-report',
  delivery: 'delivery-report',
}

const PRESET_TEMPLATES: Readonly<Record<string, MessageTemplateId>> = {
  'orch-assistant': 'delivery-report',
  'orch-coordinator': 'delivery-report',
  'orch-explorer': 'exploration-report',
  'orch-planner': 'plan-summary',
  'orch-executor': 'execution-report',
  'orch-verifier': 'verification-report',
}

const GENERAL_REPORT: MessageTemplateId = 'general-report'

function templateById(id: MessageTemplateId): MessageTemplate {
  const found = MESSAGE_TEMPLATES.find(template => template.id === id)
  if (found === undefined) throw new Error(`unknown message template: ${id}`)
  return found
}

/** 纯选择器：有效显式指定（id 或中文名）> 阶段覆盖 > 预设默认 > general-report。 */
export function selectMessageTemplate(selection: MessageTemplateSelection = {}): MessageTemplate {
  const explicit = selection.explicit?.trim()
  if (explicit !== undefined && explicit !== '') {
    const byName = MESSAGE_TEMPLATES.find(template => template.id === explicit || template.name === explicit)
    if (byName !== undefined) return byName
  }
  const stageId = selection.stage !== undefined && Object.hasOwn(STAGE_TEMPLATES, selection.stage)
    ? STAGE_TEMPLATES[selection.stage]
    : undefined
  if (stageId !== undefined) return templateById(stageId)
  const presetId = selection.preset !== undefined && Object.hasOwn(PRESET_TEMPLATES, selection.preset)
    ? PRESET_TEMPLATES[selection.preset]
    : undefined
  if (presetId !== undefined) return templateById(presetId)
  return templateById(GENERAL_REPORT)
}

/** 该预设经 session_send_message 回报的唯一来源：只有挂载官方 dsh-tool-session-control 的 coordinator、explorer、executor。 */
const SESSION_SEND_MESSAGE_PRESETS: ReadonlySet<string> = new Set(['orch-coordinator', 'orch-explorer', 'orch-executor'])

/** 生成回报要求：挂载 session_send_message 的预设附必须调用句，其它预设只给模板字段说明；正文含模板名、有序字段样例与统一软约束。 */
export function renderReportInstruction(sessionId: string, selection: MessageTemplateSelection = {}): string {
  const template = selectMessageTemplate(selection), fields = template.fields.map(field => `${field}：…`).join('；')
  const optional = template.optionalFields.length > 0 ? `没有内容的可选项（${template.optionalFields.join('、')}）整项省略，不写空话。` : '没有内容的空话不写。'
  const body = `${fields}。正文尽量≤200字；这是软约束，不校验、不截断，命令、路径、退出码与必要证据按原样保留，证据需要可略超。${optional}任务字段填实际 task id（如 task-17；多个汇总可写 task-3、task-5），无任务板关联整项省略。若任务明确指定其他回报模板，以任务指定为准。超长详细版：explorer、planner、verifier 用 orch_write_report 工具（传 slug 与 content）写当前 worktree 根下 .dsh-orch/reports/<role>-<slug>.md；executor 用常规写文件工具写同目录 executor-<slug>.md；assistant、coordinator 不写盘，只引用已有报告。消息只留模板短字段并引用该相对路径。`
  return (selection.preset !== undefined && SESSION_SEND_MESSAGE_PRESETS.has(selection.preset)
    && `【回报要求】完成后必须调用 session_send_message({ session_id: "${sessionId}", message: "【${template.name}】${body}" }) 向主会话汇报。`)
    || `【回报要求】按〈${template.name}〉模板给出结论：${body}`
}

export type TaskCardId = 'explore' | 'plan' | 'execute' | 'verify' | 'general'

export type TaskCardWriteScopes = 'none' | 'scoped' | 'optional'

export interface TaskCard {
  readonly id: TaskCardId
  readonly name: string
  readonly report: MessageTemplateId
  readonly fields: readonly string[]
  readonly optionalFields: readonly string[]
  readonly writeScopes: TaskCardWriteScopes
}

export interface TaskCardSelection {
  readonly explicit?: string | undefined
  readonly preset?: string | undefined
  readonly stage?: MessageStage | undefined
}

export const TEAM_TASK_CARDS = [
  { id: 'explore', name: '探索任务', report: 'exploration-report', fields: ['问题', '范围', '证据要求', '边界'], optionalFields: ['边界'], writeScopes: 'none' },
  { id: 'plan', name: '计划任务', report: 'plan-summary', fields: ['决策', '约束', '交付', '边界'], optionalFields: ['边界'], writeScopes: 'none' },
  { id: 'execute', name: '执行任务', report: 'execution-report', fields: ['目标', '交付', '验收', '边界'], optionalFields: ['边界'], writeScopes: 'scoped' },
  { id: 'verify', name: '验收任务', report: 'verification-report', fields: ['复核对象', '通过标准', '复现要求', '边界'], optionalFields: ['边界'], writeScopes: 'none' },
  { id: 'general', name: '通用任务', report: 'general-report', fields: ['目标', '范围', '验收', '边界'], optionalFields: ['边界'], writeScopes: 'optional' },
] as const satisfies readonly TaskCard[]

const STAGE_TASK_CARDS: Readonly<Partial<Record<MessageStage, TaskCardId>>> = {
  explore: 'explore',
  plan: 'plan',
  execute: 'execute',
  verify: 'verify',
}

const PRESET_TASK_CARDS: Readonly<Record<string, TaskCardId>> = {
  'orch-explorer': 'explore',
  'orch-planner': 'plan',
  'orch-executor': 'execute',
  'orch-verifier': 'verify',
}

const GENERAL_TASK_CARD: TaskCardId = 'general'

function taskCardById(id: TaskCardId): TaskCard {
  const found = TEAM_TASK_CARDS.find(card => card.id === id)
  if (found === undefined) throw new Error(`unknown task card: ${id}`)
  return found
}

/** 纯任务卡选择器：有效显式 id/中文名 > 阶段覆盖 > 预设默认 > general。 */
export function selectTaskCard(selection: TaskCardSelection = {}): TaskCard {
  const explicit = selection.explicit?.trim()
  if (explicit !== undefined && explicit !== '') {
    const byName = TEAM_TASK_CARDS.find(card => card.id === explicit || card.name === explicit)
    if (byName !== undefined) return byName
  }
  const stageId = selection.stage !== undefined && Object.hasOwn(STAGE_TASK_CARDS, selection.stage)
    ? STAGE_TASK_CARDS[selection.stage]
    : undefined
  if (stageId !== undefined) return taskCardById(stageId)
  const presetId = selection.preset !== undefined && Object.hasOwn(PRESET_TASK_CARDS, selection.preset)
    ? PRESET_TASK_CARDS[selection.preset]
    : undefined
  if (presetId !== undefined) return taskCardById(presetId)
  return taskCardById(GENERAL_TASK_CARD)
}

/** 渲染持久 description 草案：首行声明任务卡与默认回报模板，按字段顺序输出，空可选/未知 key 省略。 */
export function renderTaskCard(kind: TaskCardId, values: Readonly<Record<string, string>>): string {
  const card = taskCardById(kind)
  const report = templateById(card.report)
  const lines = [`【${card.name}｜回报：${report.name}（${report.id}）】`]
  for (const field of card.fields) {
    const value = values[field] ?? ''
    const optional = card.optionalFields.some(item => item === field)
    if (optional && value === '') continue
    lines.push(`${field}：${value}`)
  }
  return lines.join('\n')
}
