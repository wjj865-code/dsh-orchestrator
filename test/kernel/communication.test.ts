import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MESSAGE_TEMPLATES, TEAM_TASK_CARDS, renderReportInstruction, renderTaskCard, selectMessageTemplate, selectTaskCard,
  type MessageStage, type MessageTemplateId, type MessageTemplateSelection, type TaskCardId, type TaskCardWriteScopes,
} from '../../src/roles/communication.ts'

const EXPECTED: ReadonlyArray<{ id: MessageTemplateId; name: string; fields: readonly string[]; optionalFields: readonly string[] }> = [
  { id: 'task-brief', name: '任务单', fields: ['任务', '目标', '范围', '验收', '边界'], optionalFields: ['任务'] },
  { id: 'exploration-report', name: '探索回报', fields: ['任务', '发现', '证据', '建议'], optionalFields: ['任务', '建议'] },
  { id: 'plan-summary', name: '计划摘要', fields: ['任务', '判断', '依据', '方案', '待定'], optionalFields: ['任务', '待定'] },
  { id: 'execution-report', name: '执行回报', fields: ['任务', '改动', '验证', '风险'], optionalFields: ['任务', '风险'] },
  { id: 'verification-report', name: '验收回报', fields: ['任务', '结论', '证据', '复现'], optionalFields: ['任务'] },
  { id: 'progress-heartbeat', name: '进度心跳', fields: ['任务', '阶段', '进度', '阻塞'], optionalFields: ['任务', '阻塞'] },
  { id: 'delivery-report', name: '交付汇报', fields: ['任务', '交付', '验证', '风险', '后续'], optionalFields: ['任务', '风险', '后续'] },
  { id: 'general-report', name: '通用回报', fields: ['任务', '结论', '改动', '验证', '风险'], optionalFields: ['任务', '改动', '风险'] },
]

const EXPECTED_CARDS: ReadonlyArray<{
  id: TaskCardId; name: string; report: MessageTemplateId; fields: readonly string[]; optionalFields: readonly string[]; writeScopes: TaskCardWriteScopes
}> = [
  { id: 'explore', name: '探索任务', report: 'exploration-report', fields: ['问题', '范围', '证据要求', '边界'], optionalFields: ['边界'], writeScopes: 'none' },
  { id: 'plan', name: '计划任务', report: 'plan-summary', fields: ['决策', '约束', '交付', '边界'], optionalFields: ['边界'], writeScopes: 'none' },
  { id: 'execute', name: '执行任务', report: 'execution-report', fields: ['目标', '交付', '验收', '边界'], optionalFields: ['边界'], writeScopes: 'scoped' },
  { id: 'verify', name: '验收任务', report: 'verification-report', fields: ['复核对象', '通过标准', '复现要求', '边界'], optionalFields: ['边界'], writeScopes: 'none' },
  { id: 'general', name: '通用任务', report: 'general-report', fields: ['目标', '范围', '验收', '边界'], optionalFields: ['边界'], writeScopes: 'optional' },
]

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

test('消息模板目录：恰好 8 种，id/名称/字段顺序/可选项准确，首字段为可选任务且字段互异', () => {
  assert.equal(MESSAGE_TEMPLATES.length, 8)
  assert.deepEqual(MESSAGE_TEMPLATES.map(template => template.id), EXPECTED.map(item => item.id))
  assert.equal(new Set(MESSAGE_TEMPLATES.map(template => template.id)).size, 8)
  assert.equal(new Set(MESSAGE_TEMPLATES.map(template => template.name)).size, 8)
  for (const expected of EXPECTED) {
    const template = MESSAGE_TEMPLATES.find(item => item.id === expected.id)
    assert.ok(template !== undefined, `缺少模板 ${expected.id}`)
    assert.equal(template.name, expected.name)
    assert.deepEqual([...template.fields], [...expected.fields])
    assert.deepEqual([...template.optionalFields], [...expected.optionalFields])
    assert.equal(template.fields[0], '任务', `${expected.id} 首字段必须是可选任务`)
    assert.ok(template.optionalFields.some(field => field === '任务'))
    assert.ok(template.fields.length > 0)
    assert.equal(new Set(template.fields).size, template.fields.length, `${expected.id} 字段不得重复`)
    for (const optional of template.optionalFields) assert.ok(template.fields.some(field => field === optional), `${expected.id} 的可省字段必须属于模板字段`)
  }
  assert.equal(new Set(MESSAGE_TEMPLATES.map(template => template.fields.join('/'))).size, 8, '各模板字段组合不得重复')
})

test('预设默认模板：六角色按目录映射，未知/缺省回退通用回报', () => {
  const defaults: ReadonlyArray<[string | undefined, MessageTemplateId]> = [
    ['orch-assistant', 'delivery-report'],
    ['orch-coordinator', 'delivery-report'],
    ['orch-explorer', 'exploration-report'],
    ['orch-planner', 'plan-summary'],
    ['orch-executor', 'execution-report'],
    ['orch-verifier', 'verification-report'],
    [undefined, 'general-report'],
    ['standard', 'general-report'],
    ['unknown-preset', 'general-report'],
  ]
  for (const [preset, expected] of defaults) {
    assert.equal(selectMessageTemplate(preset === undefined ? {} : { preset }).id, expected, `preset=${String(preset)}`)
  }
  assert.deepEqual([...selectMessageTemplate({ preset: 'orch-explorer' }).fields], ['任务', '发现', '证据', '建议'])
  assert.deepEqual([...selectMessageTemplate({ preset: 'orch-executor' }).fields], ['任务', '改动', '验证', '风险'])
  assert.deepEqual([...selectMessageTemplate({ preset: 'orch-verifier' }).fields], ['任务', '结论', '证据', '复现'])
  assert.deepEqual([...selectMessageTemplate({ preset: 'orch-planner' }).fields], ['任务', '判断', '依据', '方案', '待定'])
  assert.deepEqual([...selectMessageTemplate({ preset: 'orch-coordinator' }).fields], ['任务', '交付', '验证', '风险', '后续'])
  assert.deepEqual([...selectMessageTemplate({}).fields], ['任务', '结论', '改动', '验证', '风险'])
})

test('阶段覆盖：task/progress/plan/explore/execute/verify/delivery 分别选中对应模板并覆盖预设默认', () => {
  const stages: ReadonlyArray<[MessageStage, MessageTemplateId, readonly string[]]> = [
    ['task', 'task-brief', ['任务', '目标', '范围', '验收', '边界']],
    ['progress', 'progress-heartbeat', ['任务', '阶段', '进度', '阻塞']],
    ['plan', 'plan-summary', ['任务', '判断', '依据', '方案', '待定']],
    ['explore', 'exploration-report', ['任务', '发现', '证据', '建议']],
    ['execute', 'execution-report', ['任务', '改动', '验证', '风险']],
    ['verify', 'verification-report', ['任务', '结论', '证据', '复现']],
    ['delivery', 'delivery-report', ['任务', '交付', '验证', '风险', '后续']],
  ]
  for (const [stage, expectedId, fields] of stages) {
    const picked = selectMessageTemplate({ preset: 'orch-coordinator', stage })
    assert.equal(picked.id, expectedId, `stage=${stage}`)
    assert.deepEqual([...picked.fields], [...fields])
  }
  assert.equal(selectMessageTemplate({ preset: 'orch-coordinator', stage: 'count' as MessageStage }).id, 'delivery-report', '无效阶段忽略并回退预设默认')
})

test('显式指定：接受 id 或中文名称并优先于阶段与预设；无效指定忽略并继续回退', () => {
  assert.equal(selectMessageTemplate({ preset: 'orch-explorer', stage: 'progress', explicit: 'delivery-report' }).id, 'delivery-report')
  assert.equal(selectMessageTemplate({ preset: 'orch-executor', stage: 'verify', explicit: '通用回报' }).id, 'general-report')
  assert.equal(selectMessageTemplate({ preset: 'orch-assistant', explicit: '任务单' }).id, 'task-brief')
  assert.equal(selectMessageTemplate({ preset: 'orch-explorer', explicit: 'not-a-template' }).id, 'exploration-report')
  assert.equal(selectMessageTemplate({ preset: 'orch-executor', stage: 'verify', explicit: '不存在' }).id, 'verification-report')
  assert.equal(selectMessageTemplate({ explicit: '不存在' }).id, 'general-report')
})

test('原型键安全：preset/stage/explicit 为 Object.prototype 属性或未知中文名时忽略并按下一优先级回退，不抛错', () => {
  const protoKeys = ['toString', 'constructor', 'hasOwnProperty', '__proto__', 'valueOf', 'isPrototypeOf'] as const
  for (const key of protoKeys) {
    assert.equal(selectMessageTemplate({ preset: key }).id, 'general-report', `preset=${key}`)
    assert.equal(selectMessageTemplate({ preset: 'orch-coordinator', stage: key as MessageStage }).id, 'delivery-report', `stage=${key} 应忽略并回退 coordinator 默认`)
    assert.equal(selectMessageTemplate({ preset: 'orch-explorer', stage: key as MessageStage }).id, 'exploration-report', `stage=${key} 应回退 explorer 默认`)
    assert.equal(selectMessageTemplate({ preset: 'orch-executor', stage: key as MessageStage }).id, 'execution-report', `stage=${key} 应回退 executor 默认`)
    assert.equal(selectMessageTemplate({ explicit: key, preset: 'orch-verifier', stage: 'progress' }).id, 'progress-heartbeat', `explicit=${key} 应回退阶段覆盖`)
    assert.equal(selectMessageTemplate({ explicit: key, preset: 'orch-verifier' }).id, 'verification-report', `explicit=${key} 应回退预设默认`)
    assert.equal(selectMessageTemplate({ explicit: key }).id, 'general-report', `explicit=${key} 应回退通用回报`)
  }
  const unknownChinese = '未知模板名'
  assert.equal(selectMessageTemplate({ explicit: unknownChinese, preset: 'orch-planner' }).id, 'plan-summary')
  assert.equal(selectMessageTemplate({ explicit: unknownChinese, stage: 'verify' }).id, 'verification-report')
  assert.equal(selectMessageTemplate({ explicit: unknownChinese }).id, 'general-report')
  const fromProtoPreset = parseGuidance(renderReportInstruction('main-1', { preset: 'toString' }))
  assert.equal(fromProtoPreset.template, '通用回报')
  const fromProtoStage = parseGuidance(renderReportInstruction('main-1', { preset: 'orch-planner', stage: '__proto__' as MessageStage }))
  assert.equal(fromProtoStage.template, '计划摘要')
})

test('团队任务卡目录：5 型 id/中文名/report/字段/可选项/writeScopes 准确，report 均在模板目录', () => {
  assert.equal(TEAM_TASK_CARDS.length, 5)
  assert.deepEqual(TEAM_TASK_CARDS.map(card => card.id), EXPECTED_CARDS.map(item => item.id))
  assert.equal(new Set(TEAM_TASK_CARDS.map(card => card.id)).size, 5)
  assert.equal(new Set(TEAM_TASK_CARDS.map(card => card.name)).size, 5)
  for (const expected of EXPECTED_CARDS) {
    const card = TEAM_TASK_CARDS.find(item => item.id === expected.id)
    assert.ok(card !== undefined, `缺少任务卡 ${expected.id}`)
    assert.equal(card.name, expected.name)
    assert.equal(card.report, expected.report)
    assert.deepEqual([...card.fields], [...expected.fields])
    assert.deepEqual([...card.optionalFields], [...expected.optionalFields])
    assert.equal(card.writeScopes, expected.writeScopes)
    assert.ok(MESSAGE_TEMPLATES.some(template => template.id === card.report), `${expected.id} 的 report 必须存在模板目录`)
    assert.ok(card.fields.length > 0)
    assert.equal(new Set(card.fields).size, card.fields.length)
    for (const optional of card.optionalFields) assert.ok(card.fields.some(field => field === optional))
  }
  assert.equal(new Set(TEAM_TASK_CARDS.map(card => card.fields.join('/'))).size, 5, '各任务卡字段组合不得重复')
})

test('任务卡选择：显式 id/中文名 > 阶段 > 预设默认 > general，映射与回报模板一致', () => {
  const explicit: ReadonlyArray<[string, TaskCardId]> = [['explore', 'explore'], ['plan', 'plan'], ['execute', 'execute'], ['verify', 'verify'], ['general', 'general'], ['探索任务', 'explore'], ['计划任务', 'plan'], ['执行任务', 'execute'], ['验收任务', 'verify'], ['通用任务', 'general']]
  for (const [value, expected] of explicit) {
    assert.equal(selectTaskCard({ explicit: value, stage: 'verify', preset: 'orch-planner' }).id, expected, `explicit=${value}`)
  }
  assert.equal(selectTaskCard({ stage: 'explore', preset: 'orch-planner' }).id, 'explore')
  assert.equal(selectTaskCard({ stage: 'plan', preset: 'orch-executor' }).id, 'plan')
  assert.equal(selectTaskCard({ stage: 'execute', preset: 'orch-verifier' }).id, 'execute')
  assert.equal(selectTaskCard({ stage: 'verify', preset: 'orch-executor' }).id, 'verify')
  assert.equal(selectTaskCard({ stage: 'progress', preset: 'orch-executor' }).id, 'execute', '无任务卡映射的阶段回退预设默认')
  assert.equal(selectTaskCard({ stage: 'delivery' }).id, 'general', '无映射阶段且无预设回退 general')
  const presetDefaults: ReadonlyArray<[string | undefined, TaskCardId]> = [
    ['orch-explorer', 'explore'], ['orch-planner', 'plan'], ['orch-executor', 'execute'], ['orch-verifier', 'verify'],
    ['orch-coordinator', 'general'], ['orch-assistant', 'general'], ['orch-sentinel', 'general'], ['unknown', 'general'], [undefined, 'general'],
  ]
  for (const [preset, expected] of presetDefaults) {
    assert.equal(selectTaskCard(preset === undefined ? {} : { preset }).id, expected, `preset=${String(preset)}`)
  }
  assert.equal(selectTaskCard({ explicit: '不存在', preset: 'orch-explorer' }).id, 'explore', '无效显式回退预设默认')
  assert.equal(selectTaskCard({ explicit: '不存在', stage: 'verify', preset: 'orch-planner' }).id, 'verify', '无效显式回退阶段覆盖')
  assert.equal(selectTaskCard({ explicit: '不存在' }).id, 'general')
  const reportMatches: ReadonlyArray<[TaskCardId, string]> = [['explore', 'orch-explorer'], ['plan', 'orch-planner'], ['execute', 'orch-executor'], ['verify', 'orch-verifier']]
  for (const [cardId, preset] of reportMatches) {
    const card = selectTaskCard({ preset })
    assert.equal(card.id, cardId)
    assert.equal(card.report, selectMessageTemplate({ preset }).id, `${cardId} 的 report 应与预设默认模板一致`)
  }
  assert.equal(selectTaskCard({ preset: 'orch-coordinator' }).id, 'general', '协调者无专用任务卡，建任务默认 general')
  assert.equal(selectTaskCard({ preset: 'orch-coordinator' }).report, 'general-report')
})

test('任务卡选择原型键安全：explicit/preset/stage 为继承属性或未知中文名时忽略回退，不抛错', () => {
  const protoKeys = ['toString', 'constructor', 'hasOwnProperty', '__proto__', 'valueOf', 'isPrototypeOf'] as const
  for (const key of protoKeys) {
    assert.equal(selectTaskCard({ preset: key }).id, 'general', `preset=${key}`)
    assert.equal(selectTaskCard({ preset: 'orch-explorer', stage: key as MessageStage }).id, 'explore', `stage=${key} 忽略并回退 explorer`)
    assert.equal(selectTaskCard({ preset: 'orch-verifier', stage: key as MessageStage }).id, 'verify', `stage=${key} 忽略并回退 verifier`)
    assert.equal(selectTaskCard({ explicit: key, stage: 'plan', preset: 'orch-verifier' }).id, 'plan', `explicit=${key} 回退阶段`)
    assert.equal(selectTaskCard({ explicit: key, preset: 'orch-planner' }).id, 'plan', `explicit=${key} 回退预设`)
    assert.equal(selectTaskCard({ explicit: key }).id, 'general', `explicit=${key} 回退 general`)
  }
  assert.equal(selectTaskCard({ explicit: '未知任务卡', preset: 'orch-executor' }).id, 'execute')
  assert.equal(selectTaskCard({ explicit: '未知任务卡', stage: 'explore' }).id, 'explore')
  assert.equal(selectTaskCard({ explicit: '未知任务卡' }).id, 'general')
})

test('renderTaskCard：首行声明中文卡名/回报模板名与 id，按字段顺序输出，空可选/未知 key 省略', () => {
  const firstLines: ReadonlyArray<[TaskCardId, string]> = [
    ['explore', '【探索任务｜回报：探索回报（exploration-report）】'],
    ['plan', '【计划任务｜回报：计划摘要（plan-summary）】'],
    ['execute', '【执行任务｜回报：执行回报（execution-report）】'],
    ['verify', '【验收任务｜回报：验收回报（verification-report）】'],
    ['general', '【通用任务｜回报：通用回报（general-report）】'],
  ]
  for (const [kind, firstLine] of firstLines) {
    const card = selectTaskCard({ explicit: kind })
    const values: Record<string, string> = {}
    for (const field of card.fields) values[field] = card.optionalFields.some(optional => optional === field) ? '' : `${field}-值`
    values['未知字段'] = '应被忽略'
    const rendered = renderTaskCard(kind, values)
    const lines = rendered.split('\n')
    assert.equal(lines[0], firstLine)
    const expectedFields = card.fields.filter(field => !card.optionalFields.some(optional => optional === field))
    assert.deepEqual(lines.slice(1), expectedFields.map(field => `${field}：${field}-值`))
    assert.ok(!rendered.includes('未知字段'))
    assert.ok(!rendered.includes('边界：'), '空的可选边界整项省略')
    assert.equal(lines.length, expectedFields.length + 1)
  }
  const withBoundary = renderTaskCard('execute', { 目标: '落地任务卡', 交付: 'src/communication.ts', 验收: '测试通过', 边界: '只读外部资源', 未知: '忽略' })
  assert.equal(withBoundary, ['【执行任务｜回报：执行回报（execution-report）】', '目标：落地任务卡', '交付：src/communication.ts', '验收：测试通过', '边界：只读外部资源'].join('\n'))
  const explore = renderTaskCard('explore', { 问题: '定位入口', 范围: 'src', 证据要求: 'file:line+复现' })
  assert.ok(explore.startsWith('【探索任务｜回报：探索回报（exploration-report）】\n问题：定位入口\n范围：src\n证据要求：file:line+复现'))
  assert.ok(!explore.includes('交付：'))
})

test('renderer：挂载 session_send_message 的三个预设生成单条可解析调用，含所选模板名、任务首字段/提示、软约束与落盘路径', () => {
  // 只有实际挂载 session_send_message 的 coordinator/explorer/executor 得到必须调用句；
  // planner/verifier/assistant 等未挂载工具的预设只走模板字段说明，由下方 renderer 用例断言。
  const presets = ['orch-coordinator', 'orch-explorer', 'orch-executor'] as const
  const sampleByPreset = new Map<string, string>()
  for (const preset of presets) {
    const template = selectMessageTemplate({ preset })
    const instruction = renderReportInstruction('assistant-9', { preset })
    const { sessionId, message } = parseReport(instruction)
    assert.equal(sessionId, 'assistant-9')
    assert.ok(!/[{}`"]/.test(message), `${preset} message 不得含 ASCII 双引号、花括号或反引号`)
    assert.equal(instruction.split('session_send_message(').length - 1, 1, '只允许一个 session_send_message 形状')
    assert.ok(message.includes(template.name), `${preset} 缺少模板名 ${template.name}`)
    let last = -1
    for (const field of template.fields) {
      const at = message.indexOf(`${field}：`, last + 1)
      assert.ok(at > last, `${preset} 字段 ${field} 缺失或顺序错误：${message}`)
      last = at
    }
    const sample = message.slice(message.indexOf('】') + 1, message.indexOf('。正文尽量'))
    assert.equal(sample, template.fields.map(field => `${field}：…`).join('；'))
    assert.ok(sample.startsWith('任务：…'), `${preset} 首字段应为可选任务`)
    assert.ok(message.includes('.dsh-orch/reports/<role>-<slug>.md'))
    assert.match(message, /orch_write_report/)
    assert.match(message, /explorer、planner、verifier/)
    assert.match(message, /executor 用常规写文件工具/)
    assert.match(message, /可选项（任务/)
    sampleByPreset.set(preset, sample)
  }
  assert.equal(new Set(sampleByPreset.values()).size, presets.length, '不同角色应生成不同字段样例')
  assert.ok(!(sampleByPreset.get('orch-executor') ?? '').includes('结论'))
  assert.ok(!(sampleByPreset.get('orch-explorer') ?? '').includes('改动'))
  assert.ok((sampleByPreset.get('orch-coordinator') ?? '').includes('交付'))
})

test('renderer：阶段/显式覆盖生效，含 explore 探索阶段，可省字段按模板提示省略；通用回报保留旧四字段', () => {
  const general = parseReport(renderReportInstruction('main-1', { preset: 'orch-executor', explicit: '通用回报' }))
  assert.ok(general.message.startsWith('【通用回报】任务：…；结论：…；改动：…；验证：…；风险：…。'))
  assert.match(general.message, /可选项（任务、改动、风险）整项省略/)
  const progress = parseReport(renderReportInstruction('main-1', { preset: 'orch-coordinator', stage: 'progress' }))
  assert.ok(progress.message.startsWith('【进度心跳】任务：…；阶段：…；进度：…；阻塞：…。'))
  assert.match(progress.message, /可选项（任务、阻塞）整项省略/)
  const explore = parseGuidance(renderReportInstruction('main-1', { stage: 'explore' }))
  assert.equal(explore.template, '探索回报')
  assert.ok(explore.guidance.startsWith('任务：…；发现：…；证据：…；建议：…。'))
  assert.match(explore.guidance, /可选项（任务、建议）整项省略/)
  const execution = parseReport(renderReportInstruction('main-1', { preset: 'orch-executor' }))
  assert.ok(execution.message.startsWith('【执行回报】任务：…；改动：…；验证：…；风险：…。'))
  assert.match(execution.message, /可选项（任务、风险）整项省略/)
  const delivery = parseGuidance(renderReportInstruction('main-1', { preset: 'orch-assistant' }))
  assert.equal(delivery.template, '交付汇报')
  assert.ok(delivery.guidance.startsWith('任务：…；交付：…；验证：…；风险：…；后续：…。'))
  assert.match(delivery.guidance, /可选项（任务、风险、后续）整项省略/)
  const taskBrief = parseGuidance(renderReportInstruction('main-1', { stage: 'task' }))
  assert.equal(taskBrief.template, '任务单')
  assert.ok(taskBrief.guidance.startsWith('任务：…；目标：…；范围：…；验收：…；边界：…。'))
  assert.match(taskBrief.guidance, /可选项（任务）整项省略/)
})

test('renderer：未挂载 session_send_message 的预设与缺省只给模板字段说明，不含必须调用句', () => {
  const cases: ReadonlyArray<{ label: string; selection: MessageTemplateSelection; template: MessageTemplateId }> = [
    { label: 'planner', selection: { preset: 'orch-planner' }, template: 'plan-summary' },
    { label: 'verifier', selection: { preset: 'orch-verifier' }, template: 'verification-report' },
    { label: 'assistant', selection: { preset: 'orch-assistant' }, template: 'delivery-report' },
    { label: 'sentinel', selection: { preset: 'orch-sentinel' }, template: 'general-report' },
    { label: 'unknown', selection: { preset: 'orch-alien' }, template: 'general-report' },
    { label: 'undefined', selection: {}, template: 'general-report' },
  ]
  for (const { label, selection, template } of cases) {
    const instruction = renderReportInstruction('main-1', selection)
    assert.equal(instruction.includes('session_send_message'), false, `${label}: 未挂载工具不得出现调用要求`)
    assert.equal(instruction.includes('必须调用'), false, label)
    const parsed = parseGuidance(instruction)
    const selected = selectMessageTemplate(selection)
    assert.equal(selected.id, template, label)
    assert.equal(parsed.template, selected.name, label)
    const fields = selected.fields.map(field => `${field}：…`).join('；')
    assert.ok(parsed.guidance.startsWith(`${fields}。正文尽量≤200字；`), `${label}: 缺少${selected.name}模板字段说明`)
    assert.ok(parsed.guidance.includes('可选项（'), `${label}: 缺少可选字段提示`)
    assert.match(parsed.guidance, /orch_write_report/, label)
    assert.match(parsed.guidance, /\.dsh-orch\/reports\/<role>-<slug>\.md/, label)
  }
})
