// 测试共享夹具：临时目录与最小宿主 ctx。
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '../src/context.ts'

/** 建一个隔离临时目录并返回路径。 */
export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix))
}

/** 单测只构造用到的成员，在入口处收成官方 Context；不要给每个模块再造一套 ctx 接口。 */
export const asContext = (fake: object): Context => fake as unknown as Context
