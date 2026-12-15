// 执行后写域守卫（唯一规则源）：四受管子代理的根调用前后用 Git 语义快照比较净变化。
// 越界或只读时由 tools/post-execute 把调用改成失败（工具已执行，改动不回滚）；协调者、助理与未知角色直接透传。
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, lstatSync, mkdirSync, readFileSync, readlinkSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { PostToolDecision, ToolDispatchExecution, ToolErrorInfo, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import type { Context } from './context.ts'
import { workingDirectoryOf } from './context.ts'
import {
  evidenceFileForRoot, findRepoRoot, findStateRoot, readStateAt, stateFileForRoot, updateStateAt, violationsFileForRoot,
} from './state.ts'
import type { Evidence, OrchState, Violation, WriteScope } from './state.ts'

export const COORDINATOR_PRESET = 'orch-coordinator'
export const EXECUTOR_PRESET = 'orch-executor'
export const VERIFIER_PRESET = 'orch-verifier'
export const MANAGED_PRESETS: ReadonlySet<string> = new Set(['orch-explorer', 'orch-planner', EXECUTOR_PRESET, VERIFIER_PRESET])
export const isManagedPreset = (preset: string | undefined): preset is string =>
  preset !== undefined && MANAGED_PRESETS.has(preset)

const MAX_EVIDENCE = 50
const MAX_VIOLATIONS = 50
const GIT_TIMEOUT_MS = 10_000
const INFRA_DIR = '.dsh-orch'
const VIOLATION_INFO: ToolErrorInfo = { name: 'OrchestratorWriteViolation', code: 'ORCH_WRITE_VIOLATION' }
const UNAVAILABLE_INFO: ToolErrorInfo = { name: 'OrchestratorPostcheckUnavailable', code: 'ORCH_POSTCHECK_UNAVAILABLE' }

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

export const presetOf = (agent: GuardAgent | undefined): string | undefined => {
  const value = agent?.session?.header?.agentPreset
  return typeof value === 'string' && value !== '' ? value : undefined
}

export const cwdOf = (agent: GuardAgent | undefined): string => {
  const value = agent?.session?.header?.cwd
  return typeof value === 'string' && value !== '' ? value : process.cwd()
}

/** 写域按仓库根登记。保持旧版并集语义：命中的 preset 默认与 agentId 精确条目都生效。 */
export const effectiveScopes = (state: OrchState, preset: string | undefined, agentId: string | undefined): WriteScope[] =>
  state.active
    ? state.writeScopes.filter(scope =>
      (scope.agentPreset === undefined || scope.agentPreset === preset)
      && (scope.agentId === undefined || scope.agentId === agentId))
    : []

export const writablePathsOf = (scopes: readonly WriteScope[]): string[] => [...new Set(scopes.flatMap(scope => scope.paths))]

const normalizeCase = (path: string): string => process.platform === 'win32' ? path.toLowerCase() : path
const pathWithin = (base: string, target: string): boolean => {
  const rel = relative(normalizeCase(base), normalizeCase(target))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}
const scopeAllows = (root: string, scopePath: string, relPath: string): boolean =>
  pathWithin(isAbsolute(scopePath) ? resolve(scopePath) : resolve(root, scopePath), resolve(root, relPath))

const describeError = (error: unknown): string => error instanceof Error ? error.message : String(error)

const git = (root: string, args: readonly string[], input?: string): { status: number; stdout: string; stderr: string } => {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'utf8', input, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  })
  if (result.error !== undefined) throw new Error(`git ${args[0] ?? ''} 启动失败：${result.error.message}`)
  return { status: result.status ?? -1, stdout: result.stdout ?? '', stderr: result.stderr ?? '' }
}

const revOrNull = (root: string, ref: string): string | null => {
  const result = git(root, ['rev-parse', '-q', '--verify', ref])
  if (result.status === 0) return result.stdout.trim()
  if (result.status === 1 || result.status === 128) return null
  throw new Error(`git rev-parse ${ref} 失败：${result.stderr.trim()}`)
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

interface RepoSnapshot {
  /** 计入受管的脏/未跟踪路径 → Git 状态头 + 内容指纹（已剔除 ignore 命中与插件产物）。 */
  readonly paths: ReadonlyMap<string, string>
  readonly headRef: string | null
  readonly headOid: string | null
  readonly index: string
  readonly mainTip: string | null
  readonly masterTip: string | null
}

/** 只读 Git 语义快照：status 的 XY 覆盖 index 与工作区状态；ignore 命中与插件自身产物目录不计入受管改动。 */
const takeSnapshot = (root: string): RepoSnapshot => {
  const status = git(root, ['status', '--porcelain=v2', '-z', '--no-renames', '--untracked-files=all'])
  if (status.status !== 0) throw new Error(`git status 失败：${status.stderr.trim()}`)
  const parsed: Array<{ path: string; header: string }> = []
  for (const record of status.stdout.split('\0')) {
    if (record === '') continue
    if (record.startsWith('? ')) { parsed.push({ path: record.slice(2), header: '??' }); continue }
    const pathIndex = record.startsWith('1 ') ? 8 : record.startsWith('u ') ? 10 : undefined
    if (pathIndex === undefined) throw new Error(`git status 条目无法识别：${record.slice(0, 16)}`)
    const fields = record.split(' ')
    if (fields.length <= pathIndex) throw new Error('git status 条目格式异常')
    parsed.push({ path: fields.slice(pathIndex).join(' '), header: fields.slice(0, pathIndex).join(' ') })
  }
  const checked = git(root, ['check-ignore', '--no-index', '-z', '--stdin'], parsed.map(item => `${item.path}\0`).join(''))
  if (checked.status !== 0 && checked.status !== 1) throw new Error(`git check-ignore 失败：${checked.stderr.trim()}`)
  const ignored = new Set(checked.stdout.split('\0'))
  const paths = new Map<string, string>()
  for (const item of parsed) {
    if (ignored.has(item.path) || item.path.split('/').includes(INFRA_DIR)) continue
    paths.set(item.path, `${item.header} ${fingerprintOf(resolve(root, item.path))}`)
  }
  const head = git(root, ['symbolic-ref', '-q', 'HEAD'])
  if (head.status !== 0 && head.status !== 1) throw new Error(`git symbolic-ref 失败：${head.stderr.trim()}`)
  const index = git(root, ['ls-files', '--stage', '-z'])
  if (index.status !== 0) throw new Error(`git ls-files 失败：${index.stderr.trim()}`)
  return {
    paths,
    headRef: head.status === 0 && head.stdout.trim() !== '' ? head.stdout.trim() : null,
    headOid: revOrNull(root, 'HEAD'),
    index: createHash('sha256').update(index.stdout).digest('hex'),
    mainTip: revOrNull(root, 'refs/heads/main'),
    masterTip: revOrNull(root, 'refs/heads/master'),
  }
}

const isProtectedRef = (ref: string | null): boolean => ref === 'refs/heads/main' || ref === 'refs/heads/master'

interface CallStart {
  readonly root: string
  readonly stateRoot: string
  readonly statePath: string
  readonly preset: string
  readonly agentId: string | undefined
  readonly writable: readonly string[]
  readonly protectionOn: boolean
  readonly active: boolean
}
type CallOrigin = Omit<CallStart, 'writable' | 'protectionOn' | 'active'>

interface CheckResult {
  readonly changed: boolean
  readonly entries: readonly { readonly path: string; readonly reason: string }[]
}

/** 对比前后快照：受管路径按写域判定；只读时 Git 状态变化也是违规；保护分支只认 main/master。 */
const checkChanges = (start: CallStart, before: RepoSnapshot, after: RepoSnapshot): CheckResult => {
  const entries: Array<{ path: string; reason: string }> = []
  const onProtected = start.protectionOn && (isProtectedRef(before.headRef) || isProtectedRef(after.headRef))
  const add = (path: string, reasons: string[]): void => {
    if (reasons.length > 0) entries.push({ path, reason: reasons.join(', ') })
  }
  let changed = false
  for (const path of new Set([...before.paths.keys(), ...after.paths.keys()])) {
    if (before.paths.get(path) === after.paths.get(path)) continue
    changed = true
    const reasons: string[] = []
    if (!start.writable.some(scopePath => scopeAllows(start.root, scopePath, path))) reasons.push('outside-scope')
    if (onProtected) reasons.push('protected-branch')
    add(path, reasons)
  }
  const fields: ReadonlyArray<readonly [path: string, changed: boolean, protectedField: boolean]> = [
    ['HEAD', before.headRef !== after.headRef || before.headOid !== after.headOid, onProtected],
    ['index', before.index !== after.index, onProtected],
    ['refs/heads/main', before.mainTip !== after.mainTip, true],
    ['refs/heads/master', before.masterTip !== after.masterTip, true],
  ]
  const readonly = start.writable.length === 0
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
  const args = exec.arguments !== null && typeof exec.arguments === 'object' ? exec.arguments as Record<string, unknown> : undefined
  const command = args?.command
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

const formatViolation = (start: CallStart, entries: CheckResult['entries'], result: ToolExecutionResult | undefined): string => [
  '【编排写域后检】发现越界改动：工具已执行，改动未回滚。',
  `原工具结果：${statusText(result)}。`,
  `角色：${start.preset}${start.agentId === undefined ? '' : `（${start.agentId}）`}。`,
  `有效写域：${start.writable.length === 0 ? '只读（无有效写域）' : start.writable.join('、')}。`,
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
  const latest = readStateAt(start.statePath)
  const invalidated = check.changed || check.entries.length > 0
  let next = invalidated
    ? { ...latest, evidence: staleAll(latest.evidence), lastWriteAt: now }
    : latest
  const added: Evidence | undefined = verifiedCommand !== undefined && !invalidated && latest.active && start.active
    ? { command: verifiedCommand, at: now, exitCode: 0, stale: false } : undefined
  if (added !== undefined) next = { ...next, evidence: [...next.evidence, added].slice(-MAX_EVIDENCE) }
  const agent = start.agentId === undefined ? start.preset : `${start.preset}（${start.agentId}）`
  const violations: Violation[] = [...new Set(check.entries.map(entry => entry.reason))].map(reason => ({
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
  const root = findRepoRoot(cwd)
  const stateRoot = findStateRoot(cwd)
  const id = exec.agent?.id
  return { root, stateRoot, statePath: stateFileForRoot(stateRoot), preset, agentId: typeof id === 'string' && id !== '' ? id : undefined }
}

const startOf = (origin: CallOrigin, options: WriteGuardOptions): CallStart => {
  const state = readStateAt(origin.statePath)
  const protect = options.protectDefaultBranch?.() ?? true
  return {
    ...origin, active: state.active, writable: writablePathsOf(effectiveScopes(state, origin.preset, origin.agentId)),
    protectionOn: state.active && (protect || state.requireWorktreeOnParallel),
  }
}

/**
 * 注册执行后写域守卫：tools/execute 负责串行、快照与提交，tools/post-execute 负责把违规/后检不可用改成失败。
 * 每个真实检出根一条 promise 队列，不同 worktree 并行；返回后由 ctx 生命周期销毁监听。
 */
export function createWriteGuard(ctx: Context, options: WriteGuardOptions = {}): void {
  const locks = new Map<string, Promise<void>>()
  const receipts = new WeakMap<ToolExecution, Receipt>()
  const warn = (message: string): void => { try { ctx.logger?.warn?.(`orchestrator write-guard: ${message}`) } catch { /* 忽略 */ } }

  const withRootLock = async <T>(root: string, work: () => Promise<T>): Promise<T> => {
    const key = process.platform === 'win32' ? root.toLowerCase() : root
    const previous = locks.get(key) ?? Promise.resolve()
    let release: () => void = () => {}
    const gate = new Promise<void>(resolveGate => { release = resolveGate })
    const tail = previous.then(() => gate)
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
      let result: ToolExecutionResult | undefined
      let thrown: unknown
      try { result = await next() } catch (error) { thrown = error }
      const original = (): ToolExecutionResult => result ?? failureResult(`工具异常：${describeError(thrown)}`)
      let after: RepoSnapshot
      try { after = takeSnapshot(start.root) } catch (error) {
        invalidate(start, warn)
        receipts.set(exec, { kind: 'unavailable', text: formatUnavailable(`after 快照失败：${describeError(error)}`, result) })
        return original()
      }
      const verified = verificationOf(exec, result, start.preset)
      const check = checkChanges(start, before, after)
      try { commitOutcome(start, check, Date.now(), verified, warn) } catch (error) {
        warn(`后检状态提交失败：${describeError(error)}`)
        invalidate(start, warn)
        receipts.set(exec, { kind: 'unavailable', text: formatUnavailable(`状态提交失败：${describeError(error)}`, result) })
        return original()
      }
      if (check.entries.length > 0) {
        receipts.set(exec, { kind: 'violation', text: formatViolation(start, check.entries, result) })
        return original()
      }
      if (thrown !== undefined) throw thrown
      return result ?? failureResult('工具调用未返回结果')
    })
  }

  ctx.on('tools/execute', async (exec, next) => {
    if (exec.parent !== undefined) return await next()
    const preset = presetOf(exec.agent)
    return isManagedPreset(preset) ? await handleRoot(exec, next, preset) : await next()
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
