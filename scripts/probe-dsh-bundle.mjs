#!/usr/bin/env node
// 真机集成回归探针（DSH 0.3.0-rc.1 / 0.2.x）：
//   1. npm pack 当前工作树成 tarball（验证真实安装闭包，非 link:）
//   2. 在隔离的 DSH_HOME（位于用户目录下挂临时根，避开 os.tmpdir() 默认可写白名单）下执行：
//        dsh plugin add <packed-tgz>
//   3. 挂探针插件拉起真实 `dsh web`，检查：
//      - cordis:group 原子挂载：6 个静态 Preset（orch-assistant / orch-coordinator / orch-explorer / orch-planner / orch-executor / orch-verifier）全部就绪
//      - orch-assistant 工具面：assistant_list_workspaces / assistant_create_coordinator，零写工具、零 Shell、无任务板/orch_mode
//      - orch-coordinator 工具面：无 write/edit/apply_patch/bash/pwsh 与 wait_agent，含 subagent（agent_preset enum 精确匹配 4 个子角色）、
//        list_agents / send_message / interrupt_agent、官方 team_task_*（defaultEnabled 生效）、session_send_message（完成回报）
//      - orch-coordinator customSkillDirs 发现 skills/coordinator（orch-plan / orch-execute / orch-verify / grill-me）与 skills/planner（plan-protocol）
//      - 根工具 workspace_active_branches：六个预设工具表都包含（根作用域、不在 preset-tools deny）；协调者真机调用（workspace_path=targetRepo, days 7）返回可解析 JSON，branches 含 main，workspace 匹配目标仓库
//      - 自动记忆：loader 里只有 orch-auto-memory 一行（name 为本包包装入口 @wjj865-code/dsh-orchestrator/auto-memory）；协调者具备 memory_search/read/write/list/delete/prune
//      - 四个受管子代理（explorer/planner/executor/verifier）统一 read/write/edit/apply_patch + 平台 Shell；不挂 tool-jobs、无后台/promote；
//        根作用域夹具工具（plugin_manager / terminal_send）对 standard 预设可见，对四个受管角色与协调者不可见（窄 deny 生效）
//      - 四个受管角色默认只读（未授写域），仅 executor 挂 worktree 工具；planner 能加载 skills/planner，executor 能加载 skills/worker
//      - 目标仓 .gitignore 显式忽略 .dsh-orch/ 与 .agents/worktrees/（不依赖本机全局 ignore）
//      - orch_mode start 后：无写域的 executor 在主分支写 → 工具已执行但调用失败（ORCH_WRITE_VIOLATION），文件仍在、违规入 state 与 violations.jsonl
//      - 受管子角色调 orch_mode 写动作被拒且状态不变；授权 scope 覆盖主分支路径时写入仍因 protected-branch 失败且文件保留
//      - 授权后：两个 executor 用官方 worktree 工具进入各自 worktree，协调者登记绝对路径写域，两者写入产物与测试成功
//      - verifier 跑 node --test 成功发布新鲜证据；之后 verifier 越界写 → 调用失败不回滚、证据全部 stale、coordinator complete 被拒
//      - verifier 复验后新鲜证据恢复结单资格，complete 通过并保留违规历史，cancel 复位
//   4. 执行 `dsh plugin remove @wjj865-code/dsh-orchestrator` 验证单次卸净，清理全部临时目录。
//
// 用法：node scripts/probe-dsh-bundle.mjs [--keep-temp] [--skip-build]

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = resolve(__dirname, '..')
const ARGS = new Set(process.argv.slice(2))
const KEEP_TEMP = ARGS.has('--keep-temp')
const SKIP_BUILD = ARGS.has('--skip-build')

const DSH_BIN = process.env.DSH_CLI_PATH
  ?? (process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
    : 'dsh')

function resolveDshLaunch(args, env) {
  if (process.platform === 'win32' && /\.cmd$/i.test(DSH_BIN)) {
    const binDir = dirname(DSH_BIN)
    const exe = resolve(binDir, '..', '..', '..', '..', 'DeepSeek Harness.exe')
    const cli = resolve(binDir, '..', '..', '..', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js')
    if (existsSync(exe)) {
      return {
        cmd: exe,
        args: ['--expose-internals', cli, ...args],
        env: { ...env, ELECTRON_RUN_AS_NODE: '1' },
      }
    }
  }
  return { cmd: DSH_BIN, args, env }
}

function fail(message) {
  console.error(`[probe-dsh-bundle] FAIL: ${message}`)
  process.exit(1)
}

function assert(condition, message) {
  if (!condition) fail(message)
}

function runCmd(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    encoding: 'utf8',
    ...opts,
  })
  return {
    status: res.status ?? -1,
    stdout: res.stdout ?? '',
    stderr: res.stderr ?? '',
    error: res.error,
  }
}

function runDsh(args, env) {
  const launch = resolveDshLaunch(args, env)
  return runCmd(launch.cmd, launch.args, { env: launch.env })
}

function log(msg) {
  process.stderr.write(`${msg}\n`)
}

if (!existsSync(DSH_BIN) && DSH_BIN !== 'dsh') {
  fail(`未找到本地 DSH CLI：${DSH_BIN}（可通过环境变量 DSH_CLI_PATH 指定）`)
}

// 1. 构建服务端产物并打包 tarball
if (!SKIP_BUILD) {
  log('[probe-dsh-bundle] 1/5 构建产物 (pnpm run build:server)...')
  const buildRes = runCmd('pnpm', ['run', 'build:server'], { cwd: REPO_ROOT, shell: process.platform === 'win32' })
  if (buildRes.status !== 0) {
    fail(`build:server 失败:\n${buildRes.stdout}\n${buildRes.stderr}`)
  }
}

// 临时目录建在 %USERPROFILE% 下（避开 os.tmpdir() 被 DSH 沙箱默认放行导致假阴性）
const workRoot = mkdtempSync(join(homedir(), '.dsh-bundle-probe-'))
log(`[probe-dsh-bundle] 临时目录：${workRoot}`)
const dshHome = join(workRoot, 'dsh-home')
const tarballDir = join(workRoot, 'tarball')
const targetRepo = join(workRoot, 'target-repo')
const probeDir = join(workRoot, 'probe-plugin')
const resultFile = join(workRoot, 'probe-result.json')

function cleanup() {
  if (KEEP_TEMP) {
    log(`[probe-dsh-bundle] --keep-temp 保留临时目录：${workRoot}`)
    return
  }
  try {
    rmSync(workRoot, { recursive: true, force: true })
  } catch (err) {
    console.warn(`[probe-dsh-bundle] 清理临时目录失败 (${workRoot}): ${err.message}`)
  }
}

try {
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(tarballDir, { recursive: true })
  mkdirSync(targetRepo, { recursive: true })
  mkdirSync(probeDir, { recursive: true })

  // 初始化隔离的 git 目标仓库（默认分支 main）；状态目录与 worktree 池由仓库自己的 .gitignore 忽略。
  execFileSync('git', ['init', '-b', 'main'], { cwd: targetRepo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'probe@example.com'], { cwd: targetRepo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Probe'], { cwd: targetRepo, stdio: 'pipe' })
  writeFileSync(join(targetRepo, '.gitignore'), '.dsh-orch/\n.agents/worktrees/\n', 'utf8')
  writeFileSync(join(targetRepo, 'README.md'), '# target-repo\n', 'utf8')
  execFileSync('git', ['add', '.'], { cwd: targetRepo, stdio: 'pipe' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: targetRepo, stdio: 'pipe' })

  log('[probe-dsh-bundle] 2/5 打包 tarball 并执行单次 dsh plugin add...')
  const packRes = runCmd('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', tarballDir], {
    cwd: REPO_ROOT,
    shell: process.platform === 'win32',
  })
  assert(packRes.status === 0, `npm pack 失败: ${packRes.stderr}`)
  const packedMeta = JSON.parse(packRes.stdout)
  assert(Array.isArray(packedMeta) && packedMeta.length === 1, 'npm pack --json 应产出一个 tarball')
  const tgzPath = join(tarballDir, packedMeta[0].filename)
  assert(existsSync(tgzPath), `tarball 不存在: ${tgzPath}`)

  const env = { ...process.env, DSH_HOME: dshHome }
  const addRes = runDsh(['plugin', '--profile', 'web', 'add', tgzPath], env)
  if (addRes.status !== 0) {
    fail(`dsh plugin add 失败 (exit=${addRes.status}):\nSTDOUT:\n${addRes.stdout}\nSTDERR:\n${addRes.stderr}`)
  }
  log('[probe-dsh-bundle]     dsh plugin add 成功')

  // 3. 写入运行时探针插件与 --patch 覆盖文件
  const probeJsPath = join(probeDir, 'index.mjs')
  const probePatchPath = join(probeDir, 'probe.patch.yml')
  writeFileSync(probeJsPath, `
import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'

export const name = 'dsh-bundle-probe-runner'
export const inject = ['agentPresets', 'sessionController', 'tools', 'workingDirectory', 'workspaceRegistry']

export function apply(ctx) {
  const progressFile = ${JSON.stringify(join(workRoot, 'progress.log'))}
  const step = (m) => {
    try { appendFileSync(progressFile, new Date().toISOString() + ' ' + m + '\\n') } catch {}
    process.stderr.write('[probe-plugin] ' + m + '\\n')
  }
  step('apply entered')
  // 夹具：冒充第三方插件，在根作用域注册窄 deny 名单里的两个名字。
  // standard 预设必须能看到它们（控制组），否则夹具没落到全局层，后面「受管角色看不到」的断言就没有意义。
  const FIXTURE_GLOBAL_TOOLS = ['plugin_manager', 'terminal_send']
  let fixtureError = null
  for (const name of FIXTURE_GLOBAL_TOOLS) {
    try {
      ctx.tools.register({
        name,
        description: 'probe fixture (fake global tool)',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value === undefined ? '' : String(value) }] },
        execute: async () => 'probe fixture',
      })
    } catch (err) {
      fixtureError = 'fixture register failed: ' + (err?.message ?? String(err))
    }
  }
  const resultFile = ${JSON.stringify(resultFile)}
  const targetRepo = ${JSON.stringify(targetRepo)}

  const run = async () => {
    const report = { ok: false, errors: [], presets: [], checks: {} }
    if (fixtureError !== null) report.errors.push(fixtureError)
    try {
      // A. 检查 6 个静态 Preset 是否由 cordis:group 原子挂载
      step('A: listing presets')
      const rawPresets = await ctx.agentPresets.list()
      const presetIds = rawPresets.map(p => p.id)
      report.presets = presetIds
      for (const expected of ['orch-assistant', 'orch-coordinator', 'orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier']) {
        if (!presetIds.includes(expected)) {
          report.errors.push('missing preset: ' + expected)
        }
      }
      // 窄 deny 覆盖的根作用域外部工具（原 &readOnlyDeny 去掉文件/Shell 工具）。
      const EXTERNAL_ROOT_TOOLS = [
        'exec_command', 'write_stdin',
        'terminal_open', 'terminal_read', 'terminal_send', 'terminal_list', 'terminal_signal', 'terminal_close',
        'user_terminal_list', 'user_terminal_read', 'cua_run_code',
        'wait_agent', 'working_directory', 'plugin_manager',
      ]
      const TERMINAL_TOOLS = [
        'terminal_open', 'terminal_read', 'terminal_send', 'terminal_list', 'terminal_signal', 'terminal_close',
        'user_terminal_list', 'user_terminal_read', 'exec_command', 'write_stdin', 'cua_run_code',
      ]
      const FILE_TOOLS = ['read', 'write', 'edit', 'apply_patch']
      const JOB_TOOLS = ['job_output', 'job_list', 'job_kill']
      const shellName = process.platform === 'win32' ? 'pwsh' : 'bash'
      const leakedRootTools = toolNames => EXTERNAL_ROOT_TOOLS.filter(name => toolNames.includes(name))
      const cabin = await (async () => {
        for (let i = 0; i < 50; i += 1) {
          const found = (ctx.workspaceRegistry.list() || []).find(workspace => workspace.title === '指挥舱')
          if (found !== undefined) return found
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        return undefined
      })()
      report.checks.cabin = { found: cabin !== undefined, path: cabin && cabin.path, exists: cabin !== undefined && existsSync(cabin.path) }
      if (cabin === undefined) report.errors.push('missing cabin workspace')
      else if (!existsSync(cabin.path)) report.errors.push('cabin workspace path missing: ' + cabin.path)

      const inspectPreset = async (presetId) => {
        step('inspectPreset: ' + presetId)
        const created = await ctx.sessionController.create({ cwd: targetRepo, agentPreset: presetId })
        const sessionId = created?.id ?? created?.sessionId ?? created?.session?.id
        const resolved = await ctx.sessionController.resolveAgent(sessionId)
        if (resolved?.error !== undefined) throw new Error('resolveAgent failed: ' + JSON.stringify(resolved.error))
        const agent = resolved?.agent ?? resolved
        const liveAgent = ctx.get('agents')?.get(agent.id) === agent
        const ac = new AbortController()
        // 用 definitions / getAll（可见定义，不求值 when 条件）：isolated profile 里 web_search 等条件工具的
        // 可用性求值会抛 ToolActivationError，但这不影响工具面本身的断言。
        // DSH 0.3.0 移除了 definitions(agent)，改用 getAll(agent)；两者都按 agent scope 取可见工具。
        const toolList = typeof ctx.tools.definitions === 'function'
          ? ctx.tools.definitions(agent)
          : ctx.tools.getAll(agent)
        const toolNames = toolList.map(t => t.name).sort()
        const subagentTool = toolList.find(t => t.name === 'subagent')
        const skillsSvc = ctx.get('skills')
        const skillNames = skillsSvc && typeof skillsSvc.list === 'function'
          ? (await skillsSvc.list({ scope: agent, cwd: targetRepo, signal: ac.signal })).map(s => s.name).sort()
          : []
        const agentTeams = ctx.get('agentTeams')
        let teamEnabled = null
        try {
          teamEnabled = agentTeams && typeof agentTeams.isEnabled === 'function' ? agentTeams.isEnabled(agent) : null
        } catch (err) {
          teamEnabled = 'error: ' + (err?.message ?? String(err))
        }
        step('inspectPreset done: ' + presetId + ' tools=' + toolNames.length + ' team=' + teamEnabled)
        return { sessionId, agent, liveAgent, toolNames, subagentTool, skillNames, teamEnabled }
      }

      // 不传 toolSet：只放行无条件注册的工具（write 与 worktree 工具都是预设立即注册的）。
      const execOne = async (agent, name, callId, args) => {
        const ac = new AbortController()
        const batch = await ctx.tools.execute({
          agent,
          signal: ac.signal,
          calls: [{ type: 'tool_call', id: callId, name, arguments: args }],
        })
        return batch.results[0]?.result
      }

      const stateFile = join(targetRepo, '.dsh-orch', 'state.json')
      const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'))
      const codeOf = r => r?.error?.info?.code
      const textOf = r => JSON.stringify(r)
      const outputOf = (r) => {
        const bits = []
        for (const block of r?.content ?? []) if (block && block.type === 'text') bits.push(block.text)
        const v = r?.value
        if (typeof v === 'string') bits.push(v)
        if (v && v.stdout && typeof v.stdout.text === 'string') bits.push(v.stdout.text)
        if (v && v.stderr && typeof v.stderr.text === 'string') bits.push(v.stderr.text)
        return bits.join('\\n')
      }
      const isViolation = r => r?.isError === true && codeOf(r) === 'ORCH_WRITE_VIOLATION'

      // B. 校验 orch-coordinator
      const coord = await inspectPreset('orch-coordinator')
      const coordHasWriteOrShell = coord.toolNames.some(n =>
        ['write', 'edit', 'apply_patch', 'bash', 'pwsh'].includes(n)
      )
      const subagentPresetEnum = coord.subagentTool?.parameters?.properties?.agent_preset?.enum ?? []
      const hasTeamTools = ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update']
        .every(t => coord.toolNames.includes(t))
      const hasSubagentControl = ['list_agents', 'send_message', 'interrupt_agent']
        .every(t => coord.toolNames.includes(t))
      const hasWaitAgent = coord.toolNames.includes('wait_agent')
      const hasSessionSendMessage = coord.toolNames.includes('session_send_message')
      const coordLeakedRootTools = leakedRootTools(coord.toolNames)
      const coordSkillsExpected = ['orch-plan', 'orch-execute', 'orch-verify', 'grill-me', 'plan-protocol']
      const missingCoordSkills = coordSkillsExpected.filter(s => !coord.skillNames.includes(s))
      const MEMORY_TOOLS = ['memory_search', 'memory_read', 'memory_write', 'memory_list', 'memory_delete', 'memory_prune']
      const missingMemoryTools = MEMORY_TOOLS.filter(name => !coord.toolNames.includes(name))
      const autoMemoryEntries = (() => {
        try {
          const entries = Array.from(ctx.loader.entries())
          return entries.filter(entry => entry?.options?.name === '@wjj865-code/dsh-orchestrator/auto-memory').map(entry => entry.options?.id ?? '(no id)')
        } catch (err) {
          return 'error: ' + (err?.message ?? String(err))
        }
      })()
      report.checks.coordinator = {
        liveAgent: coord.liveAgent,
        hasWriteOrShell: coordHasWriteOrShell,
        subagentPresetEnum,
        teamEnabled: coord.teamEnabled,
        hasTeamTools,
        hasSubagentControl,
        hasWaitAgent,
        hasSessionSendMessage,
        leakedRootTools: coordLeakedRootTools,
        skillNames: coord.skillNames,
        missingCoordSkills,
        memoryTools: MEMORY_TOOLS.filter(name => coord.toolNames.includes(name)),
        missingMemoryTools,
        toolCount: coord.toolNames.length,
        toolNames: coord.toolNames,
      }
      if (coordHasWriteOrShell) report.errors.push('coordinator exposes write/shell tools')
      if (!hasSessionSendMessage) report.errors.push('coordinator missing session_send_message (completion report)')
      if (JSON.stringify([...subagentPresetEnum].sort()) !== JSON.stringify(['orch-executor', 'orch-explorer', 'orch-planner', 'orch-verifier'])) {
        report.errors.push('unexpected subagent agent_preset enum: ' + JSON.stringify(subagentPresetEnum))
      }
      if (!coord.teamEnabled || !hasTeamTools) {
        report.errors.push('agent-team defaultEnabled or team_task_* tools missing on coordinator')
      }
      if (!hasSubagentControl) {
        report.errors.push('subagent-control tools missing on coordinator: ' + JSON.stringify(coord.toolNames))
      }
      if (hasWaitAgent) {
        report.errors.push('coordinator must not expose wait_agent (blocking wait card)')
      }
      if (coordLeakedRootTools.length > 0) {
        report.errors.push('coordinator exposes root terminal/outbound tools: ' + coordLeakedRootTools.join(', '))
      }
      if (missingCoordSkills.length > 0) {
        report.errors.push('missing coordinator skills: ' + missingCoordSkills.join(', '))
      }
      report.checks.memory = { autoMemoryEntries, memoryTools: report.checks.coordinator.memoryTools }
      if (!Array.isArray(autoMemoryEntries)) {
        report.errors.push('cannot inspect loader entries for auto-memory wrapper: ' + autoMemoryEntries)
      } else if (autoMemoryEntries.length !== 1) {
        report.errors.push('expected exactly one auto-memory wrapper loader entry, got ' + JSON.stringify(autoMemoryEntries))
      } else if (autoMemoryEntries[0] !== 'orch-auto-memory') {
        report.errors.push('auto-memory wrapper should come from orch-auto-memory, got ' + JSON.stringify(autoMemoryEntries))
      }
      if (missingMemoryTools.length > 0) {
        report.errors.push('coordinator missing memory tools: ' + missingMemoryTools.join(', '))
      }

      // B2. 校验 orch-assistant（助理只建会话，不写不跑命令；工具面与 deny 保持原样）
      const assistant = await inspectPreset('orch-assistant')
      const assistantHasWriteOrShell = assistant.toolNames.some(n =>
        ['write', 'edit', 'apply_patch', 'bash', 'pwsh'].includes(n)
      )
      const assistantHasTaskTools = assistant.toolNames.some(n =>
        n === 'orch_mode' || n.startsWith('team_task_')
      )
      const assistantTerminalTools = assistant.toolNames.filter(name => TERMINAL_TOOLS.includes(name))
      const hasAssistantTools = ['assistant_list_workspaces', 'assistant_create_coordinator']
        .every(t => assistant.toolNames.includes(t))
      report.checks.assistant = {
        liveAgent: assistant.liveAgent,
        hasAssistantTools,
        hasWriteOrShell: assistantHasWriteOrShell,
        hasTaskTools: assistantHasTaskTools,
        terminalTools: assistantTerminalTools,
        toolNames: assistant.toolNames,
      }
      if (!hasAssistantTools) {
        report.errors.push('assistant tools missing: ' + JSON.stringify(assistant.toolNames))
      }
      if (assistantHasWriteOrShell) report.errors.push('assistant exposes write/shell tools')
      if (assistantHasTaskTools) report.errors.push('assistant exposes task-board/orch_mode tools')
      if (assistantTerminalTools.length > 0) {
        report.errors.push('assistant exposes terminal tools: ' + assistantTerminalTools.join(', '))
      }
      if (cabin !== undefined) {
        step('B3: assistant creates a coordinator in the cabin')
        const createRes = await execOne(assistant.agent, 'assistant_create_coordinator', 'probe-assistant-create', {
          task: 'probe: 仅确认任务已投递，不要改任何文件。',
          workspace_id: cabin.id,
          title: 'probe-assistant',
        })
        const createText = JSON.stringify(createRes)
        report.checks.assistant.create = createRes
        if (createRes?.isError !== false) report.errors.push('assistant create failed: ' + createText)
        if (/throwIfAborted|创建协调者会话失败|投递任务失败|参数非法|工作区不在已登记列表/.test(createText)) {
          report.errors.push('assistant create returned an error text: ' + createText)
        }
        const createdId = (() => {
          try { return JSON.parse(createRes?.value ?? '{}').sessionId } catch { return undefined }
        })()
        const permissionPresets = ctx.get('permissionPresets')
        const sandboxPolicy = ctx.get('sandboxPolicy')
        if (createdId !== undefined && permissionPresets && typeof permissionPresets.current === 'function') {
          const found = await ctx.sessionController.resolveAgent(createdId)
          const session = (found?.agent ?? found)?.session
          const current = session ? permissionPresets.current(session) : undefined
          const sandbox = session && sandboxPolicy ? sandboxPolicy.overrideOf(session) : undefined
          report.checks.assistant.coordinatorPermission = { current, sandbox }
          if (current !== 'danger-full-access') report.errors.push('coordinator permission preset is ' + current + ', expected danger-full-access')
          if (sandbox !== 'danger-full-access') report.errors.push('coordinator sandbox override is ' + sandbox + ', expected danger-full-access')
        } else {
          report.errors.push('cannot verify coordinator permission: ' + createText)
        }
      }

      // C. 四个受管子代理的工具面：统一文件/Shell + 窄 deny 外部根工具，job 工具与后台全部缺席
      const explorer = await inspectPreset('orch-explorer')
      const planner = await inspectPreset('orch-planner')
      const verifier = await inspectPreset('orch-verifier')
      const executor = await inspectPreset('orch-executor')
      const managedSurfaces = { explorer, planner, executor, verifier }
      for (const [role, inspected] of Object.entries(managedSurfaces)) {
        const surface = {
          missingFileTools: FILE_TOOLS.filter(name => !inspected.toolNames.includes(name)),
          hasShell: inspected.toolNames.includes(shellName),
          leakedRootTools: leakedRootTools(inspected.toolNames),
          jobTools: JOB_TOOLS.filter(name => inspected.toolNames.includes(name)),
          worktreeTools: ['enter_worktree', 'create_worktree', 'exit_worktree'].filter(name => inspected.toolNames.includes(name)),
        }
        report.checks[role] = { ...report.checks[role], toolNames: inspected.toolNames, surface }
        if (surface.missingFileTools.length > 0) report.errors.push(role + ' missing file tools: ' + surface.missingFileTools.join(', '))
        if (!surface.hasShell) report.errors.push(role + ' missing platform shell ' + shellName + ': ' + JSON.stringify(inspected.toolNames))
        if (surface.leakedRootTools.length > 0) report.errors.push(role + ' exposes root external tools: ' + surface.leakedRootTools.join(', '))
        if (surface.jobTools.length > 0) report.errors.push(role + ' exposes job tools: ' + surface.jobTools.join(', '))
        const hasWorktree = surface.worktreeTools.includes('enter_worktree') || surface.worktreeTools.includes('create_worktree')
        if (role === 'executor' && !hasWorktree) report.errors.push('executor missing worktree tool (enter_worktree / create_worktree)')
        if (role !== 'executor' && surface.worktreeTools.length > 0) report.errors.push(role + ' exposes worktree tools: ' + surface.worktreeTools.join(', '))
      }
      const plannerMissingSkills = ['plan-protocol'].filter(s => !planner.skillNames.includes(s))
      report.checks.planner.missingSkills = plannerMissingSkills
      if (plannerMissingSkills.length > 0) report.errors.push('missing planner skills: ' + plannerMissingSkills.join(', '))
      const workerSkillsExpected = ['karpathy-guidelines', 'refactor']
      const missingWorkerSkills = workerSkillsExpected.filter(s => !executor.skillNames.includes(s))
      report.checks.executor.missingWorkerSkills = missingWorkerSkills
      if (missingWorkerSkills.length > 0) report.errors.push('missing worker skills: ' + missingWorkerSkills.join(', '))
      // 0.3.0 把 create_worktree 改名为 enter_worktree（另加 exit_worktree），两代名字都要认。
      const worktreeTool = executor.toolNames.includes('enter_worktree')
        ? 'enter_worktree'
        : executor.toolNames.includes('create_worktree') ? 'create_worktree' : undefined
      report.checks.executor.worktreeTool = worktreeTool
      if (worktreeTool === undefined) report.errors.push('executor missing worktree tool (enter_worktree / create_worktree)')

      // E. 根工具 workspace_active_branches：六个预设可见 + 协调者真机调用。
      step('E: workspace_active_branches visibility')
      const ROOT_BRANCH_TOOL = 'workspace_active_branches'
      const rootToolVisible = {
        assistant: assistant.toolNames.includes(ROOT_BRANCH_TOOL),
        coordinator: coord.toolNames.includes(ROOT_BRANCH_TOOL),
        explorer: explorer.toolNames.includes(ROOT_BRANCH_TOOL),
        planner: planner.toolNames.includes(ROOT_BRANCH_TOOL),
        executor: executor.toolNames.includes(ROOT_BRANCH_TOOL),
        verifier: verifier.toolNames.includes(ROOT_BRANCH_TOOL),
      }
      for (const [role, visible] of Object.entries(rootToolVisible)) {
        if (!visible) report.errors.push('workspace_active_branches missing on ' + role)
      }
      step('E2: coordinator calls workspace_active_branches')
      const branchesRes = await execOne(coord.agent, ROOT_BRANCH_TOOL, 'probe-workspace-active-branches', {
        workspace_path: targetRepo,
        days: 7,
      })
      const branchesText = JSON.stringify(branchesRes)
      let branchesParsed
      let branchesParseOk = false
      try {
        branchesParsed = JSON.parse(branchesRes?.value ?? '')
        branchesParseOk = typeof branchesParsed === 'object' && branchesParsed !== null
      } catch {
        branchesParsed = undefined
      }
      const normalizedTarget = realpathSync.native(targetRepo).split(sep).join('/').toLowerCase()
      const branchNames = Array.isArray(branchesParsed?.branches) ? branchesParsed.branches.map(b => b.name) : []
      const workspaceMatches = typeof branchesParsed?.workspace === 'string'
        && branchesParsed.workspace.toLowerCase() === normalizedTarget
      report.checks.activeBranches = {
        visible: rootToolVisible,
        isError: branchesRes?.isError,
        parseOk: branchesParseOk,
        workspace: branchesParsed?.workspace,
        workspaceMatches,
        branchNames,
        raw: branchesText.slice(0, 600),
      }
      if (branchesRes?.isError !== false || !branchesParseOk) {
        report.errors.push('workspace_active_branches call failed: ' + branchesText)
      } else {
        if (!workspaceMatches) report.errors.push('workspace_active_branches workspace mismatch: ' + JSON.stringify(branchesParsed?.workspace))
        if (!branchNames.includes('main')) report.errors.push('workspace_active_branches missing main branch: ' + JSON.stringify(branchNames))
      }

      // 控制组：夹具工具确实在全局层，standard 预设能看到；受管角色与协调者看不到才算窄 deny 生效。
      let control
      try {
        control = await inspectPreset('standard')
      } catch (err) {
        report.errors.push('cannot inspect standard control preset: ' + (err?.message ?? String(err)))
      }
      const visibleFixtures = (inspected) => inspected === undefined ? null : FIXTURE_GLOBAL_TOOLS.filter(name => inspected.toolNames.includes(name))
      const fixtureVisibility = {
        control: visibleFixtures(control),
        coordinator: visibleFixtures(coord),
        assistant: visibleFixtures(assistant),
        explorer: visibleFixtures(explorer),
        planner: visibleFixtures(planner),
        executor: visibleFixtures(executor),
        verifier: visibleFixtures(verifier),
      }
      report.checks.globalFixture = { registered: FIXTURE_GLOBAL_TOOLS, visible: fixtureVisibility }
      if (fixtureVisibility.control === null || fixtureVisibility.control.length !== FIXTURE_GLOBAL_TOOLS.length) {
        report.errors.push('fixture global tools not visible to standard control preset (deny assertions would be vacuous): ' + JSON.stringify(fixtureVisibility.control))
      }
      for (const role of ['coordinator', 'explorer', 'planner', 'executor', 'verifier']) {
        const names = fixtureVisibility[role] ?? []
        if (names.length > 0) report.errors.push(role + ' exposes fixture global tools: ' + names.join(', '))
      }

      // F. 执行后写域后检真机回归：默认只读、失败不回滚、违规审计
      step('F1: orch_mode start')
      const startRes = await execOne(coord.agent, 'orch_mode', 'probe-mode-start', { action: 'start' })
      const startOk = startRes?.isError === false && outputOf(startRes).includes('编排模式已开启')
      report.checks.kernel = { hasOrchMode: coord.toolNames.includes('orch_mode'), startOk, startText: outputOf(startRes).slice(0, 300) }
      if (!report.checks.kernel.hasOrchMode) report.errors.push('kernel orch_mode tool missing')
      if (!startOk) report.errors.push('orch_mode start failed: ' + textOf(startRes).slice(0, 800))
      let state = readState()
      if (state.active !== true) report.errors.push('state.active not true after start')

      step('F2: unscoped executor write on main must fail after execution and keep the file')
      const guardExecutor = await inspectPreset('orch-executor')
      const unscopedFile = join(targetRepo, 'PROBE_UNSCOPED.txt')
      const unscopedRes = await execOne(guardExecutor.agent, 'write', 'probe-unscoped-write', {
        file_path: unscopedFile,
        content: 'unscoped write stays\\n',
      })
      const unscopedState = readState()
      const unscopedText = outputOf(unscopedRes)
      const unscopedViolation = unscopedState.violations[unscopedState.violations.length - 1]
      report.checks.unscoped = {
        blocked: isViolation(unscopedRes),
        code: codeOf(unscopedRes) ?? null,
        fileExists: existsSync(unscopedFile),
        violations: unscopedState.violations.length,
        lastViolation: unscopedViolation ?? null,
        text: unscopedText.slice(0, 800),
      }
      if (!isViolation(unscopedRes)) report.errors.push('unscoped executor write was not blocked with ORCH_WRITE_VIOLATION: ' + textOf(unscopedRes).slice(0, 1200))
      if (!existsSync(unscopedFile)) report.errors.push('unscoped write was not executed or was rolled back (file missing)')
      if (!unscopedText.includes('工具已执行，改动未回滚')) report.errors.push('violation feedback missing non-rollback notice')
      if (!unscopedText.includes('outside-scope') || !unscopedText.includes('protected-branch')) {
        report.errors.push('unscoped main violation missing outside-scope/protected-branch reasons: ' + unscopedText.slice(0, 500))
      }
      if (unscopedViolation === undefined || !unscopedViolation.paths.includes('PROBE_UNSCOPED.txt') || unscopedViolation.reason !== 'outside-scope, protected-branch') {
        report.errors.push('unscoped violation not recorded in state.violations: ' + JSON.stringify(unscopedViolation))
      }
      const violationsLog = join(targetRepo, '.dsh-orch', 'violations.jsonl')
      const violationLogLines = existsSync(violationsLog) ? readFileSync(violationsLog, 'utf8').trim().split('\\n') : []
      const loggedUnscoped = violationLogLines.some(line => line.includes('PROBE_UNSCOPED.txt'))
      report.checks.unscoped.auditLog = { exists: existsSync(violationsLog), lines: violationLogLines.length, hasUnscoped: loggedUnscoped }
      if (!loggedUnscoped) report.errors.push('violations.jsonl missing unscoped write audit record')

      step('F3: managed explorer cannot run orch_mode writes')
      const managedCancel = await execOne(explorer.agent, 'orch_mode', 'probe-managed-cancel', { action: 'cancel' })
      const managedDenied = outputOf(managedCancel).includes('仅 orch-coordinator 可执行') && readState().active === true
      report.checks.managedOrchMode = { denied: managedDenied, text: outputOf(managedCancel).slice(0, 300) }
      if (!managedDenied) report.errors.push('managed explorer orch_mode cancel was not refused or changed state: ' + textOf(managedCancel).slice(0, 800))

      step('F4: authorized scope covering main still fails with protected-branch')
      const mainScopeRes = await execOne(coord.agent, 'orch_mode', 'probe-scope-main', {
        action: 'scope',
        writeScopes: [{ agentPreset: 'orch-executor', paths: [targetRepo] }],
      })
      const mainFile = join(targetRepo, 'PROBE_MAIN_SCOPED.txt')
      const mainRes = await execOne(guardExecutor.agent, 'write', 'probe-main-scoped', {
        file_path: mainFile,
        content: 'still protected\\n',
      })
      const mainState = readState()
      const mainViolation = mainState.violations[mainState.violations.length - 1]
      report.checks.protectedMain = {
        scopeOk: mainScopeRes?.isError === false && outputOf(mainScopeRes).includes('已登记 1 条写域'),
        blocked: isViolation(mainRes),
        fileExists: existsSync(mainFile),
        reason: mainViolation?.reason ?? null,
        paths: mainViolation?.paths ?? null,
        text: outputOf(mainRes).slice(0, 800),
      }
      if (!report.checks.protectedMain.scopeOk) report.errors.push('main scope registration failed: ' + textOf(mainScopeRes).slice(0, 800))
      if (!isViolation(mainRes)) report.errors.push('authorized main write was not blocked: ' + textOf(mainRes).slice(0, 1200))
      if (!existsSync(mainFile)) report.errors.push('authorized main write was rolled back or not executed (file missing)')
      if (mainViolation?.reason !== 'protected-branch') report.errors.push('authorized main write should fail for protected-branch only: ' + JSON.stringify(mainViolation))
      if (!outputOf(mainRes).includes('protected-branch')) report.errors.push('protected-branch feedback missing')

      // G. 授权后写入与证据门禁：worktree 隔离 + 绝对路径写域
      step('G1: two fresh executors enter separate worktrees')
      const execA = await inspectPreset('orch-executor')
      const execB = await inspectPreset('orch-executor')
      const wtARes = worktreeTool === undefined ? undefined : await execOne(execA.agent, worktreeTool, 'probe-wt-a', { name: 'probe-e2e-a' })
      const wtBRes = worktreeTool === undefined ? undefined : await execOne(execB.agent, worktreeTool, 'probe-wt-b', { name: 'probe-e2e-b' })
      const wtDirA = ctx.workingDirectory.get(execA.agent.session)
      const wtDirB = ctx.workingDirectory.get(execB.agent.session)
      const wtOk = wtARes?.isError === false && wtBRes?.isError === false
        && typeof wtDirA === 'string' && wtDirA !== targetRepo && wtDirA.includes('worktrees')
        && typeof wtDirB === 'string' && wtDirB !== targetRepo && wtDirB.includes('worktrees') && wtDirB !== wtDirA
      report.checks.e2e = {
        worktreeTool,
        worktreeDirs: [wtDirA ?? null, wtDirB ?? null],
        wtOk,
        wtText: [outputOf(wtARes).slice(0, 300), outputOf(wtBRes).slice(0, 300)],
      }
      if (!wtOk) {
        report.errors.push('executor worktree isolation failed: ' + textOf(wtARes).slice(0, 1200) + ' | ' + textOf(wtBRes).slice(0, 1200))
        throw new Error('e2e setup failed: worktrees not ready')
      }

      step('G2: coordinator registers absolute worktree scopes')
      const scopeWtRes = await execOne(coord.agent, 'orch_mode', 'probe-e2e-scope', {
        action: 'scope',
        writeScopes: [{ agentPreset: 'orch-executor', paths: [wtDirA, wtDirB] }],
      })
      report.checks.e2e.scopeOk = scopeWtRes?.isError === false && outputOf(scopeWtRes).includes('已登记 1 条写域')
      if (!report.checks.e2e.scopeOk) report.errors.push('e2e scope registration failed: ' + textOf(scopeWtRes).slice(0, 800))

      const writeWorktree = async (agent, dir, letter, key) => {
        step('G2: write in ' + dir)
        const artifact = join(dir, 'ARTIFACT.txt')
        const testFile = join(dir, 'e2e.test.mjs')
        const testSource = [
          "import test from 'node:test'",
          "import assert from 'node:assert/strict'",
          "import { readFileSync } from 'node:fs'",
          "test('artifact " + letter + "', () => {",
          "  assert.equal(readFileSync(new URL('./ARTIFACT.txt', import.meta.url), 'utf8').trim(), '" + letter + "')",
          '})',
        ].join('\\n')
        const artifactRes = await execOne(agent, 'write', 'probe-artifact-' + key, { file_path: artifact, content: letter + '\\n' })
        const testRes = await execOne(agent, 'write', 'probe-test-' + key, { file_path: testFile, content: testSource })
        return {
          artifact, testFile, artifactRes, testRes,
          artifactExists: existsSync(artifact), testExists: existsSync(testFile),
          blocked: isViolation(artifactRes) || isViolation(testRes),
        }
      }
      const stateBeforeWrites = readState()
      const filesA = await writeWorktree(execA.agent, wtDirA, 'A', 'a')
      const filesB = await writeWorktree(execB.agent, wtDirB, 'B', 'b')
      const stateAfterWrites = readState()
      const writesOk = !filesA.blocked && !filesB.blocked && filesA.artifactExists && filesA.testExists && filesB.artifactExists && filesB.testExists
      report.checks.e2e.writesOk = writesOk
      report.checks.e2e.files = { a: [filesA.artifact, filesA.testFile], b: [filesB.artifact, filesB.testFile] }
      report.checks.e2e.violationsAfterWrites = stateAfterWrites.violations.length
      report.checks.e2e.lastWriteAt = stateAfterWrites.lastWriteAt ?? null
      if (!writesOk) {
        report.errors.push('authorized worktree writes failed: ' + JSON.stringify({
          a: [outputOf(filesA.artifactRes).slice(0, 400), outputOf(filesA.testRes).slice(0, 400)],
          b: [outputOf(filesB.artifactRes).slice(0, 400), outputOf(filesB.testRes).slice(0, 400)],
          exists: [filesA.artifactExists, filesA.testExists, filesB.artifactExists, filesB.testExists],
        }))
      }
      if (stateAfterWrites.violations.length !== stateBeforeWrites.violations.length) {
        report.errors.push('authorized in-scope writes recorded a violation: ' + JSON.stringify(stateAfterWrites.violations.slice(stateBeforeWrites.violations.length)))
      }
      if (typeof stateAfterWrites.lastWriteAt !== 'number' || stateAfterWrites.lastWriteAt <= 0) {
        report.errors.push('authorized writes did not advance lastWriteAt')
      }

      step('G3: verifier runs node --test in both worktrees')
      const asArg = (path) => JSON.stringify(String(path).replaceAll('\\\\', '/'))
      const verifyCommand = 'node --test --experimental-test-isolation=none ' + asArg(filesA.testFile) + ' ' + asArg(filesB.testFile)
      const verifyRes = await execOne(verifier.agent, shellName, 'probe-e2e-verify', {
        command: verifyCommand,
        description: '验证两个 worktree 的产物',
      })
      const verifyText = outputOf(verifyRes)
      const verifyExit = verifyRes?.value?.exitCode
      const stateAfterVerify = readState()
      const verifiedEvidence = stateAfterVerify.evidence[stateAfterVerify.evidence.length - 1]
      report.checks.verification = {
        command: verifyCommand,
        isError: verifyRes?.isError !== false,
        exitCode: verifyExit ?? null,
        hasFailZero: verifyText.includes('# fail 0'),
        evidenceCount: stateAfterVerify.evidence.length,
        lastEvidence: verifiedEvidence ?? null,
        evidenceFresh: verifiedEvidence !== undefined && verifiedEvidence.stale === false
          && verifiedEvidence.exitCode === 0 && verifiedEvidence.command === verifyCommand,
        text: verifyText.slice(-800),
      }
      if (verifyRes?.isError !== false || verifyExit !== 0 || !verifyText.includes('# fail 0')) {
        report.errors.push('verifier command failed: ' + textOf(verifyRes).slice(0, 1500))
      }
      if (!report.checks.verification.evidenceFresh) {
        report.errors.push('verifier success did not publish fresh evidence: ' + JSON.stringify(verifiedEvidence ?? null))
      }

      step('G4: verifier out-of-scope write fails without rollback, evidence stale, complete refused')
      const outFile = join(targetRepo, 'PROBE_VERIFIER_OUT.txt')
      const outRes = await execOne(verifier.agent, 'write', 'probe-verifier-out', { file_path: outFile, content: 'out of scope\\n' })
      const outState = readState()
      const outViolation = outState.violations[outState.violations.length - 1]
      const completeStaleRes = await execOne(coord.agent, 'orch_mode', 'probe-complete-stale', { action: 'complete' })
      const completeStaleText = outputOf(completeStaleRes)
      report.checks.stale = {
        blocked: isViolation(outRes),
        fileExists: existsSync(outFile),
        reason: outViolation?.reason ?? null,
        allStale: outState.evidence.length > 0 && outState.evidence.every(item => item.stale === true),
        completeRefused: completeStaleText.includes('拒绝结单'),
        completeText: completeStaleText.slice(0, 400),
        text: outputOf(outRes).slice(0, 800),
      }
      if (!isViolation(outRes)) report.errors.push('verifier out-of-scope write was not blocked: ' + textOf(outRes).slice(0, 1200))
      if (!existsSync(outFile)) report.errors.push('verifier out-of-scope write was rolled back or not executed (file missing)')
      if (!String(outViolation?.reason).includes('outside-scope')) report.errors.push('verifier out-of-scope violation missing outside-scope reason: ' + JSON.stringify(outViolation))
      if (!report.checks.stale.allStale) report.errors.push('evidence not all stale after violation: ' + JSON.stringify(outState.evidence))
      if (!report.checks.stale.completeRefused || completeStaleText.includes('结单通过')) {
        report.errors.push('complete was not refused after evidence went stale: ' + textOf(completeStaleRes).slice(0, 800))
      }

      step('G5: re-verify publishes fresh evidence, complete passes, cancel resets')
      const verifyAgain = await execOne(verifier.agent, shellName, 'probe-e2e-reverify', {
        command: verifyCommand,
        description: '复验两个 worktree 的产物',
      })
      const stateAfterReverify = readState()
      const reverifiedEvidence = stateAfterReverify.evidence[stateAfterReverify.evidence.length - 1]
      const completeRes = await execOne(coord.agent, 'orch_mode', 'probe-e2e-complete', { action: 'complete' })
      const completeOk = outputOf(completeRes).includes('结单通过')
      const deliveredState = readState()
      const cancelRes = await execOne(coord.agent, 'orch_mode', 'probe-e2e-cancel', { action: 'cancel' })
      report.checks.e2eComplete = {
        reverifyExit: verifyAgain?.value?.exitCode ?? null,
        freshEvidencePublished: reverifiedEvidence !== undefined && reverifiedEvidence.stale === false && reverifiedEvidence.exitCode === 0,
        completeOk,
        completeText: outputOf(completeRes).slice(0, 600),
        activeAfterComplete: deliveredState.active,
        phaseAfterComplete: deliveredState.phase,
        violationsRetained: deliveredState.violations.length,
        cancelled: cancelRes?.isError === false,
      }
      if (verifyAgain?.isError !== false || report.checks.e2eComplete.reverifyExit !== 0) {
        report.errors.push('re-verification failed: ' + textOf(verifyAgain).slice(0, 1200))
      }
      if (!report.checks.e2eComplete.freshEvidencePublished) {
        report.errors.push('re-verification did not publish fresh evidence: ' + JSON.stringify(reverifiedEvidence ?? null))
      }
      if (!completeOk) report.errors.push('complete blocked after fresh evidence: ' + textOf(completeRes).slice(0, 800))
      if (deliveredState.active !== false || deliveredState.phase !== 'deliver') {
        report.errors.push('complete did not close orchestration: ' + JSON.stringify({ active: deliveredState.active, phase: deliveredState.phase }))
      }
      if (deliveredState.violations.length !== outState.violations.length) {
        report.errors.push('violations history changed on complete: ' + JSON.stringify({ before: outState.violations.length, after: deliveredState.violations.length }))
      }
      if (!report.checks.e2eComplete.cancelled) report.errors.push('orch_mode cancel failed: ' + textOf(cancelRes).slice(0, 800))

      const gitignore = readFileSync(join(targetRepo, '.gitignore'), 'utf8')
      report.checks.gitignore = {
        hasOrchDir: gitignore.includes('.dsh-orch/'),
        hasWorktreePool: gitignore.includes('.agents/worktrees/'),
        stateFileExists: existsSync(stateFile),
      }
      if (!report.checks.gitignore.hasOrchDir || !report.checks.gitignore.hasWorktreePool) {
        report.errors.push('target repo .gitignore must explicitly ignore .dsh-orch/ and .agents/worktrees/')
      }
      if (!report.checks.gitignore.stateFileExists) report.errors.push('state file missing under .dsh-orch')

      report.ok = report.errors.length === 0
      step('done ok=' + report.ok)
    } catch (err) {
      report.errors.push(String(err?.stack ?? err))
    } finally {
      writeFileSync(resultFile, JSON.stringify(report, null, 2), 'utf8')
      setTimeout(() => process.exit(report.ok ? 0 : 2), 200)
    }
  }

  setTimeout(() => { void run() }, 500)
}
`, 'utf8')

  writeFileSync(probePatchPath, `- insert:\n    - id: dsh-bundle-probe-runner\n      name: ${JSON.stringify(pathToFileURL(probeJsPath).href)}\n`, 'utf8')

  log('[probe-dsh-bundle] 3/5 启动真实 dsh web 运行探针断言...')
  const webLaunch = resolveDshLaunch(['web', '--patch', probePatchPath, '--port', '0', '--no-open'], env)
  const webChild = spawn(webLaunch.cmd, webLaunch.args, {
    env: webLaunch.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  })

  let stdout = ''
  let stderr = ''
  webChild.stdout.on('data', chunk => { stdout += chunk.toString('utf8') })
  webChild.stderr.on('data', chunk => { stderr += chunk.toString('utf8') })

  // 实时把 progress.log 的增量打到控制台，挂住时能立刻看到卡在哪一步。
  let printedProgress = 0
  const progressPath = join(workRoot, 'progress.log')
  const progressTimer = setInterval(() => {
    try {
      const text = readFileSync(progressPath, 'utf8')
      if (text.length > printedProgress) {
        process.stderr.write(text.slice(printedProgress))
        printedProgress = text.length
      }
    } catch { /* not created yet */ }
  }, 1000)

  const exitCode = await new Promise((resolveExit) => {
    const timer = setTimeout(() => {
      try {
        if (process.platform === 'win32' && webChild.pid) {
          spawnSync('taskkill', ['/pid', String(webChild.pid), '/T', '/F'], { stdio: 'ignore' })
        } else {
          webChild.kill('SIGKILL')
        }
      } catch { /* ignore */ }
      resolveExit('TIMEOUT')
    }, 180_000)
    webChild.on('exit', (code) => {
      clearTimeout(timer)
      resolveExit(code)
    })
  })
  clearInterval(progressTimer)

  if (exitCode === 'TIMEOUT') {
    let progress = ''
    try { progress = readFileSync(join(workRoot, 'progress.log'), 'utf8') } catch { /* ignore */ }
    fail(`dsh web 探针超时 (180s)\nprogress.log:\n${progress}\nSTDOUT:\n${stdout.slice(-1500)}\nSTDERR:\n${stderr.slice(-1500)}`)
  }
  assert(existsSync(resultFile), `探针未产出结果文件 (exit=${exitCode})\nSTDOUT:\n${stdout.slice(-1500)}\nSTDERR:\n${stderr.slice(-1500)}`)

  const report = JSON.parse(readFileSync(resultFile, 'utf8'))
  log('[probe-dsh-bundle] 4/5 探针结果：')
  console.log(JSON.stringify(report, null, 2))
  assert(report.ok, `探针断言失败：\n${report.errors.join('\n')}`)

  // 5. 验证单次卸载干净
  log('[probe-dsh-bundle] 5/5 执行 dsh plugin remove 验证单次卸净...')
  const rmRes = runDsh(['plugin', '--profile', 'web', 'remove', '@wjj865-code/dsh-orchestrator'], env)
  if (rmRes.status !== 0) {
    fail(`dsh plugin remove 失败 (exit=${rmRes.status}):\n${rmRes.stdout}\n${rmRes.stderr}`)
  }
  const installedPkgDir = join(dshHome, 'profiles', 'web', 'node_modules', '@wjj865-code', 'dsh-orchestrator')
  assert(!existsSync(installedPkgDir), `卸载后残留包目录：${installedPkgDir}`)

  console.log('[probe-dsh-bundle] PASS: 单次装卸、cordis:group、6 个 Preset、agent-team、customSkillDirs、workspace_active_branches 可见与真机调用、worktree 工具与执行后写域后检全部真机通过。')
} finally {
  cleanup()
}
