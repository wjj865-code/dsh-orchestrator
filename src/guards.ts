// 执行期守卫（唯一规则源）：协调者有 worktree 导航限制（二次 enter/active exit），任何角色 enter/create 前先 ensure 全局 ignore；
// 受管子代理的 read/glob/grep 白名单直接透传，其余根调用前后用 Git 快照比较净变化，越界/只读由 tools/post-execute 改成失败且不回滚；协调者/助理/未知角色其余调用透传。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { PostToolDecision, ToolDispatchExecution, ToolErrorInfo, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { Context } from './context.ts'
import { workingDirectoryOf } from './context.ts'
import { ensureGlobalIgnore } from './gitignore.ts'
import {
  evidenceFileForRoot, findRepoRoot, findStateRoot, isLinkedWorktreeRoot, readStateAt, stateFileForRoot, updateStateAt,
  violationsFileForRoot,
} from './state.ts'
import type { Evidence, OrchState, Violation } from './state.ts'
import { invoke, isTeamLead, writableScopesOf } from './team.ts'

export const COORDINATOR_PRESET = 'orch-coordinator'
export const EXECUTOR_PRESET = 'orch-executor'
export const VERIFIER_PRESET = 'orch-verifier'
/** 根系只读审视哨兵：独立于协调者、零工具，不进受管写域集合。 */
export const SENTINEL_PRESET = 'orch-sentinel'
export const MANAGED_PRESETS: ReadonlySet<string> = new Set(['orch-explorer', 'orch-planner', EXECUTOR_PRESET, VERIFIER_PRESET])
const RESTRICTED_PROGRAM_PRESETS: ReadonlySet<string> = new Set(['orch-assistant', COORDINATOR_PRESET, 'orch-explorer', 'orch-planner', VERIFIER_PRESET, SENTINEL_PRESET])
const PROGRAM_TOOLS: ReadonlySet<string> = new Set(['run_code', 'cua_run_code'])
export const isManagedPreset = (preset: string | undefined): preset is string =>
  preset !== undefined && MANAGED_PRESETS.has(preset)

const MAX_EVIDENCE = 50
const MAX_VIOLATIONS = 50
const GIT_TIMEOUT_MS = 10_000
const INFRA_DIR = '.dsh-orch'
const VIOLATION_INFO: ToolErrorInfo = { name: 'OrchestratorWriteViolation', code: 'ORCH_WRITE_VIOLATION' }
const UNAVAILABLE_INFO: ToolErrorInfo = { name: 'OrchestratorPostcheckUnavailable', code: 'ORCH_POSTCHECK_UNAVAILABLE' }
const NAVIGATION_INFO: ToolErrorInfo = { name: 'OrchestratorWorktreeNavigationDenied', code: 'ORCH_WORKTREE_NAV_DENIED' }
const GITIGNORE_INFO: ToolErrorInfo = { name: 'OrchestratorGitIgnoreUnavailable', code: 'ORCH_GITIGNORE_UNAVAILABLE' }
const PROGRAM_TOOL_DENIED_INFO: ToolErrorInfo = { name: 'OrchestratorProgramToolDenied', code: 'ORCH_PROGRAM_TOOL_DENIED' }
const WORKTREE_ENTER_TOOLS: ReadonlySet<string> = new Set(['enter_worktree', 'create_worktree'])
const WORKTREE_EXIT_TOOLS: ReadonlySet<string> = new Set(['exit_worktree'])
const WORKTREE_NAV_TOOLS: ReadonlySet<string> = new Set([...WORKTREE_ENTER_TOOLS, ...WORKTREE_EXIT_TOOLS])
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set(['read', 'glob', 'grep'])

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

const nonEmpty = (value: unknown): string | undefined => typeof value === 'string' && value !== '' ? value : undefined
export const presetOf = (agent: GuardAgent | undefined): string | undefined => nonEmpty(agent?.session?.header?.agentPreset)
export const cwdOf = (agent: GuardAgent | undefined): string => nonEmpty(agent?.session?.header?.cwd) ?? process.cwd()

const normalizeCase = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path
const pathWithin = (base: string, target: string): boolean => {
  const rel = relative(normalizeCase(base), normalizeCase(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}
const scopeAllows = (root: string, scopePath: string, relPath: string): boolean =>
  pathWithin(resolve(root, scopePath), resolve(root, relPath))

const describeError = (error: unknown): string => error instanceof Error ? error.message : String(error)

interface GitResult { readonly status: number; readonly stdout: string; readonly stderr: string }
type SnapshotGit = (root: string, args: readonly string[], input?: string) => GitResult

const git: SnapshotGit = (root, args, input) => {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8', input, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  })
  if (result.error !== undefined) throw new Error(`git ${args[0] ?? ''} 启动失败：${result.error.message}`)
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

const refsOf = (root: string, runGit: SnapshotGit): { headOid: string | null; mainTip: string | null; masterTip: string | null } => {
  const result = runGit(root, ['show-ref', '--head', 'refs/heads/main', 'refs/heads/master']), refs = new Map<string, string>()
  if (result.status !== 0 && result.status !== 1) throw new Error(`git show-ref 失败：${result.stderr.trim()}`)
  for (const line of result.stdout.split(/\r?\n/)) {
    const space = line.indexOf(' ')
    if (space <= 0) continue
    const ref = line.slice(space + 1)
    if (ref === 'HEAD' || ref === 'refs/heads/main' || ref === 'refs/heads/master') refs.set(ref, line.slice(0, space))
  }
  return { headOid: refs.get('HEAD') ?? null, mainTip: refs.get('refs/heads/main') ?? null, masterTip: refs.get('refs/heads/master') ?? null }
}

/** 脏/未跟踪路径按内容取指纹：同一路径的 `.M`/`??` 状态码不变时，也要看到内容又被改过。 */
const fingerprintOf = (absolute: string): string => {
  try {
    const info = lstatSync(absolute)
    if (info.isSymbolicLink()) return `link:${createHash('sha256').update(readlinkSync(absolute)).digest('hex')}`
    if (!info.isFile()) return `other:${info.mode}`
    return createHash('sha256').update(readFileSync(absolute)).digest('hex')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return 'missing'
    throw error
  }
}

export interface RepoSnapshot {
  /** 计入受管的脏/未跟踪路径 → Git 状态头 + 内容指纹（已剔除 ignore 命中与插件产物）。 */
  readonly paths: ReadonlyMap<string, string>
  readonly headRef: string | null
  readonly headOid: string | null
  readonly index: string
  readonly mainTip: string | null
  readonly masterTip: string | null
}

/** status 与 HEAD 树差异共用同一豁免口径：插件产物与 ignore 命中的路径不进入受管集合。 */
const unexemptPaths = (root: string, candidates: readonly string[], runGit: SnapshotGit): ReadonlySet<string> => {
  const managed = candidates.filter(path => !path.split('/').includes(INFRA_DIR)), ignored = new Set<string>()
  if (managed.length > 0) {
    const checked = runGit(root, ['check-ignore', '--no-index', '-z', '--stdin'], managed.map(path => `${path}\0`).join(''))
    if (checked.status !== 0 && checked.status !== 1) throw new Error(`git check-ignore 失败：${checked.stderr.trim()}`)
    for (const path of checked.stdout.split('\0')) ignored.add(path)
  }
  return new Set(managed.filter(path => !ignored.has(path)))
}

/** 只读 Git 语义快照：status 的 XY 覆盖 index 与工作区状态；ignore 命中与插件自身产物目录不计入受管改动。 */
export const takeSnapshot = (root: string, runGit: SnapshotGit = git): RepoSnapshot => {
  const status = runGit(root, ['status', '--porcelain=v2', '-z', '--no-renames', '--untracked-files=all']), parsed: Array<{ path: string; header: string }> = []
  if (status.status !== 0) throw new Error(`git status 失败：${status.stderr.trim()}`)
  for (const record of status.stdout.split('\0')) {
    if (record === '') continue
    if (record.startsWith('? ')) { parsed.push({ path: record.slice(2), header: '??' }); continue }
    const pathIndex = record.startsWith('1 ') ? 8 : record.startsWith('u ') ? 10 : undefined
    if (pathIndex === undefined) throw new Error(`git status 条目无法识别：${record.slice(0, 16)}`)
    const fields = record.split(' ')
    if (fields.length <= pathIndex) throw new Error('git status 条目格式异常')
    parsed.push({ path: fields.slice(pathIndex).join(' '), header: fields.slice(0, pathIndex).join(' ') })
  }
  const managed = unexemptPaths(root, parsed.map(item => item.path), runGit), paths = new Map<string, string>()
  for (const item of parsed) {
    if (!managed.has(item.path)) continue
    paths.set(item.path, `${item.header} ${fingerprintOf(resolve(root, item.path))}`)
  }
  const head = runGit(root, ['symbolic-ref', '-q', 'HEAD'])
  if (head.status !== 0 && head.status !== 1) throw new Error(`git symbolic-ref 失败：${head.stderr.trim()}`)
  const index = runGit(root, ['ls-files', '--stage', '-z'])
  if (index.status !== 0) throw new Error(`git ls-files 失败：${index.stderr.trim()}`)
  const refs = refsOf(root, runGit)
  return {
    paths,
    headRef: head.status === 0 && head.stdout.trim() !== '' ? head.stdout.trim() : null,
    headOid: refs.headOid,
    index: createHash('sha256').update(index.stdout).digest('hex'),
    mainTip: refs.mainTip,
    masterTip: refs.masterTip,
  }
}

/** HEAD 树变化展开为受管路径：提交、切分支、reset 后 status 已干净，仍需按树差异逐路径判写域。 */
const headTreeDeltaPathsOf = (
  root: string, beforeOid: string | null, afterOid: string | null, runGit: SnapshotGit = git,
): readonly string[] => {
  if (beforeOid === afterOid) return []
  let listed: string[]
  if (beforeOid === null || afterOid === null) {
    const oid = beforeOid ?? afterOid
    if (oid === null) return []
    const result = runGit(root, ['ls-tree', '-r', '--name-only', '-z', oid])
    if (result.status !== 0) throw new Error(`git ls-tree 失败：${result.stderr.trim()}`)
    listed = result.stdout.split('\0').filter(Boolean)
  } else {
    const result = runGit(root, ['diff', '--no-ext-diff', '--no-renames', '--name-only', '-z', beforeOid, afterOid])
    if (result.status !== 0) throw new Error(`git diff 失败：${result.stderr.trim()}`)
    listed = result.stdout.split('\0').filter(Boolean)
  }
  return [...unexemptPaths(root, listed, runGit)]
}

const isProtectedRef = (ref: string | null): boolean => ref === 'refs/heads/main' || ref === 'refs/heads/master'

interface CallStart {
  readonly root: string
  readonly stateRoot: string
  readonly statePath: string
  readonly preset: string
  readonly agentId: string | undefined
  readonly protectionOn: boolean
  readonly active: boolean
}
type CallOrigin = Omit<CallStart, 'protectionOn' | 'active'>

interface CheckResult {
  readonly changed: boolean
  readonly entries: readonly { readonly path: string; readonly reason: string }[]
}

/** 对比前后快照：受管路径按写域判定；只读时 Git 状态变化也是违规；保护分支只认 main/master。 */
const checkChanges = (
  start: CallStart, before: RepoSnapshot, after: RepoSnapshot, writable: readonly string[], headDeltaPaths: readonly string[],
): CheckResult => {
  const entries: Array<{ path: string; reason: string }> = [],
    onProtected = start.protectionOn && (isProtectedRef(before.headRef) || isProtectedRef(after.headRef)),
    add = (path: string, reasons: string[]): void => { if (reasons.length > 0) entries.push({ path, reason: reasons.join(', ') }) }
  const headDelta = new Set(headDeltaPaths)
  let changed = false
  for (const path of new Set([...before.paths.keys(), ...after.paths.keys(), ...headDelta])) {
    if (!headDelta.has(path) && before.paths.get(path) === after.paths.get(path)) continue
    changed = true
    const reasons: string[] = []
    if (!writable.some(scopePath => scopeAllows(start.root, scopePath, path))) reasons.push('outside-scope')
    if (onProtected) reasons.push('protected-branch')
    add(path, reasons)
  }
  const fields: ReadonlyArray<readonly [path: string, changed: boolean, protectedField: boolean]> = [
    ['HEAD', before.headRef !== after.headRef || before.headOid !== after.headOid, onProtected],
    ['index', before.index !== after.index, onProtected],
    ['refs/heads/main', before.mainTip !== after.mainTip, true],
    ['refs/heads/master', before.masterTip !== after.masterTip, true],
  ], readonly = writable.length === 0
  for (const [path, fieldChanged, protectedField] of fields) {
    if (!fieldChanged) continue
    changed = true
    add(path, [
      ...(protectedField && start.protectionOn ? ['protected-branch'] : []),
      ...(readonly ? ['readonly-repo-state'] : []),
    ])
  }
  return { changed, entries }
}

const appendLog = (path: string, record: unknown): void => {
  mkdirSync(dirname(path), { recursive: true })
  appendFileSync(path, `${JSON.stringify(record)}\n`, 'utf8')
}

const VERIFY_PATTERNS: readonly RegExp[] = [
  /\bpnpm\s+(?:-r|--recursive)\s+(?:run\s+)?(?:test|typecheck|build|lint)\b/,
  /\bpnpm\s+(?:run\s+)?(?:test|typecheck|build|lint)\b/,
  /\bpnpm\s+check:/,
  /\b(?:npm|yarn)\s+(?:run\s+)?(?:test|typecheck|build|lint)\b/,
  /\bbun\s+(?:run\s+)?test\b/,
  /\bnode\s+--test\b/,
  /\btsc\b/,
  /\bvitest\b/,
  /\bjest\b/,
  /\bpytest\b/,
  /\bcargo\s+test\b/,
  /\bgo\s+test\b/,
]

/** 验证命令正则只用于识别证据，不用于拦截；只认成功的前台 Shell 结果（真实 exitCode 0、未超时、未中止）。 */
const verificationOf = (exec: ToolDispatchExecution, result: ToolExecutionResult | undefined, preset: string): string | undefined => {
  if ((preset !== EXECUTOR_PRESET && preset !== VERIFIER_PRESET) || (exec.name !== 'bash' && exec.name !== 'pwsh')) return undefined
  const args = exec.arguments !== null && typeof exec.arguments === 'object' ? exec.arguments as Record<string, unknown> : undefined, command = args?.command
  if (args?.run_in_background === true || typeof command !== 'string' || !VERIFY_PATTERNS.some(pattern => pattern.test(command))) return undefined
  if (result === undefined || result.isError) return undefined
  const value = result.value
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  if (value.exitCode !== 0 || value.timedOut === true || value.aborted === true) return undefined
  return value.kind === undefined || value.kind === 'foreground' ? command : undefined
}

export function evidenceGate(state: OrchState): { ok: true; evidence: Evidence } | { ok: false; reason: string } {
  if (!state.active) return { ok: false, reason: '当前未开启编排模式，先调用 orch_mode({ action: "start" })。' }
  const fresh = state.evidence.find(item => !item.stale && (state.lastWriteAt === undefined || item.at >= state.lastWriteAt))
  if (fresh !== undefined) return { ok: true, evidence: fresh }
  return {
    ok: false,
    reason: state.lastWriteAt === undefined
      ? '还没有任何验证证据。先运行测试/类型检查（如 pnpm test），再结单。'
      : '最后一次改动或违规之后没有新的验证证据。旧证据已失效，请重新运行测试/类型检查。',
  }
}

const failureResult = (message: string, info?: ToolErrorInfo): ToolExecutionResult => ({
  isError: true, error: { message, ...info === undefined ? {} : { info } }, content: [{ type: 'text', text: `Error: ${message}` }],
})
const statusText = (result: ToolExecutionResult | undefined): string =>
  result === undefined ? '异常（原始错误保留在上方）' : result.isError ? '失败（原始输出保留在上方）' : '成功（原始输出保留在上方）'

const formatViolation = (start: CallStart, entries: CheckResult['entries'], result: ToolExecutionResult | undefined, writable: readonly string[]): string => [
  '【编排写域后检】发现越界改动：工具已执行，改动未回滚。',
  `原工具结果：${statusText(result)}。`,
  `角色：${start.preset}${start.agentId === undefined ? '' : `（${start.agentId}）`}。`,
  `有效写域：${writable.length === 0 ? '只读（无有效写域）' : writable.join('、')}。`,
  `违规清单（${entries.length} 项）：`,
  ...entries.map(entry => `- ${entry.path}：${entry.reason}`),
  '已记录违规（state.violations 与 .dsh-orch/violations.jsonl）；旧验证证据已作废，请改回越界改动后重新验证。',
].join('\n')

const formatUnavailable = (reason: string, result: ToolExecutionResult | undefined): string => [
  '【编排写域后检】不可用：工具已执行，改动未回滚。',
  `原工具结果：${statusText(result)}。`,
  `原因：${reason}`,
  '无法确认改动是否越界；旧验证证据已作废。请修复后重新验证。',
].join('\n')

const staleAll = (evidence: readonly Evidence[]): Evidence[] =>
  evidence.map(item => item.stale ? item : { ...item, stale: true })

const invalidate = (target: Pick<CallStart, 'stateRoot' | 'statePath'>, warn: (message: string) => void): void => {
  const now = Date.now()
  try {
    updateStateAt(target.statePath, state => ({ ...state, evidence: staleAll(state.evidence), lastWriteAt: now }), now)
    appendLog(evidenceFileForRoot(target.stateRoot), { event: 'stale', at: now })
  } catch (error) { warn(`作废旧证据失败：${describeError(error)}`) }
}

/** 提交本次调用的净结果：真实变化或违规作废全部旧证据；违规追加最小记录；无变化时成功验证才发布新证据。 */
const commitOutcome = (
  start: CallStart, check: CheckResult, now: number, verifiedCommand: string | undefined, warn: (message: string) => void,
): void => {
  const latest = readStateAt(start.statePath), invalidated = check.changed || check.entries.length > 0
  let next = invalidated
    ? { ...latest, evidence: staleAll(latest.evidence), lastWriteAt: now }
    : latest
  const added: Evidence | undefined = verifiedCommand !== undefined && !invalidated && latest.active && start.active
    ? { command: verifiedCommand, at: now, exitCode: 0, stale: false } : undefined
  if (added !== undefined) next = { ...next, evidence: [...next.evidence, added].slice(-MAX_EVIDENCE) }
  const agent = start.agentId === undefined ? start.preset : `${start.preset}（${start.agentId}）`, violations: Violation[] = [...new Set(check.entries.map(entry => entry.reason))].map(reason => ({
    time: now, agent, reason, paths: check.entries.filter(entry => entry.reason === reason).map(entry => entry.path),
  }))
  if (violations.length > 0) next = { ...next, violations: [...next.violations, ...violations].slice(-MAX_VIOLATIONS) }
  if (next === latest) return
  updateStateAt(start.statePath, () => next, now)
  try {
    if (invalidated) appendLog(evidenceFileForRoot(start.stateRoot), { event: 'stale', at: now })
    if (added !== undefined) appendLog(evidenceFileForRoot(start.stateRoot), { event: 'verify', ...added })
    for (const item of violations) appendLog(violationsFileForRoot(start.stateRoot), item)
  } catch (error) { warn(`审计日志写入失败：${describeError(error)}`) }
}

interface Receipt { readonly kind: 'violation' | 'unavailable'; readonly text: string }
interface WriteGuardOptions { readonly protectDefaultBranch?: () => boolean }

const originOf = (ctx: Context, exec: ToolDispatchExecution, preset: string): CallOrigin => {
  const cwd = workingDirectoryOf(ctx, exec.agent) ?? cwdOf(exec.agent)
  return {
    root: findRepoRoot(cwd), stateRoot: findStateRoot(cwd), statePath: stateFileForRoot(findStateRoot(cwd)),
    preset, agentId: nonEmpty(exec.agent?.id),
  }
}

const startOf = (origin: CallOrigin, options: WriteGuardOptions): CallStart => ({
  ...origin, active: readStateAt(origin.statePath).active, protectionOn: options.protectDefaultBranch?.() ?? true,
})

/** 授权来源薄层：写域只能由 Lead 经官方板分配，受管非 Lead 不得自行 claim 或改写 write_scopes。 */
const selfGrantAction = (raw: unknown): unknown => {
  if (raw === null || typeof raw !== 'object') return undefined
  const action: unknown = Reflect.get(raw, 'action')
  return action === 'claim' || action === 'edit' && Object.hasOwn(raw, 'write_scopes') ? action : undefined
}

/** worktree 导航策略：协调者只进一次、活动编排期间不得退出；任何角色 enter/create 前先确保全局 ignore。 */
const worktreeNavigationOf = async (ctx: Context, exec: ToolDispatchExecution): Promise<ToolExecutionResult | undefined> => {
  if (!WORKTREE_NAV_TOOLS.has(exec.name)) return undefined
  const preset = presetOf(exec.agent), cwd = workingDirectoryOf(ctx, exec.agent) ?? cwdOf(exec.agent), root = findRepoRoot(cwd)
  if (preset === COORDINATOR_PRESET) {
    if (WORKTREE_ENTER_TOOLS.has(exec.name) && isLinkedWorktreeRoot(root)) {
      return failureResult(
        `【编排隔离】当前会话已在 linked worktree（${root}）中，不得再次 enter/create；同一任务图继续复用当前 worktree，独立顶层任务请由新的协调者使用唯一 name 进入。`,
        NAVIGATION_INFO,
      )
    }
    if (WORKTREE_EXIT_TOOLS.has(exec.name) && readStateAt(stateFileForRoot(findStateRoot(cwd))).active) {
      return failureResult(
        '【编排隔离】编排活动期间不得 exit_worktree；先完成验收并 orch_mode({ action: "complete" }) 或 orch_mode({ action: "cancel" }) 关闭编排，再退出 worktree。',
        NAVIGATION_INFO,
      )
    }
  }
  if (WORKTREE_ENTER_TOOLS.has(exec.name)) {
    try {
      await ensureGlobalIgnore({ baseDir: root })
    } catch (error) {
      return failureResult(
        `【编排隔离】全局 git ignore 兜底失败，已拒绝进入或创建 worktree（不退回本地 .gitignore）：${describeError(error)}`,
        GITIGNORE_INFO,
      )
    }
  }
  return undefined
}

/**
 * 注册执行后写域守卫：tools/execute 负责串行、快照与提交，tools/post-execute 负责把违规/后检不可用改成失败。
 * 每个真实检出根一条 promise 队列，不同 worktree 并行；返回后由 ctx 生命周期销毁监听。
 */
export function createWriteGuard(ctx: Context, options: WriteGuardOptions = {}): void {
  const locks = new Map<string, Promise<void>>(), receipts = new WeakMap<ToolExecution, Receipt>(),
    warn = (message: string): void => { invoke(ctx.logger, 'warn', `orchestrator write-guard: ${message}`) }

  const withRootLock = async <T>(root: string, work: () => Promise<T>): Promise<T> => {
    const key = process.platform === 'win32' ? root.toLowerCase() : root, previous = locks.get(key) ?? Promise.resolve()
    let release: () => void = () => {}, gate = new Promise<void>(resolveGate => { release = resolveGate }), tail = previous.then(() => gate)
    locks.set(key, tail)
    await previous.catch(() => undefined)
    try { return await work() } finally {
      release()
      if (locks.get(key) === tail) locks.delete(key)
    }
  }

  const handleRoot = async (exec: ToolDispatchExecution, next: () => Promise<ToolExecutionResult>, preset: string): Promise<ToolExecutionResult> => {
    let origin: CallOrigin
    try { origin = originOf(ctx, exec, preset) } catch (error) {
      return failureResult(`编排后检不可用（工具未执行）：${describeError(error)}`, UNAVAILABLE_INFO)
    }
    return await withRootLock(origin.root, async () => {
      let start: CallStart
      try { start = startOf(origin, options) } catch (error) {
        invalidate(origin, warn)
        return failureResult(`编排后检不可用（工具未执行）：${describeError(error)}`, UNAVAILABLE_INFO)
      }
      let before: RepoSnapshot
      try { before = takeSnapshot(start.root) } catch (error) {
        invalidate(start, warn)
        return failureResult(`编排后检不可用（工具未执行）：before 快照失败：${describeError(error)}`, UNAVAILABLE_INFO)
      }
      let result: ToolExecutionResult | undefined, thrown: unknown
      try { result = await next() } catch (error) { thrown = error }
      const original = (): ToolExecutionResult => result ?? failureResult(`工具异常：${describeError(thrown)}`)
      let after: RepoSnapshot
      try { after = takeSnapshot(start.root) } catch (error) {
        invalidate(start, warn)
        receipts.set(exec, { kind: 'unavailable', text: formatUnavailable(`after 快照失败：${describeError(error)}`, result) })
        return original()
      }
      let headDeltaPaths: readonly string[]
      try { headDeltaPaths = headTreeDeltaPathsOf(start.root, before.headOid, after.headOid) } catch (error) {
        invalidate(start, warn)
        receipts.set(exec, { kind: 'unavailable', text: formatUnavailable(`HEAD 树差异读取失败：${describeError(error)}`, result) })
        return original()
      }
      const verified = verificationOf(exec, result, start.preset), writable = writableScopesOf(ctx, readStateAt(start.statePath), exec.agent), check = checkChanges(start, before, after, writable, headDeltaPaths)
      try { commitOutcome(start, check, Date.now(), verified, warn) } catch (error) {
        warn(`后检状态提交失败：${describeError(error)}`)
        invalidate(start, warn)
        receipts.set(exec, { kind: 'unavailable', text: formatUnavailable(`状态提交失败：${describeError(error)}`, result) })
        return original()
      }
      if (check.entries.length > 0) {
        receipts.set(exec, { kind: 'violation', text: formatViolation(start, check.entries, result, writable) })
        return original()
      }
      if (thrown !== undefined) throw thrown
      return result ?? failureResult('工具调用未返回结果')
    })
  }

  ctx.on('tools/execute', async (exec, next) => {
    const preset = presetOf(exec.agent)
    if (preset !== undefined && RESTRICTED_PROGRAM_PRESETS.has(preset) && PROGRAM_TOOLS.has(exec.name)) {
      return failureResult(
        `【编排权限】受限预设 ${preset} 不得直接调用程序执行工具 ${exec.name}；程序执行仅允许 orch-executor。`,
        PROGRAM_TOOL_DENIED_INFO,
      )
    }
    const deniedAction = preset !== undefined && isManagedPreset(preset) && exec.name === 'team_task_update' ? selfGrantAction(exec.arguments) : undefined
    if (deniedAction !== undefined && !isTeamLead(ctx, exec.agent)) {
      return failureResult(
        `【编排授权】受管子代理（${preset}）不得通过 team_task_update 的 ${String(deniedAction)} 自行认领任务或修改 write_scopes；写域只能由 Team Lead 通过官方任务板分配，无法确认 Lead 身份时按非 Lead 拒绝。`,
        { name: 'OrchestratorTeamWriteScopeDenied', code: 'ORCH_TEAM_WRITE_SCOPE_DENIED' },
      )
    }
    const navigation = await worktreeNavigationOf(ctx, exec)
    if (navigation !== undefined) return navigation
    if (exec.parent !== undefined) return await next()
    if (!isManagedPreset(preset)) return await next()
    if (READ_ONLY_TOOLS.has(exec.name)) return await next()
    return await handleRoot(exec, next, preset)
  })

  ctx.on('tools/post-execute', async (exec, result, next): Promise<PostToolDecision> => {
    const receipt = receipts.get(exec)
    if (receipt === undefined) return await next()
    receipts.delete(exec)
    return {
      kind: 'block', feedback: [...result.content, { type: 'text', text: receipt.text }],
      info: receipt.kind === 'violation' ? VIOLATION_INFO : UNAVAILABLE_INFO,
    }
  })
}
