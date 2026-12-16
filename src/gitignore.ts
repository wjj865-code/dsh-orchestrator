// 全局 git ignore 兜底：幂等追加 `.agents/` 与 `.dsh-orch/`，不修改用户 git 配置键。
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export interface EnsureIgnoreOptions {
  env?: NodeJS.ProcessEnv
  homeDir?: string
  /** 相对 core.excludesfile 的解析基准：Git 按调用时的检出根解析，必须传目标根而非宿主 cwd。 */
  baseDir?: string
}

export interface EnsureIgnoreResult {
  path: string
  appended: string[]
}

const RULES = ['.agents', '.dsh-orch'] as const
const GIT_TIMEOUT_MS = 10_000
const inFlight = new Map<string, Promise<EnsureIgnoreResult>>()

const describeError = (error: unknown): string => error instanceof Error ? error.message : String(error)
const errorCode = (error: unknown): unknown =>
  typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined

const equivalentsOf = (name: string): readonly string[] => [
  `${name}/`, name, `/${name}/`, `/${name}`, `**/${name}/`, `**/${name}`,
]
const POSITIVE_RULES = RULES.map(name => ({ name, forms: new Set(equivalentsOf(name)) }))

const expandHome = (path: string, homeDir: string): string => {
  if (path === '~') return homeDir
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homeDir, path.slice(2))
  return path
}

const configuredIgnorePath = (env: NodeJS.ProcessEnv, homeDir: string, baseDir: string): string => {
  const result = spawnSync('git', ['config', '--global', '--includes', '--type=path', '--get-all', 'core.excludesfile'], {
    env, encoding: 'utf8', timeout: GIT_TIMEOUT_MS, windowsHide: true,
  })
  if (result.error !== undefined) throw new Error(`读取全局 git ignore 配置失败：${result.error.message}`)
  if (result.status === 0) {
    const values = (result.stdout ?? '').split(/\r?\n/).map(line => line.trim()).filter(line => line !== '')
    const last = values.at(-1)
    if (last !== undefined) {
      return resolve(baseDir, expandHome(last, homeDir))
    }
  } else if (result.status !== 1) {
    throw new Error(`读取全局 git ignore 配置失败（git config 退出码 ${String(result.status)}）：${(result.stderr ?? '').trim()}`)
  }
  const xdg = env.XDG_CONFIG_HOME?.trim()
  return xdg !== undefined && xdg !== '' ? resolve(xdg, 'git', 'ignore') : join(homeDir, '.config', 'git', 'ignore')
}

const readExisting = (path: string): string => {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return ''
    throw new Error(`读取全局 git ignore 失败（${path}）：${describeError(error)}`)
  }
}

const ruleLinesOf = (text: string): Set<string> => new Set(text.split('\n').map(line => line.replace(/\r$/, '').replace(/[ \t]+$/, '')))

const ensureOnce = async (env: NodeJS.ProcessEnv, homeDir: string, baseDir: string): Promise<EnsureIgnoreResult> => {
  const path = configuredIgnorePath(env, homeDir, baseDir)
  const existing = readExisting(path)
  const withoutBom = existing.charCodeAt(0) === 0xfeff ? existing.slice(1) : existing
  const rules = ruleLinesOf(withoutBom)
  const missing = POSITIVE_RULES.filter(rule => ![...rule.forms].some(form => rules.has(form))).map(rule => rule.name)
  if (missing.length === 0) return { path, appended: [] }
  const eol = existing.includes('\r\n') ? '\r\n' : '\n'
  const prefix = existing !== '' && !existing.endsWith('\n') ? eol : ''
  const addition = `${prefix}${missing.map(rule => `${rule}/`).join(eol)}${eol}`
  try {
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, addition, 'utf8')
  } catch (error) {
    throw new Error(`写入全局 git ignore 失败（${path}）：${describeError(error)}`)
  }
  return { path, appended: missing.map(rule => `${rule}/`) }
}

/** 单进程内按环境单飞：同一全局配置的并发 ensure 共用一个写操作；不同环境互不阻塞。 */
export function ensureGlobalIgnore(options: EnsureIgnoreOptions = {}): Promise<EnsureIgnoreResult> {
  const env = options.env ?? process.env
  const homeDir = options.homeDir
    ?? (options.env === undefined ? homedir() : (options.env.HOME || options.env.USERPROFILE || homedir()))
  const baseDir = options.baseDir ?? process.cwd()
  const key = JSON.stringify([
    env.GIT_CONFIG_GLOBAL ?? '', env.GIT_CONFIG_COUNT ?? '', env.HOME ?? '', env.USERPROFILE ?? '',
    env.XDG_CONFIG_HOME ?? '', homeDir, process.cwd(), baseDir,
  ])
  const pending = inFlight.get(key)
  if (pending !== undefined) return pending
  const holder: { promise?: Promise<EnsureIgnoreResult> } = {}
  const tracked = ensureOnce(env, homeDir, baseDir).finally(() => {
    if (inFlight.get(key) === holder.promise) inFlight.delete(key)
  })
  holder.promise = tracked
  inFlight.set(key, tracked)
  return tracked
}
