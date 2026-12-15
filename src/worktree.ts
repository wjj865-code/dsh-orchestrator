// 通用只读工具 workspace_active_branches：按工作区与时间窗口列出本地活跃分支及 linked worktree 检出位置。
import { execFile } from 'node:child_process'
import { existsSync, realpathSync, statSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { brandId, workingDirectoryOf, type Context, type HostTool, type HostToolOutput, type HostWorkspace } from './context.ts'
import { cwdOf } from './guards.ts'

const DAY_MS = 86_400_000
const GIT_TIMEOUT_MS = 5_000
const MAX_BRANCHES = 50

interface BranchRef {
  name: string
  lastCommitMs: number
  worktreePath: string | undefined
}

export interface GitRunner {
  (repo: string, args: readonly string[]): Promise<string>
}

export interface ActiveBranchesOptions {
  now?: () => number
  runGit?: GitRunner
}

type Resolved = { kind: 'ok'; path: string } | { kind: 'error'; message: string }

const normalize = (path: string): string => {
  const target = (existsSync(path) && realpathSync.native(path)) || path
  const unified = process.platform === 'win32' ? target.replace(/\\/g, '/') : target
  return ((process.platform === 'win32' || process.platform === 'darwin') ? unified.toLowerCase() : unified).replace(/[\\/]+$/, '')
}

const stringOf = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

const fieldOf = (value: unknown, key: string): unknown =>
  typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined

const registryOf = (ctx: Context): Context['workspaceRegistry'] | undefined => {
  try { return ctx.get?.('workspaceRegistry') } catch { return undefined }
}

const lookupWorkspace = (ctx: Context, workspaceId: string): Resolved => {
  const registry = registryOf(ctx)
  if (registry === undefined || registry === null) {
    return { kind: 'error', message: '宿主 workspaceRegistry 不可用，无法按 workspace_id 查找工作区；请改用 workspace_path 指定路径。' }
  }
  const list = Reflect.get(registry, 'list')
  const get = Reflect.get(registry, 'get')
  if (typeof list !== 'function' && typeof get !== 'function') {
    return { kind: 'error', message: '宿主 workspaceRegistry 不支持按 id 查询，无法解析 workspace_id；请改用 workspace_path 指定路径。' }
  }
  let row: unknown
  try {
    row = typeof list === 'function'
      ? list.call(registry).find((item: unknown) => fieldOf(item, 'id') === workspaceId)
      : get.call(registry, brandId<HostWorkspace['id']>(workspaceId))
  } catch (error) {
    return { kind: 'error', message: `读取工作区列表失败：${error instanceof Error ? error.message : String(error)}` }
  }
  if (row === undefined || row === null) {
    return { kind: 'error', message: `未知工作区 workspace_id "${workspaceId}"；请先用 assistant_list_workspaces 确认工作区 id，或改用 workspace_path。` }
  }
  const path = stringOf(fieldOf(row, 'path'))
  if (path === undefined) return { kind: 'error', message: `工作区 ${workspaceId} 缺少可用的路径。` }
  return { kind: 'ok', path }
}

const checkDirectory = (absolute: string): string | undefined => {
  let stats: ReturnType<typeof statSync>
  try {
    stats = statSync(absolute)
  } catch (error) {
    const code = fieldOf(error, 'code')
    if (code === 'ENOENT' || code === 'ENOTDIR') return `路径不存在：${absolute}`
    return `无法访问路径 ${absolute}：${error instanceof Error ? error.message : String(error)}`
  }
  return stats.isDirectory() ? undefined : `路径不是目录：${absolute}`
}

const gitStdout: GitRunner = (repo, args) => new Promise((done, fail) => {
  execFile('git', ['-C', repo, ...args], { timeout: GIT_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 },
    (error, stdout, stderr) => {
      if (error === null) { done(stdout); return }
      fail({ code: error.code, killed: error.killed, signal: error.signal, stderr, message: error.message })
    })
})

const describeGitFailure = (error: unknown, repo: string): string => {
  const code = fieldOf(error, 'code')
  const stderr = fieldOf(error, 'stderr')
  const killed = fieldOf(error, 'killed')
  const signal = fieldOf(error, 'signal')
  if (code === 'ENOENT') return '未找到 git 可执行文件，无法读取本地分支；请确认已安装 git 并在 PATH 中。'
  if (killed === true || code === 'ETIMEDOUT' || (signal !== undefined && signal !== null)) {
    return `读取 ${repo} 的本地分支超时（超过 ${GIT_TIMEOUT_MS / 1000} 秒），请稍后重试。`
  }
  const detail = (typeof stderr === 'string' ? stderr.trim().split(/\r?\n/)[0] : undefined)
    ?? (error instanceof Error ? error.message : String(error))
  if (/not a git repository/i.test(detail)) return `路径 ${repo} 不是 git 仓库（或不在 git 仓库内），无法读取本地分支。`
  return `读取 ${repo} 的本地分支失败：${detail}`
}

const parseBranchRows = (stdout: string): BranchRef[] =>
  stdout.split(/\r?\n/).flatMap(line => {
    const [name, seconds] = line.split('\t')
    const trimmedName = name?.trim() ?? ''
    const trimmedSeconds = seconds?.trim() ?? ''
    if (trimmedName === '' || trimmedSeconds === '' || !Number.isFinite(Number(trimmedSeconds))) return []
    return [{ name: trimmedName, lastCommitMs: Number(trimmedSeconds) * 1000, worktreePath: undefined }]
  })

/** worktree list --porcelain 第一块是全仓主检出；只把后续块里检出的分支标成 linked worktree。 */
const parseLinkedWorktrees = (stdout: string): Map<string, string> => {
  const linked = new Map<string, string>()
  stdout.split(/\r?\n\r?\n/).forEach((block, index) => {
    const path = /^worktree ([^\r\n]+)/m.exec(block)?.[1]
    const branch = /^branch refs\/heads\/([^\r\n]+)/m.exec(block)?.[1]
    if (index === 0 || path === undefined || branch === undefined) return
    linked.set(branch.trim(), normalize(path))
  })
  return linked
}

const discoverBranches = async (
  repo: string, days: number, nowMs: number, runGit: GitRunner,
): Promise<{ branches: BranchRef[]; truncated: boolean }> => {
  let refs: string
  let worktrees: string
  try {
    [refs, worktrees] = await Promise.all([
      runGit(repo, ['for-each-ref', '--sort=-committerdate', '--format=%(refname:lstrip=2)%09%(committerdate:unix)', 'refs/heads']),
      runGit(repo, ['worktree', 'list', '--porcelain']),
    ])
  } catch (error) {
    throw new Error(describeGitFailure(error, repo))
  }
  const linked = parseLinkedWorktrees(worktrees)
  const threshold = nowMs - days * DAY_MS
  const branches = parseBranchRows(refs)
    .filter(row => row.lastCommitMs >= threshold)
    .map(row => ({ ...row, worktreePath: linked.get(row.name) }))
    .sort((left, right) => right.lastCommitMs - left.lastCommitMs
      || (left.name < right.name ? -1 : left.name > right.name ? 1 : 0))
  return { branches: branches.slice(0, MAX_BRANCHES), truncated: branches.length > MAX_BRANCHES }
}

const argsSchema = z.strictObject({
  workspace_id: z.string().trim().min(1).optional(),
  workspace_path: z.string().trim().min(1).optional(),
  days: z.number().int().min(1).max(365).default(7),
})

const parameters: Record<string, unknown> = {
  type: 'object',
  properties: {
    workspace_id: { type: 'string', description: '宿主 workspaceRegistry 的工作区 id；不知道 id 时改用 workspace_path' },
    workspace_path: { type: 'string', description: '工作区路径：绝对路径，或相对当前会话有效 cwd；workspace_id 与 workspace_path 都不传时默认当前会话有效 cwd' },
    days: { type: 'integer', minimum: 1, maximum: 365, default: 7, description: '统计最近多少个自然日（按 24 小时窗口，含边界）；默认 7' },
  },
  additionalProperties: false,
}

const output: HostToolOutput = {
  schema: { type: 'string' },
  render: (_args, value) =>
    [{ type: 'text', text: value === undefined ? '' : String(value) }],
}

const activeBranches = async (
  ctx: Context, rawArgs: unknown, agent: Agent | undefined, options: ActiveBranchesOptions,
): Promise<string> => {
  const parsed = argsSchema.safeParse(rawArgs ?? {})
  if (!parsed.success) {
    return `workspace_active_branches 参数非法：${parsed.error.issues.map(issue => `${issue.path.join('.') || 'args'}: ${issue.message}`).join('；')}`
  }
  const args = parsed.data
  const base = workingDirectoryOf(ctx, agent) ?? cwdOf(agent)
  let fromId: string | undefined
  if (args.workspace_id !== undefined) {
    const found = lookupWorkspace(ctx, args.workspace_id)
    if (found.kind === 'error') return found.message
    fromId = resolve(found.path)
  }
  const fromPath = args.workspace_path === undefined
    ? undefined
    : (isAbsolute(args.workspace_path) ? resolve(args.workspace_path) : resolve(base, args.workspace_path))
  if (fromId !== undefined && fromPath !== undefined && normalize(fromId) !== normalize(fromPath)) {
    return `workspace_id "${args.workspace_id}" 对应路径 ${normalize(fromId)} 与 workspace_path 解析出的 ${normalize(fromPath)} 不一致；请只传其中一个，或传入同一工作区。`
  }
  const absolute = fromPath ?? fromId ?? resolve(base)
  const invalid = checkDirectory(absolute)
  if (invalid !== undefined) return invalid
  const nowMs = (options.now ?? Date.now)()
  const runGit = options.runGit ?? gitStdout
  const { branches, truncated } = await discoverBranches(absolute, args.days, nowMs, runGit)
  return JSON.stringify({
    workspace: normalize(absolute),
    branches: branches.map(branch => ({
      name: branch.name,
      lastCommitAt: new Date(branch.lastCommitMs).toISOString(),
      ...(branch.worktreePath === undefined ? {} : { worktreePath: branch.worktreePath }),
    })),
    ...(truncated ? { truncated: true } : {}),
  })
}

export const createActiveBranchesTool = (ctx: Context, options: ActiveBranchesOptions = {}): HostTool => ({
  name: 'workspace_active_branches',
  description: '只读列出某个工作区近 N 日（默认 7 日，1–365 天）有提交的本地分支，按最近提交时间降序（并列按分支名升序），标出已检出到 linked worktree 的路径（不排除）。用 workspace_id（宿主工作区 id）或 workspace_path（绝对路径，或相对当前会话有效 cwd；都不传用当前会话 cwd）指定工作区，两者都传须指向同一路径；days 为时间窗口。输出 JSON：workspace、branches（每项 name、lastCommitAt ISO8601 UTC、可选 worktreePath），超过 50 条时带 truncated: true。非 git、未知工作区、git 不可用等返回可读错误文本，不抛堆栈。写任务选 base 或只读任务确认分支时用。',
  parameters,
  output,
  async execute(rawArgs, exec): Promise<string> {
    try {
      return await activeBranches(ctx, rawArgs, exec?.agent, options)
    } catch (error) {
      return `workspace_active_branches 失败：${error instanceof Error ? error.message : String(error)}`
    }
  },
})
