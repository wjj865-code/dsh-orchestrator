// `cordis.patch.yml` 的结构护栏：package.json 的 `dsh.bundle.patch` 就是这份文件，
// 它一旦不是合法 YAML，发布/安装 worker 预设时直接解析失败（发布即断），而既有断言全是**子串匹配**，
// 缩进错层不会红。这里用只看结构的极简解析器（不依赖 `yaml`，锁两条硬规则）：
//   1. 同一父节点下的兄弟必须同列（`All mapping items must start at the same column`）；
//   2. 标量 / 序列项不能再带子行（缩进错层的另一半表现）。
// 再断言 preset-tools 的 deny 名单、七个静态预设（含零工具哨兵）的工具面与 deny 锚点复用。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, rmSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { evaluate, interpolate } from '@deepseek-ai/cordis-plugin-loader'
import { tempDir } from '../helpers.ts'
const PATCH_FILE = new URL('../../cordis.patch.yml', import.meta.url)
/** 解析树里的一个节点（结构行；不解释 YAML 类型）。 */
interface YamlRow {
  lineNumber: number
  indent: number
  text: string
  children: YamlRow[]
  parent: YamlRow | undefined
}
/** `key: value` 的拆解结果。 */
interface KeyEntry {
  key: string
  value: string
}
/** `key: value` / `- key: value`；返回 undefined 表示这一行不是映射项（标量 / 序列项）。 */
const keyOf = (text: string): KeyEntry | undefined => {
  const match = /^(?:-\s+)?([A-Za-z0-9_.@$/-]+):(?:\s+(.*))?$/.exec(text)
  return match === null ? undefined : { key: match[1], value: (match[2] ?? '').trim() }
}
/** 块的开头：`key:`（值留空）、`key: &anchor`、单独一个 `-`，或序列项 `- key: value`。 */
const blockOpener = (text: string): boolean =>
  text === '-' || text.endsWith(':') || text.startsWith('- ') || /^[^:]+:\s*&[A-Za-z0-9_-]+$/.test(text)
/** 序列项 / 标量的字面值（去掉列表前缀与键名）。 */
const scalarOf = (node: YamlRow): string => {
  if (node.text.startsWith('- ')) return node.text.slice(2).trim()
  return keyOf(node.text)?.value ?? node.text
}
/** 按缩进解析整份文件的**结构**（不解释类型），返回根节点。 */
function parseYamlStructure(source: string, label = 'cordis.patch.yml'): YamlRow {
  const rows: YamlRow[] = []
  source.split(/\r?\n/).forEach((raw, index) => {
    if (/^\s*$/.test(raw) || /^\s*#/.test(raw)) return
    const indentText = raw.slice(0, raw.length - raw.trimStart().length)
    if (indentText.includes('\t')) throw new Error(`${label}:${index + 1} 缩进里有 Tab（YAML 不允许用 Tab 缩进）`)
    rows.push({ lineNumber: index + 1, indent: indentText.length, text: raw.trim(), children: [], parent: undefined })
  })
  const root: YamlRow = { lineNumber: 0, indent: -1, text: '', children: [], parent: undefined }
  const stack: YamlRow[] = [root]
  for (const row of rows) {
    while (stack.length > 1 && row.indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1]
    if (parent !== root && !blockOpener(parent.text)) {
      throw new Error(`${label}:${row.lineNumber} 上一行「${parent.text}」（第 ${parent.lineNumber} 行）是标量/序列项，`
        + '不能再带子行（缩进错层）')
    }
    const sibling: YamlRow | undefined = parent.children[0]
    if (sibling !== undefined && sibling.indent !== row.indent) {
      throw new Error(`${label}:${row.lineNumber} 同一层的键必须同列（All mapping items must start at the same column）：`
        + `本行 ${row.indent} 空格，第 ${sibling.lineNumber} 行是 ${sibling.indent} 空格`)
    }
    // 同一层还有另一种硬规则：兄弟要么都是序列项（`- `），要么都是映射键——混着写就是错层。
    if (sibling !== undefined && sibling.text.startsWith('- ') !== row.text.startsWith('- ')) {
      throw new Error(`${label}:${row.lineNumber} 同一层不能混着写序列项与映射键（第 ${sibling.lineNumber} 行是`
        + `「${sibling.text}」）：YAML 的块序列与块映射是两种节点`)
    }
    row.parent = parent
    parent.children.push(row)
    stack.push(row)
  }
  return root
}
/** 深度优先找节点。 */
function findAll(node: YamlRow, predicate: (node: YamlRow) => boolean): YamlRow[] {
  const hits: YamlRow[] = []
  for (const child of node.children) {
    if (predicate(child)) hits.push(child)
    hits.push(...findAll(child, predicate))
  }
  return hits
}
/** 取某个键的子节点（`config:`、`deny:` …）。 */
const childOf = (node: YamlRow, key: string): YamlRow | undefined => node.children.find(item => keyOf(item.text)?.key === key)
/** 沿着 parent 链回到文档根（用于解析 YAML 锚点）。 */
function rootOf(node: YamlRow): YamlRow {
  let current: YamlRow = node
  while (current.parent !== undefined) current = current.parent
  return current
}
/** `*alias` → 同一文档里 `&alias` 所在节点的子项（YAML 锚点复用）。 */
function anchoredChildren(node: YamlRow, name: string): string[] {
  const hits = findAll(rootOf(node), item => keyOf(item.text)?.value === `&${name}`)
  const anchor = hits[0]
  if (anchor === undefined) throw new Error(`第 ${node.lineNumber} 行引用了未定义的锚点 &${name}`)
  return anchor.children.map(scalarOf)
}
/** 取 `key:` 下的字符串数组（`- a` / `- b`，也可以是 `*alias`）。 */
function listOf(node: YamlRow, key: string): string[] {
  const entry = childOf(node, key)
  if (entry === undefined) throw new Error(`第 ${node.lineNumber} 行的节点缺少 ${key}: 列表`)
  const alias = /^\*([A-Za-z0-9_-]+)$/.exec(keyOf(entry.text)?.value ?? '')
  const values = alias !== null ? anchoredChildren(entry, alias[1] as string) : entry.children.map(scalarOf)
  for (const value of values) {
    if (value === '' || value.includes(':')) throw new Error(`${key}: 里不是纯字符串项：${JSON.stringify(value)}`)
  }
  return values
}
const rowsWhereId = (id: string): YamlRow[] => findAll(
  parseYamlStructure(readFileSync(PATCH_FILE, 'utf8')),
  node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === id,
)

/** 从真实补丁行的 `key: !!js 标量` 还原 loader 的序列化表达式节点（支持本文件实际使用的单引号与裸标量）。 */
function jsScalarOf(node: YamlRow, key: string): { __jsExpr: string } {
  const entry = childOf(node, key)
  if (entry === undefined) throw new Error(`第 ${node.lineNumber} 行的节点缺少 ${key}`)
  const entryKey = keyOf(entry.text)
  if (entryKey?.key !== key || !entryKey.value.startsWith('!!js ')) {
    throw new Error(`第 ${entry.lineNumber} 行的 ${key} 不是 !!js 标量：${entry.text}`)
  }
  const scalar = entryKey.value.slice('!!js '.length).trim()
  if (scalar.startsWith("'")) {
    if (scalar.length < 2 || !scalar.endsWith("'")) throw new Error(`第 ${entry.lineNumber} 行的 !!js 单引号未闭合：${entry.text}`)
    return { __jsExpr: scalar.slice(1, -1).replace(/''/g, "'") }
  }
  if (scalar.startsWith('"')) throw new Error(`第 ${entry.lineNumber} 行的 !!js 双引号标量不在解析器支持内：${entry.text}`)
  return { __jsExpr: scalar }
}

/** 用 loader 的真实公开 interpolate 求值整段 disabled 守卫。 */
const guardValue = (node: YamlRow, scope: object): boolean =>
  Boolean((interpolate(scope, { disabled: jsScalarOf(node, 'disabled') }) as { disabled: unknown }).disabled)

test('cordis.patch.yml 整文件结构可解析（同层键同列、标量不带子行）', () => {
  const tree = parseYamlStructure(readFileSync(PATCH_FILE, 'utf8'))
  assert.ok(tree.children.length > 0, '整份文件必须解析出顶层节点（不能是空的）')
  // 助理、协调者各一份完整遮罩；四个受管子代理共用只挡根作用域外部工具的窄遮罩；哨兵用专用空工具面。
  assert.equal(rowsWhereId('preset-tools').length, 6, '六个角色预设各一条 preset-tools 行')
  assert.equal(rowsWhereId('sentinel-surface').length, 1, '哨兵必须有且只有一条 sentinel-surface 行')
})

test('v1 bundle 拓扑：cordis:group 收口 7 个静态 preset 与内核', () => {
  const source = readFileSync(PATCH_FILE, 'utf8')
  const tree = parseYamlStructure(source)
  const groups = findAll(tree, node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === 'dsh-orchestrator-bundle')
  assert.equal(groups.length, 1, '必须有一个 dsh-orchestrator-bundle 组')
  const group = groups[0]
  assert.ok(group !== undefined)
  // 组内直接子节点（config 下的 - id: 行）包含 1 个内核 + 1 个独立哨兵运行时 + 1 个 worktree 服务 + 7 个 preset。
  const config = childOf(group, 'config')
  assert.ok(config !== undefined)
  const ids = config.children.flatMap(row => findOwnId(row))
  for (const expected of ['orchestrator', 'orch-sentinel-runtime', 'orch-cabin', 'orch-worktree-service', 'orch-assistant-preset', 'orch-coordinator-preset', 'orch-explorer-preset', 'orch-planner-preset', 'orch-executor-preset', 'orch-verifier-preset', 'orch-sentinel-preset']) {
    assert.ok(ids.includes(expected), `bundle 组缺少 ${expected}`)
  }
  // worktree 是根服务：宿主的 forge 等 bundle 已经注册时，本行必须跳过，否则重复注册会让
  // 整行激活失败并触发插件管理器回滚（1.0.0-rc.1 的 desktop 安装失败形态）。
  const worktreeRows = rowsWhereId('orch-worktree-service')
  assert.equal(worktreeRows.length, 1, '必须只有一行 orch-worktree-service')
  const worktreeRow = worktreeRows[0] as YamlRow
  const entriesScope = (items: Array<{ id: string; name: string }>) => ({
    ctx: { loader: { entries: () => items.map(options => ({ options })) } },
  })
  assert.equal(guardValue(worktreeRow, entriesScope([])), false, '宿主没有 worktree 行时本行启用')
  assert.equal(guardValue(worktreeRow, entriesScope([{ id: 'orch-worktree-service', name: '@deepseek-ai/dsh-experimental-worktree' }])), false, '只有本行自己时仍启用')
  assert.equal(guardValue(worktreeRow, entriesScope([{ id: 'other-plugin', name: '@deepseek-ai/dsh-other' }])), false, '无关插件不触发跳过')
  assert.equal(guardValue(worktreeRow, entriesScope([
    { id: 'host-worktree', name: '@deepseek-ai/dsh-experimental-worktree' },
    { id: 'orch-worktree-service', name: '@deepseek-ai/dsh-experimental-worktree' },
  ])), true, '宿主已有同名 worktree 服务行时必须跳过本行')
  for (const preset of ['orch-assistant', 'orch-coordinator', 'orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier', 'orch-sentinel']) {
    assert.ok(source.includes(`id: ${preset}`), `缺少静态 preset id：${preset}`)
  }
  // agent-team 默认启用，team_task_* 才对新会话暴露。
  const agentTeam = findAll(tree, node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === 'agent-team')
  assert.equal(agentTeam.length, 1, '必须有一行 agent-team 覆盖')
  const teamConfig = childOf(agentTeam[0] as YamlRow, 'config')
  assert.ok(teamConfig !== undefined)
  const defaultEnabled = childOf(teamConfig, 'defaultEnabled')
  assert.ok(defaultEnabled !== undefined && defaultEnabled.text.endsWith('true'), 'agent-team.defaultEnabled 必须为 true')
})

test('独立哨兵运行时行：bundle 内恰一条 orch-sentinel-runtime，直属 bundle 组，加载本包 /sentinel 入口且无默认 config 覆盖', () => {
  const rows = rowsWhereId('orch-sentinel-runtime')
  assert.equal(rows.length, 1, '必须且只有一行 orch-sentinel-runtime')
  const row = rows[0] as YamlRow
  assert.equal(childOf(row, 'name')?.text, "name: '@wjj865-code/dsh-orchestrator/sentinel'", '哨兵运行时入口名不符')
  assert.equal(childOf(row, 'config'), undefined, '默认不写 config，由独立插件 Config 默认值驱动')
  const group = rowsWhereId('dsh-orchestrator-bundle')[0] as YamlRow
  const directRows = childOf(group, 'config')?.children ?? []
  assert.ok(directRows.some(item => findOwnId(item).includes('orch-sentinel-runtime')), '哨兵运行时必须是 bundle 组的直属行，才能与 orchestrator 行并列被 configForms 发现')
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { exports?: Record<string, string>; files?: string[] }
  assert.equal(pkg.exports?.['./sentinel'], './lib/src/sentinel-plugin.js', 'package.json 必须导出哨兵独立插件入口')
  assert.ok(pkg.files?.includes('lib/'), '编译后的 lib/src/sentinel-plugin.js 随 lib/ 进入发布包')
})

test('第七预设 orch-sentinel：仅 persona、条件 native 根与专用空工具面，不挂任何工具插件，且不在协调者/助理白名单', () => {
  const sentinel = rowsWhereId('orch-sentinel-preset')[0]
  assert.ok(sentinel !== undefined, '缺少 orch-sentinel-preset')
  const config = childOf(sentinel, 'config')
  assert.ok(config !== undefined, 'orch-sentinel-preset 缺 config')
  assert.equal(keyOf((config.children.find(node => keyOf(node.text)?.key === 'id') as YamlRow).text)?.value, 'orch-sentinel', '预设 id 必须是 orch-sentinel')
  const plugins = presetPlugins('orch-sentinel-preset')
  assert.deepEqual(plugins.map(row => keyOf(row.text)?.value), ['persona', 'tool-registry-native', 'sentinel-surface'], '哨兵只挂 persona、条件 native 根与专用空工具面')
  const surface = pluginById(plugins, 'sentinel-surface')
  assert.ok(surface !== undefined, '哨兵缺 sentinel-surface')
  assert.equal(childOf(surface, 'name')?.text, "name: '@wjj865-code/dsh-orchestrator/sentinel-surface'", '空工具面入口名不符')
  assert.equal(childOf(surface, 'config'), undefined, '空工具面无需配置')
  for (const forbidden of ['preset-tools', 'tool-fs', 'tool-fs-search', 'tool-bash', 'tool-pwsh', 'tool-web', 'tool-skill', 'skill-filesystem', 'agent-instructions', 'time-context', 'compaction', 'tool-session-control', 'tool-subagent', 'tool-subagent-control', 'tool-worktree', 'tool-ask-user', 'present', 'tool-schedule', 'tool-todo', 'assistant', 'tool-registry-ptc']) {
    assert.equal(pluginById(plugins, forbidden), undefined, `哨兵不得挂 ${forbidden}`)
  }
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { exports?: Record<string, string> }
  assert.equal(pkg.exports?.['./sentinel-surface'], './lib/src/sentinel-surface.js', 'package.json 必须导出哨兵空工具面入口')

  const coordinatorRow = rowsWhereId('orch-coordinator-preset')[0] as YamlRow
  const coordinatorPlugins = childOf(childOf(coordinatorRow, 'config') as YamlRow, 'plugins') as YamlRow
  const subagent = findAll(coordinatorPlugins, node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === 'tool-subagent')[0]
  assert.ok(subagent !== undefined, '协调者缺 tool-subagent')
  const allowed = listOf(childOf(subagent, 'config') as YamlRow, 'allowedAgentPresets')
  assert.equal(allowed.includes('orch-sentinel'), false, '协调者 subagent 白名单不得加入哨兵')
  assert.deepEqual(allowed, ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier'], '协调者子代理白名单保持四角色')

  const assistantSource = readFileSync(new URL('../../src/assistant.ts', import.meta.url), 'utf8')
  const assistantPresets = /const ASSISTANT_AGENT_PRESETS = \[([^\]]*)\]/.exec(assistantSource)?.[1] ?? ''
  assert.ok(assistantPresets.length > 0, '未找到助理派发白名单 ASSISTANT_AGENT_PRESETS')
  assert.equal(assistantPresets.includes('orch-sentinel'), false, '助理派发白名单不得加入哨兵')
})

/** 一个节点自身行的 id（`- id: x`）或它唯一子节点里的 id。 */
function findOwnId(node: YamlRow): string[] {
  const own = keyOf(node.text)
  if (own?.key === 'id' && own.value !== '') return [own.value]
  return node.children.flatMap(findOwnId)
}

test('助理预设挂助理工具并兜底遮掉写/Shell', () => {
  const source = readFileSync(PATCH_FILE, 'utf8')
  assert.ok(source.includes("name: '@wjj865-code/dsh-orchestrator/assistant'"), '助理预设缺少 assistant 模块')
  const assistant = rowsWhereId('orch-assistant-preset')[0]
  assert.ok(assistant !== undefined, '缺少 orch-assistant-preset')
  const config = childOf(assistant, 'config')
  assert.ok(config !== undefined)
  const plugins = childOf(config, 'plugins')
  assert.ok(plugins !== undefined)
  const presetTools = findAll(plugins, node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === 'preset-tools')[0]
  assert.ok(presetTools !== undefined, '助理预设缺少 preset-tools')
  const toolConfig = childOf(presetTools, 'config')
  assert.ok(toolConfig !== undefined)
  const deny = listOf(toolConfig, 'deny')
  for (const tool of ['write', 'edit', 'apply_patch', 'bash', 'pwsh', 'orch_mode', 'team_task_create']) {
    assert.ok(deny.includes(tool), `助理预设必须遮掉 ${tool}`)
  }
  for (const tool of ['terminal_open', 'terminal_read', 'terminal_send', 'terminal_list', 'terminal_signal', 'terminal_close', 'user_terminal_list', 'user_terminal_read', 'exec_command', 'write_stdin', 'cua_run_code']) {
    assert.ok(deny.includes(tool), `助理预设必须遮掉 ${tool}`)
  }
})

test('指挥舱模块在 bundle 组内挂载', () => {
  const source = readFileSync(PATCH_FILE, 'utf8')
  assert.ok(source.includes("name: '@wjj865-code/dsh-orchestrator/cabin'"), '缺少指挥舱模块挂载')
  assert.equal(rowsWhereId('orch-cabin').length, 1, '必须只有一行 orch-cabin')
})

test('协调者、探索者与执行者预设各挂一条官方 session_send_message（完成回报），planner/verifier 不挂且任何 preset-tools 都不遮挡它', () => {
  for (const preset of ['orch-coordinator-preset', 'orch-explorer-preset', 'orch-executor-preset']) {
    const row = rowsWhereId(preset)[0]
    assert.ok(row !== undefined, `缺少 ${preset}`)
    const plugins = childOf(childOf(row, 'config') as YamlRow, 'plugins')
    assert.ok(plugins !== undefined, `${preset} 缺 plugins`)
    const control = findAll(plugins, node => node.text.includes("name: '@deepseek-ai/dsh-tool-session-control'"))
    assert.equal(control.length, 1, `${preset} 必须挂且只挂一条 tool-session-control`)
  }
  for (const preset of ['orch-planner-preset', 'orch-verifier-preset']) {
    const row = rowsWhereId(preset)[0]
    assert.ok(row !== undefined, `缺少 ${preset}`)
    const plugins = childOf(childOf(row, 'config') as YamlRow, 'plugins')
    assert.ok(plugins !== undefined, `${preset} 缺 plugins`)
    const control = findAll(plugins, node => node.text.includes("name: '@deepseek-ai/dsh-tool-session-control'"))
    assert.equal(control.length, 0, `${preset} 不得挂 tool-session-control`)
  }
  for (const row of rowsWhereId('preset-tools')) {
    const deny = listOf(childOf(row, 'config') as YamlRow, 'deny')
    assert.equal(deny.includes('session_send_message'), false, `第 ${row.lineNumber} 行 preset-tools deny 不得遮挡 session_send_message`)
  }
})

test('preset-tools 的 config 形状：deny 是非空字符串数组，六个非哨兵预设都不暴露 wait_agent', () => {
  const rows = rowsWhereId('preset-tools')
  for (const row of rows) {
    const config = childOf(row, 'config')
    assert.ok(config !== undefined, `${row.lineNumber} 行的 preset-tools 缺 config`)
    const deny = listOf(config, 'deny')
    assert.ok(deny.length > 0, `${row.lineNumber} 行的 config.deny 不能为空`)
    assert.ok(deny.includes('wait_agent'), `${row.lineNumber} 行必须遮掉 wait_agent（等待结果卡片的来源）`)
    for (const tool of ['terminal_open', 'terminal_read', 'terminal_send', 'terminal_list', 'terminal_signal', 'terminal_close', 'user_terminal_list', 'user_terminal_read', 'exec_command', 'write_stdin', 'cua_run_code']) {
      assert.ok(deny.includes(tool), `${row.lineNumber} 行必须遮掉终端类工具 ${tool}`)
    }
  }
})

const presetPlugins = (preset: string): YamlRow[] => {
  const row = rowsWhereId(preset)[0]
  assert.ok(row !== undefined, `缺少 ${preset}`)
  const plugins = childOf(childOf(row, 'config') as YamlRow, 'plugins')
  assert.ok(plugins !== undefined, `${preset} 缺 plugins`)
  return plugins.children
}

const pluginById = (plugins: readonly YamlRow[], id: string): YamlRow | undefined =>
  plugins.find(node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === id)

const configValue = (plugin: YamlRow, key: string): string | undefined => {
  const config = childOf(plugin, 'config')
  const entry = config === undefined ? undefined : childOf(config, key)
  return entry === undefined ? undefined : keyOf(entry.text)?.value
}

const MANAGED_ROOT_DENY = [
  'exec_command', 'write_stdin', 'terminal_open', 'terminal_read', 'terminal_send', 'terminal_list',
  'terminal_signal', 'terminal_close', 'user_terminal_list', 'user_terminal_read', 'cua_run_code',
  'wait_agent', 'working_directory', 'plugin_manager',
]

test('受管子代理统一文件/Shell 工具面：执行者保留写文件工具与 worktree 工具，只读三角色挂载层关闭 write/edit/applyPatch；Shell 后台关闭、不挂 tool-jobs', () => {
  for (const preset of ['orch-explorer-preset', 'orch-planner-preset', 'orch-executor-preset', 'orch-verifier-preset']) {
    const plugins = presetPlugins(preset)
    const fs = pluginById(plugins, 'tool-fs')
    assert.ok(fs !== undefined, `${preset} 缺 tool-fs`)
    assert.equal(configValue(fs, 'read'), 'true', `${preset} tool-fs.read`)
    const writable = preset === 'orch-executor-preset'
    for (const key of ['write', 'edit', 'applyPatch']) {
      assert.equal(configValue(fs, key), writable ? 'true' : 'false', `${preset} tool-fs.${key}`)
    }
    for (const id of ['tool-bash', 'tool-pwsh'] as const) {
      const shell = pluginById(plugins, id)
      assert.ok(shell !== undefined, `${preset} 缺 ${id}`)
      const expr = jsScalarOf(shell, 'disabled').__jsExpr
      assert.equal(evaluate({ process: { platform: 'win32' } }, expr), id === 'tool-bash', `${preset} ${id} 在 win32 的禁用分支`)
      assert.equal(evaluate({ process: { platform: 'linux' } }, expr), id === 'tool-pwsh', `${preset} ${id} 在 linux 的禁用分支`)
      assert.equal(configValue(shell, 'enableRunInBackground'), 'false', `${preset} ${id} 后台关闭`)
      assert.equal(configValue(shell, 'promoteOnTimeout'), 'false', `${preset} ${id} 超时转后台关闭`)
    }
    assert.equal(pluginById(plugins, 'tool-jobs'), undefined, `${preset} 不挂 tool-jobs`)
    const rootTools = pluginById(plugins, 'preset-tools')
    assert.ok(rootTools !== undefined, `${preset} 缺 preset-tools 窄遮罩`)
    assert.deepEqual(listOf(childOf(rootTools, 'config') as YamlRow, 'deny'), MANAGED_ROOT_DENY, `${preset} 只挡根作用域外部工具`)
    assert.equal(pluginById(plugins, 'tool-worktree') !== undefined, preset === 'orch-executor-preset', `${preset} worktree 仅执行者（协调者另外独挂）`)
  }
  for (const tool of ['enter_worktree', 'create_worktree', 'exit_worktree']) assert.equal(MANAGED_ROOT_DENY.includes(tool), false, `受管 deny 不得遮挡执行者 worktree 工具 ${tool}`)
})

test('验收者的只读技能面：挂载官方 skill-filesystem 与 tool-skill，随包技能目录可按需加载 karpathy-guidelines 且不改写授权', () => {
  const plugins = presetPlugins('orch-verifier-preset')
  const filesystemRows = plugins.filter(row => keyOf(row.text)?.key === 'id' && keyOf(row.text)?.value === 'skill-filesystem')
  const skillRows = plugins.filter(row => keyOf(row.text)?.key === 'id' && keyOf(row.text)?.value === 'tool-skill')
  assert.equal(filesystemRows.length, 1, '验收者必须恰挂一条 skill-filesystem')
  assert.equal(skillRows.length, 1, '验收者必须恰挂一条 tool-skill，skill 工具才真正可用')
  const filesystem = filesystemRows[0] as YamlRow
  assert.equal(childOf(filesystem, 'name')?.text, "name: '@deepseek-ai/dsh-skill-filesystem'", '验收者 skill-filesystem 插件名不符')
  assert.equal(childOf(skillRows[0] as YamlRow, 'name')?.text, "name: '@deepseek-ai/dsh-tool-skill'", '验收者 tool-skill 插件名不符')
  const config = childOf(filesystem, 'config')
  assert.ok(config !== undefined, '验收者 skill-filesystem 缺 config')
  const customDirs = childOf(config, 'customSkillDirs')
  assert.ok(customDirs !== undefined, '验收者 skill-filesystem 缺 customSkillDirs')
  assert.equal(customDirs.children.length, 1, '验收者只追加随包 worker 技能目录')
  const entry = customDirs.children[0] as YamlRow
  assert.ok(entry.text.startsWith('- !!js '), 'customSkillDirs 条目应为 !!js 相对包根解析表达式')
  const baseUrl = new URL('../../cordis.patch.yml', import.meta.url).href
  const resolved = evaluate({ process, baseUrl }, entry.text.slice('- !!js '.length).trim()) as unknown
  const packageRoot = dirname(fileURLToPath(new URL('../../package.json', import.meta.url)))
  assert.equal(resolved, join(packageRoot, 'skills', 'worker'), 'customSkillDirs 必须按包根解析到 skills/worker（技能群目录，而不是单个技能子目录）')
  const skillFile = readFileSync(new URL('../../skills/worker/karpathy-guidelines/SKILL.md', import.meta.url), 'utf8')
  assert.match(skillFile, /^name:\s*karpathy-guidelines\s*$/m, '随包技能目录必须提供 persona 引用的真实技能 karpathy-guidelines')
  const rootTools = pluginById(plugins, 'preset-tools')
  assert.ok(rootTools !== undefined, '验收者缺 preset-tools')
  assert.equal(listOf(childOf(rootTools, 'config') as YamlRow, 'deny').includes('skill'), false, '窄 deny 不得遮挡 skill 工具')
})

test('协调者与执行者各挂官方 worktree 导航工具且原有 deny 保留；助理只增官方技能栈与回传工具，deny 原样保留', () => {
  const coordinator = presetPlugins('orch-coordinator-preset')
  assert.equal(pluginById(coordinator, 'tool-worktree')?.children.some(node => node.text === "name: '@deepseek-ai/dsh-experimental-tool-worktree'"), true, '协调者挂且只挂一条 tool-worktree')
  const coordinatorTools = pluginById(coordinator, 'preset-tools')
  assert.ok(coordinatorTools !== undefined, '协调者缺 preset-tools')
  assert.deepEqual(listOf(childOf(coordinatorTools, 'config') as YamlRow, 'deny'), [
    'write', 'edit', 'apply_patch', 'applyPatch', 'multiedit', 'bash', 'pwsh',
    'exec_command', 'write_stdin', 'terminal_open', 'terminal_read', 'terminal_send', 'terminal_list',
    'terminal_signal', 'terminal_close', 'user_terminal_list', 'user_terminal_read', 'cua_run_code',
    'wait_agent', 'working_directory', 'plugin_manager',
  ])
  const assistant = presetPlugins('orch-assistant-preset')
  assert.deepEqual(assistant.map(row => keyOf(row.text)?.value), ['persona', 'time-context', 'tool-registry-native', 'skill-filesystem', 'tool-skill', 'tool-ask-user', 'assistant', 'preset-tools'])
  for (const [id, name] of [['skill-filesystem', "name: '@deepseek-ai/dsh-skill-filesystem'"], ['tool-skill', "name: '@deepseek-ai/dsh-tool-skill'"]]) {
    const row = pluginById(assistant, id as string)
    assert.ok(row !== undefined, `助理缺 ${id}`)
    assert.equal(childOf(row, 'name')?.text, name, `助理 ${id} 的插件名不符`)
    assert.equal(childOf(row, 'config'), undefined, `助理 ${id} 使用默认用户/项目技能目录，不注入额外 customSkillDirs`)
  }
  for (const id of ['tool-fs', 'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-web', 'tool-fs-search']) {
    assert.equal(pluginById(assistant, id), undefined, `助理不得挂 ${id}（不开放任意 read/写/Shell）`)
  }
  const assistantTools = pluginById(assistant, 'preset-tools')
  assert.ok(assistantTools !== undefined, '助理缺 preset-tools')
  assert.deepEqual(listOf(childOf(assistantTools, 'config') as YamlRow, 'deny'), [
    'write', 'edit', 'apply_patch', 'applyPatch', 'bash', 'pwsh', 'exec_command', 'write_stdin',
    'terminal_open', 'terminal_read', 'terminal_send', 'terminal_list', 'terminal_signal', 'terminal_close',
    'user_terminal_list', 'user_terminal_read', 'cua_run_code', 'wait_agent', 'orch_mode',
    'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update',
  ])
  for (const preset of ['orch-coordinator-preset', 'orch-assistant-preset']) {
    const plugins = presetPlugins(preset)
    for (const id of ['tool-fs', 'tool-bash', 'tool-pwsh', 'tool-jobs']) {
      assert.equal(pluginById(plugins, id), undefined, `${preset} 不应挂 ${id}`)
    }
  }
  assert.equal(pluginById(presetPlugins('orch-assistant-preset'), 'tool-worktree'), undefined, '助理不挂 worktree 工具')
})

test('四个受管预设各补挂官方 tool-ask-user（仅一条、无额外配置），ask_user_question 不被 preset-tools 遮挡', () => {
  for (const preset of ['orch-explorer-preset', 'orch-planner-preset', 'orch-executor-preset', 'orch-verifier-preset']) {
    const plugins = presetPlugins(preset)
    const rows = plugins.filter(row => keyOf(row.text)?.key === 'id' && keyOf(row.text)?.value === 'tool-ask-user')
    assert.equal(rows.length, 1, `${preset} 必须恰挂一条 tool-ask-user`)
    const row = rows[0] as YamlRow
    assert.equal(childOf(row, 'name')?.text, "name: '@deepseek-ai/dsh-tool-ask-user'", `${preset} tool-ask-user 插件名不符`)
    assert.equal(childOf(row, 'config'), undefined, `${preset} tool-ask-user 走宿主默认 legacy 模式，不额外配置`)
    const presetTools = pluginById(plugins, 'preset-tools')
    assert.ok(presetTools !== undefined, `${preset} 缺 preset-tools`)
    assert.equal(listOf(childOf(presetTools, 'config') as YamlRow, 'deny').includes('ask_user_question'), false, `${preset} deny 不得遮挡 ask_user_question`)
  }
  for (const preset of ['orch-assistant-preset', 'orch-coordinator-preset']) {
    const rows = presetPlugins(preset).filter(row => keyOf(row.text)?.key === 'id' && keyOf(row.text)?.value === 'tool-ask-user')
    assert.equal(rows.length, 1, `${preset} 原有的 tool-ask-user 行保持恰一条`)
  }
  const sentinel = presetPlugins('orch-sentinel-preset')
  assert.equal(pluginById(sentinel, 'tool-ask-user'), undefined, '零工具哨兵不挂 tool-ask-user')
})

test('PTC 边界：六个受限预设（含零工具哨兵）以宿主 Loader 的 native 行决定本地根启停，执行者有意继承宿主根', () => {
  const NATIVE_NAME = '@deepseek-ai/dsh-tool-registry-native'
  const restricted = ['orch-assistant-preset', 'orch-coordinator-preset', 'orch-explorer-preset', 'orch-planner-preset', 'orch-verifier-preset', 'orch-sentinel-preset']
  const root = tempDir('orch-native-root-')
  try {
    const unresolvableBase = pathToFileURL(join(root, 'missing', 'cordis.patch.yml')).href
    for (const preset of restricted) {
      const plugins = presetPlugins(preset)
      const nativeRows = plugins.filter(row => keyOf(row.text)?.key === 'id' && keyOf(row.text)?.value === 'tool-registry-native')
      assert.equal(nativeRows.length, 1, `${preset} 必须恰有一条 id 为 tool-registry-native 的行`)
      assert.equal(plugins.filter(row => childOf(row, 'name')?.text === `name: '${NATIVE_NAME}'`).length, 1, `${preset} 必须恰挂一条 ${NATIVE_NAME}`)
      const row = nativeRows[0] as YamlRow
      assert.equal(childOf(row, 'name')?.text, `name: '${NATIVE_NAME}'`, `${preset} native 根 name 不符`)
      assert.equal(childOf(row, 'config'), undefined, `${preset} native 根行无需配置`)
      const expr = jsScalarOf(row, 'disabled').__jsExpr
      const disabledWith = (scope: object): boolean => Boolean(evaluate(scope, expr))
      const hostLoader: { entries?: () => unknown[] } = {}
      const loaderRow = (name: string, id: string, tree: object, disabled?: true) => ({
        id,
        options: { id: id.replace(/^include:/, ''), name, ...disabled === true ? { disabled: true } : {} },
        parent: { tree },
      })
      const hostScope = { ctx: { loader: hostLoader }, process, baseUrl: unresolvableBase }
      hostLoader.entries = () => [loaderRow(NATIVE_NAME, 'include:tool-registry-native', hostLoader)]
      assert.equal(disabledWith(hostScope), false, `${preset} 宿主 native 行在场且启用时必须本地启用，不依赖 baseUrl 解析`)
      hostLoader.entries = () => [loaderRow(NATIVE_NAME, 'include:tool-registry-native', hostLoader, true)]
      assert.equal(disabledWith(hostScope), false, `${preset} 宿主 native 行被 PTC overlay 禁用但包仍在时必须本地启用`)
      const ptcLoader: { entries?: () => unknown[] } = {}
      ptcLoader.entries = () => [loaderRow('@deepseek-ai/dsh-tool-registry-ptc', 'include:tool-registry-ptc', ptcLoader)]
      assert.equal(disabledWith({ ctx: { loader: ptcLoader }, process, baseUrl: unresolvableBase }), true, `${preset} 宿主只有 PTC 行、没有 native 行时必须禁用降级`)
      hostLoader.entries = () => []
      assert.equal(disabledWith(hostScope), true, `${preset} 宿主 Loader 没有 native 行时必须禁用降级`)
      assert.equal(disabledWith({ ctx: {}, process, baseUrl: unresolvableBase }), true, `${preset} loader 不可用时必须禁用降级`)
      const brokenLoader = { entries: () => { throw new Error('loader unavailable') } }
      assert.equal(disabledWith({ ctx: { loader: brokenLoader }, process, baseUrl: unresolvableBase }), true, `${preset} loader.entries 抛错时必须禁用降级`)
      const presetTools = pluginById(plugins, 'preset-tools')
      if (preset === 'orch-sentinel-preset') {
        assert.equal(presetTools, undefined, '哨兵不用 preset-tools（空 allow 会报错），改用专用空工具面')
        const surface = pluginById(plugins, 'sentinel-surface')
        assert.ok(surface !== undefined, '哨兵缺 sentinel-surface')
        assert.equal(childOf(surface, 'config'), undefined, 'sentinel-surface 无需配置')
      } else {
        assert.ok(presetTools !== undefined, `${preset} 缺 preset-tools`)
        const deny = listOf(childOf(presetTools, 'config') as YamlRow, 'deny')
        for (const reserved of ['run_code', 'tool-registry-native']) {
          assert.equal(deny.includes(reserved), false, `${preset} 不得靠 deny 名单遮 ${reserved}`)
        }
      }
      assert.equal(pluginById(plugins, 'tool-registry-ptc'), undefined, `${preset} 不挂 PTC 根`)
    }
    const executor = presetPlugins('orch-executor-preset')
    assert.equal(pluginById(executor, 'tool-registry-native'), undefined, '执行者有意不挂 native 根，继承宿主根保留脚本执行')
    assert.equal(executor.some(row => childOf(row, 'name')?.text === `name: '${NATIVE_NAME}'`), false, '执行者不挂 native 根行')
    assert.equal(pluginById(executor, 'tool-registry-ptc'), undefined, '执行者不强制挂 PTC 根')
    const executorTools = pluginById(executor, 'preset-tools')
    assert.ok(executorTools !== undefined, '执行者缺 preset-tools')
    assert.equal(listOf(childOf(executorTools, 'config') as YamlRow, 'deny').includes('run_code'), false, '执行者 deny 不得点名 run_code')
    assert.equal(rowsWhereId('preset-tools').length, 6, '六份 preset-tools deny 行保持不变')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('自动记忆补位行直接加载上游整包：自有行不误禁用，已有上游或旧包装行、模块不可解析时跳过（缺失不致命）', () => {
  const rows = rowsWhereId('orch-auto-memory')
  assert.equal(rows.length, 1, '必须且只有一行 orch-auto-memory')
  const row = rows[0] as YamlRow
  assert.equal(keyOf(row.text)?.value, 'orch-auto-memory')
  const nameRow = childOf(row, 'name')
  assert.ok(nameRow !== undefined, 'orch-auto-memory 缺少 name')
  assert.equal(nameRow.text, 'name: dsh-auto-memory', '默认行必须由上游整包同时提供 server apply 与 web client')
  const expr = jsScalarOf(row, 'disabled')
  const baseUrl = new URL('../../package.json', import.meta.url).href
  const disabledFor = (items: Array<{ id: string; name: string }>, resolutionBase: string): boolean =>
    Boolean((interpolate({
      ctx: { loader: { entries: () => items.map(options => ({ options })) } },
      baseUrl: resolutionBase,
      process,
    }, { disabled: expr }) as { disabled: unknown }).disabled)
  const self = { id: 'orch-auto-memory', name: 'dsh-auto-memory' }
  assert.equal(disabledFor([], baseUrl), false, '模块可解析且无其他行时启用')
  assert.equal(disabledFor([self], baseUrl), false, '只有本行自己时启用，id 排除不得把本行当成宿主行')
  assert.equal(disabledFor([{ id: 'auto-memory', name: 'dsh-auto-memory' }], baseUrl), true, 'profile 已有上游 dsh-auto-memory 行时跳过本行')
  assert.equal(disabledFor([{ id: 'other-wrapper', name: '@wjj865-code/dsh-orchestrator/auto-memory' }], baseUrl), true, '已有本包装另一行时跳过本行')
  const unresolvableDir = tempDir('orch-auto-memory-resolve-')
  try {
    const unresolvableBase = pathToFileURL(join(unresolvableDir, 'cordis.patch.yml')).href
    assert.equal(disabledFor([], unresolvableBase), true, '模块不可解析时禁用本行')
    assert.equal(disabledFor([self], unresolvableBase), true, '仅自身行也不能绕过模块可解析检查')
  } finally {
    rmSync(unresolvableDir, { recursive: true, force: true })
  }
})

test('workspace_active_branches 不在任何 preset-tools deny 中；协调者与执行者各挂 tool-worktree 行、service 行保留，其余角色不挂', () => {
  for (const row of rowsWhereId('preset-tools')) {
    const deny = listOf(childOf(row, 'config') as YamlRow, 'deny')
    assert.ok(!deny.includes('workspace_active_branches'), `第 ${row.lineNumber} 行 preset-tools deny 不得遮挡 workspace_active_branches`)
  }
  const pluginsOf = (preset: string): YamlRow => {
    const row = rowsWhereId(preset)[0]
    assert.ok(row !== undefined, `缺少 ${preset}`)
    const plugins = childOf(childOf(row, 'config') as YamlRow, 'plugins')
    assert.ok(plugins !== undefined, `${preset} 缺 plugins`)
    return plugins
  }
  const worktreeToolRows = (preset: string): YamlRow[] => findAll(
    pluginsOf(preset),
    node => node.text.includes("name: '@deepseek-ai/dsh-experimental-tool-worktree'"),
  )
  assert.equal(worktreeToolRows('orch-coordinator-preset').length, 1, '协调者必须保留一条 tool-worktree 行')
  assert.equal(worktreeToolRows('orch-executor-preset').length, 1, '执行者必须保留一条 tool-worktree 行')
  for (const preset of ['orch-assistant-preset', 'orch-explorer-preset', 'orch-planner-preset', 'orch-verifier-preset']) {
    assert.equal(worktreeToolRows(preset).length, 0, `${preset} 默认不挂 tool-worktree`)
  }
  const serviceRows = rowsWhereId('orch-worktree-service')
  assert.ok(serviceRows[0]?.children.some(node => node.text === "name: '@deepseek-ai/dsh-experimental-worktree'"), 'orch-worktree-service 仍指向官方 worktree 服务')
})

test('解析器能抓住阻断 1 的两种错层形态（否则这条护栏等于没写）', () => {
  // ① 同层键错列（0982678 的原样形态：`deny:` 比 `name:` / `config:` 少两格）。
  const sameColumn = [
    '- insert:', '    - id: preset-tools', "      name: '@wjj865-code/dsh-orchestrator/preset-tools'",
    '      config:', '    deny:', '      - capability_pack', '        keep:', '          - context',
  ].join('\n')
  assert.throws(() => parseYamlStructure(sameColumn), /同一层的键必须同列|不能混着写/)
  // ② 标量带子行：`config:` 值留空才对，写成 `config: {}` 之后再缩进就是错层。
  const scalarChildren = ['- insert:', '    - id: x', '      config: {}', '        deny:', '          - role_manage'].join('\n')
  assert.throws(() => parseYamlStructure(scalarChildren), /不能再带子行/)
})
