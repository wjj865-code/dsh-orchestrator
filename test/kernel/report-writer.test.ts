import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ToolRunContext, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { HostTool } from '../../src/host/context.ts'
import { apply as applyReportWrite, inject as reportWriteInject, name as reportWriteName } from '../../src/roles/report-write.ts'
import { MAX_REPORT_BYTES, REPORT_WRITER_TOOL, ReportWriterError, createReportWriterTool, type ReportWriterErrorCode } from '../../src/roles/report-writer.ts'
import { createWriteGuard } from '../../src/guard/guards.ts'
import { defaultState, readStateAt, stateFileForRoot, writeStateAt } from '../../src/guard/state.ts'
import { asContext, tempDir } from '../helpers.ts'

const ROLE_PRESETS = [
  ['orch-explorer', 'explorer'],
  ['orch-planner', 'planner'],
  ['orch-verifier', 'verifier'],
] as const

function makeRoot(t: test.TestContext): string {
  const root = join(tempDir('orch-report-writer-'), 'repo')
  mkdirSync(join(root, '.git'), { recursive: true })
  t.after(() => rmSync(join(root, '..'), { recursive: true, force: true }))
  return root
}

function execFor(preset: string | undefined, cwd: string): ToolRunContext {
  return { agent: { id: 'agent-1', session: { header: { ...(preset === undefined ? {} : { agentPreset: preset }), cwd } } } } as unknown as ToolRunContext
}

async function callTool(tool: HostTool, preset: string | undefined, cwd: string, args: unknown): Promise<string> {
  return String(await tool.execute(args, execFor(preset, cwd)))
}

function expectCode(error: unknown, code: ReportWriterErrorCode): true {
  assert.ok(error instanceof ReportWriterError, `应抛 ReportWriterError，实际：${String(error)}`)
  assert.equal(error.code, code)
  assert.ok(error.message.includes(code))
  assert.equal(error.message.includes('\n'), false, '错误文案不得包含堆栈/多行堆栈')
  return true
}

test('插件 report-write：name/inject 正确，仅向当前 preset scope 注册一个 orch_write_report', () => {
  const registered: HostTool[] = []
  let disposed = false
  let effectDisposer: (() => void) | undefined
  applyReportWrite(asContext({
    tools: { register(tool: HostTool) { registered.push(tool); return () => { disposed = true } } },
    effect(callback: () => () => void) { effectDisposer = callback(); return () => { effectDisposer?.() } },
  }))
  assert.equal(reportWriteName, 'dsh-orchestrator-report-write')
  assert.deepEqual(reportWriteInject, ['tools'])
  assert.equal(registered.length, 1)
  assert.equal(registered[0]?.name, 'orch_write_report')
  assert.equal(REPORT_WRITER_TOOL, 'orch_write_report')
  const schema = registered[0]?.parameters as { required?: string[]; additionalProperties?: boolean; properties?: Record<string, unknown> }
  assert.deepEqual(schema.required, ['slug', 'content'])
  assert.equal(schema.additionalProperties, false)
  assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), ['content', 'slug'])
  assert.equal(typeof effectDisposer, 'function')
  effectDisposer?.()
  assert.equal(disposed, true, '卸载时必须调用 tools.register 返回的幂等 disposer')
})

test('三合法角色：自动写 <role>-<slug>.md，UTF-8 原文/bytes/sha256/相对 POSIX path 准确', async t => {
  const root = makeRoot(t)
  const tool = createReportWriterTool(asContext({}))
  const cases = [
    ['orch-explorer', 'explorer', '# 探索\n\n发现 😀'],
    ['orch-planner', 'planner', '计划正文\n'],
    ['orch-verifier', 'verifier', 'VERDICT: PASS\n证据 no trailing newline'],
  ] as const
  for (const [preset, role, content] of cases) {
    const text = await callTool(tool, preset, root, { slug: 'deep-check-2', content })
    const result = JSON.parse(text) as { path: string; bytes: number; sha256: string; role: string }
    const expectedPath = `.dsh-orch/reports/${role}-deep-check-2.md`
    const buffer = Buffer.from(content, 'utf8')
    assert.equal(result.path, expectedPath)
    assert.equal(result.role, role)
    assert.equal(result.bytes, buffer.length)
    assert.equal(result.sha256, createHash('sha256').update(buffer).digest('hex'))
    assert.equal(result.path.includes('\\'), false)
    assert.equal(readFileSync(join(root, expectedPath), 'utf8'), content)
    assert.equal(JSON.stringify(result).includes(root), false, '返回值不得泄露绝对路径')
  }
  assert.deepEqual(existsSync(join(root, '.dsh-orch', 'reports', 'explorer-deep-check-2.md')), true)
})

test('W 根隔离：从 W 子目录调用仍写当前 worktree 根的 .dsh-orch/reports，不在子目录另建', async t => {
  const root = makeRoot(t)
  const nested = join(root, 'src', 'nested')
  mkdirSync(nested, { recursive: true })
  const workingDirCtx = asContext({ get: (name: string) => name === 'workingDirectory' ? { get: () => nested } : undefined })
  const tool = createReportWriterTool(workingDirCtx)
  const text = await callTool(tool, 'orch-verifier', root, { slug: 'nested-run', content: '从子目录写根报告' })
  assert.equal(JSON.parse(text).path, '.dsh-orch/reports/verifier-nested-run.md')
  assert.equal(readFileSync(join(root, '.dsh-orch', 'reports', 'verifier-nested-run.md'), 'utf8'), '从子目录写根报告')
  assert.equal(existsSync(join(nested, '.dsh-orch')), false)
})

test('只读边界：非 explorer/planner/verifier 或无真实角色拒绝且不创建任何报告/目录', async t => {
  for (const preset of ['orch-assistant', 'orch-coordinator', 'orch-executor', 'orch-sentinel', 'standard', 'unknown', undefined]) {
    const root = makeRoot(t)
    const tool = createReportWriterTool(asContext({}))
    await assert.rejects(callTool(tool, preset, root, { slug: 'denied', content: '不应写入' }), error => expectCode(error, 'ORCH_REPORT_ROLE_DENIED'))
    assert.equal(existsSync(join(root, '.dsh-orch')), false)
  }
})

test('报告通道按当前有效 preset：旧 standard 头切到 verifier 后按有效角色写报告', async t => {
  const root = makeRoot(t)
  const session = { id: 'switch-verifier', header: { agentPreset: 'standard', cwd: root } }
  const projection = new Map<object, unknown>([[session, 'orch-verifier']])
  const tool = createReportWriterTool(asContext({ get: (name: string) => name === 'agentPresets' ? { presetForSession: (value: object) => projection.get(value) } : undefined }))
  const content = '# verifier 报告\n正文'
  const text = String(await tool.execute({ slug: 'switch-verifier', content }, { agent: { id: 'agent-1', session } } as unknown as ToolRunContext))
  const result = JSON.parse(text) as { path: string; role: string }
  assert.equal(result.role, 'verifier')
  assert.equal(result.path, '.dsh-orch/reports/verifier-switch-verifier.md')
  assert.equal(readFileSync(join(root, '.dsh-orch/reports/verifier-switch-verifier.md'), 'utf8'), content)
})

test('报告通道按当前有效 preset：旧 explorer 头切到 coordinator 后拒绝且不建目录留文件', async t => {
  const root = makeRoot(t)
  const session = { id: 'old-explorer', header: { agentPreset: 'orch-explorer', cwd: root } }
  const projection = new Map<object, unknown>([[session, 'orch-coordinator']])
  const tool = createReportWriterTool(asContext({ get: (name: string) => name === 'agentPresets' ? { presetForSession: (value: object) => projection.get(value) } : undefined }))
  await assert.rejects(
    tool.execute({ slug: 'must-deny', content: '不应写入' }, { agent: { id: 'agent-1', session } } as unknown as ToolRunContext),
    error => expectCode(error, 'ORCH_REPORT_ROLE_DENIED'),
  )
  assert.equal(existsSync(join(root, '.dsh-orch')), false, '拒绝时零写入')
})

test('slug 严格校验：路径穿越/绝对盘符/扩展名/大写/超长/保留前缀全部拒绝且零写入', async t => {
  const root = makeRoot(t)
  const tool = createReportWriterTool(asContext({}))
  const invalid = [
    '', 'Bad', 'bad slug', 'bad_slug', '../escape', 'a/b', 'a\\b', '/etc/passwd', 'C:\\temp\\x', 'C:/temp/x',
    '\\\\server\\share\\x', '.', '..', '.hidden', 'bad.md', 'bad.MD', 'a'.repeat(65), 'a--b', '-a', 'a-',
    'explorer-x', 'planner-x', 'verifier-x', 'sentinel-x', 'heartbeat-x', 'con', 'prn', 'aux', 'nul', 'com1', 'lpt9',
  ]
  for (const slug of invalid) {
    await assert.rejects(callTool(tool, 'orch-explorer', root, { slug, content: '正文' }), error => expectCode(error, 'ORCH_REPORT_SLUG_INVALID'))
    assert.equal(existsSync(join(root, '.dsh-orch')), false, `非法 slug ${JSON.stringify(slug)} 不得建目录`)
  }
  for (const args of [{ slug: 123, content: 'x' }, { content: 'x' }]) {
    await assert.rejects(callTool(tool, 'orch-explorer', root, args), error => expectCode(error, 'ORCH_REPORT_SLUG_INVALID'))
  }
  await assert.rejects(callTool(tool, 'orch-explorer', root, { slug: 'ok', content: 'x', extra: true }), error => expectCode(error, 'ORCH_REPORT_INPUT_INVALID'))
})

test('content 校验：空/空白/NUL/非字符串/超限拒绝，恰 256KiB 边界接受且原字节一致', async t => {
  const root = makeRoot(t)
  const tool = createReportWriterTool(asContext({}))
  for (const content of ['', ' \n\t ']) {
    await assert.rejects(callTool(tool, 'orch-explorer', root, { slug: 'content-check', content }), error => expectCode(error, 'ORCH_REPORT_EMPTY'))
    assert.equal(existsSync(join(root, '.dsh-orch')), false)
  }
  await assert.rejects(callTool(tool, 'orch-explorer', root, { slug: 'content-check', content: 'a\0b' }), error => expectCode(error, 'ORCH_REPORT_CONTENT_INVALID'))
  assert.equal(existsSync(join(root, '.dsh-orch')), false)
  for (const content of [123, null]) {
    await assert.rejects(callTool(tool, 'orch-explorer', root, { slug: 'content-check', content }), error => expectCode(error, 'ORCH_REPORT_CONTENT_INVALID'))
  }
  await assert.rejects(callTool(tool, 'orch-planner', root, { slug: 'too-big', content: 'a'.repeat(MAX_REPORT_BYTES + 1) }), error => expectCode(error, 'ORCH_REPORT_TOO_LARGE'))
  await assert.rejects(callTool(tool, 'orch-verifier', root, { slug: 'too-big-utf8', content: '你'.repeat(Math.floor(MAX_REPORT_BYTES / 3) + 1) }), error => expectCode(error, 'ORCH_REPORT_TOO_LARGE'))
  assert.equal(existsSync(join(root, '.dsh-orch')), false)
  const exact = 'a'.repeat(MAX_REPORT_BYTES)
  const result = JSON.parse(await callTool(tool, 'orch-explorer', root, { slug: 'exact-limit', content: exact })) as { bytes: number; path: string }
  assert.equal(result.bytes, MAX_REPORT_BYTES)
  assert.equal(readFileSync(join(root, result.path), 'utf8'), exact)
})

test('独占创建：同名已存在拒绝并保持原内容，不覆盖、不改名', async t => {
  const root = makeRoot(t)
  const tool = createReportWriterTool(asContext({}))
  const first = await callTool(tool, 'orch-verifier', root, { slug: 'same-name', content: '第一版' })
  assert.equal(JSON.parse(first).path, '.dsh-orch/reports/verifier-same-name.md')
  await assert.rejects(callTool(tool, 'orch-verifier', root, { slug: 'same-name', content: '第二版覆盖' }), error => expectCode(error, 'ORCH_REPORT_EXISTS'))
  assert.equal(readFileSync(join(root, '.dsh-orch', 'reports', 'verifier-same-name.md'), 'utf8'), '第一版')
  // 不同角色自动前缀不同，不互相覆盖。
  const otherRole = JSON.parse(await callTool(tool, 'orch-explorer', root, { slug: 'same-name', content: '另一角色' })) as { path: string }
  assert.equal(otherRole.path, '.dsh-orch/reports/explorer-same-name.md')
  assert.equal(readFileSync(join(root, otherRole.path), 'utf8'), '另一角色')
  const reportsDir = join(root, '.dsh-orch', 'reports')
  assert.deepEqual(readdirSync(reportsDir).sort(), ['explorer-same-name.md', 'verifier-same-name.md'], '成功与 EEXIST 失败后都不留临时文件')
})

test('路径安全：.dsh-orch 或 reports 为 symlink/junction/文件时拒绝且不写外部或根内', async t => {
  for (const stage of ['infra-link', 'reports-link', 'reports-file'] as const) {
    const parent = tempDir('orch-report-link-')
    t.after(() => rmSync(parent, { recursive: true, force: true }))
    const root = join(parent, 'repo')
    const outside = join(parent, 'outside')
    mkdirSync(join(root, '.git'), { recursive: true })
    mkdirSync(outside, { recursive: true })
    if (stage === 'infra-link') {
      if (process.platform === 'win32') symlinkSync(outside, join(root, '.dsh-orch'), 'junction')
      else symlinkSync(outside, join(root, '.dsh-orch'), 'dir')
    } else {
      mkdirSync(join(root, '.dsh-orch'), { recursive: true })
      if (stage === 'reports-link') {
        if (process.platform === 'win32') symlinkSync(outside, join(root, '.dsh-orch', 'reports'), 'junction')
        else symlinkSync(outside, join(root, '.dsh-orch', 'reports'), 'dir')
      } else {
        writeFileSync(join(root, '.dsh-orch', 'reports'), 'not a directory')
      }
    }
    const tool = createReportWriterTool(asContext({}))
    await assert.rejects(callTool(tool, 'orch-explorer', root, { slug: 'escape', content: '不能写出' }), error => expectCode(error, 'ORCH_REPORT_PATH_DENIED'))
    assert.equal(existsSync(join(outside, 'explorer-escape.md')), false, `${stage} 不得写外部`)
    assert.equal(existsSync(join(outside, 'reports', 'explorer-escape.md')), false, `${stage} 不得跟随建 reports`)
    if (stage === 'infra-link') assert.equal(existsSync(join(root, '.dsh-orch', 'reports')), false, '不得跟随 junction 建目录')
  }
})

test('只写报告：不触碰源码/配置/state/evidence，经真实 write-guard 后证据与 lastWriteAt/violations 不变', async t => {
  const root = makeRoot(t)
  execFileSync('git', ['init', '-q', '-b', 'main', root], { stdio: 'ignore' })
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src', 'safe.ts'), 'export const safe = 1\n')
  writeFileSync(join(root, 'package.json'), '{"name":"fixture"}\n')
  const infra = join(root, '.dsh-orch')
  mkdirSync(infra, { recursive: true })
  const statePath = stateFileForRoot(root)
  const beforeState = {
    ...defaultState(100),
    active: true,
    evidence: [{ command: 'pnpm test', at: 100, exitCode: 0, stale: false }],
    lastWriteAt: 100,
    violations: [],
    updatedAt: 100,
  }
  writeStateAt(statePath, beforeState)
  const beforeRaw = readFileSync(statePath, 'utf8')
  const handlers = new Map<string, (...args: never[]) => Promise<unknown>>()
  const ctx = asContext({
    logger: { warn: () => {} },
    get: () => undefined,
    on: (event: string, handler: (...args: never[]) => Promise<unknown>) => { handlers.set(event, handler); return () => {} },
  })
  createWriteGuard(ctx)
  const execute = handlers.get('tools/execute')
  assert.ok(execute !== undefined)
  const tool = createReportWriterTool(asContext({}))
  const exec = execFor('orch-verifier', root)
  const next = async (): Promise<ToolExecutionResult> => {
    const text = String(await tool.execute({ slug: 'guard-evidence', content: '# 验收报告\n证据不变' }, exec))
    return { isError: false, value: text, content: [{ type: 'text', text }] }
  }
  const result = await (execute as unknown as (exec: ToolRunContext, next: () => Promise<ToolExecutionResult>) => Promise<ToolExecutionResult>)(exec, next)
  assert.equal(result.isError, false)
  assert.equal(existsSync(join(root, '.dsh-orch', 'reports', 'verifier-guard-evidence.md')), true)
  assert.equal(readFileSync(statePath, 'utf8'), beforeRaw, 'state.json 原字节不变')
  assert.deepEqual(readStateAt(statePath), beforeState)
  assert.equal(readFileSync(join(root, 'src', 'safe.ts'), 'utf8'), 'export const safe = 1\n')
  assert.equal(readFileSync(join(root, 'package.json'), 'utf8'), '{"name":"fixture"}\n')
  assert.equal(existsSync(join(root, '.dsh-orch', 'evidence.jsonl')), false)
  assert.equal(existsSync(join(root, '.dsh-orch', 'violations.jsonl')), false)
  assert.equal(lstatSync(join(root, '.dsh-orch', 'reports', 'verifier-guard-evidence.md')).isFile(), true)
  assert.deepEqual(readdirSync(join(root, '.dsh-orch', 'reports')), ['verifier-guard-evidence.md'], '原子发布后仅保留最终报告名')
})
