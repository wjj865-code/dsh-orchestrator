// 只读子代理的受限报告写盘通道：仅允许 explorer/planner/verifier 写当前 W 的 .dsh-orch/reports/<role>-<slug>.md。
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, linkSync, lstatSync, mkdirSync, openSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context, HostTool, HostToolOutput } from '../host/context.ts'
import { workingDirectoryOf } from '../host/context.ts'
import { cwdOf, presetOf } from '../guard/guards.ts'
import { findRepoRoot } from '../guard/state.ts'

export const REPORT_WRITER_TOOL = 'orch_write_report'
export const MAX_REPORT_BYTES = 256 * 1024

export type ReportWriterErrorCode =
  | 'ORCH_REPORT_ROLE_DENIED'
  | 'ORCH_REPORT_INPUT_INVALID'
  | 'ORCH_REPORT_SLUG_INVALID'
  | 'ORCH_REPORT_CONTENT_INVALID'
  | 'ORCH_REPORT_EMPTY'
  | 'ORCH_REPORT_TOO_LARGE'
  | 'ORCH_REPORT_PATH_DENIED'
  | 'ORCH_REPORT_EXISTS'
  | 'ORCH_REPORT_IO_ERROR'

export class ReportWriterError extends Error {
  readonly code: ReportWriterErrorCode
  constructor(code: ReportWriterErrorCode, message: string) {
    super(`[${code}] ${message}`)
    this.name = 'ReportWriterError'
    this.code = code
  }
}

type ReportRole = 'explorer' | 'planner' | 'verifier'

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SLUG_MAX_LENGTH = 64
const RESERVED_SLUG_PATTERN = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/
const RESERVED_PREFIX_PATTERN = /^(?:explorer|planner|verifier|sentinel|heartbeat)-/
const REPORTS_REL = '.dsh-orch/reports'

const argsSchema = z.strictObject({
  slug: z.string(),
  content: z.string(),
})

const parameters: Record<string, unknown> = {
  type: 'object',
  properties: {
    slug: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$', minLength: 1, maxLength: SLUG_MAX_LENGTH, description: '小写 ASCII kebab 报告主题（1–64 位，不含角色/保留前缀与 .md），最终生成 <role>-<slug>.md' },
    content: { type: 'string', minLength: 1, description: '完整 Markdown UTF-8 正文（trim 非空、不含 NUL、UTF-8 字节数 ≤256KiB，原样写入）' },
  },
  required: ['slug', 'content'],
  additionalProperties: false,
}

const output: HostToolOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value === undefined ? '' : String(value) }],
}

const errorCodeOf = (error: unknown): string | undefined =>
  typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string' ? error.code : undefined

const roleOf = (preset: string | undefined): ReportRole | undefined =>
  preset === 'orch-explorer' ? 'explorer'
    : preset === 'orch-planner' ? 'planner'
      : preset === 'orch-verifier' ? 'verifier'
        : undefined

const normalizeReal = (path: string): string => {
  const unified = realpathSync.native(path).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? unified.toLowerCase() : unified
}

/** 已存在路径逐级检查：只接受真实目录，不跟随 symlink/junction；ENOENT 返回 false。 */
const existingRealDirectory = (path: string, label: string): boolean => {
  let info
  try {
    info = lstatSync(path)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code === 'ENOENT') return false
    throw new ReportWriterError('ORCH_REPORT_IO_ERROR', `${label} 无法访问：${code ?? '未知错误'}`)
  }
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new ReportWriterError('ORCH_REPORT_PATH_DENIED', `${label} 必须是真实目录，不得为符号链接、junction 或文件`)
  }
  return true
}

const createRealDirectory = (path: string, label: string): void => {
  try {
    mkdirSync(path)
  } catch (error) {
    const code = errorCodeOf(error)
    if (code !== 'EEXIST') throw new ReportWriterError('ORCH_REPORT_IO_ERROR', `${label} 创建失败：${code ?? '未知错误'}`)
  }
  if (!existingRealDirectory(path, label)) throw new ReportWriterError('ORCH_REPORT_IO_ERROR', `${label} 创建后仍不可用`)
}

const parseReportArgs = (preset: string | undefined, rawArgs: unknown): { role: ReportRole; slug: string; content: string } => {
  const role = roleOf(preset)
  if (role === undefined) {
    throw new ReportWriterError('ORCH_REPORT_ROLE_DENIED', '仅 orch-explorer、orch-planner、orch-verifier 可使用 orch_write_report')
  }
  const parsed = argsSchema.safeParse(rawArgs)
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0]
    const code: ReportWriterErrorCode = field === 'slug' ? 'ORCH_REPORT_SLUG_INVALID' : field === 'content' ? 'ORCH_REPORT_CONTENT_INVALID' : 'ORCH_REPORT_INPUT_INVALID'
    throw new ReportWriterError(code, 'orch_write_report 仅接受字符串 slug 与 content，且不得有其他字段')
  }
  const { slug, content } = parsed.data
  if (slug.length < 1 || slug.length > SLUG_MAX_LENGTH || !SLUG_PATTERN.test(slug) || RESERVED_SLUG_PATTERN.test(slug) || RESERVED_PREFIX_PATTERN.test(slug)) {
    throw new ReportWriterError('ORCH_REPORT_SLUG_INVALID', 'slug 必须是 1–64 位小写 ASCII kebab（不含角色/保留前缀、Windows 设备名、.md、路径分隔符或点段）')
  }
  if (content.includes('\0')) throw new ReportWriterError('ORCH_REPORT_CONTENT_INVALID', 'content 不得包含 NUL 字符')
  if (content.trim() === '') throw new ReportWriterError('ORCH_REPORT_EMPTY', 'content 必须包含非空 Markdown 正文')
  if (Buffer.byteLength(content, 'utf8') > MAX_REPORT_BYTES) {
    throw new ReportWriterError('ORCH_REPORT_TOO_LARGE', 'content 的 UTF-8 字节数不得超过 262144（256KiB）')
  }
  return { role, slug, content }
}

const writeReport = (ctx: Context, agent: Agent | undefined, rawArgs: unknown): { path: string; bytes: number; sha256: string; role: ReportRole } => {
  // 全部入参/角色/根/路径校验先于任何 mkdir 或 write。
  const { role, slug, content } = parseReportArgs(presetOf(ctx, agent), rawArgs)
  const cwd = workingDirectoryOf(ctx, agent) ?? cwdOf(agent)
  let root: string
  let rootReal: string
  try {
    root = findRepoRoot(cwd)
    if (!statSync(root).isDirectory()) throw new Error('not directory')
    rootReal = realpathSync.native(root)
  } catch {
    throw new ReportWriterError('ORCH_REPORT_PATH_DENIED', '无法确认当前 worktree 根目录，拒绝写报告')
  }
  const infraDir = join(rootReal, '.dsh-orch')
  const reportsDir = join(infraDir, 'reports')
  const filename = `${role}-${slug}.md`
  const target = join(reportsDir, filename)
  const rel = relative(reportsDir, resolve(target))
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel) || rel.includes('/') || rel.includes('\\') || dirname(target) !== reportsDir) {
    throw new ReportWriterError('ORCH_REPORT_PATH_DENIED', '报告目标路径不在当前 worktree 报告目录内，拒绝写报告')
  }
  const infraExists = existingRealDirectory(infraDir, '.dsh-orch')
  let reportsExists = false
  if (infraExists) {
    reportsExists = existingRealDirectory(reportsDir, '.dsh-orch/reports')
    if (reportsExists && normalizeReal(reportsDir) !== normalizeReal(join(rootReal, '.dsh-orch', 'reports'))) {
      throw new ReportWriterError('ORCH_REPORT_PATH_DENIED', '报告目录真实路径偏离当前 worktree 的 .dsh-orch/reports，拒绝写报告')
    }
  }
  if (!infraExists) createRealDirectory(infraDir, '.dsh-orch')
  if (!reportsExists) createRealDirectory(reportsDir, '.dsh-orch/reports')
  let reportsReal: string
  try {
    reportsReal = realpathSync.native(reportsDir)
  } catch {
    throw new ReportWriterError('ORCH_REPORT_PATH_DENIED', '无法解析报告目录真实路径，拒绝写报告')
  }
  if (normalizeReal(reportsReal) !== normalizeReal(join(rootReal, '.dsh-orch', 'reports'))) {
    throw new ReportWriterError('ORCH_REPORT_PATH_DENIED', '报告目录真实路径偏离当前 worktree 的 .dsh-orch/reports，拒绝写报告')
  }
  const finalTarget = join(reportsReal, filename)
  const finalRel = relative(reportsReal, resolve(finalTarget))
  if (finalRel === '' || finalRel.startsWith('..') || isAbsolute(finalRel) || finalRel.includes('/') || finalRel.includes('\\') || dirname(finalTarget) !== reportsReal) {
    throw new ReportWriterError('ORCH_REPORT_PATH_DENIED', '报告最终路径不在当前 worktree 报告目录内，拒绝写报告')
  }
  const buffer = Buffer.from(content, 'utf8')
  const tempPath = join(reportsReal, `.report-${randomBytes(8).toString('hex')}.tmp`)
  let fd: number
  try {
    fd = openSync(tempPath, 'wx')
  } catch (error) {
    throw new ReportWriterError('ORCH_REPORT_IO_ERROR', `创建报告临时文件失败：${errorCodeOf(error) ?? '未知错误'}`)
  }
  try {
    writeFileSync(fd, buffer)
    closeSync(fd)
  } catch (error) {
    try { closeSync(fd) } catch { /* 已关闭或从未打开 */ }
    try { unlinkSync(tempPath) } catch { /* 仅清理本轮新建临时文件 */ }
    throw new ReportWriterError('ORCH_REPORT_IO_ERROR', `写入报告失败：${errorCodeOf(error) ?? '未知错误'}`)
  }
  try {
    // 同目录临时文件先完整写入关闭，再用硬链接独占发布最终名：绝不让最终名出现半成品，也不覆盖已有文件/链接。
    linkSync(tempPath, finalTarget)
  } catch (error) {
    const code = errorCodeOf(error)
    try { unlinkSync(tempPath) } catch { /* 清理临时文件失败不改变最终错误 */ }
    if (code === 'EEXIST') throw new ReportWriterError('ORCH_REPORT_EXISTS', `报告已存在，不覆盖：${REPORTS_REL}/${filename}；请换唯一 slug`)
    throw new ReportWriterError('ORCH_REPORT_IO_ERROR', `发布报告失败：${code ?? '未知错误'}`)
  }
  try { unlinkSync(tempPath) } catch { /* 最终报告已原子发布，临时名清理尽力而为 */ }
  const sha256 = createHash('sha256').update(buffer).digest('hex')
  return { path: `${REPORTS_REL}/${filename}`, bytes: buffer.length, sha256, role }
}

export function createReportWriterTool(ctx: Context): HostTool {
  return {
    name: REPORT_WRITER_TOOL,
    description: '只读子代理专用报告写盘：仅 orch-explorer / orch-planner / orch-verifier 可调用。传入小写 kebab slug 与完整 Markdown 正文，自动独占写入当前 worktree 的 .dsh-orch/reports/<role>-<slug>.md，不覆盖已有文件，不接受路径或角色参数，不能修改源码、配置或状态；成功返回相对 path、UTF-8 bytes、sha256 与 role。',
    parameters,
    output,
    async execute(rawArgs, exec): Promise<string> {
      return JSON.stringify(writeReport(ctx, exec?.agent, rawArgs))
    },
  }
}
