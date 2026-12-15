// 运行期探测 dsh-auto-memory 是否已加载。宿主 loader 形状随版本漂移，按 duck-typing 取；
// 拿不到条目时回退模块解析（安装期依赖已声明，解析成功即视为可用）。任何异常都收敛为「未加载」。
import { createRequire } from 'node:module'
import type { Context, LoaderEntry } from './context.ts'

const PACKAGE = 'dsh-auto-memory'
const WRAPPER = '@wjj865-code/dsh-orchestrator/auto-memory'

const entriesOf = (ctx: Context): Iterable<LoaderEntry> | undefined => {
  try {
    return ctx.loader?.entries?.()
  } catch {
    return undefined
  }
}

export function autoMemoryLoaded(ctx: Context): boolean {
  const entries = entriesOf(ctx)
  if (entries !== undefined) {
    return Array.from(entries).some(entry => entry.options?.name === PACKAGE || entry.options?.name === WRAPPER)
  }
  try {
    createRequire(import.meta.url).resolve(PACKAGE)
    return true
  } catch {
    return false
  }
}
