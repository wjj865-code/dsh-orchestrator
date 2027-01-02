import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { ensureGlobalIgnore } from '../../src/guard/gitignore.ts'
import { tempDir } from '../helpers.ts'
const isolated = () => {
  const root = tempDir('orch-gitignore-'), home = join(root, 'home'), xdg = join(root, 'xdg'), config = join(root, 'gitconfig')
  mkdirSync(home, { recursive: true })
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, GIT_CONFIG_GLOBAL: config }
  delete env.GIT_CONFIG_COUNT
  return { root, home, xdg, config, env, ignoreFile: join(xdg, 'git', 'ignore') }
}
const read = (path: string): string => readFileSync(path, 'utf8')
const writeConfig = (path: string, body: string): void => { writeFileSync(path, body, 'utf8') }
const configPath = (path: string): string => path.replaceAll('\\', '/')
const runGit = (cwd: string, args: readonly string[], env: NodeJS.ProcessEnv) => spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env, windowsHide: true })
const initRepo = (dir: string, env: NodeJS.ProcessEnv): void => {
  mkdirSync(dir, { recursive: true })
  for (const args of [['init', '-q', '-b', 'main'], ['config', 'user.email', 'test@example.com'], ['config', 'user.name', 'test']]) assert.equal(runGit(dir, args, env).status, 0)
  writeFileSync(join(dir, 'README.md'), '# repo\n', 'utf8')
  for (const args of [['add', 'README.md'], ['commit', '-q', '-m', 'init']]) assert.equal(runGit(dir, args, env).status, 0)
}
const ignored = (dir: string, env: NodeJS.ProcessEnv, probe: string): boolean => runGit(dir, ['check-ignore', '--no-index', '-q', probe], env).status === 0
const probes = (dir: string, env: NodeJS.ProcessEnv): boolean[] => ['.agents/probe', '.dsh-orch/state.json'].map(probe => ignored(dir, env, probe))
const seedIgnore = (f: ReturnType<typeof isolated>, original: string): Buffer => {
  mkdirSync(resolve(f.ignoreFile, '..'), { recursive: true }); writeFileSync(f.ignoreFile, original, 'utf8'); return readFileSync(f.ignoreFile)
}
test('core.excludesfile 解析：XDG 默认与 ~/.config 回落、多值取最后非空、~ 展开、带空格绝对路径均写对文件且不改配置', async () => {
  const f = isolated(); const first = await ensureGlobalIgnore({ env: f.env, homeDir: f.home })
  assert.deepEqual([first.path, first.appended, read(f.ignoreFile)], [resolve(f.xdg, 'git', 'ignore'), ['.agents/', '.dsh-orch/'], '.agents/\n.dsh-orch/\n'])
  assert.equal(existsSync(f.config), false, '不得创建或改写 git config 键')
  const before = readFileSync(f.ignoreFile); const second = await ensureGlobalIgnore({ env: f.env, homeDir: f.home })
  assert.deepEqual([second.appended, second.path, readFileSync(f.ignoreFile)], [[], first.path, before])
  const g = isolated(); const env = { ...g.env }; delete env.XDG_CONFIG_HOME
  const fallback = await ensureGlobalIgnore({ env, homeDir: g.home })
  assert.deepEqual([fallback.path, read(fallback.path), existsSync(g.config)], [join(g.home, '.config', 'git', 'ignore'), '.agents/\n.dsh-orch/\n', false])
  const h = isolated(); const homeTarget = join(h.home, 'my config', 'ignore')
  writeConfig(h.config, ['[core]', '\texcludesfile = ' + configPath(join(h.root, 'first-ignore')), '\texcludesfile = ', '\texcludesfile = ~/my config/ignore', ''].join('\n'))
  const configBefore = readFileSync(h.config); const viaHome = await ensureGlobalIgnore({ env: h.env, homeDir: h.home })
  assert.deepEqual([viaHome.path, read(homeTarget), readFileSync(h.config)], [resolve(homeTarget), '.agents/\n.dsh-orch/\n', configBefore])
  assert.equal(existsSync(join(h.root, 'first-ignore')), false, '前面的值不是生效路径')
  const k = isolated(); const absoluteTarget = join(k.root, 'custom dir', 'global ignore')
  writeConfig(k.config, `[core]\n\texcludesfile = ${configPath(absoluteTarget)}\n`)
  const viaAbsolute = await ensureGlobalIgnore({ env: k.env, homeDir: k.home })
  assert.deepEqual([viaAbsolute.path, read(absoluteTarget), existsSync(k.ignoreFile)], [resolve(absoluteTarget), '.agents/\n.dsh-orch/\n', false])
})
test('正向等价规则视为已有不重复；注释与负向规则不算已有且原字节保留；带前导空白的模式不归一', async () => {
  for (const [agentsRule, orchRule] of [['.agents/', '.dsh-orch/'], ['.agents', '.dsh-orch'], ['/.agents/', '/.dsh-orch/'], ['/.agents', '/.dsh-orch'], ['**/.agents/', '**/.dsh-orch/'], ['**/.agents', '**/.dsh-orch']]) {
    const f = isolated(); const original = `# keep this comment\nother-rule/\n${agentsRule}\n${orchRule}\n`; seedIgnore(f, original)
    const result = await ensureGlobalIgnore({ env: f.env, homeDir: f.home })
    assert.deepEqual([result.appended, read(f.ignoreFile)], [[], original], `${agentsRule} / ${orchRule} 应视为已有`)
  }
  const negative = isolated(); const original = '# .agents/\n!.dsh-orch/\nother-rule\n'; seedIgnore(negative, original)
  const result = await ensureGlobalIgnore({ env: negative.env, homeDir: negative.home })
  assert.deepEqual([result.appended, read(negative.ignoreFile)], [['.agents/', '.dsh-orch/'], `${original}.agents/\n.dsh-orch/\n`])
  for (const item of [
    { original: '  .agents/\n.dsh-orch/\n', appended: ['.agents/'], probe: '.agents/probe' },
    { original: '\t.dsh-orch/\n.agents/\n', appended: ['.dsh-orch/'], probe: '.dsh-orch/state.json' },
  ]) {
    const f = isolated(); const repo = join(f.root, 'repo'); initRepo(repo, f.env); seedIgnore(f, item.original)
    assert.equal(ignored(repo, f.env, item.probe), false, '前提：带前导空白的模式不忽略该路径')
    const appended = await ensureGlobalIgnore({ env: f.env, homeDir: f.home, baseDir: repo })
    assert.deepEqual([appended.appended, read(f.ignoreFile).startsWith(item.original), ignored(repo, f.env, item.probe)], [item.appended, true, true])
  }
})
test('只追加缺失规则：保留 BOM、CRLF、无尾换行与行尾空白语义，按原换行风格续写且二次调用幂等', async () => {
  const f = isolated(); const before = seedIgnore(f, '\uFEFF# keep\r\nother-rule\r\n!.agents/\r\nlast-no-newline')
  const result = await ensureGlobalIgnore({ env: f.env, homeDir: f.home }); const after = readFileSync(f.ignoreFile)
  assert.deepEqual(result.appended, ['.agents/', '.dsh-orch/'])
  assert.deepEqual(after.subarray(0, before.length), before, '已有字节逐字节不变（含 BOM 与 CRLF）')
  assert.deepEqual([after.subarray(before.length).toString('utf8'), [...after.subarray(0, 3)]], ['\r\n.agents/\r\n.dsh-orch/\r\n', [0xef, 0xbb, 0xbf]])
  const g = isolated(); seedIgnore(g, 'other/\n'); await ensureGlobalIgnore({ env: g.env, homeDir: g.home })
  assert.equal(read(g.ignoreFile), 'other/\n.agents/\n.dsh-orch/\n')
  const mixed = isolated(); const repo = join(mixed.root, 'repo'); initRepo(repo, mixed.env)
  const mixedBefore = seedIgnore(mixed, '\uFEFF  .agents/\r\n!.other\r\n.dsh-orch/   \r\n# comment\r\n')
  const mixedResult = await ensureGlobalIgnore({ env: mixed.env, homeDir: mixed.home, baseDir: repo })
  assert.deepEqual(mixedResult.appended, ['.agents/'], '行尾空白/CR 可按 Git 语义归一，前导空白不归一；注释与负向规则不算已有')
  const mixedAfter = readFileSync(mixed.ignoreFile)
  assert.deepEqual(mixedAfter.subarray(0, mixedBefore.length), mixedBefore, 'BOM/原有行/负向/注释逐字节保留')
  assert.equal(mixedAfter.subarray(mixedBefore.length).toString('utf8'), '.agents/\r\n')
  assert.deepEqual(probes(repo, mixed.env), [true, true])
  const again = await ensureGlobalIgnore({ env: mixed.env, homeDir: mixed.home, baseDir: repo })
  assert.deepEqual([again.appended, readFileSync(mixed.ignoreFile)], [[], mixedAfter])
})
test('同进程并发 ensure 单飞：同一环境八路并发与后续调用都只追加一次', async () => {
  const f = isolated(); const results = await Promise.all(Array.from({ length: 8 }, () => ensureGlobalIgnore({ env: f.env, homeDir: f.home })))
  assert.equal(new Set(results.map(item => item.path)).size, 1)
  const text = read(f.ignoreFile)
  assert.deepEqual([text.split('.agents/').length - 1, text.split('.dsh-orch/').length - 1], [1, 1])
  const again = await ensureGlobalIgnore({ env: f.env, homeDir: f.home })
  assert.deepEqual([again.appended, read(f.ignoreFile)], [[], text])
})
test('失败安全：目标读取/写入失败或 git 配置非法时明确拒绝，原文件与目录不被破坏', async () => {
  const directory = isolated(); mkdirSync(directory.ignoreFile, { recursive: true })
  await assert.rejects(() => ensureGlobalIgnore({ env: directory.env, homeDir: directory.home }), /全局 git ignore/); assert.equal(existsSync(directory.ignoreFile), true)
  const blockedParent = isolated(); const blocker = join(blockedParent.root, 'blocker'); writeFileSync(blocker, 'original-blocker', 'utf8')
  writeConfig(blockedParent.config, `[core]\n\texcludesfile = ${configPath(join(blocker, 'child-ignore'))}\n`)
  await assert.rejects(() => ensureGlobalIgnore({ env: blockedParent.env, homeDir: blockedParent.home }), /全局 git ignore/); assert.equal(read(blocker), 'original-blocker')
  const brokenConfig = isolated(); seedIgnore(brokenConfig, 'original/\n'); writeConfig(brokenConfig.config, '[core\n')
  await assert.rejects(() => ensureGlobalIgnore({ env: brokenConfig.env, homeDir: brokenConfig.home }), /读取全局 git ignore 配置失败/); assert.equal(read(brokenConfig.ignoreFile), 'original/\n')
})
test('相对 core.excludesfile 按 baseDir 解析：宿主 cwd 不同也写目标根，主仓与 linked worktree 的 git check-ignore 生效', async () => {
  const f = isolated(); writeConfig(f.config, '[core]\n\texcludesfile = relignore\n')
  const main = join(f.root, 'main-repo'); initRepo(main, f.env)
  const wt = join(main, '.agents', 'worktrees', 'wt-1'); mkdirSync(join(main, '.agents', 'worktrees'), { recursive: true })
  assert.equal(runGit(main, ['worktree', 'add', '-q', '-b', 'feat/wt', wt], f.env).status, 0)
  assert.deepEqual(probes(main, f.env), [false, false], '前提：主仓尚未 ignore'); assert.deepEqual(probes(wt, f.env), [false, false], '前提：linked worktree 尚未 ignore')
  const mainResult = await ensureGlobalIgnore({ env: f.env, homeDir: f.home, baseDir: main })
  assert.deepEqual([mainResult.path, mainResult.appended], [resolve(main, 'relignore'), ['.agents/', '.dsh-orch/']])
  assert.notEqual(mainResult.path, resolve(process.cwd(), 'relignore'), '不得解析到宿主进程 cwd')
  assert.deepEqual(probes(main, f.env), [true, true]); assert.equal(existsSync(resolve(process.cwd(), 'relignore')), false, '宿主 cwd 不应被写入 relignore')
  const wtResult = await ensureGlobalIgnore({ env: f.env, homeDir: f.home, baseDir: wt })
  assert.deepEqual([wtResult.path, wtResult.appended, ...probes(wt, f.env)], [resolve(wt, 'relignore'), ['.agents/', '.dsh-orch/'], true, true])
})