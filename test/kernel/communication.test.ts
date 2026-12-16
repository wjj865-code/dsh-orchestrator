import test from 'node:test'
import assert from 'node:assert/strict'
import {
  MESSAGE_TEMPLATES, renderReportInstruction, selectMessageTemplate,
  type MessageStage, type MessageTemplateId,
} from '../../src/communication.ts'

const EXPECTED: ReadonlyArray<{ id: MessageTemplateId; name: string; fields: readonly string[] }> = [
  { id: 'task-brief', name: '任务单', fields: ['目标', '范围', '验收', '边界'] },
  { id: 'exploration-report', name: '探索回报', fields: ['发现', '证据', '建议'] },
  { id: 'plan-summary', name: '计划摘要', fields: ['判断', '依据', '方案', '待定'] },
  { id: 'execution-report', name: '执行回报', fields: ['改动', '验证', '风险'] },
  { id: 'verification-report', name: '验收回报', fields: ['结论', '证据', '复现'] },
  { id: 'progress-heartbeat', name: '进度心跳', fields: ['阶段', '进度', '阻塞'] },
  { id: 'delivery-report', name: '交付汇报', fields: ['交付', '验证', '风险', '后续'] },
  { id: 'general-report', name: '通用回报', fields: ['结论', '改动', '验证', '风险'] },
]

const REPORT = /^【回报要求】完成后必须调用 session_send_message\(\{ session_id: "([^"]+)", message: "([^"]*)" \}\) 向主会话汇报。$/

function parseReport(text: string): { sessionId: string; message: string } {
  const match = REPORT.exec(text)
  assert.ok(match, `汇报要求必须是单个可解析 session_send_message 形状：${text}`)
  const [, sessionId, message] = match
  assert.ok(sessionId !== undefined && message !== undefined)
  return { sessionId, message }
}

test('消息模板目录：恰好 8 种，id/名称/字段顺序准确，字段非空且互异', () => {
  assert.equal(MESSAGE_TEMPLATES.length, 8)
  assert.deepEqual(MESSAGE_TEMPLATES.map(template => template.id), EXPECTED.map(item => item.id))
  assert.equal(new Set(MESSAGE_TEMPLATES.map(template => template.id)).size, 8)
  assert.equal(new Set(MESSAGE_TEMPLATES.map(template => template.name)).size, 8)
  for (const expected of EXPECTED) {
    const template = MESSAGE_TEMPLATES.find(item => item.id === expected.id)
    assert.ok(template !== undefined, `缺少模板 ${expected.id}`)
    assert.equal(template.name, expected.name)
    assert.deepEqual([...template.fields], [...expected.fields])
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
  assert.deepEqual([...selectMessageTemplate({ preset: 'orch-explorer' }).fields], ['发现', '证据', '建议'])
  assert.deepEqual([...selectMessageTemplate({ preset: 'orch-executor' }).fields], ['改动', '验证', '风险'])
  assert.deepEqual([...selectMessageTemplate({ preset: 'orch-verifier' }).fields], ['结论', '证据', '复现'])
  assert.deepEqual([...selectMessageTemplate({ preset: 'orch-planner' }).fields], ['判断', '依据', '方案', '待定'])
  assert.deepEqual([...selectMessageTemplate({ preset: 'orch-coordinator' }).fields], ['交付', '验证', '风险', '后续'])
  assert.deepEqual([...selectMessageTemplate({}).fields], ['结论', '改动', '验证', '风险'])
})

test('阶段覆盖：task/progress/plan/execute/verify/delivery 分别选中对应模板并覆盖预设默认', () => {
  const stages: ReadonlyArray<[MessageStage, MessageTemplateId, readonly string[]]> = [
    ['task', 'task-brief', ['目标', '范围', '验收', '边界']],
    ['progress', 'progress-heartbeat', ['阶段', '进度', '阻塞']],
    ['plan', 'plan-summary', ['判断', '依据', '方案', '待定']],
    ['execute', 'execution-report', ['改动', '验证', '风险']],
    ['verify', 'verification-report', ['结论', '证据', '复现']],
    ['delivery', 'delivery-report', ['交付', '验证', '风险', '后续']],
  ]
  for (const [stage, expectedId, fields] of stages) {
    const picked = selectMessageTemplate({ preset: 'orch-explorer', stage })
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
  const fromProtoPreset = parseReport(renderReportInstruction('main-1', { preset: 'toString' }))
  assert.ok(fromProtoPreset.message.startsWith('【通用回报】'))
  const fromProtoStage = parseReport(renderReportInstruction('main-1', { preset: 'orch-planner', stage: '__proto__' as MessageStage }))
  assert.ok(fromProtoStage.message.startsWith('【计划摘要】'))
})

test('renderer：单条可解析 session_send_message，含所选模板名、有序字段样例、软约束与落盘路径', () => {
  // renderer 只供 assistant_create_coordinator 实际可创建的 coordinator/explorer/executor 使用；
  // planner/verifier 不经此尾部 session_send_message 指令，只在目录默认选择与状态卡测试验证字段。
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
    assert.match(message, /正文尽量≤200字/)
    assert.match(message, /软约束/)
    assert.match(message, /不校验、不截断/)
    assert.match(message, /原样保留/)
    assert.match(message, /证据需要可略超/)
    assert.ok(message.includes('.dsh-orch/reports/<slug>.md'))
    assert.match(message, /任务明确指定其他回报模板，以任务指定为准/)
    sampleByPreset.set(preset, sample)
  }
  assert.equal(new Set(sampleByPreset.values()).size, presets.length, '不同角色应生成不同字段样例')
  assert.ok(!(sampleByPreset.get('orch-executor') ?? '').includes('结论'))
  assert.ok(!(sampleByPreset.get('orch-explorer') ?? '').includes('改动'))
  assert.ok((sampleByPreset.get('orch-coordinator') ?? '').includes('交付'))
})

test('renderer：阶段/显式覆盖生效，可省字段按模板提示省略；通用回报保留旧四字段', () => {
  const general = parseReport(renderReportInstruction('main-1', { preset: 'orch-executor', explicit: '通用回报' }))
  assert.ok(general.message.startsWith('【通用回报】结论：…；改动：…；验证：…；风险：…。'))
  const progress = parseReport(renderReportInstruction('main-1', { preset: 'orch-coordinator', stage: 'progress' }))
  assert.ok(progress.message.startsWith('【进度心跳】阶段：…；进度：…；阻塞：…。'))
  assert.match(progress.message, /可选项（阻塞）整项省略/)
  const execution = parseReport(renderReportInstruction('main-1', { preset: 'orch-executor' }))
  assert.ok(execution.message.startsWith('【执行回报】改动：…；验证：…；风险：…。'))
  assert.match(execution.message, /可选项（风险）整项省略/)
  const delivery = parseReport(renderReportInstruction('main-1', { preset: 'orch-assistant' }))
  assert.ok(delivery.message.startsWith('【交付汇报】交付：…；验证：…；风险：…；后续：…。'))
  assert.match(delivery.message, /可选项（风险、后续）整项省略/)
  const taskBrief = parseReport(renderReportInstruction('main-1', { stage: 'task' }))
  assert.ok(taskBrief.message.startsWith('【任务单】目标：…；范围：…；验收：…；边界：…。'))
})
