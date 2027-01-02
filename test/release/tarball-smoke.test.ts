// 发布冒烟：把当前工作树按 `files` 真实打包，解包后验证「安装态」——不是验证源码树。
import test from 'node:test'
import assert from 'node:assert/strict'; import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT } from '../../scripts/lib.ts'
interface PackedFile { path: string; size: number }; interface PackResult { filename: string; files: PackedFile[] }
interface Unpacked { dir: string; pkg: Record<string, unknown>; paths: Set<string>; cleanup: () => void }
/** `files` 白名单下必须真实出现在 tarball 里的公开入口与资产（内部模块拆分不在本清单内）。 */
const REQUIRED_PACKED = ['package.json', '.dsh-package-root', 'lib/src/index.js', 'lib/preset-tools.js', 'lib/src/roles/assistant.js', 'lib/src/roles/report-write.js', 'lib/src/host/cabin.js', 'lib/src/sentinel/sentinel-plugin.js', 'lib/src/sentinel/sentinel-surface.js', 'dist/client.js', 'cordis.patch.yml', 'locale/zh.json', 'locale/en.json', 'icon.svg'] as const
const TEMP_PARENT = join(ROOT, 'node_modules')
function packAndUnpack(): Unpacked {
  assert.ok(existsSync(join(ROOT, 'lib/src/index.js')), '缺少 lib/：先跑 pnpm run build:server 再跑发布冒烟')
  const work = mkdtempSync(join(TEMP_PARENT, '.pack-smoke-')); const tarballDir = join(work, 'tarball'); const extractDir = join(work, 'unpacked')
  mkdirSync(tarballDir, { recursive: true }); mkdirSync(extractDir, { recursive: true })
  const packed = spawnSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', tarballDir], { cwd: ROOT, encoding: 'utf8', shell: process.platform === 'win32' })
  assert.equal(packed.status, 0, `npm pack 失败：${packed.stderr}`)
  const results: unknown = JSON.parse(packed.stdout)
  assert.ok(Array.isArray(results) && results.length === 1, 'npm pack --json 应只产出一个 tarball')
  const result = results[0] as PackResult; assert.equal(typeof result.filename, 'string')
  // 用相对路径 + cwd：Windows 的 GNU tar 会把 `C:\...` 当成 `host:path` 远程归档（Cannot connect to C:）。
  execFileSync('tar', ['-xzf', join('tarball', result.filename), '-C', 'unpacked'], { cwd: work })
  const dir = join(extractDir, 'package'); const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as Record<string, unknown>
  return { dir, pkg, paths: new Set(result.files.map(file => file.path)), cleanup: () => rmSync(work, { recursive: true, force: true }) }
}
const unpacked = packAndUnpack(); test.after(() => unpacked.cleanup())
/** 递归列出包内相对路径（tarball 里不会出现 node_modules）。 */
function walk(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory() ? walk(join(dir, entry.name), `${prefix}${entry.name}/`) : [`${prefix}${entry.name}`])
}
test('tarball 必备资产齐全（`files` 白名单真正生效）', () => {
  for (const path of REQUIRED_PACKED) assert.ok(unpacked.paths.has(path), `tarball 缺少 ${path}`)
  assert.equal(unpacked.paths.has('src/index.ts') || unpacked.paths.has('index.ts'), false, '源码 src/ 与旧入口 index.ts 不应随包发布（只发编译产物 lib/src/）')
})
test('`exports`/`main`/bundle 目标都在 tarball 里', () => {
  const { pkg, paths } = unpacked; assert.equal(pkg.main, './lib/src/index.js')
  for (const [key, target] of Object.entries(pkg.exports as Record<string, unknown>)) {
    if (key === './locale/*.json') { for (const locale of ['zh.json', 'en.json']) assert.ok(paths.has(`locale/${locale}`), `locale 目标缺失：locale/${locale}`); continue }
    assert.equal(typeof target, 'string', `exports[${key}] 应是字符串目标`)
    const path = String(target).replace(/^\.\//, ''); assert.ok(paths.has(path), `exports[${key}] 指向未打包文件：${path}`)
  }
  const dsh = pkg.dsh as { bundle?: { patch?: string } }
  assert.ok(dsh.bundle?.patch !== undefined && paths.has(dsh.bundle.patch.replace(/^\.\//, '')))
})
test('`files` 必备资产与根标记进包，依赖里没有 workspace 协议', () => {
  const files = unpacked.pkg.files as string[]
  for (const required of ['lib/', 'dist/', 'skills/', '.dsh-package-root', 'cordis.patch.yml']) assert.ok(files.includes(required), `files 白名单缺少 ${required}`)
  const deps = { ...(unpacked.pkg.dependencies as Record<string, string> | undefined), ...(unpacked.pkg.devDependencies as Record<string, string> | undefined) }
  assert.deepEqual(Object.entries(deps).filter(([, range]) => typeof range === 'string' && range.startsWith('workspace:')), [], '发布包不能依赖 workspace: 协议')
})
test('随包 `lib/**` 的相对 import 全部在包内闭合', () => {
  const missing: string[] = []
  for (const path of unpacked.paths) {
    if (!path.startsWith('lib/') || !path.endsWith('.js')) continue
    const source = readFileSync(join(unpacked.dir, path), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    for (const match of source.matchAll(/(?:from\s*|import\s*\(\s*)['"](\.[^'"]+)['"]/g)) {
      const specifier = match[1]; if (specifier === undefined) continue
      const resolved = resolve(unpacked.dir, path, '..', specifier)
      if (!resolved.startsWith(resolve(unpacked.dir)) || !existsSync(resolved)) missing.push(`${path} → ${specifier}`)
    }
  }
  assert.deepEqual(missing, [], `发布闭包断裂：${missing.join('、')}`)
})
test('安装态入口 / preset-tools / 角色插件都可加载，导出与 inject 与发布契约一致', async () => {
  const load = async (path: string): Promise<Record<string, unknown>> => import(pathToFileURL(join(unpacked.dir, path)).href) as Promise<Record<string, unknown>>
  const main = await load('lib/src/index.js')
  assert.deepEqual([typeof main.apply, main.name, main.inject], ['function', 'dsh-orchestrator', ['tools', 'systemPrompt']])
  assert.equal((main.kernelConfigSchema as { parse: (raw: unknown) => { protectDefaultBranch: boolean } }).parse({}).protectDefaultBranch, true)
  assert.equal(typeof (await load('lib/preset-tools.js')).apply, 'function')
  const reportWrite = await load('lib/src/roles/report-write.js')
  assert.deepEqual([typeof reportWrite.apply, reportWrite.name, reportWrite.inject], ['function', 'dsh-orchestrator-report-write', ['tools']])
  const assistant = await load('lib/src/roles/assistant.js')
  assert.deepEqual([typeof assistant.apply, assistant.inject], ['function', ['tools', 'sessionController', 'workspaceRegistry']])
  const cabin = await load('lib/src/host/cabin.js')
  assert.deepEqual([typeof cabin.apply, cabin.inject], ['function', ['workspaceRegistry']])
  const sentinel = await load('lib/src/sentinel/sentinel-plugin.js')
  assert.deepEqual([typeof sentinel.apply, sentinel.name, sentinel.inject], ['function', 'dsh-orchestrator-sentinel', []])
})
test('随包技能目录非空、源码子树不残留旧运行时', () => {
  assert.ok(readdirSync(join(unpacked.dir, 'skills')).length > 0)
  for (const group of ['coordinator', 'planner', 'worker', 'principles', 'workflows']) {
    const nested = readdirSync(join(unpacked.dir, 'skills', group)); assert.ok(nested.length > 0, `技能组 ${group} 不能为空`)
    for (const child of nested) assert.ok(statSync(join(unpacked.dir, 'skills', group, child, 'SKILL.md')).isFile(), `技能 ${group}/${child} 缺 SKILL.md`)
  }
  const packed = walk(unpacked.dir)
  assert.deepEqual(packed.filter(path => path.startsWith('packages/') || path.startsWith('packs/')), [], '旧 packages/** 与 packs/ 不应再进包')
  assert.ok(packed.includes('dist/client.js'), '客户端入口 dist/client.js 必须随包发布')
})
