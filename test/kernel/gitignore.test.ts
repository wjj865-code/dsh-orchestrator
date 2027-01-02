import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ensureGlobalIgnore } from '../../src/guard/gitignore.ts'
import { tempDir } from '../helpers.ts'

const isolated = () => {
  const root = tempDir('orch-gitignore-')
  const home = join(root, 'home')
  const xdg = join(root, 'xdg')
  const config = join(root, 'gitconfig')
  mkdirSync(home, { recursive: true })
  const env: NodeJS.ProcessEnv = {
    ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: config,
  }
  delete env.GIT_CONFIG_COUNT
  return { root, home, xdg, config, env, ignoreFile: join(xdg, 'git', 'ignore') }
}

const writeConfig = (path: string, body: string): void => { writeFileSync(path, body, 'utf8') }
const occurrenceCount = (text: string, needle: string): number => text.split(needle).length - 1
const configPath = (path: string): string => path.replaceAll('\\', '/')
const runGit = (cwd: string, args: readonly string[], env: NodeJS.ProcessEnv) =>
  spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env, windowsHide: true })
const initRepo = (dir: string, env: NodeJS.ProcessEnv): void => {
  mkdirSync(dir, { recursive: true })
  assert.equal(runGit(dir, ['init', '-q', '-b', 'main'], env).status, 0)
  assert.equal(runGit(dir, ['config', 'user.email', 'test@example.com'], env).status, 0)
  assert.equal(runGit(dir, ['config', 'user.name', 'test'], env).status, 0)
  writeFileSync(join(dir, 'README.md'), '# repo\n', 'utf8')
  assert.equal(runGit(dir, ['add', 'README.md'], env).status, 0)
  assert.equal(runGit(dir, ['commit', '-q', '-m', 'init'], env).status, 0)
}
const ignoredByGit = (dir: string, env: NodeJS.ProcessEnv, probe: string): boolean =>
  runGit(dir, ['check-ignore', '--no-index', '-q', probe], env).status === 0

test('未配置 core.excludesfile：回落 $XDG_CONFIG_HOME/git/ignore，追加缺失规则后顺序调用幂等且不写 git 配置键', async () => {
  const f = isolated()
  const result = await ensureGlobalIgnore({ env: f.env, homeDir: f.home })
  assert.equal(result.path, resolve(f.xdg, 'git', 'ignore'))
  assert.deepEqual(result.appended, ['.agents/', '.dsh-orch/'])
  assert.equal(readFileSync(f.ignoreFile, 'utf8'), '.agents/\n.dsh-orch/\n')
  assert.equal(existsSync(f.config), false, '不得创建或改写 git config 键')
  const before = readFileSync(f.ignoreFile)
  const second = await ensureGlobalIgnore({ env: f.env, homeDir: f.home })
  assert.deepEqual(second.appended, [])
  assert.equal(second.path, result.path)
  assert.deepEqual(readFileSync(f.ignoreFile), before)
})

test('未配置且没有 XDG_CONFIG_HOME：回落 ~/.config/git/ignore', async () => {
  const f = isolated()
  const env = { ...f.env }
  delete env.XDG_CONFIG_HOME
  const result = await ensureGlobalIgnore({ env, homeDir: f.home })
  const expected = join(f.home, '.config', 'git', 'ignore')
  assert.equal(result.path, expected)
  assert.equal(readFileSync(expected, 'utf8'), '.agents/\n.dsh-orch/\n')
  assert.equal(existsSync(f.config), false)
})

test('读取 core.excludesfile：--global --includes --type=path 多值取最后非空，支持 ~ 与带空格的绝对路径，配置原文不变', async () => {
  const f = isolated()
  const homeTarget = join(f.home, 'my config', 'ignore')
  writeConfig(f.config, [
    '[core]',
    '\texcludesfile = ' + configPath(join(f.root, 'first-ignore')),
    '\texcludesfile = ',
    '\texcludesfile = ~/my config/ignore',
    '',
  ].join('\n'))
  const configBefore = readFileSync(f.config)
  const viaHome = await ensureGlobalIgnore({ env: f.env, homeDir: f.home })
  assert.equal(viaHome.path, resolve(homeTarget))
  assert.equal(readFileSync(homeTarget, 'utf8'), '.agents/\n.dsh-orch/\n')
  assert.equal(existsSync(join(f.root, 'first-ignore')), false, '前面的值不是生效路径')
  assert.deepEqual(readFileSync(f.config), configBefore)

  const g = isolated()
  const absoluteTarget = join(g.root, 'custom dir', 'global ignore')
  writeConfig(g.config, `[core]\n\texcludesfile = ${configPath(absoluteTarget)}\n`)
  const viaAbsolute = await ensureGlobalIgnore({ env: g.env, homeDir: g.home })
  assert.equal(viaAbsolute.path, resolve(absoluteTarget))
  assert.equal(readFileSync(absoluteTarget, 'utf8'), '.agents/\n.dsh-orch/\n')
  assert.equal(existsSync(g.ignoreFile), false, '配置了自定义路径时不写 XDG 默认文件')
})

test('正向等价规则视为已有：p/、p、/p/、/p、**/p/、**/p 都不重复追加，注释与负向规则不算已有但仍保留', async () => {
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ['.agents/', '.dsh-orch/'],
    ['.agents', '.dsh-orch'],
    ['/.agents/', '/.dsh-orch/'],
    ['/.agents', '/.dsh-orch'],
    ['**/.agents/', '**/.dsh-orch/'],
    ['**/.agents', '**/.dsh-orch'],
  ]
  for (const [agentsRule, orchRule] of pairs) {
    const f = isolated()
    const original = `# keep this comment\nother-rule/\n${agentsRule}\n${orchRule}\n`
    mkdirSync(resolve(f.ignoreFile, '..'), { recursive: true })
    writeFileSync(f.ignoreFile, original, 'utf8')
    const result = await ensureGlobalIgnore({ env: f.env, homeDir: f.home })
    assert.deepEqual(result.appended, [], `${agentsRule} / ${orchRule} 应视为已有`)
    assert.equal(readFileSync(f.ignoreFile, 'utf8'), original)
  }

  const negative = isolated()
  const original = '# .agents/\n!.dsh-orch/\nother-rule\n'
  mkdirSync(resolve(negative.ignoreFile, '..'), { recursive: true })
  writeFileSync(negative.ignoreFile, original, 'utf8')
  const result = await ensureGlobalIgnore({ env: negative.env, homeDir: negative.home })
  assert.deepEqual(result.appended, ['.agents/', '.dsh-orch/'])
  const after = readFileSync(negative.ignoreFile, 'utf8')
  assert.ok(after.startsWith(original), '原注释、负向规则与其他规则逐字节保留')
  assert.equal(after, `${original}.agents/\n.dsh-orch/\n`)
})

test('只追加缺失规则：保留 BOM、CRLF、无尾换行、注释、其他规则与负向规则，并按原换行风格续写', async () => {
  const f = isolated()
  mkdirSync(resolve(f.ignoreFile, '..'), { recursive: true })
  const original = '\uFEFF# keep\r\nother-rule\r\n!.agents/\r\nlast-no-newline'
  writeFileSync(f.ignoreFile, original, 'utf8')
  const before = readFileSync(f.ignoreFile)
  const result = await ensureGlobalIgnore({ env: f.env, homeDir: f.home })
  assert.deepEqual(result.appended, ['.agents/', '.dsh-orch/'])
  const after = readFileSync(f.ignoreFile)
  assert.deepEqual(after.subarray(0, before.length), before, '已有字节逐字节不变（含 BOM 与 CRLF）')
  assert.equal(after.subarray(before.length).toString('utf8'), '\r\n.agents/\r\n.dsh-orch/\r\n')
  assert.deepEqual([...after.subarray(0, 3)], [0xef, 0xbb, 0xbf])

  const g = isolated()
  mkdirSync(resolve(g.ignoreFile, '..'), { recursive: true })
  writeFileSync(g.ignoreFile, 'other/\n', 'utf8')
  await ensureGlobalIgnore({ env: g.env, homeDir: g.home })
  assert.equal(readFileSync(g.ignoreFile, 'utf8'), 'other/\n.agents/\n.dsh-orch/\n')
})

test('同进程并发 ensure 单飞：同一环境并发与后续顺序调用均只追加一次', async () => {
  const f = isolated()
  const results = await Promise.all(Array.from({ length: 8 }, () => ensureGlobalIgnore({ env: f.env, homeDir: f.home })))
  assert.equal(new Set(results.map(item => item.path)).size, 1)
  const text = readFileSync(f.ignoreFile, 'utf8')
  assert.equal(occurrenceCount(text, '.agents/'), 1)
  assert.equal(occurrenceCount(text, '.dsh-orch/'), 1)
  const again = await ensureGlobalIgnore({ env: f.env, homeDir: f.home })
  assert.deepEqual(again.appended, [])
  assert.equal(readFileSync(f.ignoreFile, 'utf8'), text)
})

test('失败安全：目标读取/写入失败或 git 配置非法时明确拒绝，原文件与目录不被破坏', async () => {
  const directory = isolated()
  mkdirSync(directory.ignoreFile, { recursive: true })
  await assert.rejects(() => ensureGlobalIgnore({ env: directory.env, homeDir: directory.home }), /全局 git ignore/)
  assert.equal(existsSync(directory.ignoreFile), true)

  const blockedParent = isolated()
  const blocker = join(blockedParent.root, 'blocker')
  writeFileSync(blocker, 'original-blocker', 'utf8')
  writeConfig(blockedParent.config, `[core]\n\texcludesfile = ${configPath(join(blocker, 'child-ignore'))}\n`)
  await assert.rejects(() => ensureGlobalIgnore({ env: blockedParent.env, homeDir: blockedParent.home }), /全局 git ignore/)
  assert.equal(readFileSync(blocker, 'utf8'), 'original-blocker')

  const brokenConfig = isolated()
  mkdirSync(resolve(brokenConfig.ignoreFile, '..'), { recursive: true })
  writeFileSync(brokenConfig.ignoreFile, 'original/\n', 'utf8')
  writeConfig(brokenConfig.config, '[core\n')
  await assert.rejects(() => ensureGlobalIgnore({ env: brokenConfig.env, homeDir: brokenConfig.home }), /读取全局 git ignore 配置失败/)
  assert.equal(readFileSync(brokenConfig.ignoreFile, 'utf8'), 'original/\n')
})

test('相对 core.excludesfile 按 baseDir（目标检出根）解析：宿主 cwd 不同也写目标根，主仓与 linked worktree 的 git check-ignore 生效', async () => {
  const f = isolated()
  writeConfig(f.config, '[core]\n\texcludesfile = relignore\n')
  const main = join(f.root, 'main-repo')
  initRepo(main, f.env)
  const wt = join(main, '.agents', 'worktrees', 'wt-1')
  mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true })
  assert.equal(runGit(main, ['worktree', 'add', '-q', '-b', 'feat/wt', wt], f.env).status, 0)
  assert.equal(ignoredByGit(main, f.env, '.agents/probe'), false, '前提：主仓尚未 ignore')
  assert.equal(ignoredByGit(wt, f.env, '.agents/probe'), false, '前提：linked worktree 尚未 ignore')

  const mainResult = await ensureGlobalIgnore({ env: f.env, homeDir: f.home, baseDir: main })
  assert.equal(mainResult.path, resolve(main, 'relignore'))
  assert.notEqual(mainResult.path, resolve(process.cwd(), 'relignore'), '不得解析到宿主进程 cwd')
  assert.deepEqual(mainResult.appended, ['.agents/', '.dsh-orch/'])
  assert.equal(ignoredByGit(main, f.env, '.agents/probe'), true)
  assert.equal(ignoredByGit(main, f.env, '.dsh-orch/state.json'), true)
  assert.equal(existsSync(resolve(process.cwd(), 'relignore')), false, '宿主 cwd 不应被写入 relignore')

  const wtResult = await ensureGlobalIgnore({ env: f.env, homeDir: f.home, baseDir: wt })
  assert.equal(wtResult.path, resolve(wt, 'relignore'))
  assert.deepEqual(wtResult.appended, ['.agents/', '.dsh-orch/'])
  assert.equal(ignoredByGit(wt, f.env, '.agents/probe'), true)
  assert.equal(ignoredByGit(wt, f.env, '.dsh-orch/state.json'), true)
})

test('前导空白属于模式本身：已有 "  .agents/" 或 "\\t.dsh-orch/" 不算已有规则，追加正常规则后 git check-ignore 真正生效', async () => {
  const cases: ReadonlyArray<{ original: string; appended: string[]; probe: string }> = [
    { original: '  .agents/\n.dsh-orch/\n', appended: ['.agents/'], probe: '.agents/probe' },
    { original: '\t.dsh-orch/\n.agents/\n', appended: ['.dsh-orch/'], probe: '.dsh-orch/state.json' },
  ]
  for (const item of cases) {
    const f = isolated()
    const repo = join(f.root, 'repo')
    initRepo(repo, f.env)
    mkdirSync(resolve(f.ignoreFile, '..'), { recursive: true })
    writeFileSync(f.ignoreFile, item.original, 'utf8')
    assert.equal(ignoredByGit(repo, f.env, item.probe), false, '前提：带前导空白的模式不忽略该路径')
    const result = await ensureGlobalIgnore({ env: f.env, homeDir: f.home, baseDir: repo })
    assert.deepEqual(result.appended, item.appended)
    assert.ok(readFileSync(f.ignoreFile, 'utf8').startsWith(item.original), '保留原写法不变')
    assert.equal(ignoredByGit(repo, f.env, item.probe), true, '追加后目标路径真正被忽略')
  }

  const mixed = isolated()
  const repo = join(mixed.root, 'repo')
  initRepo(repo, mixed.env)
  mkdirSync(resolve(mixed.ignoreFile, '..'), { recursive: true })
  const original = '\uFEFF  .agents/\r\n!.other\r\n.dsh-orch/   \r\n# comment\r\n'
  writeFileSync(mixed.ignoreFile, original, 'utf8')
  const before = readFileSync(mixed.ignoreFile)
  const result = await ensureGlobalIgnore({ env: mixed.env, homeDir: mixed.home, baseDir: repo })
  assert.deepEqual(result.appended, ['.agents/'], '行尾空白/CR 可按 Git 语义归一，前导空白不归一；注释与负向规则不算已有')
  const after = readFileSync(mixed.ignoreFile)
  assert.deepEqual(after.subarray(0, before.length), before, 'BOM/原有行/负向/注释逐字节保留')
  assert.equal(after.subarray(before.length).toString('utf8'), '.agents/\r\n')
  assert.equal(ignoredByGit(repo, mixed.env, '.agents/probe'), true)
  assert.equal(ignoredByGit(repo, mixed.env, '.dsh-orch/state.json'), true)
  const again = await ensureGlobalIgnore({ env: mixed.env, homeDir: mixed.home, baseDir: repo })
  assert.deepEqual(again.appended, [])
  assert.deepEqual(readFileSync(mixed.ignoreFile), after)
})
