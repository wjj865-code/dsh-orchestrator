// `cordis.patch.yml` 的结构护栏：package.json 的 `dsh.bundle.patch` 指向它；用只看结构的极简解析器锁 YAML 两条硬规则后断言静态预设、工具面与打包入口。
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { evaluate, interpolate } from '@deepseek-ai/cordis-plugin-loader'

const PATCH_FILE = new URL('../../cordis.patch.yml', import.meta.url)
const PKG = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { exports?: Record<string, string>; files?: string[] }
interface YamlRow { lineNumber: number; indent: number; text: string; children: YamlRow[]; parent: YamlRow | undefined }
const keyOf = (text: string): { key: string; value: string } | undefined => {
  const match = /^(?:-\s+)?([A-Za-z0-9_.@$/-]+):(?:\s+(.*))?$/.exec(text)
  return match === null ? undefined : { key: match[1] as string, value: (match[2] ?? '').trim() }
}
const blockOpener = (text: string): boolean => text === '-' || text.endsWith(':') || text.startsWith('- ') || /^[^:]+:\s*&[A-Za-z0-9_-]+$/.test(text)
const scalarOf = (node: YamlRow): string => node.text.startsWith('- ') ? node.text.slice(2).trim() : (keyOf(node.text)?.value ?? node.text)

/** 按缩进解析整份文件的结构（不解释类型），返回根节点。 */
function parseYamlStructure(source: string, label = 'cordis.patch.yml'): YamlRow {
  const rows: YamlRow[] = []
  source.split(/\r?\n/).forEach((raw, index) => {
    if (/^\s*$/.test(raw) || /^\s*#/.test(raw)) return
    const indent = raw.length - raw.trimStart().length
    if (raw.slice(0, indent).includes('\t')) throw new Error(`${label}:${index + 1} 缩进里有 Tab`)
    rows.push({ lineNumber: index + 1, indent, text: raw.trim(), children: [], parent: undefined })
  })
  const root: YamlRow = { lineNumber: 0, indent: -1, text: '', children: [], parent: undefined }
  const stack: YamlRow[] = [root]
  for (const row of rows) {
    while (stack.length > 1 && row.indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1]
    const sibling = parent.children[0]
    if (parent !== root && !blockOpener(parent.text)) throw new Error(`${label}:${row.lineNumber} 标量/序列项不能带子行（缩进错层）`)
    if (sibling !== undefined && sibling.indent !== row.indent) throw new Error(`${label}:${row.lineNumber} 同一层的键必须同列`)
    if (sibling !== undefined && sibling.text.startsWith('- ') !== row.text.startsWith('- ')) throw new Error(`${label}:${row.lineNumber} 同一层不能混写序列项与映射键`)
    row.parent = parent; parent.children.push(row); stack.push(row)
  }
  return root
}

const TREE = parseYamlStructure(readFileSync(PATCH_FILE, 'utf8'))
const findAll = (node: YamlRow, predicate: (node: YamlRow) => boolean): YamlRow[] => node.children.flatMap(child => [...(predicate(child) ? [child] : []), ...findAll(child, predicate)])
const childOf = (node: YamlRow, key: string): YamlRow | undefined => node.children.find(item => keyOf(item.text)?.key === key)
const valueOf = (node: YamlRow, key: string): string | undefined => { const entry = childOf(node, key); return entry === undefined ? undefined : keyOf(entry.text)?.value }
const nameOf = (node: YamlRow): string | undefined => valueOf(node, 'name')?.replace(/^['"]|['"]$/g, '')
const pluginId = (node: YamlRow): string => keyOf(node.text)?.value ?? ''
const configOf = (node: YamlRow): YamlRow => childOf(node, 'config') as YamlRow
const rowsWhereId = (id: string): YamlRow[] => findAll(TREE, node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === id)
const rootOf = (node: YamlRow): YamlRow => { let current = node; while (current.parent !== undefined) current = current.parent; return current }
const anchoredChildren = (node: YamlRow, name: string): string[] => {
  const anchor = findAll(rootOf(node), item => keyOf(item.text)?.value === `&${name}`)[0]
  if (anchor === undefined) throw new Error(`第 ${node.lineNumber} 行引用了未定义的锚点 &${name}`)
  return anchor.children.map(scalarOf)
}
const listOf = (node: YamlRow, key: string): string[] => {
  const entry = childOf(node, key); if (entry === undefined) throw new Error(`第 ${node.lineNumber} 行的节点缺少 ${key}: 列表`)
  const alias = /^\*([A-Za-z0-9_-]+)$/.exec(keyOf(entry.text)?.value ?? '')
  const values = alias !== null ? anchoredChildren(entry, alias[1] as string) : entry.children.map(scalarOf)
  for (const value of values) if (value === '' || value.includes(':')) throw new Error(`${key}: 里不是纯字符串项：${JSON.stringify(value)}`)
  return values
}

/** 从真实补丁行的 `key: !!js 标量` 还原 loader 的序列化表达式节点（支持单引号与裸标量）。 */
function jsScalarOf(node: YamlRow, key: string): { __jsExpr: string } {
  const entry = childOf(node, key); const entryKey = entry === undefined ? undefined : keyOf(entry.text)
  if (entryKey === undefined || entryKey.key !== key || !entryKey.value.startsWith('!!js ')) throw new Error(`第 ${node.lineNumber} 行的 ${key} 不是 !!js 标量`)
  const scalar = entryKey.value.slice('!!js '.length).trim()
  if (!scalar.startsWith("'")) return { __jsExpr: scalar }
  if (scalar.length < 2 || !scalar.endsWith("'")) throw new Error(`第 ${node.lineNumber} 行的 !!js 单引号未闭合`)
  return { __jsExpr: scalar.slice(1, -1).replace(/''/g, "'") }
}

const presetRow = (preset: string): YamlRow => { const row = rowsWhereId(preset)[0]; assert.ok(row !== undefined, `缺少 ${preset}`); return row }
const presetPlugins = (preset: string): YamlRow[] => {
  const row = presetRow(preset); assert.ok(childOf(row, 'config') !== undefined, `${preset} 缺 config`)
  const plugins = childOf(configOf(row), 'plugins'); assert.ok(plugins !== undefined, `${preset} 缺 plugins`)
  return plugins.children
}
const pluginById = (plugins: readonly YamlRow[], id: string): YamlRow | undefined => plugins.find(node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === id)
const pluginOf = (plugins: readonly YamlRow[], id: string): YamlRow => { const row = pluginById(plugins, id); assert.ok(row !== undefined, `缺 ${id}`); return row }
const denyOf = (plugins: readonly YamlRow[]): string[] => listOf(configOf(pluginOf(plugins, 'preset-tools')), 'deny')
const packageRoot = dirname(fileURLToPath(new URL('../../package.json', import.meta.url)))
const baseUrl = PATCH_FILE.href

/** 验证者与协调者共用的 skill-filesystem 目录解析。 */
const resolvedSkillDirs = (preset: string): string[] => {
  const filesystem = pluginOf(presetPlugins(preset), 'skill-filesystem'); assert.equal(nameOf(filesystem), '@deepseek-ai/dsh-skill-filesystem')
  const dirs = childOf(configOf(filesystem), 'customSkillDirs'); assert.ok(dirs !== undefined, `${preset} 缺 customSkillDirs`)
  return dirs.children.map(entry => { assert.ok(entry.text.startsWith('- !!js '), 'customSkillDirs 条目应为 !!js 相对包根解析表达式'); return evaluate({ process, baseUrl }, entry.text.slice('- !!js '.length).trim()) as string })
}

test('cordis.patch.yml 可解析，v1 bundle 收口 7 个静态 preset、内核、哨兵运行时、指挥舱与 worktree 服务', () => {
  assert.ok(TREE.children.length > 0, '整份文件必须解析出顶层节点（不能是空的）')
  assert.equal(rowsWhereId('preset-tools').length, 6, '六个角色预设各一条 preset-tools 行')
  assert.equal(rowsWhereId('sentinel-surface').length, 1, '哨兵必须有且只有一条 sentinel-surface 行')
  assert.equal(rowsWhereId('dsh-orchestrator-bundle').length, 1, '必须有一个 dsh-orchestrator-bundle 组')
  const group = rowsWhereId('dsh-orchestrator-bundle')[0] as YamlRow
  const config = configOf(group)
  const directIds = config.children.map(node => { const own = keyOf(node.text); return own?.key === 'id' ? own.value : undefined })
  const expected = ['orchestrator', 'orch-sentinel-runtime', 'orch-cabin', 'orch-worktree-service', 'orch-assistant-preset', 'orch-coordinator-preset', 'orch-explorer-preset', 'orch-planner-preset', 'orch-executor-preset', 'orch-verifier-preset', 'orch-sentinel-preset']
  assert.deepEqual(expected.filter(id => !directIds.includes(id)), [], 'bundle 组缺少顶层静态行')
  for (const [preset, innerId] of [['orch-assistant-preset', 'orch-assistant'], ['orch-coordinator-preset', 'orch-coordinator'], ['orch-explorer-preset', 'orch-explorer'], ['orch-planner-preset', 'orch-planner'], ['orch-executor-preset', 'orch-executor'], ['orch-verifier-preset', 'orch-verifier'], ['orch-sentinel-preset', 'orch-sentinel']]) assert.equal(valueOf(configOf(presetRow(preset)), 'id'), innerId, `${preset} 的内层 id 不符`)
  // worktree 是根服务：宿主已有同名件时本行必须跳过，否则重复注册会让整行激活失败并回滚插件安装。
  const worktreeRows = rowsWhereId('orch-worktree-service'); assert.equal(worktreeRows.length, 1, '必须只有一行 orch-worktree-service')
  const worktree = worktreeRows[0] as YamlRow
  assert.equal(nameOf(worktree), '@deepseek-ai/dsh-experimental-worktree'); assert.ok(directIds.includes('orch-worktree-service'))
  const entriesScope = (items: Array<{ id: string; name: string }>) => ({ ctx: { loader: { entries: () => items.map(options => ({ options })) } } })
  const guard = (items: Array<{ id: string; name: string }>): boolean => Boolean((interpolate(entriesScope(items), { disabled: jsScalarOf(worktree, 'disabled') }) as { disabled: unknown }).disabled)
  const worktreeName = '@deepseek-ai/dsh-experimental-worktree'
  assert.deepEqual([guard([]), guard([{ id: 'orch-worktree-service', name: worktreeName }]), guard([{ id: 'other-plugin', name: '@deepseek-ai/dsh-other' }]), guard([{ id: 'host-worktree', name: worktreeName }, { id: 'orch-worktree-service', name: worktreeName }])], [false, false, false, true], '宿主已有同名 worktree 服务行时必须跳过本行')
  const cabinRows = rowsWhereId('orch-cabin'); assert.equal(cabinRows.length, 1, '必须只有一行 orch-cabin'); assert.equal(nameOf(cabinRows[0] as YamlRow), '@wjj865-code/dsh-orchestrator/cabin'); assert.ok(directIds.includes('orch-cabin'))
  // agent-team 默认启用，team_task_* 才对新会话暴露。
  const agentTeam = rowsWhereId('agent-team'); assert.equal(agentTeam.length, 1, '必须有一行 agent-team 覆盖'); assert.equal(valueOf(configOf(agentTeam[0] as YamlRow), 'defaultEnabled'), 'true')
})

test('独立哨兵运行时行：bundle 内恰一条，直属 bundle 组，加载本包 /sentinel 入口且无默认 config 覆盖', () => {
  const rows = rowsWhereId('orch-sentinel-runtime'); assert.equal(rows.length, 1, '必须且只有一行 orch-sentinel-runtime')
  const row = rows[0] as YamlRow
  assert.equal(nameOf(row), '@wjj865-code/dsh-orchestrator/sentinel', '哨兵运行时入口名不符'); assert.equal(childOf(row, 'config'), undefined, '默认不写 config，由独立插件 Config 默认值驱动')
  const config = configOf(rowsWhereId('dsh-orchestrator-bundle')[0] as YamlRow)
  assert.ok(config.children.some(node => { const own = keyOf(node.text); return own?.key === 'id' && own.value === 'orch-sentinel-runtime' }), '哨兵运行时必须是 bundle 组的直属行')
  assert.equal(PKG.exports?.['./sentinel'], './lib/src/sentinel/sentinel-plugin.js', 'package.json 必须导出哨兵独立插件入口'); assert.ok(PKG.files?.includes('lib/'), '编译后的 sentinel 插件随 lib/ 进入发布包')
})

test('第七预设 orch-sentinel：仅 persona、条件 native 根与专用空工具面，不挂工具插件，不在协调者子代理白名单', () => {
  const plugins = presetPlugins('orch-sentinel-preset')
  assert.deepEqual(plugins.map(pluginId).sort(), ['persona', 'sentinel-surface', 'tool-registry-native'])
  const surface = pluginOf(plugins, 'sentinel-surface'); assert.equal(nameOf(surface), '@wjj865-code/dsh-orchestrator/sentinel-surface', '空工具面入口名不符'); assert.equal(childOf(surface, 'config'), undefined, '空工具面无需配置')
  assert.equal(PKG.exports?.['./sentinel-surface'], './lib/src/sentinel/sentinel-surface.js', 'package.json 必须导出哨兵空工具面入口')
  const subagent = findAll(presetRow('orch-coordinator-preset'), node => keyOf(node.text)?.key === 'id' && keyOf(node.text)?.value === 'tool-subagent')[0]
  assert.ok(subagent !== undefined, '协调者缺 tool-subagent')
  assert.deepEqual(listOf(configOf(subagent), 'allowedAgentPresets'), ['orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier'], '协调者子代理白名单保持四角色，不得加入哨兵')
})

test('协调者、探索者与执行者各挂一条官方 session_send_message（tool-session-control），planner/verifier 不挂且 preset-tools 不遮挡', () => {
  for (const [preset, count] of [['orch-coordinator-preset', 1], ['orch-explorer-preset', 1], ['orch-executor-preset', 1], ['orch-planner-preset', 0], ['orch-verifier-preset', 0]] as const) assert.equal(findAll(presetRow(preset), node => nameOf(node) === '@deepseek-ai/dsh-tool-session-control').length, count, `${preset} 的 tool-session-control 行数`)
  for (const row of rowsWhereId('preset-tools')) assert.equal(listOf(configOf(row), 'deny').includes('session_send_message'), false)
})

const MANAGED_ROOT_DENY = ['exec_command', 'write_stdin', 'terminal_open', 'terminal_read', 'terminal_send', 'terminal_list', 'terminal_signal', 'terminal_close', 'user_terminal_list', 'user_terminal_read', 'cua_run_code', 'wait_agent', 'working_directory', 'plugin_manager']

test('受管子代理统一文件/Shell 工具面：执行者保留写文件工具与 worktree 工具，只读三角色挂载层关闭 write/edit/applyPatch；Shell 后台关闭、不挂 tool-jobs', () => {
  for (const preset of ['orch-explorer-preset', 'orch-planner-preset', 'orch-executor-preset', 'orch-verifier-preset']) {
    const plugins = presetPlugins(preset); const fs = pluginOf(plugins, 'tool-fs'); const writable = preset === 'orch-executor-preset'
    assert.deepEqual(['read', 'write', 'edit', 'applyPatch'].map(key => valueOf(configOf(fs), key)), writable ? ['true', 'true', 'true', 'true'] : ['true', 'false', 'false', 'false'], `${preset} tool-fs 读写面`)
    for (const id of ['tool-bash', 'tool-pwsh'] as const) {
      const shell = pluginOf(plugins, id); const expr = jsScalarOf(shell, 'disabled').__jsExpr
      assert.deepEqual([evaluate({ process: { platform: 'win32' } }, expr), evaluate({ process: { platform: 'linux' } }, expr)], [id === 'tool-bash', id === 'tool-pwsh'], `${preset} ${id} 的平台禁用分支`)
      assert.deepEqual([valueOf(configOf(shell), 'enableRunInBackground'), valueOf(configOf(shell), 'promoteOnTimeout')], ['false', 'false'], `${preset} ${id} 后台关闭`)
    }
    assert.equal(pluginById(plugins, 'tool-jobs'), undefined, `${preset} 不挂 tool-jobs`)
    assert.deepEqual(denyOf(plugins), MANAGED_ROOT_DENY, `${preset} 只挡根作用域外部工具`)
    const worktree = pluginById(plugins, 'tool-worktree')
    assert.equal(worktree === undefined ? undefined : nameOf(worktree), writable ? '@deepseek-ai/dsh-experimental-tool-worktree' : undefined, `${preset} worktree 仅执行者（协调者另外独挂）`)
  }
  for (const tool of ['enter_worktree', 'create_worktree', 'exit_worktree']) assert.equal(MANAGED_ROOT_DENY.includes(tool), false, `受管 deny 不得遮挡执行者 worktree 工具 ${tool}`)
})

test('验收者的只读技能面：挂载官方 skill-filesystem 与 tool-skill，随包技能目录可按需加载 karpathy-guidelines 且不改写授权', () => {
  const plugins = presetPlugins('orch-verifier-preset')
  assert.equal(plugins.filter(row => pluginId(row) === 'skill-filesystem').length, 1, '验收者必须恰挂一条 skill-filesystem')
  assert.equal(plugins.filter(row => pluginId(row) === 'tool-skill').length, 1, '验收者必须恰挂一条 tool-skill')
  assert.equal(nameOf(pluginOf(plugins, 'tool-skill')), '@deepseek-ai/dsh-tool-skill')
  assert.deepEqual(resolvedSkillDirs('orch-verifier-preset'), ['worker', 'principles', 'workflows'].map(dir => join(packageRoot, 'skills', dir)), '验收者技能根必须解析到随包 worker、principles 与 workflows')
  assert.match(readFileSync(new URL('../../skills/worker/karpathy-guidelines/SKILL.md', import.meta.url), 'utf8'), /^name:\s*karpathy-guidelines\s*$/m, '随包技能必须提供 persona 引用的真实技能 karpathy-guidelines')
  assert.equal(denyOf(plugins).includes('skill'), false, '窄 deny 不得遮挡 skill 工具')
})

test('协调者按需技能挂载 skills/coordinator、skills/planner、skills/principles 与 skills/workflows，orch-model-routing 声明 name/description/whenToUse', () => {
  assert.deepEqual(resolvedSkillDirs('orch-coordinator-preset'), ['coordinator', 'planner', 'principles', 'workflows'].map(dir => join(packageRoot, 'skills', dir)))
  const skillFile = readFileSync(new URL('../../skills/coordinator/orch-model-routing/SKILL.md', import.meta.url), 'utf8')
  assert.match(skillFile, /^name:\s*orch-model-routing\s*$/m, 'orch-model-routing 技能必须声明 name'); assert.match(skillFile, /^description:\s*\S/m, 'orch-model-routing 技能必须声明 description'); assert.match(skillFile, /^whenToUse:\s*\S/m, 'orch-model-routing 技能必须声明 whenToUse')
})

test('协调者与助理的只读/技能边界：deny 名单原样保留，不挂写与 Shell 工具', () => {
  const coordinator = presetPlugins('orch-coordinator-preset')
  assert.equal(nameOf(pluginOf(coordinator, 'tool-worktree')), '@deepseek-ai/dsh-experimental-tool-worktree', '协调者挂官方 tool-worktree')
  const coordinatorFs = pluginOf(coordinator, 'tool-fs'); assert.equal(nameOf(coordinatorFs), '@deepseek-ai/dsh-tool-fs')
  assert.deepEqual(['read', 'write', 'edit', 'applyPatch'].map(key => valueOf(configOf(coordinatorFs), key)), ['true', 'false', 'false', 'false'])
  const search = pluginOf(coordinator, 'tool-fs-search'); assert.equal(nameOf(search), '@deepseek-ai/dsh-tool-fs-search'); assert.equal(valueOf(configOf(search), 'sampleOverCapGlobResults'), 'false')
  for (const id of ['tool-bash', 'tool-pwsh', 'tool-jobs']) assert.equal(pluginById(coordinator, id), undefined, `协调者不应挂 ${id}`)
  assert.deepEqual(denyOf(coordinator), ['write', 'edit', 'apply_patch', 'applyPatch', 'multiedit', 'bash', 'pwsh', 'exec_command', 'write_stdin', 'terminal_open', 'terminal_read', 'terminal_send', 'terminal_list', 'terminal_signal', 'terminal_close', 'user_terminal_list', 'user_terminal_read', 'cua_run_code', 'wait_agent', 'working_directory', 'plugin_manager'])
  const assistant = presetPlugins('orch-assistant-preset')
  assert.deepEqual(assistant.map(pluginId).sort(), ['assistant', 'persona', 'preset-tools', 'skill-filesystem', 'time-context', 'tool-ask-user', 'tool-registry-native', 'tool-skill'])
  assert.equal(nameOf(pluginOf(assistant, 'assistant')), '@wjj865-code/dsh-orchestrator/assistant', '助理 assistant 模块名不符')
  for (const [id, name] of [['skill-filesystem', '@deepseek-ai/dsh-skill-filesystem'], ['tool-skill', '@deepseek-ai/dsh-tool-skill']] as const) {
    const row = pluginOf(assistant, id); assert.equal(nameOf(row), name, `助理 ${id} 的插件名不符`); assert.equal(childOf(row, 'config'), undefined, `助理 ${id} 使用默认用户/项目技能目录，不注入额外 customSkillDirs`)
  }
  for (const id of ['tool-fs', 'tool-bash', 'tool-pwsh', 'tool-jobs', 'tool-web', 'tool-fs-search', 'tool-worktree']) assert.equal(pluginById(assistant, id), undefined, `助理不得挂 ${id}`)
  assert.deepEqual(denyOf(assistant), ['write', 'edit', 'apply_patch', 'applyPatch', 'bash', 'pwsh', 'exec_command', 'write_stdin', 'terminal_open', 'terminal_read', 'terminal_send', 'terminal_list', 'terminal_signal', 'terminal_close', 'user_terminal_list', 'user_terminal_read', 'cua_run_code', 'wait_agent', 'orch_mode', 'team_task_create', 'team_task_get', 'team_task_list', 'team_task_update'])
})

test('四个受管预设各补挂官方 tool-ask-user（仅一条、无额外配置），ask_user_question 不被 preset-tools 遮挡', () => {
  for (const preset of ['orch-explorer-preset', 'orch-planner-preset', 'orch-executor-preset', 'orch-verifier-preset']) {
    const plugins = presetPlugins(preset); const rows = plugins.filter(row => pluginId(row) === 'tool-ask-user')
    assert.equal(rows.length, 1, `${preset} 必须恰挂一条 tool-ask-user`); assert.equal(nameOf(rows[0] as YamlRow), '@deepseek-ai/dsh-tool-ask-user', `${preset} tool-ask-user 插件名不符`)
    assert.equal(childOf(rows[0] as YamlRow, 'config'), undefined, `${preset} tool-ask-user 走宿主默认 legacy 模式，不额外配置`); assert.equal(denyOf(plugins).includes('ask_user_question'), false, `${preset} deny 不得遮挡 ask_user_question`)
  }
  for (const preset of ['orch-assistant-preset', 'orch-coordinator-preset']) assert.equal(presetPlugins(preset).filter(row => pluginId(row) === 'tool-ask-user').length, 1, `${preset} 原有的 tool-ask-user 行保持恰一条`)
  assert.equal(pluginById(presetPlugins('orch-sentinel-preset'), 'tool-ask-user'), undefined, '零工具哨兵不挂 tool-ask-user')
})

test('PTC 边界：六个受限预设（含零工具哨兵）以宿主 Loader 的 native 行决定本地根启停，执行者有意继承宿主根', () => {
  const NATIVE = '@deepseek-ai/dsh-tool-registry-native'
  const unresolvableBase = 'file:///orch-native-root-missing/cordis.patch.yml'
  const entry = (name: string, id: string, disabled?: boolean) => ({ options: { id, name, ...disabled ? { disabled: true } : {} } })
  const hostEntries = (disabled?: boolean) => () => [entry(NATIVE, 'include:tool-registry-native', disabled)]
  const guardScopes: Array<[string, object, boolean]> = [
    ['宿主 native 行在场且启用', { ctx: { loader: { entries: hostEntries() } }, process, baseUrl: unresolvableBase }, false],
    ['宿主 native 行被禁用但仍存在', { ctx: { loader: { entries: hostEntries(true) } }, process, baseUrl: unresolvableBase }, false],
    ['宿主只有 PTC 行', { ctx: { loader: { entries: () => [entry('@deepseek-ai/dsh-tool-registry-ptc', 'include:tool-registry-ptc')] } }, process, baseUrl: unresolvableBase }, true],
    ['宿主没有 native 行', { ctx: { loader: { entries: () => [] } }, process, baseUrl: unresolvableBase }, true],
    ['loader 不可用', { ctx: {}, process, baseUrl: unresolvableBase }, true],
    ['loader.entries 抛错', { ctx: { loader: { entries: () => { throw new Error('loader unavailable') } } }, process, baseUrl: unresolvableBase }, true],
  ]
  for (const preset of ['orch-assistant-preset', 'orch-coordinator-preset', 'orch-explorer-preset', 'orch-planner-preset', 'orch-verifier-preset', 'orch-sentinel-preset']) {
    const plugins = presetPlugins(preset); const nativeRows = plugins.filter(row => pluginId(row) === 'tool-registry-native')
    assert.equal(nativeRows.length, 1, `${preset} 必须恰有一条 id 为 tool-registry-native 的行`); assert.equal(plugins.filter(row => nameOf(row) === NATIVE).length, 1, `${preset} 必须恰挂一条 ${NATIVE}`)
    const row = nativeRows[0] as YamlRow; assert.equal(nameOf(row), NATIVE, `${preset} native 根 name 不符`)
    if (preset === 'orch-sentinel-preset') assert.equal(valueOf(configOf(row), 'allow'), '[]', '哨兵 native 根也拒绝 Agent 私有工具')
    else assert.equal(childOf(row, 'config'), undefined, `${preset} native 根行无需配置`)
    const expr = jsScalarOf(row, 'disabled').__jsExpr
    for (const [label, scope, expected] of guardScopes) assert.equal(Boolean(evaluate(scope, expr)), expected, `${preset} ${label}`)
    if (preset === 'orch-sentinel-preset') { assert.equal(pluginById(plugins, 'preset-tools'), undefined, '哨兵不用 preset-tools（空 allow 会报错），改用专用空工具面'); assert.equal(childOf(pluginOf(plugins, 'sentinel-surface'), 'config'), undefined, 'sentinel-surface 无需配置') }
    else for (const reserved of ['run_code', 'tool-registry-native']) assert.equal(denyOf(plugins).includes(reserved), false, `${preset} 不得靠 deny 名单遮 ${reserved}`)
    assert.equal(pluginById(plugins, 'tool-registry-ptc'), undefined, `${preset} 不挂 PTC 根`)
  }
  const executor = presetPlugins('orch-executor-preset')
  assert.equal(pluginById(executor, 'tool-registry-native'), undefined, '执行者有意不挂 native 根，继承宿主根保留脚本执行'); assert.equal(executor.some(row => nameOf(row) === NATIVE), false, '执行者不挂 native 根行')
  assert.equal(pluginById(executor, 'tool-registry-ptc'), undefined, '执行者不强制挂 PTC 根'); assert.equal(denyOf(executor).includes('run_code'), false, '执行者 deny 不得点名 run_code')
})

test('编排组合不声明独立记忆插件或旧包装入口（即使该行禁用）', () => {
  const memoryRows = findAll(TREE, node => keyOf(node.text)?.key === 'name' && /^(?:dsh-auto-memory|@wjj865-code\/dsh-orchestrator\/auto-memory)$/.test(scalarOf(node).replace(/^['"]|['"]$/g, '')))
  assert.deepEqual(memoryRows.map(row => row.text), [])
})
