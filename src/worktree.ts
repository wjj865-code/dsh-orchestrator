// 助理派发时的同工作区写冲突判定、worktree 基准分支筛选与官方 worktree 隔离。
// 规则：同仓根的顶层写会话自身或任一后代在跑即冲突；只读 preset 不触发；
// 基准分支取近 7 日有提交的本地分支（排除已检出到 linked worktree 的分支），按最新提交降序。
import { execFile } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { z } from 'zod'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CreatedWorktree, EnteredWorktree } from '@deepseek-ai/dsh-experimental-worktree'
import { agentsOf, worktreesOf, type Context, type SessionId } from './context.ts'
import { findRepoRoot } from './state.ts'

const READ_ONLY_PRESETS: ReadonlySet<string> = new Set(['orch-explorer', 'orch-planner', 'orch-verifier', 'orch-assistant'])
const BRANCH_WINDOW_DAYS = 7
const BRANCH_WINDOW_MS = BRANCH_WINDOW_DAYS * 86_400_000
const GIT_TIMEOUT_MS = 5_000

export const worktreeFields = {
  args: { worktree_branch: z.string().trim().min(1).optional(), base_branch: z.string().trim().min(1).optional() },
  properties: {
    worktree_branch: {
      type: 'string',
      description: '冲突时为隔离 worktree 指定的分支名，格式 <type>/<slug>：type 取 feat/fix/docs/refactor/chore/test/perf/build/ci/style/revert，slug 为小写 ASCII 连字符（如 fix/login-retry）；同名已有 worktree 直接复用。仅新建写会话且发生同工作区冲突时使用',
    },
    base_branch: {
      type: 'string',
      description: '冲突时 worktree 的基准本地分支（可选）：必须是工具返回的近 7 日候选之一；有多个候选时先问用户再传；省略时唯一候选自动采用，无候选从 HEAD 建',
    },
  },
}

export interface AgentHeaderLike {
  cwd?: string
  origin?: string
  parentSession?: string
  agentPreset?: string
}

export interface AgentLike {
  id?: string
  status?: string
  session?: { header?: AgentHeaderLike }
}

export interface ActiveWriteSession {
  id: string
  preset: string | undefined
}

interface BranchRef {
  name: string
  lastCommitMs: number
}

export const isWriteCapablePreset = (preset: string | undefined): boolean =>
  !READ_ONLY_PRESETS.has(preset ?? '')

const normalize = (path: string): string => {
  const target = (existsSync(path) && realpathSync.native(path)) || path
  const unified = process.platform === 'win32' ? target.replace(/\\/g, '/') : target
  return ((process.platform === 'win32' || process.platform === 'darwin') ? unified.toLowerCase() : unified).replace(/[\\/]+$/, '')
}

const samePath = (left: string, right: string): boolean => normalize(left) === normalize(right)

/** git 仓库根；不在仓库内（向上找不到 `.git`）时返回 undefined。 */
export const gitRootOf = (path: string): string | undefined => {
  try {
    const root = findRepoRoot(path)
    return existsSync(join(root, '.git')) ? root : undefined
  } catch {
    return undefined
  }
}

/** 同工作区：git 内按仓库根比较，非 git 按规范化路径。 */
const sameWorkspace = (left: string, right: string): boolean => {
  const [leftRoot, rightRoot] = [gitRootOf(left), gitRootOf(right)]
  return leftRoot !== undefined && rightRoot !== undefined ? samePath(leftRoot, rightRoot) : samePath(left, right)
}

const subtreeRunning = (
  id: string,
  agents: readonly AgentLike[],
  children: ReadonlyMap<string, readonly AgentLike[]>,
  seen: Set<string>,
): boolean => {
  if (seen.has(id)) return false
  seen.add(id)
  if (agents.find(agent => agent.id === id)?.status === 'running') return true
  return (children.get(id) ?? []).some(child =>
    child.id !== undefined && subtreeRunning(child.id, agents, children, seen))
}

/** 同工作区内的活跃写会话：顶层会话、写 preset，且自身或后代子 agent 在跑。 */
export function activeWriteSessionsIn(
  agents: readonly AgentLike[],
  workspace: string,
  exclude: readonly string[],
): ActiveWriteSession[] {
  const children = new Map<string, AgentLike[]>()
  for (const agent of agents) {
    const parent = agent.session?.header?.parentSession
    if (parent === undefined || parent === '') continue
    const list = children.get(parent) ?? []
    list.push(agent)
    children.set(parent, list)
  }
  const active: ActiveWriteSession[] = []
  for (const agent of agents) {
    const id = agent.id
    const header = agent.session?.header
    if (id === undefined || id === '' || header === undefined) continue
    if (exclude.includes(id) || header.origin === 'subagent') continue
    if (header.cwd === undefined || !sameWorkspace(header.cwd, workspace)) continue
    if (!isWriteCapablePreset(header.agentPreset)) continue
    if (subtreeRunning(id, agents, children, new Set())) active.push({ id, preset: header.agentPreset })
  }
  return active
}

const parseBranchRows = (stdout: string): BranchRef[] =>
  stdout.split(/\r?\n/).flatMap(line => {
    const [name, seconds] = line.split('\t')
    return name === undefined || name.trim() === '' || seconds === undefined || !Number.isFinite(Number(seconds))
      ? [] : [{ name: name.trim(), lastCommitMs: Number(seconds) * 1000 }]
  })

/** `git worktree list --porcelain` 中已检出到 linked worktree（路径不是主检出）的分支。 */
const parseWorktreeBranches = (stdout: string, repo: string): string[] =>
  stdout.split(/\r?\n\r?\n/).flatMap(block => {
    const path = /^worktree ([^\r\n]+)/m.exec(block)?.[1]
    const branch = /^branch refs\/heads\/([^\r\n]+)/m.exec(block)?.[1]
    if (path !== undefined && branch !== undefined && !samePath(path, repo)) return [branch]
    return []
  })

const gitStdout = (repo: string, args: readonly string[], timeout = GIT_TIMEOUT_MS): Promise<string> =>
  new Promise((done, fail) => {
    execFile('git', ['-C', repo, ...args], { timeout, windowsHide: true, maxBuffer: 1024 * 1024 },
      (error, stdout) => error !== null ? fail(error) : done(stdout))
  })

/** 近 7 日有提交、且未检出到 linked worktree 的本地分支，按最后提交降序；git 不可用时返回 undefined。 */
export async function recentBranches(repo: string, now: number): Promise<BranchRef[] | undefined> {
  try {
    const [refs, worktrees] = await Promise.all([
      gitStdout(repo, [
        'for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%09%(committerdate:unix)', 'refs/heads',
      ]),
      gitStdout(repo, ['worktree', 'list', '--porcelain']),
    ])
    const linked = new Set(parseWorktreeBranches(worktrees, repo))
    return parseBranchRows(refs)
      .filter(row => !linked.has(row.name))
      .filter(row => row.lastCommitMs >= now - BRANCH_WINDOW_MS)
      .sort((left, right) => right.lastCommitMs - left.lastCommitMs)
  } catch {
    return undefined
  }
}

/** 唯一候选直接用；多个交给用户选；没有候选从 HEAD 建；显式指定的分支必须落在候选内。 */
const decideBaseBranch = (branches: readonly BranchRef[] | undefined, requested: string | undefined) => {
  if (branches === undefined) return { kind: 'head' } as const
  if (requested !== undefined) {
    return branches.some(branch => branch.name === requested)
      ? { kind: 'branch', branch: requested } as const
      : { kind: 'invalid', requested, branches } as const
  }
  if (branches.length === 1) return { kind: 'branch', branch: branches[0]?.name ?? 'HEAD' } as const
  if (branches.length > 1) return { kind: 'ask', branches } as const
  return { kind: 'head' } as const
}

/** 候选分支的人类可读清单；最近提交在前。 */
const formatBranchCandidates = (branches: readonly BranchRef[]): string =>
  branches
    .map((branch, index) => `${index + 1}. ${branch.name}（最后提交 ${new Date(branch.lastCommitMs).toISOString().slice(0, 10)}）`)
    .join('；')

const agentSnapshots = (ctx: Context) => {
  const agents = agentsOf(ctx)
  if (agents === undefined || typeof agents.list !== 'function') return { kind: 'missing' } as const
  try {
    return {
      kind: 'ok' as const,
      agents: agents.list().map(agent => ({
        id: agent.id,
        status: agent.status,
        session: { header: agent.session.header },
      })),
    }
  } catch (error) {
    return { kind: 'error' as const, message: error instanceof Error ? error.message : String(error) }
  }
}

const sessionList = (active: readonly ActiveWriteSession[]): string =>
  active.map(session => `${session.id}（${session.preset ?? '未知 preset'}）`).join('、')

export const planIsolation = async (
  ctx: Context,
  workspacePath: string,
  agentPreset: string,
  assistantSessionId: string,
  requestedBranch: string | undefined,
  claimed: readonly ActiveWriteSession[],
) => {
  if (!isWriteCapablePreset(agentPreset)) return { kind: 'none' } as const
  const snapshot = agentSnapshots(ctx)
  if (snapshot.kind === 'missing' && claimed.length === 0) return { kind: 'none' } as const
  if (snapshot.kind === 'error') {
    try { ctx.logger?.warn?.(`orchestrator: 无法读取活跃会话列表：${snapshot.message}`) } catch { /* 忽略 */ }
    return { kind: 'blocked' as const, message: `无法读取活跃会话列表（${snapshot.message}），未创建会话；请稍后重试。` }
  }
  const observed = snapshot.kind === 'ok'
    ? activeWriteSessionsIn(snapshot.agents, workspacePath, [assistantSessionId])
    : []
  const active = [...new Map([...claimed, ...observed].map(session => [session.id, session])).values()]
  if (active.length === 0) return { kind: 'none' } as const

  const repo = gitRootOf(workspacePath)
  if (repo === undefined) {
    return {
      kind: 'blocked' as const,
      message: `工作区 ${workspacePath} 不是 git 仓库，无法用 worktree 隔离；已有活跃写会话：${sessionList(active)}。未创建会话：请等这些会话结束后再派写任务，或改派只读的 orch-explorer。`,
    }
  }
  if (worktreesOf(ctx) === undefined) {
    return {
      kind: 'blocked' as const,
      message: `宿主官方 worktree 服务不可用，无法为同工作区活跃写会话（${sessionList(active)}）隔离；未创建会话：请等这些会话结束后再派，或改派只读的 orch-explorer。`,
    }
  }
  if (typeof agentsOf(ctx)?.get !== 'function') {
    return { kind: 'blocked' as const, message: '宿主 agents 服务缺少 get，无法为新会话创建 worktree；未创建会话。' }
  }
  const branches = await recentBranches(repo, Date.now())
  if (branches === undefined) {
    return {
      kind: 'blocked' as const,
      message: `无法读取 ${repo} 的本地分支（git 不可用或仓库损坏），无法确定 worktree 基准；未创建会话，请检查 git 后重试。`,
    }
  }
  const decision = decideBaseBranch(branches, requestedBranch)
  switch (decision.kind) {
    case 'invalid':
      return {
        kind: 'blocked' as const,
        message: `base_branch "${decision.requested}" 不在近 ${BRANCH_WINDOW_DAYS} 日候选内：${formatBranchCandidates(decision.branches)}。请改用其中之一重试；未创建会话。`,
      }
    case 'ask':
      return {
        kind: 'blocked' as const,
        message: `工作区 ${workspacePath} 已有活跃写会话：${sessionList(active)}。新会话要在独立 worktree 中创建；近 ${BRANCH_WINDOW_DAYS} 日有提交且未检出到 worktree 的本地分支有多个，请用 ask_user_question 让用户按下面顺序选基准分支：${formatBranchCandidates(decision.branches)}。拿到后，用与本次相同的参数（含 task、workspace_id、agent_preset、worktree_branch）再加上 base_branch 重新调用；base_branch 只填分支名本身，不要带序号。未创建会话。`,
      }
    case 'branch':
      return { kind: 'worktree' as const, baseBranch: decision.branch, active }
    case 'head':
      return { kind: 'worktree' as const, baseBranch: undefined, active }
  }
}

export type Placement = {
  worktree: CreatedWorktree | EnteredWorktree
  reused: boolean
  baseBranch: string | undefined
}

const worktreeDirectoryOf = (worktrees: Context['worktrees']): string => {
  const directory: unknown = Reflect.get(Object(Reflect.get(worktrees, 'config')), 'directory')
  if (typeof directory === 'string') return directory
  return '.agents/worktrees'
}

/** 目标目录已存在时直接调官方 enter 复用，否则直接调官方 create（create 自身会进入 worktree）。 */
const placeWorktree = async (
  worktrees: Context['worktrees'],
  agent: Agent,
  name: string | undefined,
  from: string | undefined,
  repo: string,
  signal: AbortSignal,
): Promise<Placement> => {
  if (name !== undefined) {
    const pool = resolve(repo, worktreeDirectoryOf(worktrees))
    const path = resolve(pool, ...name.split('/'))
    if (existsSync(path)) {
      return { worktree: await worktrees.enter(agent, { name }, signal), reused: true, baseBranch: undefined }
    }
  }
  const request = { ...(name === undefined ? {} : { name }), ...(from === undefined ? {} : { from }) }
  return { worktree: await worktrees.create(agent, request, signal), reused: false, baseBranch: from ?? 'HEAD' }
}

export const placeSessionWorktree = async (
  ctx: Context,
  sessionId: SessionId,
  name: string | undefined,
  from: string | undefined,
  repo: string,
  signal: AbortSignal,
): Promise<Placement> => {
  const agent = agentsOf(ctx)?.get?.(sessionId)
  const worktrees = worktreesOf(ctx)
  if (agent === undefined || worktrees === undefined) throw new Error('宿主 worktree 服务或 agent 不可用')
  return placeWorktree(worktrees, agent, name, from, repo, signal)
}
