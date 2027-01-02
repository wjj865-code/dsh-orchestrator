// 测试共享夹具：临时目录与最小宿主 ctx。
import { mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '../src/host/context.ts'

/** 建一个隔离临时目录并返回路径。 */
export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** 单测只构造用到的成员，在入口处收成官方 Context；不要给每个模块再造一套 ctx 接口。 */
export const asContext = (fake: object): Context => fake as unknown as Context

export interface IsolatedGitEnv {
  root: string
  home: string
  gitConfigGlobal: string
  xdgConfigHome: string
  ignoreFile: string
}

/** 临时 HOME / GIT_CONFIG_GLOBAL / XDG_CONFIG_HOME：全局 ignore 写入只落临时目录，绝不碰真实 ~。 */
export async function withIsolatedGitEnv<T>(work: (env: IsolatedGitEnv) => Promise<T> | T): Promise<T> {
  const root = tempDir('orch-git-env-')
  const home = join(root, 'home')
  const xdgConfigHome = join(home, '.config')
  mkdirSync(xdgConfigHome, { recursive: true })
  const env: IsolatedGitEnv = {
    root, home, xdgConfigHome,
    gitConfigGlobal: join(root, 'gitconfig'),
    ignoreFile: join(xdgConfigHome, 'git', 'ignore'),
  }
  const keys = ['HOME', 'USERPROFILE', 'GIT_CONFIG_GLOBAL', 'XDG_CONFIG_HOME'] as const
  const saved = new Map(keys.map(key => [key, process.env[key]]))
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.GIT_CONFIG_GLOBAL = env.gitConfigGlobal
  process.env.XDG_CONFIG_HOME = xdgConfigHome
  try {
    return await work(env)
  } finally {
    for (const key of keys) {
      const value = saved.get(key)
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}
