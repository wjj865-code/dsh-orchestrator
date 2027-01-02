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

const MESSAGE_TEMPLATES = [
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
  const head = `${fields}。正文尽量≤200字；软约束不截断，命令、路径、退出码与关键证据按原样保留。${optional}任务字段填实际 task id（无则省），任务指定其他模板以指定为准。`
  let body = `${head}只回短字段与路径指针，不贴大段原文；超长详细版写当前 worktree 根 .dsh-orch/reports/<role>-<slug>.md：explorer、planner、verifier 用 orch_write_report，assistant、coordinator 不写盘只引已有报告；消息只引相对路径。`
  if (selection.preset === 'orch-executor') body = `${head}按 executor-protocol 结算：只回短字段结论与路径指针；超长详细版写当前 worktree 根 .dsh-orch/reports/executor-<slug>.md，消息只引相对路径。`
  return (selection.preset !== undefined && SESSION_SEND_MESSAGE_PRESETS.has(selection.preset)
    && `【回报要求】完成后必须调用 session_send_message({ session_id: "${sessionId}", message: "【${template.name}】${body}" }) 向主会话汇报。`)
    || `【回报要求】按〈${template.name}〉模板给出结论：${body}`
}
