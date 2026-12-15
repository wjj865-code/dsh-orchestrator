// v1 Hook 护栏：tools.guard 的同步纯函数规则集（验收者命令内容检查 / 主分支保护 / 写域硬拦截）。
// 名称级边界（只读角色不暴露哪些工具）由各预设的 preset-tools deny 声明，这里不重复；
// guard 只管声明式表达不了的两类：命令内容，以及依赖状态文件的路径策略。
// guard 只看执行入参，不依赖宿主服务；状态从仓库根的 `.dsh-orch/state.json` 同步读取。
import { existsSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { findRepoRoot, findStateRoot, readStateAt, stateFileForRoot } from './state.ts'
import type { OrchState, WriteScope } from './state.ts'

export const COORDINATOR_PRESET = 'orch-coordinator'
export const EXECUTOR_PRESET = 'orch-executor'
export const VERIFIER_PRESET = 'orch-verifier'

export const WRITE_TOOLS: ReadonlySet<string> = new Set(['write', 'edit', 'apply_patch', 'applyPatch', 'multiedit'])
const SHELL_TOOLS: ReadonlySet<string> = new Set(['bash', 'pwsh'])

const DEFAULT_BRANCHES: ReadonlySet<string> = new Set(['main', 'master'])

/** 破坏性或写仓 Shell：验收者只允许读与跑验证。 */
const DESTRUCTIVE_SHELL: readonly RegExp[] = [
  /\bgit\s+(?:commit|push|pull|merge|rebase|reset|clean|checkout|switch|stash|apply|am|cherry-pick|tag)\b/,
  /\bgit\s+branch\s+-[dD]\b/,
  /\brm\s+(?:-[^\s]*[rf][^\s]*\s+|\/[^\s]*)/,
  /\bsed\s+-i\b/,
  /\btee\b/,
  /\b(?:pnpm|npm|yarn)\s+(?:add|install|i)\b/,
  /\b(?:mv|cp|mkdir|touch)\b/,
  /\bnode\s+-e\b/,
  /--fix\b/,
]

/** 宿主 agent 的宽松投影：官方 `Agent` 可直接传入；字段校验仍留给 presetOf/cwdOf，兼容 0.2/0.3。 */
export interface GuardAgent {
  id?: string
  session?: { id?: string; header?: { agentPreset?: string; cwd?: string } }
}

export interface GuardExecution {
  name?: string
  agent?: GuardAgent
  arguments?: unknown
  signal?: AbortSignal
}

export interface GuardConfig {
  protectDefaultBranch: boolean
}

export interface GuardContext {
  state: OrchState
  root: string
  cwd: string
  branch: string | undefined
  config: GuardConfig
}

export const presetOf = (agent: GuardAgent | undefined): string | undefined => {
  const value = agent?.session?.header?.agentPreset
  return typeof value === 'string' && value !== '' ? value : undefined
}

export const cwdOf = (agent: GuardAgent | undefined): string => {
  const value = agent?.session?.header?.cwd
  return typeof value === 'string' && value !== '' ? value : process.cwd()
}

const stringField = (value: unknown, key: string): string | undefined => {
  if (value === null || typeof value !== 'object') return undefined
  const field = (value as Record<string, unknown>)[key]
  return typeof field === 'string' && field !== '' ? field : undefined
}

export const commandOf = (args: unknown): string | undefined =>
  stringField(args, 'command') ?? stringField(args, 'cmd') ?? stringField(args, 'script')

const PATCH_BEGIN = '*** Begin Patch'
const PATCH_END = '*** End Patch'
const PATCH_MOVE = '*** Move to: '
const PATCH_ADD = '*** Add File: '
const PATCH_DELETE = '*** Delete File: '
const PATCH_UPDATE = '*** Update File: '
const PATCH_EOF = '*** End of File'
const PATCH_HEREDOCS: ReadonlySet<string> = new Set(['<<EOF', "<<'EOF'", '<<"EOF"'])

const trimUnicode = (value: string): string =>
  value.replace(/^\p{White_Space}+/u, '').replace(/\p{White_Space}+$/u, '')
const trimUnicodeEnd = (value: string): string => value.replace(/\p{White_Space}+$/u, '')

interface PatchScan {
  paths: string[]
  unresolved: boolean
}

/** 按官方 dsh-fs-patch parsePatch 的头语法提取写入目标（含 Move to 目的、缩进头）；只读补丁文本，不执行。 */
const scanPatch = (raw: string): PatchScan => {
  const paths: string[] = []
  let unresolved = false
  let lines = trimUnicode(raw).split(/\r?\n/u)
  const first = lines[0] ?? ''
  const last = lines.at(-1) ?? ''
  if (PATCH_HEREDOCS.has(first) && last.endsWith('EOF') && lines.length >= 4) lines = lines.slice(1, -1)
  const wrapped = lines.length >= 2 && trimUnicode(lines[0] ?? '') === PATCH_BEGIN && trimUnicode(lines.at(-1) ?? '') === PATCH_END
  const body = wrapped ? lines.slice(1, -1) : lines
  let operation: 'none' | 'add' | 'delete' | 'update' = 'none'
  let moveAllowed = false
  let ended = false
  const push = (path: string): void => {
    if (path.trim() === '') { unresolved = true; return }
    if (!paths.includes(path)) paths.push(path)
  }
  for (let index = 0; index < body.length; index += 1) {
    const line = body[index] ?? ''
    const isLast = !wrapped && index === body.length - 1
    // 官方 parser：update 内非末行只去尾部空白（缩进头在此处是上下文）；其余头去首尾空白。
    const header = operation === 'update' && !isLast ? trimUnicodeEnd(line) : trimUnicode(line)
    if (header === PATCH_END) { ended = true; continue }
    if (ended) {
      if (trimUnicode(line) !== '') unresolved = true
      continue
    }
    if (header.startsWith(PATCH_ADD)) { push(header.slice(PATCH_ADD.length)); operation = 'add'; moveAllowed = false; continue }
    if (header.startsWith(PATCH_DELETE)) { push(header.slice(PATCH_DELETE.length)); operation = 'delete'; moveAllowed = false; continue }
    if (header.startsWith(PATCH_UPDATE)) { push(header.slice(PATCH_UPDATE.length)); operation = 'update'; moveAllowed = true; continue }
    if (operation === 'update') {
      if (moveAllowed && trimUnicodeEnd(line).startsWith(PATCH_MOVE)) {
        push(trimUnicodeEnd(line).slice(PATCH_MOVE.length))
        moveAllowed = false
        continue
      }
      if (moveAllowed && trimUnicodeEnd(line) !== PATCH_EOF) moveAllowed = false
      continue
    }
    if (operation === 'add' || operation === 'delete') continue
    if (trimUnicode(line) !== '') unresolved = true
  }
  return { paths, unresolved }
}

const patchInfoOf = (exec: GuardExecution): PatchScan | undefined => {
  if (exec.name !== 'apply_patch' && exec.name !== 'applyPatch') return undefined
  const inputs: string[] = []
  for (const key of ['input', 'patch']) {
    const value = stringField(exec.arguments, key)
    if (value !== undefined && !inputs.includes(value)) inputs.push(value)
  }
  const paths: string[] = []
  let unresolved = false
  for (const input of inputs) {
    const scan = scanPatch(input)
    unresolved = unresolved || scan.unresolved
    for (const path of scan.paths) if (!paths.includes(path)) paths.push(path)
  }
  return { paths, unresolved }
}

/** 写工具的目标路径；apply_patch 按官方补丁头语法提取全部写入目标（含 Move to 目的、缩进头），write/edit 同时收集 file_path/path/filePath。 */
export function writePathsOf(exec: GuardExecution): string[] {
  const patch = patchInfoOf(exec)
  if (patch !== undefined) return patch.paths
  const out: string[] = []
  for (const key of ['file_path', 'path', 'filePath']) {
    const value = stringField(exec.arguments, key)
    if (value !== undefined && !out.includes(value)) out.push(value)
  }
  return out
}

/** `.git/HEAD` → 当前分支名；detached HEAD 或读不到时返回 undefined。 */
export function branchOf(root: string): string | undefined {
  try {
    const gitEntry = join(root, '.git')
    let headPath = join(gitEntry, 'HEAD')
    if (!existsSync(headPath)) {
      // worktree 的 `.git` 是指向主仓 `.git/worktrees/<name>` 的文件。
      const pointer = readFileSync(gitEntry, 'utf8').trim()
      const match = /^gitdir:\s*(.+)$/.exec(pointer)
      const gitdir = match?.[1]
      if (gitdir === undefined) return undefined
      headPath = join(resolve(root, gitdir), 'HEAD')
    }
    const head = readFileSync(headPath, 'utf8').trim()
    return /^ref:\s*refs\/heads\/(.+)$/.exec(head)?.[1]
  } catch {
    return undefined
  }
}

const normalizeCase = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path

export function pathWithin(base: string, target: string): boolean {
  const rel = relative(normalizeCase(base), normalizeCase(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

const resolveTarget = (root: string, cwd: string, path: string): string =>
  normalizeCase(isAbsolute(path) ? resolve(path) : resolve(cwd, path))

/** 只有仓库根（含 linked worktree 根）下的 .dsh-orch/ 是编排产物；源码子目录里的同名目录不豁免。 */
const isOrchArtifact = (target: string, workspaceRoot: string): boolean => {
  const repo = findRepoRoot(dirname(target))
  const base = existsSync(join(repo, '.git')) ? repo : workspaceRoot
  return pathWithin(join(base, '.dsh-orch'), target)
}

const scopeMatches = (scope: WriteScope, preset: string | undefined, agentId: string | undefined): boolean =>
  (scope.agentPreset === undefined || scope.agentPreset === preset)
  && (scope.agentId === undefined || scope.agentId === agentId)

function withinAnyScope(state: OrchState, preset: string | undefined, agentId: string | undefined, target: string): boolean {
  // 写域按仓库根登记；运行期真源是 orch_mode scope 写入的 state.writeScopes，team_task.writeScopes 只是规划声明。目标按所在仓库根解析，worktree 内目标按 worktree 根。
  const root = findRepoRoot(dirname(target))
  return state.writeScopes.some(scope => scopeMatches(scope, preset, agentId)
    && scope.paths.some(path => pathWithin(resolveTarget(root, root, path), target)))
}

export const isDestructiveShell = (command: string): boolean =>
  DESTRUCTIVE_SHELL.some(pattern => pattern.test(command))
  || [...command.matchAll(/>\s*([^\s&|]+)/g)].some(match => {
    const target = match[1]
    return target !== undefined && !target.startsWith('&') && target !== '/dev/null' && target.toUpperCase() !== 'NUL'
  })

const deny = (message: string): string => message

/**
 * 单次工具执行的前置判定。返回字符串即拒绝（作为工具错误展示），undefined 放行。
 * options 仅供单测注入夹具；生产路径从入参与状态文件推导。
 */
export function guardExecution(exec: GuardExecution, config: GuardConfig, options: Partial<GuardContext> = {}): string | undefined {
  const name = typeof exec.name === 'string' ? exec.name : undefined
  if (name === undefined) return undefined
  const preset = presetOf(exec.agent)
  const agentId = exec.agent?.id
  const cwd = options.cwd ?? cwdOf(exec.agent)
  const root = options.root ?? findStateRoot(cwd)
  const state = options.state ?? readStateAt(stateFileForRoot(root))
  // 分支按真实写入目标所在的仓库逐目标判定：worktree 子代理的会话 cwd 可能仍是主仓，
  // 但写入目标在 `.agents/worktrees/<name>` 下，分支要以那份检出为准。
  const patchInfo = patchInfoOf(exec)
  const targetPaths = patchInfo === undefined ? writePathsOf(exec) : patchInfo.paths
  const targets = targetPaths.map(target => {
    const absolute = resolve(cwd, target)
    return { raw: target, absolute, resolved: normalizeCase(absolute) }
  })

  if (preset === VERIFIER_PRESET && SHELL_TOOLS.has(name)) {
    const command = commandOf(exec.arguments) ?? ''
    if (isDestructiveShell(command)) {
      return deny('独立验收者只允许读命令与测试/类型检查；禁止写仓、提交、推送、删除或重定向写文件。')
    }
    return undefined
  }

  if (preset === EXECUTOR_PRESET && WRITE_TOOLS.has(name)) {
    // 只有仓库根 / linked worktree 根的 .dsh-orch/ 报告与状态免保护；源码子目录里的同名目录不豁免。
    const codeTargets = targets.filter(target => !isOrchArtifact(target.resolved, root))
    if (targets.length > 0 && codeTargets.length === 0) return undefined
    // 主分支保护始终对执行者生效，只看显式配置；每个非状态目标分别判定，写域校验仍只在编排开启时生效。
    if (config.protectDefaultBranch) {
      // 补丁有内容却提取不到任何目标（畸形/未来语法）：git 工作区内 fail-closed；空 patch 与非 git 目录不误伤。
      if (patchInfo !== undefined && patchInfo.paths.length === 0 && patchInfo.unresolved && existsSync(join(findRepoRoot(cwd), '.git'))) {
        return deny('无法从补丁中解析出任何写入目标（补丁格式畸形或不受支持），不能直接执行。请检查补丁格式；或先调用 worktree 工具进入独立 worktree 再改（DSH 0.3.0+：enter_worktree；0.2.x：create_worktree）。')
      }
      for (const target of codeTargets) {
        const repo = findRepoRoot(dirname(target.resolved))
        const branch = options.branch === undefined ? branchOf(repo) : options.branch
        if (branch !== undefined && DEFAULT_BRANCHES.has(branch)) {
          return deny(`当前在受保护分支 ${branch} 上修改文件（目标：${target.raw}）。请先调用 worktree 工具创建隔离分支后再改（DSH 0.3.0+：enter_worktree；0.2.x：create_worktree）；状态与报告请写 .dsh-orch/。`)
        }
        // 属于 git 仓库但无法解析当前分支（detached HEAD、HEAD 缺失或损坏）时 fail-closed；非 git 目录保持原行为。
        if (branch === undefined && options.branch === undefined && existsSync(join(repo, '.git'))) {
          return deny(`无法判定目标 ${target.raw} 所在仓库的当前分支（detached HEAD 或 HEAD 不可读），不能直接修改默认检出。请先调用 worktree 工具进入独立 worktree 再改（DSH 0.3.0+：enter_worktree；0.2.x：create_worktree），或切回工作分支；状态与报告请写 .dsh-orch/。`)
        }
      }
    }
    if (state.active) {
      const hasScope = state.writeScopes.some(scope => scopeMatches(scope, preset, agentId))
      if (hasScope) {
        const outside = codeTargets.filter(target => !withinAnyScope(state, preset, agentId, target.absolute))
        if (outside.length > 0) {
          return deny(`写域越界：${outside.map(target => target.raw).join('、')} 不在编排写域（orch_mode scope 登记）内。只改分配给你的文件。`)
        }
      }
    }
  }

  return undefined
}
