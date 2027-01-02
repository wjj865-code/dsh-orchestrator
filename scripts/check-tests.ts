// 测试卫生门禁：测试不跳过、不占位、不读仓库源码文本做实现锁。
//
// 为什么需要它：上一轮测试精简里，最难删的不是重复用例，而是「读源码文本断言实现」的用例。
// 它们在函数改名或模块拆分时变红，却对用户可观察行为一无所证。这里把最客观的两类挡住：
//   1. `test.skip` / `test.only` / `it.skip` / `it.only` / `describe.skip` / `describe.only` 与 TODO/FIXME 注释占位；
//   2. 读取 `src/`、`skills/`、`cordis.patch.yml` 文本的用例，除非它在 SOURCE_TEXT_READERS 白名单里
//      （只收「用户可见键/字节/路径的最便宜守卫」，例如 cordis 挂载结构）。
// 重复证明、合并场景、断言强弱仍靠人工按 owner 与证据判断，见 docs/testing.md。
//
// 用法：`node scripts/check-tests.ts`（有问题退出码 1）；`pnpm run check:tests`（pretest 会跑）。
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'

import { ROOT, isMainModule } from './lib.ts'

/** 允许读取仓库源码文本的测试文件（仓库相对路径）。 */
export const SOURCE_TEXT_READERS: readonly string[] = ['test/platform/cordis-patch-yaml.test.ts']

const SKIP_CALLS = /\b(?:test|it|describe)\.(?:skip|only)\s*\(/g
const PLACEHOLDER_COMMENT = /^\s*(?:\/\/|\*|\/\*).*\b(?:TODO|FIXME)\b/
const READ_CALLS = /\b(?:readFileSync|readFile|createReadStream)\s*\(/g
const SOURCE_PATH = /(?:\bsrc\/|\bskills\/|cordis\.patch)/

/** 取出 `read*(` 调用的实参片段（跨行、跳过嵌套括号与字符串），取不到时返回空串。 */
function callArgument(text: string, openIndex: number): string {
  let depth = 0
  let quote = ''
  for (let index = openIndex; index < text.length; index += 1) {
    const char = text[index]
    if (quote !== '') {
      if (char === '\\') { index += 1; continue }
      if (char === quote) quote = ''
      continue
    }
    if (char === '\'' || char === '"' || char === '`') { quote = char; continue }
    if (char === '(') { depth += 1; continue }
    if (char === ')') {
      depth -= 1
      if (depth === 0) return text.slice(openIndex + 1, index)
    }
  }
  return ''
}

/** 纯函数：测试文件（路径 + 文本）→ 卫生问题清单（空数组 = 通过）。 */
export function collectTestHygieneProblems(files: ReadonlyArray<{ path: string; text: string }>): string[] {
  const problems: string[] = []
  for (const file of files) {
    file.text.split('\n').forEach((line, index) => {
      const at = `${file.path}:${index + 1}`
      if (SKIP_CALLS.test(line)) problems.push(`${at} 跳过了用例（test/it/describe 的 skip/only）：无法验证的路径要么实现，要么在报告里标为未验证`)
      SKIP_CALLS.lastIndex = 0
      if (PLACEHOLDER_COMMENT.test(line)) problems.push(`${at} 留了 TODO/FIXME 占位`)
    })
    if (SOURCE_TEXT_READERS.includes(file.path)) continue
    for (const match of file.text.matchAll(READ_CALLS)) {
      const argument = callArgument(file.text, match.index + match[0].length - 1)
      if (!SOURCE_PATH.test(argument)) continue
      const line = file.text.slice(0, match.index).split('\n').length
      problems.push(`${file.path}:${line} 读取仓库源码文本做实现锁：改为断言用户可观察的行为；确需守卫用户可见键/字节/路径时把文件加入 SOURCE_TEXT_READERS`)
    }
  }
  return problems
}

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) walk(path, out)
    else if (/\.test\.(?:ts|js)$/.test(entry.name)) out.push(path)
  }
}

/** 仓库里的测试文件：`test/**` 与 `packages/*\/test/**`。 */
export function testFiles(root: string = ROOT): Array<{ path: string; text: string }> {
  const files: string[] = []
  walk(join(root, 'test'), files)
  for (const entry of readdirSync(join(root, 'packages'), { withFileTypes: true })) {
    if (entry.isDirectory()) walk(join(root, 'packages', entry.name, 'test'), files)
  }
  return files.sort().map(path => ({ path: relative(root, path).split(sep).join('/'), text: readFileSync(path, 'utf8') }))
}

function main(): void {
  const files = testFiles()
  const problems = collectTestHygieneProblems(files)
  if (problems.length > 0) {
    console.error(`测试卫生检查未通过（${problems.length} 处）：`)
    for (const problem of problems) console.error(`- ${problem}`)
    process.exitCode = 1
    return
  }
  console.log(`测试卫生检查通过：${files.length} 个测试文件无 skip/only/TODO 占位，白名单外无源码文本读取。`)
}

if (isMainModule(import.meta.url)) main()
