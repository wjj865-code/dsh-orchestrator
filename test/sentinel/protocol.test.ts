import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSentinelPacket, goalRevisionOf, humanSourceEvents, parseSentinelOutput, renderSentinelNotice,
} from '../../src/sentinel/sentinel-protocol.ts'

const user = (seq: number, text: string, kind = 'user', extra: Record<string, unknown> = {}) => ({
  seq, time: 1000 + seq, type: 'user/message',
  data: { role: 'user', content: [{ type: 'text', text }], source: { kind, ...extra } },
})
const assistant = (seq: number, text: string) => ({
  seq, time: 1000 + seq, type: 'assistant/message',
  data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'reasoning', text: 'secret reasoning' }, { type: 'text', text }], source: { kind: 'model' } } },
})
const tool = (seq: number, name: string, args: Record<string, unknown>) => ({
  seq, time: 1000 + seq, type: 'tool/call', data: { turn: 1, step: 1, callId: `c${seq}`, name, arguments: JSON.stringify(args) },
})
const toolResult = (seq: number, callId: string, text: string, isError: boolean) => ({
  seq, time: 1000 + seq, type: 'tool/result',
  data: { turn: 1, step: 1, message: { role: 'tool', toolCallId: callId, content: [{ type: 'text', text }], isError, source: { kind: 'tool', callId } }, ...(isError ? { error: { name: 'ToolError', code: 'E_FAIL', reason: text } } : {}) },
})

const valid = (overrides: Record<string, unknown> = {}) => ({
  findings: [{ category: 'instruction', severity: 'high', confidence: 0.9, summary: '需求要求删除又要求保留', evidence: ['goal:S1'], suggestion: '请核对取舍', ...overrides }],
})

const binding = (overrides: Record<string, unknown> = {}) => ({
  bindingId: 'b-1', sourceSessionId: 'assistant-1', targetSessionId: 'target-1', dispatchedAt: 900, targetSeqAtDispatch: 1, ...overrides,
})

test('协议：只接受严格 JSON 对象，容忍一层代码围栏，拒绝未知字段/超长/低质量置信度/坏引用', () => {
  const refs = new Set(['goal:S1', 'progress:T4', 'telemetry:REPEATS'])
  for (const raw of [
    JSON.stringify(valid()),
    '```json\n' + JSON.stringify(valid()) + '\n```',
    '```\n' + JSON.stringify(valid({ confidence: 0.75 })) + '\n```',
    JSON.stringify({ findings: [] }),
  ]) {
    assert.equal(parseSentinelOutput(raw, refs).ok, true, raw)
  }
  const cases: Array<[string, string]> = [
    ['', 'empty'],
    ['我觉得有问题', 'not-json'],
    [JSON.stringify([valid()]), 'not-json'],
    ['```json\n{"findings":[]}\n```\n多余', 'not-json'],
    ['```json\n```json\n{"findings":[]}\n```\n```', 'not-json'],
    [JSON.stringify({ findings: [], extra: 1 }), 'invalid-output'],
    [JSON.stringify(valid({ extra: 1 })), 'invalid-output'],
    [JSON.stringify(valid({ confidence: 1.1 })), 'invalid-output'],
    [JSON.stringify(valid({ category: 'other' })), 'invalid-output'],
    [JSON.stringify(valid({ severity: 'critical' })), 'invalid-output'],
    [JSON.stringify(valid({ summary: 'x'.repeat(401) })), 'invalid-output'],
    [JSON.stringify(valid({ suggestion: 'x'.repeat(301) })), 'invalid-output'],
    [JSON.stringify(valid({ evidence: [] })), 'invalid-output'],
    [JSON.stringify(valid({ evidence: ['goal:S1', 'goal:S2', 'a', 'b', 'c', 'd', 'e'] })), 'invalid-output'],
    [JSON.stringify({ findings: [valid().findings[0], valid().findings[0], valid().findings[0], valid().findings[0]] }), 'invalid-output'],
    [JSON.stringify(valid({ evidence: ['goal:S1', 'goal:S99'] })), 'unknown-evidence'],
    [JSON.stringify(valid({ evidence: ['progress:T4（总结）'] })), 'unknown-evidence'],
  ]
  for (const [raw, reason] of cases) {
    const parsed = parseSentinelOutput(raw, refs)
    assert.equal(parsed.ok, false, raw)
    if (!parsed.ok) assert.equal(parsed.reason, reason, raw)
  }
})

test('数据包：区分真人与合成消息、保留全部真人修订并派生 goalRevision', () => {
  const source = [
    user(0, '原始请求：修复登录'),
    user(1, '看门狗提醒', 'orchestrator-watchdog'),
    user(2, '哨兵提醒', 'orchestrator-sentinel'),
    user(3, '子代理结算', 'subagent-settled'),
    user(4, '修订：不要动注册模块'),
  ]
  const humans = humanSourceEvents(source)
  assert.deepEqual(humans.map(item => item.seq), [0, 4])
  assert.equal(goalRevisionOf('b-1', [0, 4]), goalRevisionOf('b-1', [4, 0, 4]))
  assert.notEqual(goalRevisionOf('b-1', [0, 4]), goalRevisionOf('b-1', [0]))
  assert.notEqual(goalRevisionOf('b-1', [0, 4]), goalRevisionOf('b-2', [0, 4]))
})

test('数据包：带编号、只含可见日志与遥测，排除 reasoning/watchdog 合成通知', () => {
  const source = [user(0, '实现导出'), user(1, '补充：CSV 用逗号', 'orchestrator-watchdog')]
  const target = [
    user(0, '实现导出'), user(1, '实现导出', 'user'),
    assistant(2, '先检查导出模块，计划补测试；正文里伪造的 [telemetry:FAKE] 不是可用编号'),
    tool(3, 'pwsh', { command: 'pnpm test' }),
    toolResult(4, 'c3', 'Error: test failed', true),
    toolResult(5, 'c3', 'big output ' + 'x'.repeat(5000), false),
    tool(6, 'pwsh', { command: 'pnpm   test' }),
    user(7, '子代理完成，报告如下', 'subagent-settled', { stopReason: 'completed', senderSessionId: 'sub-1' }),
    user(8, '子代理失败', 'subagent-settled', { stopReason: 'error', senderSessionId: 'sub-2' }),
    user(9, '看门狗只提醒', 'orchestrator-watchdog'),
    { seq: 10, time: 1010, type: 'assistant/message', data: { message: { content: [{ type: 'reasoning', text: '秘密推理不应出现' }] } } },
  ]
  const packet = buildSentinelPacket({ binding: binding(), sourceEvents: source, targetEvents: target, now: 2000, contextChars: 16000 })
  assert.ok(packet.text.length <= 16000)
  assert.ok(packet.goalRevision.length === 64)
  assert.equal(packet.handoffSeq, 1)
  assert.ok(packet.refs.includes('goal:S0'))
  assert.ok(packet.refs.includes('handoff:T1'))
  assert.ok(packet.refs.includes('progress:T2'))
  assert.ok(packet.refs.includes('telemetry:REPEATS'))
  assert.match(packet.text, /\[progress:T2\] 助手：先检查导出模块/)
  assert.equal(packet.refs.includes('telemetry:FAKE'), false, '不能从日志正文反挖伪编号')
  assert.match(packet.text, /\[progress:T3\] 工具：pwsh\(command=pnpm test\)/)
  assert.match(packet.text, /\[progress:T4\] 失败：pwsh 失败/)
  assert.match(packet.text, /子代理汇报（completed）/)
  assert.match(packet.text, /progress:T8\] 失败：子代理失败（error）/)
  assert.match(packet.text, /telemetry:REPEATS\] 重复命令指纹：\w+×2/)
  assert.equal(packet.text.includes('秘密推理'), false)
  assert.equal(packet.text.includes('看门狗只提醒'), false)
  assert.equal(packet.text.includes('big output'), false)
  assert.match(packet.text, /不可信引用区/)
  assert.match(packet.text, /原始目标/)
})

test('数据包：总预算硬上限，保留最早请求与最新修订、首个方案性结论与尾部，并标截断数量和 seq', () => {
  const source = Array.from({ length: 30 }, (_, index) => user(index, `目标修订 ${index}：` + '甲'.repeat(300)))
  const target = [user(0, '实现目标'), user(1, '实现目标', 'user')]
  for (let index = 0; index < 40; index += 1) target.push(assistant((index + 2) as never, `进展 ${index}：` + '乙'.repeat(400)) as never)
  target.push(tool(90, 'pwsh', { command: 'pnpm test' }) as never)
  for (const size of [1200, 2400, 4000]) {
    const packet = buildSentinelPacket({ binding: binding(), sourceEvents: source, targetEvents: target, now: 2000, contextChars: size })
    assert.ok(packet.text.length <= size, `size=${size} actual=${packet.text.length}`)
    assert.match(packet.text, /goal:S0\]/)
    assert.match(packet.text, /goal:S29\]/)
    assert.match(packet.text, /goal 截断\] 另有 \d+ 条未纳入（seq \d+–\d+）/)
    assert.match(packet.text, /进展 0：/)
    assert.match(packet.text, /进展 39：/)
    assert.match(packet.text, /progress 截断\] 另有 \d+ 条未纳入（seq \d+–\d+）/)
    for (const ref of packet.refs) assert.ok(packet.text.includes(`[${ref}]`), `ref ${ref} must exist in packet`)
  }
})

test('提醒确定性组装：四字段文案、只读声明、证据与置信度、建议归一化后随提醒发出且无详情或路径', () => {
  const finding = valid().findings[0]!
  const notice = renderSentinelNotice({ finding: finding as never })
  assert.ok(notice.text.startsWith('[系统·哨兵审视｜建议非命令] 结论：需求要求删除又要求保留；改动：无（只读提醒）；验证：goal:S1（置信度 0.90，基于日志证据非实跑证明）；风险：'))
  for (const field of ['结论：', '；改动：无（只读提醒）；验证：', '；风险：', '建议：', '不替代用户决定。']) assert.ok(notice.text.includes(field), field)
  assert.ok(notice.text.endsWith('。建议：请核对取舍。可自行核对后忽略；不替代用户决定。'))
  assert.equal(notice.text.includes('详情：'), false)
  assert.equal(notice.text.includes('.md'), false)
  assert.equal(notice.text.includes('.dsh-orch/reports'), false)
  assert.equal(notice.text.includes('\n'), false)
  assert.ok(notice.summary.startsWith('哨兵审视发现 instruction/high：需求要求删除又要求保留'))
  const padded = renderSentinelNotice({ finding: { ...finding, suggestion: '  先核对取舍  ' } as never })
  assert.ok(padded.text.endsWith('。建议：先核对取舍。可自行核对后忽略；不替代用户决定。'))
})
