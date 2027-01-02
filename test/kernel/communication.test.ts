import test from 'node:test'
import assert from 'node:assert/strict'
import {
  renderReportInstruction, selectMessageTemplate,
  type MessageStage, type MessageTemplateId, type MessageTemplateSelection,
} from '../../src/roles/communication.ts'

const REPORT = /^【回报要求】完成后必须调用 session_send_message\(\{ session_id: "([^"]+)", message: "([^"]*)" \}\) 向主会话汇报。$/
const GUIDANCE = /^【回报要求】按〈([^〉]+)〉模板给出结论：(.+)$/

function parseReport(text: string): { sessionId: string; message: string } {
  const match = REPORT.exec(text)
  assert.ok(match, `汇报要求必须是单个可解析 session_send_message 形状：${text}`)
  const [, sessionId, message] = match
  assert.ok(sessionId !== undefined && message !== undefined)
  return { sessionId, message }
}

function parseGuidance(text: string): { template: string; guidance: string } {
  const match = GUIDANCE.exec(text)
  assert.ok(match, `未挂载 session_send_message 的预设只能得到模板字段说明：${text}`)
  const [, template, guidance] = match
  assert.ok(template !== undefined && guidance !== undefined)
  return { template, guidance }
}

/** 提示字节契约的字面期望：模板名、字段顺序与可省略字段不取自被测模块。 */
const TEMPLATES: Readonly<Record<MessageTemplateId, { name: string; fields: readonly string[]; optionalFields: readonly string[] }>> = {
  'task-brief': { name: '任务单', fields: ['任务', '目标', '范围', '验收', '边界'], optionalFields: ['任务'] },
  'exploration-report': { name: '探索回报', fields: ['任务', '发现', '证据', '建议'], optionalFields: ['任务', '建议'] },
  'plan-summary': { name: '计划摘要', fields: ['任务', '判断', '依据', '方案', '待定'], optionalFields: ['任务', '待定'] },
  'execution-report': { name: '执行回报', fields: ['任务', '改动', '验证', '风险'], optionalFields: ['任务', '风险'] },
  'verification-report': { name: '验收回报', fields: ['任务', '结论', '证据', '复现'], optionalFields: ['任务'] },
  'progress-heartbeat': { name: '进度心跳', fields: ['任务', '阶段', '进度', '阻塞'], optionalFields: ['任务', '阻塞'] },
  'delivery-report': { name: '交付汇报', fields: ['任务', '交付', '验证', '风险', '后续'], optionalFields: ['任务', '风险', '后续'] },
  'general-report': { name: '通用回报', fields: ['任务', '结论', '改动', '验证', '风险'], optionalFields: ['任务', '改动', '风险'] },
}

test('消息模板选择：预设默认、阶段覆盖与显式 id/中文名按优先级生效，无效值回退下一级', () => {
  const cases: ReadonlyArray<[string, MessageTemplateSelection, MessageTemplateId]> = [
    ['assistant', { preset: 'orch-assistant' }, 'delivery-report'],
    ['coordinator', { preset: 'orch-coordinator' }, 'delivery-report'],
    ['explorer', { preset: 'orch-explorer' }, 'exploration-report'],
    ['planner', { preset: 'orch-planner' }, 'plan-summary'],
    ['executor', { preset: 'orch-executor' }, 'execution-report'],
    ['verifier', { preset: 'orch-verifier' }, 'verification-report'],
    ['default', {}, 'general-report'],
    ['standard', { preset: 'standard' }, 'general-report'],
    ['unknown preset', { preset: 'unknown-preset' }, 'general-report'],
    ['task stage', { preset: 'orch-coordinator', stage: 'task' }, 'task-brief'],
    ['progress stage', { preset: 'orch-coordinator', stage: 'progress' }, 'progress-heartbeat'],
    ['plan stage', { preset: 'orch-coordinator', stage: 'plan' }, 'plan-summary'],
    ['explore stage', { preset: 'orch-coordinator', stage: 'explore' }, 'exploration-report'],
    ['execute stage', { preset: 'orch-coordinator', stage: 'execute' }, 'execution-report'],
    ['verify stage', { preset: 'orch-coordinator', stage: 'verify' }, 'verification-report'],
    ['delivery stage', { preset: 'orch-coordinator', stage: 'delivery' }, 'delivery-report'],
    ['invalid stage falls to preset', { preset: 'orch-coordinator', stage: 'count' as MessageStage }, 'delivery-report'],
    ['explicit id beats stage', { preset: 'orch-explorer', stage: 'progress', explicit: 'delivery-report' }, 'delivery-report'],
    ['explicit name beats stage', { preset: 'orch-executor', stage: 'verify', explicit: '通用回报' }, 'general-report'],
    ['unknown explicit falls to general', { explicit: '不存在' }, 'general-report'],
  ]
  for (const [label, selection, id] of cases) {
    assert.deepEqual(selectMessageTemplate(selection), { id, ...TEMPLATES[id] }, label)
  const protoKeys = ['toString', 'constructor', 'hasOwnProperty', '__proto__', 'valueOf', 'isPrototypeOf'] as const
  for (const key of protoKeys) {
    assert.equal(selectMessageTemplate({ preset: key }).id, 'general-report', `preset=${key}`)
    for (const [preset, id] of [['orch-coordinator', 'delivery-report'], ['orch-explorer', 'exploration-report'], ['orch-executor', 'execution-report']] as const) assert.equal(selectMessageTemplate({ preset, stage: key as MessageStage }).id, id, `${preset} stage=${key}`)
    assert.equal(selectMessageTemplate({ explicit: key, preset: 'orch-verifier', stage: 'progress' }).id, 'progress-heartbeat', `explicit=${key} 回退阶段`)
    assert.equal(selectMessageTemplate({ explicit: key, preset: 'orch-verifier' }).id, 'verification-report', `explicit=${key} 回退预设`)
    assert.equal(selectMessageTemplate({ explicit: key }).id, 'general-report', `explicit=${key} 回退通用`)
  }
  for (const [selection, id] of [[{ explicit: '未知模板名', preset: 'orch-planner' }, 'plan-summary'], [{ explicit: '未知模板名', stage: 'verify' }, 'verification-report'], [{ explicit: '未知模板名' }, 'general-report']] as const) assert.equal(selectMessageTemplate(selection).id, id)
  assert.equal(parseGuidance(renderReportInstruction('main-1', { preset: 'toString' })).template, '通用回报')
  assert.equal(parseGuidance(renderReportInstruction('main-1', { preset: 'orch-planner', stage: '__proto__' as MessageStage })).template, '计划摘要')
  }
})


test('renderer：按预设是否挂载 session_send_message 生成单条可解析调用或仅模板字段说明，模板名/字段/可选项与落盘路径按字面渲染', () => {
  const cases: ReadonlyArray<[string, MessageTemplateSelection, MessageTemplateId]> = [
    ['coordinator', { preset: 'orch-coordinator' }, 'delivery-report'],
    ['explorer', { preset: 'orch-explorer' }, 'exploration-report'],
    ['executor', { preset: 'orch-executor' }, 'execution-report'],
    ['coordinator progress', { preset: 'orch-coordinator', stage: 'progress' }, 'progress-heartbeat'],
    ['executor explicit general', { preset: 'orch-executor', explicit: '通用回报' }, 'general-report'],
  ]
  for (const [label, selection, id] of cases) {
    const template = TEMPLATES[id]
    const instruction = renderReportInstruction('assistant-9', selection)
    assert.equal(instruction.split('session_send_message(').length - 1, 1, `${label}: 只允许一个 session_send_message 形状`)
    const { sessionId, message } = parseReport(instruction)
    assert.equal(sessionId, 'assistant-9', label)
    assert.equal(/[{}`"]/.test(message), false, `${label} message 不得含 ASCII 双引号、花括号或反引号`)
    const sample = template.fields.map(field => `${field}：…`).join('；')
    assert.ok(message.startsWith(`【${template.name}】${sample}。正文尽量≤200字；`), `${label}: ${message}`)
    assert.ok(message.includes(`可选项（${template.optionalFields.join('、')}）整项省略`), label)
    for (const expected of ['任务字段填实际 task id', '.dsh-orch/reports/<role>-<slug>.md', 'orch_write_report', 'explorer、planner、verifier', 'executor 用常规写文件工具']) {
      assert.ok(message.includes(expected), `${label} 缺少「${expected}」`)
    }
  }
  const unmounted: Array<[MessageTemplateSelection, MessageTemplateId]> = [
    [{ preset: 'orch-planner' }, 'plan-summary'], [{ preset: 'orch-verifier' }, 'verification-report'], [{ preset: 'orch-assistant' }, 'delivery-report'],
    [{ preset: 'orch-sentinel' }, 'general-report'], [{ preset: 'orch-alien' }, 'general-report'], [{}, 'general-report'], [{ stage: 'explore' }, 'exploration-report'], [{ stage: 'task' }, 'task-brief'],
  ]
  for (const [selection, id] of unmounted) {
    const instruction = renderReportInstruction('main-1', selection)
    assert.equal(instruction.includes('session_send_message'), false, JSON.stringify(selection))
    assert.equal(instruction.includes('必须调用'), false, JSON.stringify(selection))
    const parsed = parseGuidance(instruction), template = TEMPLATES[id]
    assert.equal(parsed.template, template.name, JSON.stringify(selection))
    const fields = template.fields.map(field => `${field}：…`).join('；')
    assert.ok(parsed.guidance.startsWith(`${fields}。正文尽量≤200字；`), JSON.stringify(selection))
    assert.ok(parsed.guidance.includes(`可选项（${template.optionalFields.join('、')}）整项省略`), JSON.stringify(selection))
    assert.ok(parsed.guidance.includes('orch_write_report') && parsed.guidance.includes('.dsh-orch/reports/<role>-<slug>.md'), JSON.stringify(selection))
  }
})
