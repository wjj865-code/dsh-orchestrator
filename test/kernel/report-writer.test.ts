import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolRunContext, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { HostTool } from '../../src/host/context.ts'
import { apply as applyReportWrite, inject as reportWriteInject, name as reportWriteName } from '../../src/roles/report-write.ts'
import { ReportWriterError, createReportWriterTool, type ReportWriterErrorCode } from '../../src/roles/report-writer.ts'
import { createWriteGuard } from '../../src/guard/guards.ts'
import { defaultState, readStateAt, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import { asContext, tempDir } from '../helpers.ts'
const LIMIT = 256 * 1024
const makeRoot = (t: test.TestContext): string => {
  const root = join(tempDir('orch-report-writer-'), 'repo'); mkdirSync(join(root, '.git'), { recursive: true })
  t.after(() => rmSync(join(root, '..'), { recursive: true, force: true }))
  return root
}
const execFor = (preset: string | undefined, cwd: string): ToolRunContext =>
  ({ agent: { id: 'agent-1', session: { header: { ...(preset === undefined ? {} : { agentPreset: preset }), cwd } } } }) as unknown as ToolRunContext
const callTool = async (tool: HostTool, preset: string | undefined, cwd: string, args: unknown): Promise<string> => String(await tool.execute(args, execFor(preset, cwd)))
const projectTool = (session: object, preset: string): HostTool => createReportWriterTool(asContext({ get: (name: string) => name === 'agentPresets' ? { presetForSession: (value: object) => value === session ? preset : undefined } : undefined }))
function expectCode(error: unknown, code: ReportWriterErrorCode): true {
  assert.ok(error instanceof ReportWriterError, `应抛 ReportWriterError，实际：${String(error)}`); assert.equal(error.code, code)
  return true
}
test('插件 report-write：name/inject 正确，仅向当前 preset scope 注册一个 orch_write_report', () => {
  const registered: HostTool[] = []; let disposed = false; let effectDisposer: (() => void) | undefined
  applyReportWrite(asContext({
    tools: { register(tool: HostTool) { registered.push(tool); return () => { disposed = true } } },
    effect(callback: () => () => void) { effectDisposer = callback(); return () => { effectDisposer?.() } },
  }))
  assert.deepEqual([reportWriteName, reportWriteInject], ['dsh-orchestrator-report-write', ['tools']])
  assert.equal(registered.length, 1)
  const schema = registered[0]?.parameters as { required?: string[]; additionalProperties?: boolean; properties?: Record<string, unknown> }
  assert.deepEqual([registered[0]?.name, schema.additionalProperties, schema.required, Object.keys(schema.properties ?? {}).sort()], ['orch_write_report', false, ['slug', 'content'], ['content', 'slug']])
  assert.equal(typeof effectDisposer, 'function')
  effectDisposer?.(); assert.equal(disposed, true, '卸载时必须调用 tools.register 返回的幂等 disposer')
})
test('三合法角色：自动写 <role>-<slug>.md，UTF-8 原文/bytes/sha256/相对 POSIX path 准确；W 根隔离不另建子目录', async t => {
  const root = makeRoot(t); const tool = createReportWriterTool(asContext({}))
  for (const [preset, role, content] of [
    ['orch-explorer', 'explorer', '# 探索\n\n发现 😀'], ['orch-planner', 'planner', '计划正文\n'], ['orch-verifier', 'verifier', 'VERDICT: PASS\n证据 no trailing newline'],
  ] as const) {
    const text = await callTool(tool, preset, root, { slug: 'deep-check-2', content })
    assert.deepEqual(JSON.parse(text), { path: `.dsh-orch/reports/${role}-deep-check-2.md`, role, bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') }, role)
    assert.equal(readFileSync(join(root, '.dsh-orch', 'reports', `${role}-deep-check-2.md`), 'utf8'), content, role)
    assert.equal(text.includes(root), false, '返回值不得泄露绝对路径')
  }
  const nested = join(root, 'src', 'nested'); mkdirSync(nested, { recursive: true })
  const nestedTool = createReportWriterTool(asContext({ get: (name: string) => name === 'workingDirectory' ? { get: () => nested } : undefined }))
  const nestedText = await callTool(nestedTool, 'orch-verifier', root, { slug: 'nested-run', content: '从子目录写根报告' })
  assert.deepEqual([JSON.parse(nestedText).path, readFileSync(join(root, '.dsh-orch', 'reports', 'verifier-nested-run.md'), 'utf8'), existsSync(join(nested, '.dsh-orch'))], ['.dsh-orch/reports/verifier-nested-run.md', '从子目录写根报告', false])
})
test('只按当前有效 preset 授权：只读三角色可写，其他预设或投影切到 coordinator 一律拒绝且零写入', async t => {
  for (const preset of ['orch-assistant', 'orch-coordinator', 'orch-executor', 'orch-sentinel', 'standard', 'unknown', undefined]) {
    const root = makeRoot(t)
    await assert.rejects(callTool(createReportWriterTool(asContext({})), preset, root, { slug: 'denied', content: '不应写入' }), error => expectCode(error, 'ORCH_REPORT_ROLE_DENIED'))
    assert.equal(existsSync(join(root, '.dsh-orch')), false, String(preset))
  }
  const root = makeRoot(t); const allowed = { id: 'switch-verifier', header: { agentPreset: 'standard', cwd: root } }; const content = '# verifier 报告\n正文'
  const text = String(await projectTool(allowed, 'orch-verifier').execute({ slug: 'switch-verifier', content }, { agent: { id: 'agent-1', session: allowed } } as unknown as ToolRunContext))
  assert.deepEqual(JSON.parse(text), { path: '.dsh-orch/reports/verifier-switch-verifier.md', role: 'verifier', bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') })
  assert.equal(readFileSync(join(root, '.dsh-orch', 'reports', 'verifier-switch-verifier.md'), 'utf8'), content)
  const deniedRoot = makeRoot(t); const denied = { id: 'old-explorer', header: { agentPreset: 'orch-explorer', cwd: deniedRoot } }
  await assert.rejects(projectTool(denied, 'orch-coordinator').execute({ slug: 'must-deny', content: '不应写入' }, { agent: { id: 'agent-1', session: denied } } as unknown as ToolRunContext), error => expectCode(error, 'ORCH_REPORT_ROLE_DENIED'))
  assert.equal(existsSync(join(deniedRoot, '.dsh-orch')), false, '拒绝时零写入')
})
test('输入校验：slug 与 content 的非法值在写盘前拒绝且零写入；恰 256KiB 边界接受且原字节一致', async t => {
  const root = makeRoot(t); const tool = createReportWriterTool(asContext({}))
  const invalidSlugs = ['', 'Bad', 'bad slug', 'bad_slug', '../escape', 'a/b', 'a\\b', '/etc/passwd', 'C:\\temp\\x', 'C:/temp/x', '\\\\server\\share\\x', '.', '..', '.hidden', 'bad.md', 'bad.MD', 'a'.repeat(65), 'a--b', '-a', 'a-', 'explorer-x', 'planner-x', 'verifier-x', 'sentinel-x', 'heartbeat-x', 'con', 'prn', 'aux', 'nul', 'com1', 'lpt9']
  const invalid: Array<[unknown, ReportWriterErrorCode]> = [
    ...invalidSlugs.map(slug => [{ slug, content: '正文' }, 'ORCH_REPORT_SLUG_INVALID'] as [unknown, ReportWriterErrorCode]),
    [{ slug: 123, content: 'x' }, 'ORCH_REPORT_SLUG_INVALID'], [{ content: 'x' }, 'ORCH_REPORT_SLUG_INVALID'], [{ slug: 'ok', content: 'x', extra: true }, 'ORCH_REPORT_INPUT_INVALID'],
    [{ slug: 'content-check', content: '' }, 'ORCH_REPORT_EMPTY'], [{ slug: 'content-check', content: ' \n\t ' }, 'ORCH_REPORT_EMPTY'],
    [{ slug: 'content-check', content: 'a\0b' }, 'ORCH_REPORT_CONTENT_INVALID'], [{ slug: 'content-check', content: 123 }, 'ORCH_REPORT_CONTENT_INVALID'], [{ slug: 'content-check', content: null }, 'ORCH_REPORT_CONTENT_INVALID'],
    [{ slug: 'too-big', content: 'a'.repeat(LIMIT + 1) }, 'ORCH_REPORT_TOO_LARGE'], [{ slug: 'too-big-utf8', content: '你'.repeat(Math.floor(LIMIT / 3) + 1) }, 'ORCH_REPORT_TOO_LARGE'],
  ]
  for (const [index, [args, code]] of invalid.entries()) {
    await assert.rejects(callTool(tool, 'orch-explorer', root, args), error => expectCode(error, code), `invalid[${index}]`)
    assert.equal(existsSync(join(root, '.dsh-orch')), false, `invalid[${index}] 不得建目录`)
  }
  const exact = 'a'.repeat(LIMIT)
  const result = JSON.parse(await callTool(tool, 'orch-explorer', root, { slug: 'exact-limit', content: exact })) as { bytes: number; path: string }
  assert.deepEqual([result.bytes, readFileSync(join(root, result.path), 'utf8')], [LIMIT, exact])
})
test('独占创建：同名已存在拒绝并保持原内容，不覆盖、不改名，失败后不留临时文件', async t => {
  const root = makeRoot(t); const tool = createReportWriterTool(asContext({}))
  assert.equal(JSON.parse(await callTool(tool, 'orch-verifier', root, { slug: 'same-name', content: '第一版' })).path, '.dsh-orch/reports/verifier-same-name.md')
  await assert.rejects(callTool(tool, 'orch-verifier', root, { slug: 'same-name', content: '第二版覆盖' }), error => expectCode(error, 'ORCH_REPORT_EXISTS'))
  assert.equal(readFileSync(join(root, '.dsh-orch', 'reports', 'verifier-same-name.md'), 'utf8'), '第一版')
  const otherRole = JSON.parse(await callTool(tool, 'orch-explorer', root, { slug: 'same-name', content: '另一角色' })) as { path: string }
  assert.equal(otherRole.path, '.dsh-orch/reports/explorer-same-name.md')
  assert.equal(readFileSync(join(root, otherRole.path), 'utf8'), '另一角色')
  assert.deepEqual(readdirSync(join(root, '.dsh-orch', 'reports')).sort(), ['explorer-same-name.md', 'verifier-same-name.md'], '成功与 EEXIST 失败后都不留临时文件')
})
test('路径安全：.dsh-orch 或 reports 为 symlink/junction/文件时拒绝且不写外部或根内', async t => {
  for (const stage of ['infra-link', 'reports-link', 'reports-file'] as const) {
    const parent = tempDir('orch-report-link-'); t.after(() => rmSync(parent, { recursive: true, force: true }))
    const root = join(parent, 'repo'); const outside = join(parent, 'outside'); const infra = join(root, '.dsh-orch'); const reports = join(infra, 'reports')
    mkdirSync(join(root, '.git'), { recursive: true }); mkdirSync(outside, { recursive: true })
    if (stage !== 'infra-link') mkdirSync(infra, { recursive: true })
    if (stage === 'reports-file') writeFileSync(reports, 'not a directory')
    else symlinkSync(outside, stage === 'infra-link' ? infra : reports, process.platform === 'win32' ? 'junction' : 'dir')
    const tool = createReportWriterTool(asContext({}))
    await assert.rejects(callTool(tool, 'orch-explorer', root, { slug: 'escape', content: '不能写出' }), error => expectCode(error, 'ORCH_REPORT_PATH_DENIED'))
    assert.deepEqual([existsSync(join(outside, 'explorer-escape.md')), existsSync(join(outside, 'reports', 'explorer-escape.md')), stage === 'infra-link' && existsSync(reports)], [false, false, false], `${stage} 不得写外部或建目录`)
  }
})
test('只写报告：不触碰源码/配置/state/evidence，经真实 write-guard 后证据与 lastWriteAt/violations 不变', async t => {
  const root = makeRoot(t); execFileSync('git', ['init', '-q', '-b', 'main', root], { stdio: 'ignore' })
  mkdirSync(join(root, 'src'), { recursive: true }); writeFileSync(join(root, 'src', 'safe.ts'), 'export const safe = 1\n'); writeFileSync(join(root, 'package.json'), '{"name":"fixture"}\n'); mkdirSync(join(root, '.dsh-orch'), { recursive: true })
  const statePath = stateFileForRoot(root)
  const beforeState = { ...defaultState(100), active: true, evidence: [{ command: 'pnpm test', at: 100, exitCode: 0, stale: false }], lastWriteAt: 100, violations: [], updatedAt: 100 }
  writeStateAt(statePath, beforeState); const beforeRaw = readFileSync(statePath, 'utf8')
  const handlers = new Map<string, (...args: never[]) => Promise<unknown>>()
  createWriteGuard(asContext({ logger: { warn: () => {} }, get: () => undefined, on: (event: string, handler: (...args: never[]) => Promise<unknown>) => { handlers.set(event, handler); return () => {} } }))
  const execute = handlers.get('tools/execute'); assert.ok(execute !== undefined)
  const tool = createReportWriterTool(asContext({})); const exec = execFor('orch-verifier', root)
  const next = async (): Promise<ToolExecutionResult> => { const text = String(await tool.execute({ slug: 'guard-evidence', content: '# 验收报告\n证据不变' }, exec)); return { isError: false, value: text, content: [{ type: 'text', text }] } }
  const result = await (execute as unknown as (exec: ToolRunContext, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>)(exec, next)
  assert.equal(result.isError, false)
  assert.equal(existsSync(join(root, '.dsh-orch', 'reports', 'verifier-guard-evidence.md')), true)
  assert.deepEqual([readFileSync(statePath, 'utf8'), readStateAt(statePath), readFileSync(join(root, 'src', 'safe.ts'), 'utf8'), readFileSync(join(root, 'package.json'), 'utf8')], [beforeRaw, beforeState, 'export const safe = 1\n', '{"name":"fixture"}\n'])
  assert.deepEqual([existsSync(join(root, '.dsh-orch', 'evidence.jsonl')), existsSync(join(root, '.dsh-orch', 'violations.jsonl')), lstatSync(join(root, '.dsh-orch', 'reports', 'verifier-guard-evidence.md')).isFile()], [false, false, true])
  assert.deepEqual(readdirSync(join(root, '.dsh-orch', 'reports')), ['verifier-guard-evidence.md'], '原子发布后仅保留最终报告名')
})
