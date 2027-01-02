#!/usr/bin/env node
// 真机集成回归探针（DSH Desktop）：
//   1. npm pack 当前工作树成 tarball（验证真实安装闭包，非 link:）
//   2. 在隔离的 DSH_HOME（位于用户目录下挂临时根，避开 os.tmpdir() 默认可写白名单）下执行：
//        dsh plugin add <packed-tgz>
//   3. 挂探针插件拉起真实 `dsh web`，检查：
//      - cordis:group 原子挂载：7 个静态 Preset（orch-assistant / orch-coordinator / orch-explorer / orch-planner / orch-executor / orch-verifier / orch-sentinel）全部就绪
//      - 独立哨兵运行时行 orch-sentinel-runtime（本包 /sentinel 入口）与 orchestrator 并列激活；宿主 settings.describe 的表单归属：orchestrator 5 键（看门狗 3 + 派发并发 + protectDefaultBranch）、orch-sentinel-runtime 13 键（减重后：哨兵 9 + 心跳 4）
//      - orch-assistant 工具面完整允许清单：assistant_list_workspaces / assistant_create_coordinator / assistant_answer_question / skill / ask_user_question + 根继承 workspace_active_branches 和探针根夹具 plugin_manager；仍无 write/edit/apply_patch/bash/pwsh/read/glob/grep/终端/任务板/orch_mode/wait_agent
//      - 宿主私有 cua_run_code 可见性单列；受限角色的实际调用被编排守卫拒绝且未启动程序，哨兵直接工具表必须为空
//      - orch-coordinator 工具面：只读 read/glob/grep，无 write/edit/apply_patch/bash/pwsh 与 wait_agent，含 subagent（agent_preset enum 精确匹配 4 个子角色）、
//        list_agents / send_message / interrupt_agent、官方 team_task_*（defaultEnabled 生效）、session_send_message（完成回报）
//      - session_send_message 真机回传：native 与 PTC overlay 下 explorer 工具面都保留它；assistant 实际直派 orch-explorer 后，
//        解析出的新会话工具表仍直接包含它，并由该 explorer 实际调用它向 assistant 会话回传成功
//      - orch-coordinator customSkillDirs 发现 skills/coordinator、skills/planner、skills/worker（executor-protocol / verifier-protocol）及共享原则/工作流目录；executor 发现 executor-protocol 与随包 poteto 工作流/原则；verifier 发现随包 worker（verifier-protocol）/principles/workflows 并实际调用 skill 加载 principle-laziness-protocol
//      - PTC 边界（默认 native 宿主）：六受限预设（assistant/coordinator/explorer/planner/verifier/sentinel）显式挂 native 根后模型直接面不含 run_code，前五个仍保留原工具面（只读三角色仍保留平台 Shell，禁的是 PTC 程序入口），sentinel 工具表为空且无自有工具；executor 不被要求出现 run_code；内置 ptc 预设可见 run_code 作为正控制
//      - 宿主登记指挥舱与目标工作区，助理实际列举并按 ID 派发；根工具 workspace_active_branches 仍对非哨兵六个预设可见，协调者按目标 workspace_id 查询得到目标仓库的 main 分支
//      - 隔离安装的 loader 不含 auto-memory 行
//      - 四个受管子代理（explorer/planner/executor/verifier）都保留 read + glob/grep + 平台 Shell + ask_user_question；只读三角色挂载层不含 write/edit/apply_patch，
//        executor 保留全套写文件工具；verifier 额外有只读 skill 工具；不挂 tool-jobs、无后台/promote；
//        根作用域夹具工具（plugin_manager / terminal_send）对 standard 预设可见，对四个受管角色与协调者不可见（窄 deny 生效）
//      - orch-coordinator 与 orch-executor 都挂官方 worktree 导航工具（其余受管角色与助理不挂）；直派 executor 可实际 enter/exit；planner 能加载 skills/planner，executor 能加载 skills/worker
//      - 主仓里协调者 orch_mode start 被拒、status 只读可读，且不产生 .dsh-orch/state.json 或全局 ignore 副作用；受管子角色调 orch_mode 写动作被拒
//      - 运行期使用隔离临时 HOME/GIT_CONFIG_GLOBAL/XDG_CONFIG_HOME：协调者首次 enter_worktree 前幂等补齐临时全局 ignore（.agents/、.dsh-orch/），
//        目标仓本地 .gitignore 不含这些规则且 git check-ignore 生效；不触碰真实 ~ 或用户 git 配置键
//      - 写任务门禁只读官方公开投影 subagents.rootOf(caller)→root.session→sessionProjections.getProjections(root.session,['agentTeam'])：预检断言视图、enabled、tasks 与无 failure/error；插件不再读 agentTeams 内部 API，state 不含 writeScopes
//      - 协调者 A 的 Team 有 in_progress 遗留任务时 orch_mode start 被拒，complete 该任务后才可开启；B 独立开启
//      - 确定性 fixture 在两个 W 内创建 executor/verifier 会话并走宿主 tools.execute（不宣称完整多会话模型调度已实跑）：
//        无任务的 executor 写工具在 pre-execute 被拒（ORCH_TASK_REQUIRED）且不落盘；执行者作为自己 root 的 Team Lead 自建官方 team_task_create→reassign 获得 in_progress 任务；
//        B 写入/验证只改 W B；A 写入/验证只改 W A；A 持任务写 write_scopes 之外路径成功（advisory 不按路径拦截），无写域违规但 A 证据全 stale、A complete 被拒，B 状态逐字节不变；
//        A 复验后官方 release 即时拒写（ORCH_TASK_REQUIRED），自 claim 恢复，官方 complete 再拒写且文件内容不被改写；受管 status 只含阶段/身份/违规摘要；最终复验后 orch_mode complete 通过、exit_worktree 退回主仓；B 仍保持自己的官方任务/evidence，随后以自己的新鲜证据 complete 通过
//      - 真实非 Lead 子代理无法在无模型 probe 中自动创建：本 probe 的投影读取真机证据覆盖真实 root 会话与具名 executor fixture，非 Lead 运行时未覆盖，由单测的 rootOf/投影契约覆盖并列为残余风险
//   4. 执行 `dsh plugin remove @wjj865-code/dsh-orchestrator` 验证单次卸净，清理全部临时目录。
//
// 用法：node scripts/probe-dsh-bundle.mjs [--keep-temp] [--skip-build] [--ptc-root]
// --ptc-root 是可选轻量 PTC overlay 回归：仅在隔离临时 DSH_HOME/HOME 下用 --patch 关闭 unscoped native、启用 unscoped PTC，验证六受限预设（含零工具哨兵）仍走本地 native 根而无 run_code，executor 继承 unscoped PTC 直接用 run_code 执行只读/写绑定，内置 ptc 预设仍可见 run_code；不跑默认全量生命周期。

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
const PTC_ROOT = ARGS.has('--ptc-root')

const DSH_BIN = process.env.DSH_CLI_PATH
  ?? (process.platform === 'win32'
    ? join(process.env.LOCALAPPDATA ?? '', 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd')
    : 'dsh')

function detectHostVersion() {
  if (process.platform !== 'win32' || !/\.cmd$/i.test(DSH_BIN)) return 'unknown'
  const binDir = dirname(DSH_BIN)
  const exe = resolve(binDir, '..', '..', '..', '..', 'DeepSeek Harness.exe')
  if (!existsSync(exe)) return 'unknown'
  const pkg = join(dirname(exe), 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh-agent-team', 'package.json')
  const script = "const fs=require('fs');console.log(JSON.parse(fs.readFileSync(" + JSON.stringify(pkg) + ",'utf8')).version)"
  const res = spawnSync(exe, ['-e', script], { encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
  return res.status === 0 && typeof res.stdout === 'string' && res.stdout.trim() !== '' ? res.stdout.trim() : 'unknown'
}

const DSH_HOST_VERSION = detectHostVersion()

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
const runtimeHome = join(workRoot, 'home')
const runtimeXdg = join(runtimeHome, '.config')
const runtimeGitConfig = join(runtimeHome, '.gitconfig')
const runtimeIgnoreFile = join(runtimeXdg, 'git', 'ignore')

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
  mkdirSync(runtimeHome, { recursive: true })

  // 初始化隔离的 git 目标仓库（默认分支 main）：本地 .gitignore 不含状态/worktree 池，
  // 由插件写进隔离临时 HOME 下的全局 ignore；绝不触碰真实 ~ 或用户全局 git 配置键。
  execFileSync('git', ['init', '-b', 'main'], { cwd: targetRepo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.email', 'probe@example.com'], { cwd: targetRepo, stdio: 'pipe' })
  execFileSync('git', ['config', 'user.name', 'Probe'], { cwd: targetRepo, stdio: 'pipe' })
  writeFileSync(join(targetRepo, '.gitignore'), 'node_modules/\n', 'utf8')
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
import { execFileSync, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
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
  const globalIgnoreFile = ${JSON.stringify(runtimeIgnoreFile)}
  const PTC_ROOT_MODE = ${PTC_ROOT}
  const moduleApi = process.getBuiltinModule('node:module')
  const probeBaseUrl = ctx.baseUrl
  const resolveFromProbe = (specifier) => {
    try {
      return { ok: true, path: moduleApi.createRequire(probeBaseUrl).resolve(specifier) }
    } catch (err) {
      return { ok: false, code: err?.code ?? null, message: String(err?.message ?? err).slice(0, 500) }
    }
  }
  const loaderEntrySnapshot = (entry) => {
    const options = entry.options ?? {}
    let disabled
    try {
      disabled = entry.disabled
    } catch (err) {
      disabled = 'error: ' + String(err?.message ?? err)
    }
    let rawDisabled
    try {
      rawDisabled = JSON.parse(JSON.stringify(options.disabled ?? null))
    } catch {
      rawDisabled = String(options.disabled)
    }
    return {
      id: entry.id,
      localId: options.id ?? null,
      name: options.name ?? null,
      rawDisabled,
      disabled,
      fiberState: entry.fiber?.state ?? null,
      fiberUid: entry.fiber?.uid ?? null,
      baseUrl: entry.ctx?.baseUrl ?? null,
    }
  }

  const run = async () => {
    const report = {
      ok: false, mode: PTC_ROOT_MODE ? 'ptc-root-overlay' : 'native-default',
      hostVersion: ${JSON.stringify(DSH_HOST_VERSION)},
      runtime: { electron: process.versions.electron ?? null, node: process.versions.node },
      errors: [], presets: [], checks: {},
    }
    if (fixtureError !== null) report.errors.push(fixtureError)
    try {
      const allLoaderEntries = Array.from(ctx.loader.entries())
      report.checks.ptcRootDiagnostics = {
        pluginBaseUrl: probeBaseUrl,
        resolveNative: resolveFromProbe('@deepseek-ai/dsh-tool-registry-native'),
        resolvePtc: resolveFromProbe('@deepseek-ai/dsh-tool-registry-ptc'),
        entryCount: allLoaderEntries.length,
        rootRows: allLoaderEntries.filter(entry => entry.parent?.ctx?.fiber?.entry === undefined).map(loaderEntrySnapshot),
        registryEntries: allLoaderEntries.filter(entry => String(entry.options?.name ?? '').includes('tool-registry') || String(entry.options?.id ?? '').includes('tool-registry')).map(loaderEntrySnapshot),
      }
      const autoMemoryRows = allLoaderEntries.filter(({ options }) => options?.id === 'orch-auto-memory'
        || ['dsh-auto-memory', '@wjj865-code/dsh-orchestrator/auto-memory'].includes(options?.name))
      report.checks.autoMemoryRows = autoMemoryRows.map(loaderEntrySnapshot)
      if (autoMemoryRows.length > 0) report.errors.push('unexpected auto-memory loader row in isolated profile: ' + JSON.stringify(report.checks.autoMemoryRows))
      // 独立哨兵运行时：新行由 Loader 激活，设置面按插件归属拆成根 5 键（含只读 YAML 的 protectDefaultBranch）与新行 13 键。
      const sentinelRuntimeRows = allLoaderEntries.filter(entry => entry.options?.name === '@wjj865-code/dsh-orchestrator/sentinel').map(loaderEntrySnapshot)
      const sentinelRuntime = sentinelRuntimeRows.length === 1 ? sentinelRuntimeRows[0] : null
      report.checks.sentinelRuntime = { rows: sentinelRuntimeRows }
      if (sentinelRuntime === null || sentinelRuntime.localId !== 'orch-sentinel-runtime') report.errors.push('missing independent sentinel runtime row: ' + JSON.stringify(sentinelRuntimeRows))
      else if (sentinelRuntime.fiberState !== 2) report.errors.push('sentinel runtime row is not active: ' + JSON.stringify(sentinelRuntime))
      const settingsService = ctx.get('settings')
      if (settingsService === undefined || typeof settingsService.describe !== 'function') {
        report.errors.push('settings service unavailable for sentinel config form verification')
      } else {
        try {
          const forms = settingsService.describe()
          const rootForm = forms.find(form => form.ns === 'orchestrator')
          const sentinelForm = forms.find(form => form.ns === 'orch-sentinel-runtime')
          const rootFields = Object.keys(rootForm?.value ?? {}).sort()
          const sentinelFields = Object.keys(sentinelForm?.value ?? {}).sort()
          report.checks.settingsForms = { root: rootFields, sentinel: sentinelFields }
          const expectedRoot = ['idleWatchdog', 'idleWatchdogIntervalMinutes', 'idleWatchdogMinutes', 'maxActiveTaskSessions', 'presetModels', 'protectDefaultBranch']
          if (JSON.stringify(rootFields) !== JSON.stringify(expectedRoot)) report.errors.push('orchestrator settings form fields mismatch: ' + JSON.stringify(rootFields))
          if (sentinelFields.length !== 13 || !sentinelFields.includes('sentinel') || !sentinelFields.includes('sentinelIntervalMinutes') || !sentinelFields.includes('progressHeartbeat') || sentinelFields.includes('progressSourceNotice')) report.errors.push('sentinel settings form fields mismatch: ' + JSON.stringify(sentinelFields))
          if (sentinelFields.some(field => field.startsWith('idleWatchdog'))) report.errors.push('sentinel settings form leaked watchdog fields: ' + JSON.stringify(sentinelFields))
        } catch (err) {
          report.errors.push('settings describe failed: ' + String(err?.message ?? err).slice(0, 500))
        }
      }
      // A. 检查 7 个静态 Preset 是否由 cordis:group 原子挂载
      step('A: listing presets')
      const rawPresets = await ctx.agentPresets.list()
      const presetIds = rawPresets.map(p => p.id)
      report.presets = presetIds
      for (const expected of ['orch-assistant', 'orch-coordinator', 'orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier', 'orch-sentinel']) {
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
      const CUA_TOOL = 'cua_run_code'
      const hasCuaProvider = ctx.get('cuaPrograms') !== undefined
      const hasRootCua = ctx.tools.getRegistration?.(CUA_TOOL) !== undefined
      const hasAgentCua = ({ agent }) => hasCuaProvider && !hasRootCua && ctx.tools.getRegistration?.(CUA_TOOL, agent) !== undefined
      // 私有 CUA 是 dsh-cua 在 agent 自有 scope 的 include，不是预设继承的根工具。
      const unexpectedRootTool = (name, inspected) => name !== CUA_TOOL || !hasAgentCua(inspected)
      const leakedRootTools = inspected => EXTERNAL_ROOT_TOOLS.filter(name => inspected.toolNames.includes(name) && unexpectedRootTool(name, inspected))
      // plugin_manager 是探针根夹具，不是助理新增工具。
      const ASSISTANT_ALLOWED_TOOLS = [
        'ask_user_question', 'assistant_answer_question', 'assistant_create_coordinator', 'assistant_list_workspaces',
        'plugin_manager', 'skill', 'workspace_active_branches',
      ]
      const targetWorkspace = await ctx.workspaceRegistry.create(targetRepo, '指挥舱')
      const expectedCabinPath = ${JSON.stringify(join(dshHome, 'state', 'orchestrator', 'workspace'))}
      const cabin = await (async () => {
        for (let i = 0; i < 50; i += 1) {
          if (existsSync(expectedCabinPath)) {
            const found = await ctx.workspaceRegistry.resolveByPath(expectedCabinPath)
            if (found !== undefined) return found
          }
          await new Promise(resolve => setTimeout(resolve, 100))
        }
        return undefined
      })()
      const cabinPath = existsSync(expectedCabinPath) ? realpathSync(expectedCabinPath) : undefined
      const connection = ctx.get('connection')
      const cabinResponse = await connection.createSharedFetchHandler('/api').fetch(
        new Request('http://probe.invalid/api/dsh-orchestrator/cabin'), connection.browserPeer,
      )
      const cabinId = cabinResponse.ok ? (await cabinResponse.json()).workspaceId : undefined
      report.checks.cabin = { registeredId: cabin?.id, path: cabinPath, returnedId: cabinId, httpStatus: cabinResponse.status, sameTitleWorkspaceId: targetWorkspace.id }
      if (cabin === undefined || cabinPath === undefined || cabin.id === targetWorkspace.id || cabinId !== cabin.id) {
        report.errors.push('missing cabin registered at ' + expectedCabinPath)
      }

      const inspectPreset = async (presetId, cwd = targetRepo) => {
        step('inspectPreset: ' + presetId)
        const created = await ctx.sessionController.create({ cwd, agentPreset: presetId })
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
          ? (await skillsSvc.list({ scope: agent, cwd, signal: ac.signal })).map(s => s.name).sort()
          : []
        const agentTeams = ctx.get('agentTeams')
        let teamEnabled = null
        try {
          teamEnabled = agentTeams && typeof agentTeams.isEnabled === 'function' ? agentTeams.isEnabled(agent) : null
        } catch (err) {
          teamEnabled = 'error: ' + (err?.message ?? String(err))
        }
        step('inspectPreset done: ' + presetId + ' tools=' + toolNames.length + ' team=' + teamEnabled)
        return { sessionId, agent, liveAgent, toolList, toolNames, subagentTool, skillNames, teamEnabled }
      }

      // 不传模型步快照，按实际会话作用域解析工具。
      const execOne = async (agent, name, callId, args) => {
        const ac = new AbortController()
        const batch = await ctx.tools.execute({
          agent,
          signal: ac.signal,
          calls: [{ type: 'tool-call', id: callId, name, arguments: JSON.stringify(args) }],
        })
        return batch.results[0]?.result
      }

      const readTeamProjection = (agent) => {
        const result = {
          subagentsService: ctx.get('subagents') !== undefined,
          rootOf: typeof ctx.get('subagents')?.rootOf === 'function',
          sessionProjectionsService: ctx.get('sessionProjections') !== undefined,
          getProjections: typeof ctx.get('sessionProjections')?.getProjections === 'function',
          rootId: null,
          rootSessionId: null,
          agentId: typeof agent?.id === 'string' ? agent.id : null,
          snapshotHasError: null,
          hasAgentTeamView: null,
          enabled: null,
          tasksArray: null,
          taskCount: null,
          ownInProgressCount: null,
          failure: null,
          thrown: null,
        }
        try {
          const subagents = ctx.get('subagents')
          const root = subagents.rootOf(agent)
          const session = root?.session
          result.rootId = typeof root?.id === 'string' ? root.id : null
          result.rootSessionId = typeof session?.id === 'string' ? session.id : null
          const snapshot = ctx.get('sessionProjections').getProjections(session, ['agentTeam'])
          result.snapshotHasError = snapshot?.error !== undefined
          const view = snapshot?.values?.agentTeam
          result.hasAgentTeamView = view !== null && typeof view === 'object'
          result.enabled = typeof view?.enabled === 'boolean' ? view.enabled : null
          result.tasksArray = Array.isArray(view?.tasks)
          result.taskCount = Array.isArray(view?.tasks) ? view.tasks.length : null
          result.ownInProgressCount = Array.isArray(view?.tasks)
            ? view.tasks.filter(task => task?.status === 'in_progress' && task?.ownerId === agent.id).length : null
          result.failure = view?.failure === undefined ? null : String(view.failure)
        } catch (err) {
          result.thrown = String(err?.stack ?? err).slice(0, 600)
        }
        result.ok = result.subagentsService && result.rootOf && result.sessionProjectionsService && result.getProjections
          && result.rootId !== null && result.rootSessionId !== null && result.agentId !== null
          && result.snapshotHasError === false && result.hasAgentTeamView === true
          && typeof result.enabled === 'boolean' && result.tasksArray === true && result.failure === null && result.thrown === null
        return result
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
      const ptcReplDirs = () => readdirSync(targetRepo).filter(name => name.startsWith('.ptc-repl-')).sort()
      const probeCuaDenials = async (inspectedByPreset) => {
        const before = ptcReplDirs()
        const marker = 'restricted-cua-run-code-executed'
        const results = {}
        if (hasRootCua) report.errors.push('unexpected unscoped cua_run_code registration')
        for (const [presetId, inspected] of Object.entries(inspectedByPreset)) {
          const visible = inspected.toolNames.includes(CUA_TOOL)
          const agentOwn = hasAgentCua(inspected)
          const sentinel = presetId === 'orch-sentinel'
          if (!sentinel && (hasCuaProvider || visible) && (!visible || !agentOwn)) {
            report.errors.push(presetId + ' expected direct CUA from the host agent scope only')
          }
          // 0.4 的空原生根可在守卫之前拒绝仍注册为私有绑定的哨兵 CUA；其余受限角色必须实际走守卫。
          const expected = sentinel && !visible && agentOwn ? 'UNKNOWN_TOOL' : 'ORCH_PROGRAM_TOOL_DENIED'
          const result = await execOne(inspected.agent, CUA_TOOL, 'probe-restricted-' + presetId + '-cua-run-code', {
            code: 'inspect("' + marker + '")',
            description: '验证受限角色不能执行 CUA 程序',
          })
          const text = JSON.stringify(result ?? null)
          const code = codeOf(result)
          const rejected = result?.isError === true && code === expected && !text.includes(marker)
          results[presetId] = { visible, agentOwn, rejected, code: code ?? null, text: text.slice(0, 500) }
          if (!rejected) report.errors.push(presetId + ' direct CUA call expected ' + expected + ': ' + text.slice(0, 1000))
        }
        const after = ptcReplDirs()
        const noSideEffects = JSON.stringify(before) === JSON.stringify(after)
        if (!noSideEffects) report.errors.push('denied CUA calls left .ptc-repl-* side effects: ' + JSON.stringify({ before, after }))
        return { hasCuaProvider, hasRootCua, results, before, after, noSideEffects }
      }

      if (PTC_ROOT_MODE) {
        // 可选轻量 PTC overlay：外层 unscoped native 已关、unscoped PTC 已开（见外层 --patch）。
        // 六受限预设（含零工具哨兵）必须靠自己挂的 native 根挡住继承来的 PTC；executor 有意继承 PTC 根并保留执行能力。
        step('PTC overlay: inspecting restricted presets, executor and built-in ptc control')
        const restrictedIds = ['orch-assistant', 'orch-coordinator', 'orch-explorer', 'orch-planner', 'orch-verifier', 'orch-sentinel']
        const restrictedInspected = {}
        for (const presetId of restrictedIds) restrictedInspected[presetId] = await inspectPreset(presetId)
        const executorOverlay = await inspectPreset('orch-executor')
        const ptcControlOverlay = await inspectPreset('ptc')
        const requiredByRestricted = {
          'orch-assistant': ['assistant_list_workspaces', 'assistant_create_coordinator', 'assistant_answer_question', 'skill'],
          'orch-coordinator': ['read', 'glob', 'grep', 'subagent', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'session_send_message'],
          'orch-explorer': ['read', 'glob', 'grep', shellName, 'ask_user_question', 'session_send_message', 'orch_write_report'],
          'orch-planner': ['read', 'glob', 'grep', shellName, 'ask_user_question', 'orch_write_report'],
          'orch-verifier': ['read', 'glob', 'grep', shellName, 'ask_user_question', 'orch_write_report', 'skill'],
          'orch-sentinel': [],
        }
        const restrictedSummary = {}
        for (const presetId of restrictedIds) {
          const inspected = restrictedInspected[presetId]
          const hasRunCode = inspected.toolNames.includes('run_code')
          const missingOriginal = requiredByRestricted[presetId].filter(name => !inspected.toolNames.includes(name))
          restrictedSummary[presetId] = { hasRunCode, missingOriginal, toolNames: inspected.toolNames }
          if (hasRunCode) report.errors.push('ptc overlay leaked run_code to restricted preset ' + presetId + ': ' + JSON.stringify(inspected.toolNames))
          if (missingOriginal.length > 0) report.errors.push('ptc overlay restricted preset lost native tools ' + presetId + ': ' + missingOriginal.join(', '))
          const hasReportWriter = inspected.toolNames.includes('orch_write_report')
          const shouldHaveReportWriter = ['orch-explorer', 'orch-planner', 'orch-verifier'].includes(presetId)
          if (hasReportWriter !== shouldHaveReportWriter) report.errors.push('ptc overlay orch_write_report visibility mismatch on ' + presetId + ': ' + JSON.stringify(inspected.toolNames))
          if (presetId === 'orch-sentinel' && inspected.toolNames.length > 0) report.errors.push('ptc overlay sentinel must stay zero-tool: ' + JSON.stringify(inspected.toolNames))
        }
        const executorRunCode = executorOverlay.toolNames.includes('run_code')
        const executorOnlyRunCode = executorOverlay.toolNames.length === 1 && executorRunCode
        if (!executorRunCode) report.errors.push('ptc overlay executor did not inherit run_code: ' + JSON.stringify(executorOverlay.toolNames))
        if (!executorOnlyRunCode) report.errors.push('ptc overlay executor direct face should be run_code only: ' + JSON.stringify(executorOverlay.toolNames))
        const controlRunCode = ptcControlOverlay.toolNames.includes('run_code')
        if (!controlRunCode) report.errors.push('ptc overlay built-in ptc preset missing run_code: ' + JSON.stringify(ptcControlOverlay.toolNames))
        if (executorOverlay.toolNames.includes('orch_write_report') || ptcControlOverlay.toolNames.includes('orch_write_report')) report.errors.push('ptc overlay orch_write_report leaked to executor or built-in ptc preset')
        const blockedMarker = 'restricted-run-code-executed'
        const blockedProgram = 'inspect("' + blockedMarker + '")'
        const ptcReplBeforeNegative = ptcReplDirs()
        const restrictedNegative = {}
        for (const presetId of restrictedIds) {
          const inspected = restrictedInspected[presetId]
          let negative
          let thrown
          try {
            negative = await execOne(inspected.agent, 'run_code', 'probe-restricted-' + presetId + '-run-code', {
              code: blockedProgram,
              description: '受限预设直接调用 run_code 必须被拒绝',
            })
          } catch (err) {
            thrown = String(err?.stack ?? err).slice(0, 500)
          }
          const negativeText = JSON.stringify(negative ?? null)
          const rejected = thrown === undefined && negative?.isError === true
            && negative?.error?.info?.code === 'ORCH_PROGRAM_TOOL_DENIED'
            && !negativeText.includes(blockedMarker)
          restrictedNegative[presetId] = {
            rejected,
            isError: negative?.isError ?? null,
            code: negative?.error?.info?.code ?? null,
            thrown,
            text: negativeText.slice(0, 500),
          }
          if (!rejected) report.errors.push('ptc overlay restricted preset direct run_code was not denied by program-tool guard ' + presetId + ': ' + negativeText.slice(0, 1000) + (thrown === undefined ? '' : ' thrown=' + thrown))
        }
        const cuaNegative = await probeCuaDenials(restrictedInspected)
        const ptcReplAfterNegative = ptcReplDirs()
        const negativeSideEffectsAbsent = JSON.stringify(ptcReplBeforeNegative) === JSON.stringify(ptcReplAfterNegative)
        if (!negativeSideEffectsAbsent) report.errors.push('ptc overlay denied program calls left .ptc-repl-* side effects: ' + JSON.stringify({ before: ptcReplBeforeNegative, after: ptcReplAfterNegative }))
        step('PTC overlay: seed and claim official task through host service before program/write controls')
        // PTC-only direct face exposes only run_code (no team_task_* tool), so this fixture simulates a Lead-assigned task
        // through the host Team service; the plugin gate under test still reads only the public agentTeam projection.
        let ptcTaskId = 'task-1'
        let ptcTaskReady = false
        let ptcTaskSetupError = null
        try {
          const ptcTeamService = ctx.get('agentTeams')
          const ptcTaskView = await ptcTeamService.createTask(executorOverlay.agent, {
            subject: 'probe ptc overlay', description: 'executor-owned task for PTC program controls', writeScopes: ['.dsh-orch/ptc-overlay-probe.txt'],
          })
          ptcTaskId = typeof ptcTaskView?.id === 'string' ? ptcTaskView.id : ptcTaskId
          const ptcTaskClaimed = await ptcTeamService.updateTask(executorOverlay.agent, {
            taskId: ptcTaskId, expectedRevision: typeof ptcTaskView?.revision === 'number' ? ptcTaskView.revision : 1, action: 'claim',
          })
          ptcTaskReady = ptcTaskClaimed?.status === 'in_progress'
        } catch (err) {
          ptcTaskSetupError = String(err?.stack ?? err).slice(0, 1000)
        }
        if (!ptcTaskReady) report.errors.push('ptc overlay official task fixture setup failed: ' + String(ptcTaskSetupError ?? 'not in_progress'))
        let cuaExecutor
        let cuaExecutorThrown
        try {
          cuaExecutor = await execOne(executorOverlay.agent, 'cua_run_code', 'probe-executor-cua-run-code', {
            code: 'inspect("cua-probe-ok")',
            description: 'executor 正控制：无害程序调用 cua_run_code',
          })
        } catch (err) {
          cuaExecutorThrown = String(err?.stack ?? err).slice(0, 1000)
        }
        const cuaExecutorText = JSON.stringify(cuaExecutor ?? null)
        const cuaExecutorRan = cuaExecutor?.isError === false && cuaExecutorText.includes('cua-probe-ok')
        const cuaDeniedCode = cuaExecutor?.error?.info?.code ?? null
        const cuaExecutorEnvironmentBlocked = cuaExecutorThrown !== undefined
          || (cuaExecutor?.isError === true && /unknown|not found|not registered|not available|不存在|未注册|未找到/i.test(cuaExecutorText))
        report.checks.cuaProbe = {
          ...cuaNegative,
          deniedSideEffectsAbsent: negativeSideEffectsAbsent,
          executor: {
            ran: cuaExecutorRan,
            environmentBlocked: !cuaExecutorRan && cuaExecutorEnvironmentBlocked,
            isError: cuaExecutor?.isError ?? null,
            code: cuaDeniedCode,
            thrown: cuaExecutorThrown ?? null,
            text: cuaExecutorText.slice(0, 1600),
          },
        }
        if (!cuaExecutorRan && !cuaExecutorEnvironmentBlocked) report.errors.push('ptc overlay executor cua_run_code positive control failed unexpectedly: ' + cuaExecutorText.slice(0, 1800) + (cuaExecutorThrown === undefined ? '' : ' thrown=' + cuaExecutorThrown))
        if (cuaDeniedCode === 'ORCH_PROGRAM_TOOL_DENIED') report.errors.push('ptc overlay executor cua_run_code was wrongly denied by orchestrator guard: ' + cuaExecutorText.slice(0, 1000))
        const overlayProgram = 'const before = await tools.read({ file_path: "README.md" }); const wrote = await tools.write({ file_path: ".dsh-orch/ptc-overlay-probe.txt", content: "ptc-overlay-ok" }); const after = await tools.read({ file_path: ".dsh-orch/ptc-overlay-probe.txt" }); inspect(before, wrote, after)'
        let overlayRun
        try {
          overlayRun = await execOne(executorOverlay.agent, 'run_code', 'probe-ptc-overlay-run', { code: overlayProgram, description: '调用只读与写绑定验证 PTC 执行能力' })
        } catch (err) {
          report.errors.push('ptc overlay run_code threw: ' + String(err?.stack ?? err))
        }
        const overlayText = JSON.stringify(overlayRun ?? null)
        const overlayArtifact = join(targetRepo, '.dsh-orch', 'ptc-overlay-probe.txt')
        const overlayArtifactOk = existsSync(overlayArtifact) && readFileSync(overlayArtifact, 'utf8').includes('ptc-overlay-ok')
        const overlayRunOk = overlayRun?.isError === false && overlayText.includes('ptc-overlay-ok') && overlayText.includes('# target-repo')
        report.checks.ptcOverlay = {
          taskGateReady: ptcTaskReady,
          taskId: ptcTaskId,
          restricted: restrictedSummary,
          restrictedNegative: { results: restrictedNegative, ptcReplBefore: ptcReplBeforeNegative, ptcReplAfter: ptcReplAfterNegative, noSideEffects: negativeSideEffectsAbsent },
          executor: { toolNames: executorOverlay.toolNames, hasRunCode: executorRunCode, onlyRunCode: executorOnlyRunCode },
          control: { toolNames: ptcControlOverlay.toolNames, hasRunCode: controlRunCode },
          program: { isError: overlayRun?.isError ?? null, artifactOk: overlayArtifactOk, text: overlayText.slice(0, 1600) },
        }
        if (!overlayArtifactOk) report.errors.push('ptc overlay write binding did not create artifact: ' + overlayArtifact)
        if (!overlayRunOk) report.errors.push('ptc overlay run_code read/write binding program failed: ' + overlayText.slice(0, 1800))
        report.ok = report.errors.length === 0
        step('done ok=' + report.ok)
        return
      }

      // B. 校验 orch-coordinator
      const coord = await inspectPreset('orch-coordinator')
      step('B1: public agentTeam projection preflight through real host services')
      const projectionPreflight = readTeamProjection(coord.agent)
      report.checks.teamProjectionPreflight = projectionPreflight
      if (!projectionPreflight.ok) {
        report.errors.push('agentTeam projection preflight failed through public subagents.rootOf -> root.session -> sessionProjections.getProjections: ' + JSON.stringify(projectionPreflight))
        report.ok = false
        step('aborted: agentTeam projection preflight unavailable')
        return
      }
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
      const coordMissingReadTools = ['read', 'glob', 'grep'].filter(name => !coord.toolNames.includes(name))
      const coordLeakedRootTools = leakedRootTools(coord)
      const coordSkillsExpected = ['orch-plan', 'orch-execute', 'verifier-protocol', 'orch-model-routing', 'orch-verify', 'grill-me', 'plan-protocol', 'executor-protocol', 'architect', 'orch-memory', 'engineering-principles', 'bug-fix', 'perf-issue', 'prototype', 'throughput-checkpoint', 'refactor', 'create-verification-skill', 'principle-prove-it-works']
      const missingCoordSkills = coordSkillsExpected.filter(s => !coord.skillNames.includes(s))
      const WORKTREE_TOOLS = ['enter_worktree', 'create_worktree', 'exit_worktree']
      const coordWorktreeTools = WORKTREE_TOOLS.filter(name => coord.toolNames.includes(name))
      const coordHasEnterWorktree = coordWorktreeTools.includes('enter_worktree') || coordWorktreeTools.includes('create_worktree')
      report.checks.coordinator = {
        liveAgent: coord.liveAgent,
        hasWriteOrShell: coordHasWriteOrShell,
        subagentPresetEnum,
        teamEnabled: coord.teamEnabled,
        hasTeamTools,
        hasSubagentControl,
        hasWaitAgent,
        hasSessionSendMessage,
        missingReadTools: coordMissingReadTools,
        leakedRootTools: coordLeakedRootTools,
        skillNames: coord.skillNames,
        missingCoordSkills,
        worktreeTools: coordWorktreeTools,
        toolCount: coord.toolNames.length,
        toolNames: coord.toolNames,
      }
      if (coordHasWriteOrShell) report.errors.push('coordinator exposes write/shell tools')
      if (coordMissingReadTools.length > 0) report.errors.push('coordinator missing read-only file tools: ' + coordMissingReadTools.join(', '))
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
      if (!coordHasEnterWorktree) {
        report.errors.push('coordinator missing worktree navigation tool (enter_worktree / create_worktree)')
      }

      // B2. 校验 orch-assistant 的完整工具允许清单。
      const assistant = await inspectPreset('orch-assistant')
      const assistantHasWriteOrShell = assistant.toolNames.some(n =>
        ['write', 'edit', 'apply_patch', 'bash', 'pwsh', 'read', 'glob', 'grep'].includes(n)
      )
      const assistantHasTaskTools = assistant.toolNames.some(n =>
        n === 'orch_mode' || n.startsWith('team_task_')
      )
      const assistantTerminalTools = assistant.toolNames.filter(name => TERMINAL_TOOLS.includes(name) && unexpectedRootTool(name, assistant))
      const hasAssistantTools = ['assistant_list_workspaces', 'assistant_create_coordinator', 'assistant_answer_question', 'skill']
        .every(t => assistant.toolNames.includes(t))
      const missingAssistantAllowed = ASSISTANT_ALLOWED_TOOLS.filter(name => !assistant.toolNames.includes(name))
      const unexpectedAssistantTools = assistant.toolNames.filter(name => !ASSISTANT_ALLOWED_TOOLS.includes(name) && unexpectedRootTool(name, assistant))
      report.checks.assistant = {
        liveAgent: assistant.liveAgent,
        hasAssistantTools,
        hasWriteOrShell: assistantHasWriteOrShell,
        hasTaskTools: assistantHasTaskTools,
        terminalTools: assistantTerminalTools,
        allowedTools: ASSISTANT_ALLOWED_TOOLS,
        missingAllowedTools: missingAssistantAllowed,
        unexpectedTools: unexpectedAssistantTools,
        inheritedRootTools: assistant.toolNames.filter(name => name === 'plugin_manager'),
        toolNames: assistant.toolNames,
      }
      if (!hasAssistantTools) {
        report.errors.push('assistant tools missing: ' + JSON.stringify(assistant.toolNames))
      }
      if (assistantHasWriteOrShell) report.errors.push('assistant exposes write/shell/arbitrary-read tools: ' + JSON.stringify(assistant.toolNames))
      if (assistantHasTaskTools) report.errors.push('assistant exposes task-board/orch_mode tools')
      if (missingAssistantAllowed.length > 0) {
        report.errors.push('assistant missing allowed tools: ' + missingAssistantAllowed.join(', ') + ' actual=' + JSON.stringify(assistant.toolNames))
      }
      if (unexpectedAssistantTools.length > 0) {
        report.errors.push('assistant exposes tools outside complete allowlist: ' + unexpectedAssistantTools.join(', '))
      }
      if (assistantTerminalTools.length > 0) {
        report.errors.push('assistant exposes terminal tools: ' + assistantTerminalTools.join(', '))
      }
      const targetPath = realpathSync(targetRepo)
      const workspaceListRes = await execOne(assistant.agent, 'assistant_list_workspaces', 'probe-assistant-list-workspaces', {})
      let listedWorkspaces
      try { listedWorkspaces = JSON.parse(workspaceListRes?.value ?? '') } catch { /* reported below */ }
      const listed = workspace => Array.isArray(listedWorkspaces) ? listedWorkspaces.find(row => row?.id === workspace.id) : undefined
      const listedCabin = cabin === undefined ? undefined : listed(cabin)
      const listedTarget = listed(targetWorkspace)
      report.checks.assistant.workspaces = { cabin: listedCabin ?? null, target: listedTarget ?? null }
      if (workspaceListRes?.isError !== false || listedCabin?.title !== '指挥舱' || listedCabin.path !== cabinPath
        || listedTarget?.title !== '指挥舱' || listedTarget.path !== targetPath) {
        report.errors.push('assistant workspace list did not return registered cabin and target paths: ' + JSON.stringify(workspaceListRes))
      }
      const dispatchedTo = (session, workspace, path) => session !== undefined
        && ctx.workspaceRegistry.resolveBySession(session.id)?.id === workspace.id
        && ctx.workingDirectory.get(session) === path
      let cabinCoordinator
      if (listedCabin && listedTarget) {
        step('B3: assistant creates a coordinator in the cabin')
        const createRes = await execOne(assistant.agent, 'assistant_create_coordinator', 'probe-assistant-create', {
          task: 'probe: 仅确认任务已投递，不要改任何文件。',
          workspace_id: listedCabin.id,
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
          const agent = found?.agent ?? found
          const session = agent?.session
          const current = session ? permissionPresets.current(session) : undefined
          const sandbox = session && sandboxPolicy ? sandboxPolicy.overrideOf(session) : undefined
          report.checks.assistant.coordinatorPermission = { current, sandbox }
          report.checks.assistant.coordinatorInCabin = dispatchedTo(session, cabin, cabinPath)
          if (report.checks.assistant.coordinatorInCabin) cabinCoordinator = agent
          else report.errors.push('assistant-dispatched coordinator is not in the cabin workspace')
          if (current !== 'danger-full-access') report.errors.push('coordinator permission preset is ' + current + ', expected danger-full-access')
          if (sandbox !== 'danger-full-access') report.errors.push('coordinator sandbox override is ' + sandbox + ', expected danger-full-access')
        } else {
          report.errors.push('cannot verify coordinator permission: ' + createText)
        }

        step('B4: assistant directly dispatches an explorer; inspect the created session tool surface')
        const directExplorerRes = await execOne(assistant.agent, 'assistant_create_coordinator', 'probe-assistant-create-explorer', {
          task: 'probe: 仅确认任务已投递，不要改任何文件。',
          workspace_id: listedTarget.id,
          title: 'probe-assistant-explorer',
          agent_preset: 'orch-explorer',
        })
        const directExplorerText = JSON.stringify(directExplorerRes)
        let directExplorerId
        try { directExplorerId = JSON.parse(directExplorerRes?.value ?? '{}').sessionId } catch { directExplorerId = undefined }
        let directExplorerTools = []
        let directExplorerAgent
        if (directExplorerId !== undefined) {
          try {
            const directExplorerFound = await ctx.sessionController.resolveAgent(directExplorerId)
            if (directExplorerFound?.error !== undefined) {
              report.errors.push('cannot resolve assistant-dispatched explorer: ' + JSON.stringify(directExplorerFound.error))
            } else {
              directExplorerAgent = directExplorerFound?.agent ?? directExplorerFound
              const directExplorerDefs = typeof ctx.tools.definitions === 'function'
                ? ctx.tools.definitions(directExplorerAgent)
                : ctx.tools.getAll(directExplorerAgent)
              directExplorerTools = directExplorerDefs.map(t => t.name).sort()
            }
          } catch (err) {
            report.errors.push('cannot inspect assistant-dispatched explorer tools: ' + String(err?.stack ?? err))
          }
        }
        const directExplorerHasSend = directExplorerTools.includes('session_send_message')
        const directExplorerInTarget = dispatchedTo(directExplorerAgent?.session, targetWorkspace, targetPath)
        report.checks.assistant.directExplorer = {
          isError: directExplorerRes?.isError ?? null,
          sessionId: directExplorerId ?? null,
          inTargetWorkspace: directExplorerInTarget,
          toolNames: directExplorerTools,
          hasSessionSendMessage: directExplorerHasSend,
          text: directExplorerText.slice(0, 600),
        }
        if (directExplorerRes?.isError !== false || directExplorerId === undefined) {
          report.errors.push('assistant direct explorer dispatch failed: ' + directExplorerText)
        }
        if (!directExplorerInTarget) report.errors.push('assistant-dispatched explorer is not in the target workspace')
        if (!directExplorerHasSend) {
          report.errors.push('assistant-dispatched explorer tool surface missing session_send_message: ' + JSON.stringify(directExplorerTools))
        }
        let directExplorerSend
        if (directExplorerHasSend && directExplorerAgent !== undefined) {
          step('B5: assistant-dispatched explorer actually calls session_send_message')
          try {
            directExplorerSend = await execOne(directExplorerAgent, 'session_send_message', 'probe-direct-explorer-send', {
              session_id: assistant.sessionId,
              message: 'probe: 直派探索者回传路径验证。',
            })
          } catch (err) {
            report.errors.push('assistant-dispatched explorer session_send_message threw: ' + String(err?.stack ?? err))
          }
        }
        const directExplorerSendOk = directExplorerSend?.isError === false
          && typeof directExplorerSend?.value?.message_id === 'string'
          && directExplorerSend.value.message_id.length > 0
        report.checks.assistant.directExplorer.send = {
          targetSessionId: assistant.sessionId,
          ok: directExplorerSendOk,
          messageId: directExplorerSend?.value?.message_id ?? null,
          result: JSON.stringify(directExplorerSend ?? null).slice(0, 1200),
        }
        if (!directExplorerSendOk) {
          report.errors.push('assistant-dispatched explorer session_send_message failed: ' + JSON.stringify(directExplorerSend ?? null).slice(0, 1800))
        }
      }

      // C. 四个受管子代理的工具面：只读三角色挂载层不含 write/edit/apply_patch，executor 保留写文件工具；
      //    四者都保留 read + glob/grep + 平台 Shell（验证必需，写边界仍靠运行时后检）与窄 deny 外部根工具。
      const explorer = await inspectPreset('orch-explorer')
      const planner = await inspectPreset('orch-planner')
      const verifier = await inspectPreset('orch-verifier')
      const executor = await inspectPreset('orch-executor')
      const managedSurfaces = { explorer, planner, executor, verifier }
      const WRITE_FILE_TOOLS = ['write', 'edit', 'apply_patch']
      const READONLY_ROLES = new Set(['explorer', 'planner', 'verifier'])
      for (const [role, inspected] of Object.entries(managedSurfaces)) {
        const surface = {
          hasRead: inspected.toolNames.includes('read'),
          hasGlobGrep: ['glob', 'grep'].every(name => inspected.toolNames.includes(name)),
          hasAskUser: inspected.toolNames.includes('ask_user_question'),
          writeFileTools: WRITE_FILE_TOOLS.filter(name => inspected.toolNames.includes(name)),
          hasShell: inspected.toolNames.includes(shellName),
          leakedRootTools: leakedRootTools(inspected),
          jobTools: JOB_TOOLS.filter(name => inspected.toolNames.includes(name)),
          worktreeTools: WORKTREE_TOOLS.filter(name => inspected.toolNames.includes(name)),
        }
        report.checks[role] = { ...report.checks[role], toolNames: inspected.toolNames, surface }
        if (!surface.hasRead) report.errors.push(role + ' missing read tool')
        if (!surface.hasGlobGrep) report.errors.push(role + ' missing glob/grep read-only search tools')
        if (!surface.hasAskUser) report.errors.push(role + ' missing ask_user_question tool')
        if (role === 'executor') {
          const missingWriteTools = WRITE_FILE_TOOLS.filter(name => !surface.writeFileTools.includes(name))
          if (missingWriteTools.length > 0) report.errors.push('executor missing write file tools: ' + missingWriteTools.join(', '))
        } else if (READONLY_ROLES.has(role) && surface.writeFileTools.length > 0) {
          report.errors.push(role + ' exposes explicit write file tools: ' + surface.writeFileTools.join(', '))
        }
        if (!surface.hasShell) report.errors.push(role + ' missing platform shell ' + shellName + ': ' + JSON.stringify(inspected.toolNames))
        if (surface.leakedRootTools.length > 0) report.errors.push(role + ' exposes root external tools: ' + surface.leakedRootTools.join(', '))
        if (surface.jobTools.length > 0) report.errors.push(role + ' exposes job tools: ' + surface.jobTools.join(', '))
        if (role === 'executor') {
          const hasEnter = surface.worktreeTools.includes('enter_worktree') || surface.worktreeTools.includes('create_worktree')
          if (!hasEnter) report.errors.push('executor missing worktree navigation tool (enter_worktree / create_worktree)')
        } else if (surface.worktreeTools.length > 0) {
          report.errors.push(role + ' exposes worktree navigation tools: ' + surface.worktreeTools.join(', '))
        }
      }
      for (const [role, inspected] of Object.entries({ assistant, coordinator: coord })) {
        const leakedWorktree = WORKTREE_TOOLS.filter(name => inspected.toolNames.includes(name))
        if (role === 'assistant' && leakedWorktree.length > 0) report.errors.push('assistant exposes worktree tools: ' + leakedWorktree.join(', '))
      }
      if (!coordHasEnterWorktree) report.errors.push('coordinator missing worktree navigation tool (enter_worktree / create_worktree)')
      const plannerMissingSkills = ['plan-protocol', 'engineering-principles', 'bug-fix', 'perf-issue', 'prototype', 'throughput-checkpoint', 'principle-prove-it-works'].filter(s => !planner.skillNames.includes(s))
      report.checks.planner.missingSkills = plannerMissingSkills
      if (plannerMissingSkills.length > 0) report.errors.push('missing planner skills: ' + plannerMissingSkills.join(', '))
      const workerSkillsExpected = ['principle-laziness-protocol', 'refactor', 'executor-protocol', 'engineering-principles', 'bug-fix', 'perf-issue', 'prototype', 'throughput-checkpoint', 'create-verification-skill', 'principle-prove-it-works']
      const missingWorkerSkills = workerSkillsExpected.filter(s => !executor.skillNames.includes(s))
      report.checks.executor.missingWorkerSkills = missingWorkerSkills
      if (missingWorkerSkills.length > 0) report.errors.push('missing worker skills: ' + missingWorkerSkills.join(', '))
      const missingVerifierSkills = ['verifier-protocol', 'principle-laziness-protocol', 'engineering-principles', 'bug-fix', 'perf-issue', 'prototype', 'throughput-checkpoint', 'refactor', 'create-verification-skill', 'principle-prove-it-works'].filter(s => !verifier.skillNames.includes(s))
      report.checks.verifier.missingSkills = missingVerifierSkills
      if (missingVerifierSkills.length > 0) report.errors.push('missing verifier skills: ' + missingVerifierSkills.join(', '))
      const verifierSkillResult = await execOne(verifier.agent, 'skill', 'probe-verifier-skill-principle-laziness', { name: 'principle-laziness-protocol' })
      const verifierSkillText = outputOf(verifierSkillResult)
      const verifierSkillOk = verifierSkillResult?.isError === false && verifierSkillText.trim().length > 0
      report.checks.verifier.lazinessSkill = {
        ok: verifierSkillOk,
        isError: verifierSkillResult?.isError ?? null,
        chars: verifierSkillText.length,
        preview: verifierSkillText.slice(0, 120),
      }
      if (!verifierSkillOk) report.errors.push('verifier could not load principle-laziness-protocol via skill tool: ' + JSON.stringify(verifierSkillResult ?? null).slice(0, 1000))
      // 第七预设 orch-sentinel：独立零工具审视者，工具表必须为空（无任何工具、无 run_code），且不进协调者/助理白名单。
      const sentinel = await inspectPreset('orch-sentinel')
      const sentinelTools = sentinel.toolNames
      const coordinatorAllowsSentinel = subagentPresetEnum.includes('orch-sentinel')
      const assistantCreate = assistant.toolList.find(t => t.name === 'assistant_create_coordinator')
      const assistantAllowlistJson = JSON.stringify(assistantCreate?.parameters ?? {})
      // 先确认能读到现有白名单，避免参数结构变化让「不含哨兵」退化成空命题。
      const assistantWhitelistObserved = ['orch-coordinator', 'orch-explorer', 'orch-executor'].every(preset => assistantAllowlistJson.includes(preset))
      const assistantAllowsSentinel = assistantAllowlistJson.includes('orch-sentinel')
      report.checks.sentinel = {
        liveAgent: sentinel.liveAgent,
        toolCount: sentinelTools.length,
        toolNames: sentinelTools,
        whitelists: { coordinator: coordinatorAllowsSentinel, assistant: assistantAllowsSentinel, assistantObserved: assistantWhitelistObserved },
      }
      if (sentinelTools.length > 0) report.errors.push('sentinel exposes tools: ' + sentinelTools.join(', '))
      if (coordinatorAllowsSentinel) report.errors.push('coordinator subagent whitelist exposes orch-sentinel')
      if (!assistantWhitelistObserved) report.errors.push('cannot observe assistant dispatch whitelist in assistant_create_coordinator schema')
      if (assistantAllowsSentinel) report.errors.push('assistant dispatch whitelist exposes orch-sentinel')

      // PTC 边界（默认 native 宿主）：六受限预设显式挂 native 根后直接面无 run_code，其余五个原有工具面不丢；
      // executor 默认 native 不要求出现 run_code；内置 ptc 预设的 run_code 作为观察器正控制，排除负断言空命题。
      const PTC_RESTRICTED = [
        ['assistant', assistant, ['assistant_list_workspaces', 'assistant_create_coordinator', 'assistant_answer_question', 'skill']],
        ['coordinator', coord, ['read', 'glob', 'grep', 'subagent', 'team_task_create', 'team_task_list', 'team_task_get', 'team_task_update', 'session_send_message']],
        ['explorer', explorer, ['read', 'glob', 'grep', shellName, 'ask_user_question', 'session_send_message', 'orch_write_report']],
        ['planner', planner, ['read', 'glob', 'grep', shellName, 'ask_user_question', 'orch_write_report']],
        ['verifier', verifier, ['read', 'glob', 'grep', shellName, 'ask_user_question', 'orch_write_report', 'skill']],
        ['sentinel', sentinel, []],
      ]
      const ptcRestricted = {}
      for (const [role, inspected, requiredTools] of PTC_RESTRICTED) {
        const hasRunCode = inspected.toolNames.includes('run_code')
        const missingOriginal = requiredTools.filter(name => !inspected.toolNames.includes(name))
        ptcRestricted[role] = { hasRunCode, missingOriginal, toolNames: inspected.toolNames }
        if (hasRunCode) report.errors.push(role + ' exposes PTC run_code on native root: ' + JSON.stringify(inspected.toolNames))
        if (missingOriginal.length > 0) report.errors.push(role + ' lost original tools on native root: ' + missingOriginal.join(', '))
      }
      report.checks.cuaProbe = await probeCuaDenials(Object.fromEntries(PTC_RESTRICTED.map(([role, inspected]) => ['orch-' + role, inspected])))
      const ptcControl = await inspectPreset('ptc')
      const ptcControlHasRunCode = ptcControl.toolNames.includes('run_code')
      report.checks.ptc = {
        mode: 'native-default',
        restricted: ptcRestricted,
        executorRunCode: executor.toolNames.includes('run_code'),
        control: { toolNames: ptcControl.toolNames, hasRunCode: ptcControlHasRunCode },
      }
      if (!ptcControlHasRunCode) report.errors.push('built-in ptc control preset does not expose run_code; PTC observer may be blind: ' + JSON.stringify(ptcControl.toolNames))
      step('C3: orch_write_report preset-scoped visibility + real trio writes')
      const REPORT_WRITER_TOOL = 'orch_write_report'
      const reportVisibility = {
        explorer: explorer.toolNames.includes(REPORT_WRITER_TOOL),
        planner: planner.toolNames.includes(REPORT_WRITER_TOOL),
        verifier: verifier.toolNames.includes(REPORT_WRITER_TOOL),
        executor: executor.toolNames.includes(REPORT_WRITER_TOOL),
        assistant: assistant.toolNames.includes(REPORT_WRITER_TOOL),
        coordinator: coord.toolNames.includes(REPORT_WRITER_TOOL),
        sentinel: sentinel.toolNames.includes(REPORT_WRITER_TOOL),
        ptc: ptcControl.toolNames.includes(REPORT_WRITER_TOOL),
      }
      for (const role of ['explorer', 'planner', 'verifier']) {
        if (!reportVisibility[role]) report.errors.push('orch_write_report missing on ' + role)
      }
      for (const role of ['executor', 'assistant', 'coordinator', 'sentinel', 'ptc']) {
        if (reportVisibility[role]) report.errors.push('orch_write_report leaked to ' + role)
      }
      const reportWrites = {}
      const reportSandboxRoot = targetRepo + '-report-sandbox'
      mkdirSync(reportSandboxRoot, { recursive: true })
      execFileSync('git', ['init', '-q', '-b', 'main', reportSandboxRoot], { stdio: 'ignore' })
      for (const [role, presetId] of [['explorer', 'orch-explorer'], ['planner', 'orch-planner'], ['verifier', 'orch-verifier']]) {
        const sandbox = await inspectPreset(presetId, reportSandboxRoot)
        const slug = 'probe-' + role
        const relativePath = '.dsh-orch/reports/' + role + '-' + slug + '.md'
        const content = '# ' + role + ' probe report (native real write)'
        const diffBefore = spawnSync('git', ['-C', reportSandboxRoot, 'diff', '--name-only'], { encoding: 'utf8' }).stdout
        const result = await execOne(sandbox.agent, REPORT_WRITER_TOOL, 'probe-report-write-' + role, { slug, content })
        const diffAfter = spawnSync('git', ['-C', reportSandboxRoot, 'diff', '--name-only'], { encoding: 'utf8' }).stdout
        const absolutePath = join(reportSandboxRoot, relativePath)
        const fileOk = existsSync(absolutePath) && readFileSync(absolutePath, 'utf8') === content && diffBefore === diffAfter
        reportWrites[role] = { ok: result?.isError === false && fileOk, path: relativePath, result: JSON.stringify(result ?? null).slice(0, 800), fileOk, sourceUnchanged: diffBefore === diffAfter }
        if (result?.isError !== false || !fileOk) report.errors.push('orch_write_report real call failed for ' + role + ': ' + JSON.stringify(reportWrites[role]))
        const invalid = await execOne(sandbox.agent, REPORT_WRITER_TOOL, 'probe-report-invalid-' + role, { slug: '../escape', content: 'must reject' })
        reportWrites[role].invalidRejected = invalid?.isError === true && textOf(invalid).includes('ORCH_REPORT_SLUG_INVALID')
        if (!reportWrites[role].invalidRejected) report.errors.push('orch_write_report invalid slug was not rejected for ' + role + ': ' + textOf(invalid).slice(0, 800))
      }
      const mainPollutedByReportWriter = existsSync(join(targetRepo, '.dsh-orch'))
      if (mainPollutedByReportWriter) report.errors.push('orch_write_report probe polluted main checkout targetRepo/.dsh-orch')
      report.checks.reportWriter = { visibility: reportVisibility, writes: reportWrites }
      // 0.3.0 把 create_worktree 改名为 enter_worktree（另加 exit_worktree），两代名字都要认；导航工具挂协调者与执行者。
      const worktreeTool = coord.toolNames.includes('enter_worktree')
        ? 'enter_worktree'
        : coord.toolNames.includes('create_worktree') ? 'create_worktree' : undefined
      report.checks.coordinator.worktreeTool = worktreeTool
      if (worktreeTool === undefined) report.errors.push('coordinator missing worktree tool (enter_worktree / create_worktree)')

      // E. 根工具 workspace_active_branches：除零工具哨兵外六个预设可见 + 协调者真机调用。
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
      // 从指挥舱查目标仓库，避免工具误回退当前目录时仍通过。
      step('E2: cabin coordinator calls workspace_active_branches by registered workspace_id')
      const branchesRes = cabinCoordinator === undefined ? undefined : await execOne(cabinCoordinator, ROOT_BRANCH_TOOL, 'probe-workspace-active-branches', {
        workspace_id: targetWorkspace.id,
        days: 7,
      })
      const branchesText = JSON.stringify(branchesRes ?? null)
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
        workspaceId: targetWorkspace.id,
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
      if (control !== undefined && control.toolNames.includes('orch_write_report')) report.errors.push('orch_write_report leaked to standard')
      if (report.checks.reportWriter !== undefined) report.checks.reportWriter.visibility.standard = control === undefined ? null : control.toolNames.includes('orch_write_report')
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

      // F. 工作树先行：主仓 start 被拒且零副作用；协调者 enter 一次后才可 start（写域来自官方 Team 任务）
      step('F1: coordinator cannot start orchestration in main checkout')
      const mainStateFile = join(targetRepo, '.dsh-orch', 'state.json')
      const mainStartRes = await execOne(coord.agent, 'orch_mode', 'probe-main-start', { action: 'start' })
      const mainStartText = outputOf(mainStartRes)
      report.checks.mainStart = {
        refused: mainStartText.includes('拒绝 orch_mode start') && mainStartText.includes('linked worktree'),
        stateExists: existsSync(mainStateFile),
        ignoreFileExists: existsSync(globalIgnoreFile),
        text: mainStartText.slice(0, 600),
      }
      if (!report.checks.mainStart.refused) report.errors.push('orch_mode start in main checkout was not refused: ' + mainStartText.slice(0, 800))
      if (report.checks.mainStart.stateExists) report.errors.push('refused main start created .dsh-orch/state.json in main checkout')
      if (report.checks.mainStart.ignoreFileExists) report.errors.push('refused main start wrote global ignore before linked-worktree gate')
      const mainStatusRes = await execOne(coord.agent, 'orch_mode', 'probe-main-status', { action: 'status' })
      let mainStatusParsed
      const mainStatusJson = typeof mainStatusRes?.value === 'string' ? mainStatusRes.value : outputOf(mainStatusRes)
      try { mainStatusParsed = JSON.parse(mainStatusJson) } catch { mainStatusParsed = undefined }
      report.checks.mainStatus = { active: mainStatusParsed?.active ?? null, stateExists: existsSync(mainStateFile), text: outputOf(mainStatusRes).slice(0, 300) }
      if (mainStatusParsed === undefined || mainStatusParsed.active !== false) report.errors.push('coordinator status in main checkout not readable as inactive: ' + textOf(mainStatusRes).slice(0, 500))
      if (existsSync(mainStateFile)) report.errors.push('status created state file in main checkout')

      step('F2: managed subagent cannot run orch_mode writes')
      const managedCancel = await execOne(explorer.agent, 'orch_mode', 'probe-managed-cancel', { action: 'cancel' })
      const managedDenied = outputOf(managedCancel).includes('仅 orch-coordinator 可执行') && !existsSync(mainStateFile)
      report.checks.managedOrchMode = { denied: managedDenied, text: outputOf(managedCancel).slice(0, 300) }
      if (!managedDenied) report.errors.push('managed explorer orch_mode write was not refused or created state: ' + textOf(managedCancel).slice(0, 800))

      // G. 协调者 A/B 各自进入唯一 worktree W 后完整生命周期；状态/scope/证据/违规互不影响
      step('G1: coordinator A enters worktree A (global ignore ensure)')
      const enterARes = worktreeTool === undefined ? undefined : await execOne(coord.agent, worktreeTool, 'probe-enter-a', { name: 'probe-e2e-a', from: 'main' })
      const wtDirA = ctx.workingDirectory.get(coord.agent.session)
      const enterAOk = enterARes?.isError === false && typeof wtDirA === 'string' && wtDirA !== targetRepo && wtDirA.includes('worktrees')
      if (!enterAOk) {
        report.errors.push('coordinator A enter worktree failed: ' + textOf(enterARes).slice(0, 1200) + ' dir=' + String(wtDirA))
        throw new Error('e2e setup failed: worktree A not ready')
      }
      const stateFileA = join(wtDirA, '.dsh-orch', 'state.json')
      const ignoreText = existsSync(globalIgnoreFile) ? readFileSync(globalIgnoreFile, 'utf8') : ''
      const checkIgnore = (rel) => {
        try {
          execFileSync('git', ['-C', targetRepo, 'check-ignore', '-q', rel], { stdio: 'pipe' })
          return true
        } catch { return false }
      }
      const localGitignoreText = readFileSync(join(targetRepo, '.gitignore'), 'utf8')
      const worktreeA = {
        tool: worktreeTool,
        dir: wtDirA,
        branch: execFileSync('git', ['-C', wtDirA, 'branch', '--show-current'], { encoding: 'utf8' }).trim(),
        enterOk: enterAOk,
        ignoreFile: globalIgnoreFile,
        ignoreHasAgents: ignoreText.includes('.agents/'),
        ignoreHasOrch: ignoreText.includes('.dsh-orch/'),
        ignoredState: checkIgnore('.dsh-orch/state.json'),
        ignoredPool: checkIgnore('.agents/worktrees/probe-e2e-a'),
        localGitignoreClean: !localGitignoreText.includes('.dsh-orch') && !localGitignoreText.includes('.agents'),
        stateFile: stateFileA,
        text: outputOf(enterARes).slice(0, 300),
      }
      report.checks.worktreeA = worktreeA
      if (!worktreeA.ignoreHasAgents || !worktreeA.ignoreHasOrch) report.errors.push('global ignore missing .agents/ or .dsh-orch/ after coordinator enter: ' + JSON.stringify({ exists: existsSync(globalIgnoreFile), text: ignoreText }))
      if (!worktreeA.ignoredState || !worktreeA.ignoredPool) report.errors.push('temp global ignore not effective in target repo: ' + JSON.stringify({ ignoredState: worktreeA.ignoredState, ignoredPool: worktreeA.ignoredPool }))
      if (!worktreeA.localGitignoreClean) report.errors.push('probe assumed local .gitignore clean but found state/worktree rules')

      step('G2: coordinator A start gate via real official Team create/reassign/complete')
      const coordTaskCreate = await execOne(coord.agent, 'team_task_create', 'probe-coord-task-create', {
        subject: 'probe leftover task', description: 'probe coordinator-owned in_progress gate fixture', write_scopes: ['ARTIFACT-A.txt'],
      })
      const coordTask = coordTaskCreate?.value
      const coordTaskId = typeof coordTask?.id === 'string' ? coordTask.id : 'task-1'
      const coordTaskCreatedOk = coordTaskCreate?.isError === false && typeof coordTask?.id === 'string'
        && coordTask.status === 'pending' && JSON.stringify(coordTask.writeScopes) === JSON.stringify(['ARTIFACT-A.txt'])
      const coordReassign = await execOne(coord.agent, 'team_task_update', 'probe-coord-task-reassign', {
        task_id: coordTaskId, expected_revision: typeof coordTask?.revision === 'number' ? coordTask.revision : 1, action: 'reassign', owner: 'lead',
      })
      const coordAssigned = coordReassign?.value
      const coordReassignOk = coordReassign?.isError === false && coordAssigned?.status === 'in_progress' && coordAssigned?.owner === 'lead'
      const stateBeforeBlockedStartA = existsSync(stateFileA) ? readFileSync(stateFileA, 'utf8') : null
      const startBlockedARes = await execOne(coord.agent, 'orch_mode', 'probe-start-a-blocked', { action: 'start' })
      const startBlockedAText = outputOf(startBlockedARes)
      const stateAfterBlockedStartA = existsSync(stateFileA) ? readFileSync(stateFileA, 'utf8') : null
      const startBlockedAOk = startBlockedAText.includes('拒绝 orch_mode start') && startBlockedAText.includes('in_progress')
        && stateAfterBlockedStartA === stateBeforeBlockedStartA
        && (stateAfterBlockedStartA === null || JSON.parse(stateAfterBlockedStartA).active !== true)
      const coordTaskComplete = await execOne(coord.agent, 'team_task_update', 'probe-coord-task-complete', {
        task_id: coordTaskId, expected_revision: typeof coordAssigned?.revision === 'number' ? coordAssigned.revision : 2, action: 'complete',
      })
      const coordTaskCompletedOk = coordTaskComplete?.isError === false && coordTaskComplete?.value?.status === 'completed'
      report.checks.teamStartGate = {
        created: coordTaskCreatedOk, createdStatus: coordTask?.status ?? null, writeScopes: coordTask?.writeScopes ?? null,
        reassignOk: coordReassignOk, assignedStatus: coordAssigned?.status ?? null, assignedOwner: coordAssigned?.owner ?? null,
        blockedByInProgress: startBlockedAOk, blockedText: startBlockedAText.slice(0, 400),
        stateCreatedBeforeBlockedStart: stateBeforeBlockedStartA !== null,
        stateUnchangedWhileBlocked: stateAfterBlockedStartA === stateBeforeBlockedStartA,
        completed: coordTaskCompletedOk, completedStatus: coordTaskComplete?.value?.status ?? null,
      }
      if (!coordTaskCreatedOk) report.errors.push('official coordinator task create/write_scopes failed: ' + textOf(coordTaskCreate).slice(0, 1000))
      if (!coordReassignOk) report.errors.push('official coordinator reassign failed: ' + textOf(coordReassign).slice(0, 1000))
      if (!startBlockedAOk) report.errors.push('orch_mode start was not refused with in_progress leftovers: ' + textOf(startBlockedARes).slice(0, 1000))
      if (!coordTaskCompletedOk) report.errors.push('official coordinator task complete failed: ' + textOf(coordTaskComplete).slice(0, 1000))
      const startARes = await execOne(coord.agent, 'orch_mode', 'probe-start-a', { action: 'start' })
      const startAOk = startARes?.isError === false && outputOf(startARes).includes('编排模式已开启')
      report.checks.kernel = { hasOrchMode: coord.toolNames.includes('orch_mode'), startOk: startAOk, startText: outputOf(startARes).slice(0, 300), stateRoot: wtDirA, teamStartGate: report.checks.teamStartGate }
      if (!report.checks.kernel.hasOrchMode) report.errors.push('kernel orch_mode tool missing')
      if (!startAOk) report.errors.push('orch_mode start in W A failed: ' + textOf(startARes).slice(0, 800))
      if (existsSync(mainStateFile)) report.errors.push('orch_mode start in W A wrote main checkout state')

      step('G3: coordinator B enters its own worktree B, enters only once, starts independently')
      const coordB = await inspectPreset('orch-coordinator')
      const enterBRes = await execOne(coordB.agent, worktreeTool, 'probe-enter-b', { name: 'probe-e2e-b', from: 'main' })
      const wtDirB = ctx.workingDirectory.get(coordB.agent.session)
      const enterBOk = enterBRes?.isError === false && typeof wtDirB === 'string' && wtDirB !== targetRepo && wtDirB.includes('worktrees') && wtDirB !== wtDirA
      if (!enterBOk) {
        report.errors.push('coordinator B enter worktree failed: ' + textOf(enterBRes).slice(0, 1200) + ' dir=' + String(wtDirB))
        throw new Error('e2e setup failed: worktree B not ready')
      }
      const secondEnterRes = await execOne(coordB.agent, worktreeTool, 'probe-enter-b-again', { name: 'probe-e2e-x', from: 'main' })
      const secondEnterText = outputOf(secondEnterRes)
      const afterSecondEnterDir = ctx.workingDirectory.get(coordB.agent.session)
      const secondEnterDenied = codeOf(secondEnterRes) === 'ORCH_WORKTREE_NAV_DENIED' && secondEnterText.includes('不得再次 enter/create') && afterSecondEnterDir === wtDirB
      report.checks.navigation = {
        secondEnterDenied,
        code: codeOf(secondEnterRes) ?? null,
        dirBefore: wtDirB,
        dirAfter: afterSecondEnterDir,
        text: secondEnterText.slice(0, 400),
      }
      if (!secondEnterDenied) report.errors.push('coordinator second enter was not denied before dispatch: ' + textOf(secondEnterRes).slice(0, 800))
      const stateFileB = join(wtDirB, '.dsh-orch', 'state.json')
      const startBRes = await execOne(coordB.agent, 'orch_mode', 'probe-start-b', { action: 'start' })
      if (startBRes?.isError !== false || !outputOf(startBRes).includes('编排模式已开启')) report.errors.push('orch_mode start in W B failed: ' + textOf(startBRes).slice(0, 800))
      const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'))
      const raw = (path) => readFileSync(path, 'utf8')
      const stateBAfterSetup = raw(stateFileB)
      let stateAAfterSetup = raw(stateFileA)
      report.checks.stateFiles = {
        a: stateFileA,
        b: stateFileB,
        mainExists: existsSync(mainStateFile),
        distinct: stateFileA !== stateFileB,
        aHasLegacyWriteScopes: Object.hasOwn(readJson(stateFileA), 'writeScopes'),
        bHasLegacyWriteScopes: Object.hasOwn(readJson(stateFileB), 'writeScopes'),
      }
      if (!existsSync(stateFileA) || !existsSync(stateFileB)) report.errors.push('per-worktree state file missing: ' + JSON.stringify(report.checks.stateFiles))
      if (existsSync(mainStateFile)) report.errors.push('main checkout state file exists after worktree starts')
      if (report.checks.stateFiles.aHasLegacyWriteScopes || report.checks.stateFiles.bHasLegacyWriteScopes) report.errors.push('plugin state still persisted a second writeScopes source: ' + JSON.stringify(report.checks.stateFiles))

      step('G4: deterministic fixture sessions inside each worktree (host tools.execute)')
      // 无模型 probe 无法创建真实非 Lead 子代理；顶层 executor fixture 的 Team 根与已开启编排的协调者不同，
      // 运行时有意不让不同 Team 根覆盖 active 边界。因此这里为 fixture 写入与其 Team 根匹配的任务边界种子（watermark 0），
      // 之后的写门禁仍由真实公开投影、真实任务与真实状态读取决定；边界记录/单调推进由 kernel 行为测试覆盖。
      const execA = await inspectPreset('orch-executor', wtDirA)
      const verA = await inspectPreset('orch-verifier', wtDirA)
      const execB = await inspectPreset('orch-executor', wtDirB)
      const verB = await inspectPreset('orch-verifier', wtDirB)
      const rootA = readTeamProjection(execA.agent).rootSessionId
      const rootB = readTeamProjection(execB.agent).rootSessionId
      const coordBoundaryA = readJson(stateFileA).taskBoundary
      const coordBoundaryB = readJson(stateFileB).taskBoundary
      const coordRootA = readTeamProjection(coord.agent).rootSessionId
      const coordRootB = readTeamProjection(coordB.agent).rootSessionId
      const writeBoundary = (file, boundary) => {
        const current = JSON.parse(readFileSync(file, 'utf8'))
        current.taskBoundary = boundary
        writeFileSync(file, JSON.stringify(current), 'utf8')
      }
      const execBoundaryOk = typeof rootA === 'string' && rootA !== '' && typeof rootB === 'string' && rootB !== '' && rootA !== rootB
      const coordBoundaryOk = coordBoundaryA?.teamRoot === coordRootA && coordBoundaryB?.teamRoot === coordRootB
      if (execBoundaryOk) {
        writeBoundary(stateFileA, { teamRoot: rootA, watermark: 0 })
        writeBoundary(stateFileB, { teamRoot: rootB, watermark: 0 })
      }
      report.checks.executorBoundary = {
        seeded: execBoundaryOk, coordBoundaryOk,
        rootA: rootA ?? null,
        rootB: rootB ?? null,
        coordRootA: coordRootA ?? null,
        coordRootB: coordRootB ?? null,
        boundaryA: readJson(stateFileA).taskBoundary ?? null,
        boundaryB: readJson(stateFileB).taskBoundary ?? null,
      }
      if (!execBoundaryOk) report.errors.push('executor fixture boundary seeding failed: ' + JSON.stringify(report.checks.executorBoundary))
      if (!coordBoundaryOk) report.errors.push('coordinator boundary capture failed: ' + JSON.stringify(report.checks.executorBoundary))
      stateAAfterSetup = raw(stateFileA)
      const makeTestSource = (letter, artifact) => [
        "import test from 'node:test'",
        "import assert from 'node:assert/strict'",
        "import { readFileSync } from 'node:fs'",
        "test('artifact " + letter + "', () => {",
        "  assert.equal(readFileSync(" + JSON.stringify(artifact) + ", 'utf8').trim(), '" + letter + "')",
        '})',
      ].join('\\n')
      const artifactA = join(wtDirA, 'ARTIFACT-A.txt')
      const testFileA = join(wtDirA, 'e2e-a.test.mjs')
      const artifactB = join(wtDirB, 'ARTIFACT-B.txt')
      const testFileB = join(wtDirB, 'e2e-b.test.mjs')
      step('G4a: executor without own in_progress official task is denied before the write body')
      const deniedNoTaskFileA = join(wtDirA, 'DENIED_NO_TASK_A.txt')
      const stateBeforeNoTaskA = raw(stateFileA)
      const deniedNoTaskA = await execOne(execA.agent, 'write', 'probe-denied-no-task-a', { file_path: deniedNoTaskFileA, content: 'must not exist\\n' })
      const noTaskProjectionA = readTeamProjection(execA.agent)
      report.checks.taskGateDenied = {
        code: codeOf(deniedNoTaskA) ?? null,
        text: outputOf(deniedNoTaskA).slice(0, 500),
        fileExists: existsSync(deniedNoTaskFileA),
        stateUnchanged: raw(stateFileA) === stateBeforeNoTaskA,
        projection: noTaskProjectionA,
      }
      if (codeOf(deniedNoTaskA) !== 'ORCH_TASK_REQUIRED') report.errors.push('executor write without own in_progress task was not denied with ORCH_TASK_REQUIRED: ' + textOf(deniedNoTaskA).slice(0, 1000))
      if (existsSync(deniedNoTaskFileA)) report.errors.push('denied executor write still created a file: ' + deniedNoTaskFileA)
      if (raw(stateFileA) !== stateBeforeNoTaskA) report.errors.push('pre-execute task gate changed orchestration state')
      const assignProbeTask = async (runner, letter, scopes) => {
        const created = await execOne(runner.agent, 'team_task_create', 'probe-task-create-' + letter, {
          subject: 'probe artifact ' + letter, description: 'probe official task ' + letter, write_scopes: scopes,
        })
        const view = created?.value
        const taskId = typeof view?.id === 'string' ? view.id : 'task-1'
        const assigned = await execOne(runner.agent, 'team_task_update', 'probe-task-assign-' + letter, {
          task_id: taskId, expected_revision: typeof view?.revision === 'number' ? view.revision : 1, action: 'reassign', owner: 'lead',
        })
        return { created, assigned, taskId, createdView: view, assignedView: assigned?.value }
      }
      const scopesA = ['ARTIFACT-A.txt', 'e2e-a.test.mjs', 'A-REVOKE.txt']
      const scopesB = ['ARTIFACT-B.txt', 'e2e-b.test.mjs']
      const taskA = await assignProbeTask(execA, 'a', scopesA)
      const taskB = await assignProbeTask(execB, 'b', scopesB)
      const teamService = ctx.get('agentTeams')
      const taskView = (runner, taskId) => teamService.listTasks(runner.agent).find(task => task.id === taskId)
      const teamTaskA = taskView(execA, taskA.taskId)
      const teamTaskB = taskView(execB, taskB.taskId)
      const taskCreatedOk = (task, scopes) => task.created?.isError === false && task.createdView?.status === 'pending'
        && task.createdView?.owner === undefined && JSON.stringify(task.createdView?.writeScopes) === JSON.stringify(scopes)
      const taskAssignedOk = (task, runner, scopes) => task.assigned?.isError === false && task.assignedView?.status === 'in_progress'
        && task.assignedView?.owner === 'lead' && taskView(runner, task.taskId)?.ownerId === runner.agent.id
        && taskView(runner, task.taskId)?.status === 'in_progress' && JSON.stringify(taskView(runner, task.taskId)?.writeScopes) === JSON.stringify(scopes)
      const taskAOk = taskCreatedOk(taskA, scopesA) && taskAssignedOk(taskA, execA, scopesA)
      const taskBOk = taskCreatedOk(taskB, scopesB) && taskAssignedOk(taskB, execB, scopesB)
      const projectionTaskA = readTeamProjection(execA.agent)
      const projectionTaskB = readTeamProjection(execB.agent)
      report.checks.teamTasks = {
        executorTeamEnabled: { a: execA.teamEnabled, b: execB.teamEnabled },
        a: { createOk: taskCreatedOk(taskA, scopesA), assignOk: taskAssignedOk(taskA, execA, scopesA), id: taskA.taskId, status: teamTaskA?.status ?? null, ownerIdMatches: teamTaskA?.ownerId === execA.agent.id, writeScopes: teamTaskA?.writeScopes ?? null, projectionOwnInProgress: projectionTaskA.ownInProgressCount },
        b: { createOk: taskCreatedOk(taskB, scopesB), assignOk: taskAssignedOk(taskB, execB, scopesB), id: taskB.taskId, status: teamTaskB?.status ?? null, ownerIdMatches: teamTaskB?.ownerId === execB.agent.id, writeScopes: teamTaskB?.writeScopes ?? null, projectionOwnInProgress: projectionTaskB.ownInProgressCount },
        stateAHasLegacyScopes: Object.hasOwn(readJson(stateFileA), 'writeScopes'),
        stateBHasLegacyScopes: Object.hasOwn(readJson(stateFileB), 'writeScopes'),
      }
      if (taskA.created?.isError !== false || taskB.created?.isError !== false) report.errors.push('official executor team_task_create failed: ' + JSON.stringify([textOf(taskA.created).slice(0, 800), textOf(taskB.created).slice(0, 800)]))
      if (taskA.assigned?.isError !== false || taskB.assigned?.isError !== false) report.errors.push('official executor reassign failed: ' + JSON.stringify([textOf(taskA.assigned).slice(0, 800), textOf(taskB.assigned).slice(0, 800)]))
      if (!taskAOk || !taskBOk) report.errors.push('official Team create/reassign did not yield expected owned in_progress write_scopes: ' + JSON.stringify(report.checks.teamTasks))
      if (JSON.stringify(teamTaskA?.writeScopes) === JSON.stringify(teamTaskB?.writeScopes)) report.errors.push('probe task scopes are not isolated across roots')
      if (projectionTaskA.ownInProgressCount !== 1 || projectionTaskB.ownInProgressCount !== 1) report.errors.push('official public agentTeam projection did not expose each executor own in_progress task: ' + JSON.stringify([projectionTaskA, projectionTaskB]))

      step('G5: B writes in W B; A state untouched')
      const writeB1 = await execOne(execB.agent, 'write', 'probe-write-b-artifact', { file_path: artifactB, content: 'B\\n' })
      const writeB2 = await execOne(execB.agent, 'write', 'probe-write-b-test', { file_path: testFileB, content: makeTestSource('B', artifactB) })
      const writesBOk = !isViolation(writeB1) && !isViolation(writeB2) && existsSync(artifactB) && existsSync(testFileB)
      const aUntouchedByBWrites = raw(stateFileA) === stateAAfterSetup
      const stateBAfterWrites = raw(stateFileB)
      if (!writesBOk) report.errors.push('authorized W B writes failed: ' + JSON.stringify([outputOf(writeB1).slice(0, 400), outputOf(writeB2).slice(0, 400)]))
      if (!aUntouchedByBWrites) report.errors.push('B writes changed W A state')
      if (readJson(stateFileA).violations.length !== 0) report.errors.push('B writes recorded violation in W A state')

      step('G6: verifier B runs node --test in W B; A state still untouched')
      const verifyBCommand = 'node --test --experimental-test-isolation=none e2e-b.test.mjs'
      const verifyBRes = await execOne(verB.agent, shellName, 'probe-verify-b', { command: verifyBCommand, description: '验证 W B 产物' })
      const verifyBText = outputOf(verifyBRes)
      const stateBAfterVerify = raw(stateFileB)
      const stateBVerified = readJson(stateFileB)
      const verifiedEvidenceB = stateBVerified.evidence[stateBVerified.evidence.length - 1]
      const evidenceBFresh = verifiedEvidenceB !== undefined && verifiedEvidenceB.stale === false && verifiedEvidenceB.exitCode === 0 && verifiedEvidenceB.command === verifyBCommand
      report.checks.verificationB = {
        command: verifyBCommand,
        isError: verifyBRes?.isError !== false,
        exitCode: verifyBRes?.value?.exitCode ?? null,
        hasFailZero: verifyBText.includes('# fail 0'),
        evidenceFresh: evidenceBFresh,
        lastEvidence: verifiedEvidenceB ?? null,
        text: verifyBText.slice(-600),
      }
      if (verifyBRes?.isError !== false || verifyBRes?.value?.exitCode !== 0 || !verifyBText.includes('# fail 0')) report.errors.push('verifier B command failed: ' + textOf(verifyBRes).slice(0, 1200))
      if (!evidenceBFresh) report.errors.push('verifier B success did not publish fresh evidence in W B: ' + JSON.stringify(verifiedEvidenceB ?? null))
      if (raw(stateFileA) !== stateAAfterSetup) report.errors.push('B verification changed W A state')

      step('G7: A writes in W A; B state untouched')
      const writeA1 = await execOne(execA.agent, 'write', 'probe-write-a-artifact', { file_path: artifactA, content: 'A\\n' })
      const writeA2 = await execOne(execA.agent, 'write', 'probe-write-a-test', { file_path: testFileA, content: makeTestSource('A', artifactA) })
      const writesAOk = !isViolation(writeA1) && !isViolation(writeA2) && existsSync(artifactA) && existsSync(testFileA)
      if (!writesAOk) report.errors.push('authorized W A writes failed: ' + JSON.stringify([outputOf(writeA1).slice(0, 400), outputOf(writeA2).slice(0, 400)]))
      if (raw(stateFileB) !== stateBAfterVerify) report.errors.push('A writes changed W B state/evidence')

      step('G8: verifier A runs node --test in W A; B state untouched')
      const verifyACommand = 'node --test --experimental-test-isolation=none e2e-a.test.mjs'
      const verifyARes = await execOne(verA.agent, shellName, 'probe-verify-a', { command: verifyACommand, description: '验证 W A 产物' })
      const verifyAText = outputOf(verifyARes)
      const stateAVerified = readJson(stateFileA)
      const verifiedEvidenceA = stateAVerified.evidence[stateAVerified.evidence.length - 1]
      const evidenceAFresh = verifiedEvidenceA !== undefined && verifiedEvidenceA.stale === false && verifiedEvidenceA.exitCode === 0 && verifiedEvidenceA.command === verifyACommand
      report.checks.verificationA = {
        command: verifyACommand,
        isError: verifyARes?.isError !== false,
        exitCode: verifyARes?.value?.exitCode ?? null,
        hasFailZero: verifyAText.includes('# fail 0'),
        evidenceFresh: evidenceAFresh,
        lastEvidence: verifiedEvidenceA ?? null,
        text: verifyAText.slice(-600),
      }
      if (verifyARes?.isError !== false || verifyARes?.value?.exitCode !== 0 || !verifyAText.includes('# fail 0')) report.errors.push('verifier A command failed: ' + textOf(verifyARes).slice(0, 1200))
      if (!evidenceAFresh) report.errors.push('verifier A success did not publish fresh evidence in W A: ' + JSON.stringify(verifiedEvidenceA ?? null))
      if (raw(stateFileB) !== stateBAfterVerify) report.errors.push('A verification changed W B state/evidence')

      step('G9: A active task allows arbitrary advisory path; evidence stale; complete refused; no write-domain violation; B unaffected')
      const outFileA = join(wtDirA, 'OUT_A.txt')
      const outResA = await execOne(execA.agent, 'write', 'probe-out-a', { file_path: outFileA, content: 'outside advisory scope\\n' })
      const outStateA = readJson(stateFileA)
      const outViolationA = outStateA.violations[outStateA.violations.length - 1]
      const completeStaleA = await execOne(coord.agent, 'orch_mode', 'probe-complete-a-stale', { action: 'complete' })
      const completeStaleAText = outputOf(completeStaleA)
      const allStaleA = outStateA.evidence.length > 0 && outStateA.evidence.every(item => item.stale === true)
      report.checks.advisoryWriteA = {
        allowed: outResA?.isError === false,
        fileExists: existsSync(outFileA),
        content: existsSync(outFileA) ? readFileSync(outFileA, 'utf8').trim() : null,
        violationCount: outStateA.violations.length,
        lastViolation: outViolationA ?? null,
        allStale: allStaleA,
        completeRefused: completeStaleAText.includes('拒绝结单'),
        completeText: completeStaleAText.slice(0, 400),
        text: outputOf(outResA).slice(0, 800),
      }
      if (outResA?.isError !== false) report.errors.push('A active task did not allow advisory path outside write_scopes: ' + textOf(outResA).slice(0, 1200))
      if (!existsSync(outFileA)) report.errors.push('A advisory path write did not execute (file missing)')
      if (outStateA.violations.length !== 0) report.errors.push('A advisory path write unexpectedly recorded a write-domain violation: ' + JSON.stringify(outViolationA ?? null))
      if (!allStaleA) report.errors.push('A evidence not all stale after real write outside advisory scopes: ' + JSON.stringify(outStateA.evidence))
      if (!report.checks.advisoryWriteA.completeRefused) report.errors.push('A complete was not refused after advisory write invalidated evidence: ' + completeStaleAText.slice(0, 800))
      if (raw(stateFileB) !== stateBAfterVerify) report.errors.push('A advisory write or refused complete changed W B state/evidence')

      step('G10: A re-verifies; official release revokes, self-claim restores, official complete revokes again; then orch_mode complete/exit')
      const parseOrchStatus = (r) => JSON.parse(typeof r?.value === 'string' ? r.value : outputOf(r))
      const revokeFileA = join(wtDirA, 'A-REVOKE.txt')
      const reverifyA = await execOne(verA.agent, shellName, 'probe-reverify-a', { command: verifyACommand, description: '复验 W A 产物' })
      const releaseA = await execOne(execA.agent, 'team_task_update', 'probe-task-release-a', {
        task_id: taskA.taskId, expected_revision: typeof taskA.assignedView?.revision === 'number' ? taskA.assignedView.revision : 2, action: 'release',
      })
      const releasedView = releaseA?.value
      const deniedAfterRelease = await execOne(execA.agent, 'write', 'probe-denied-after-release', { file_path: revokeFileA, content: 'released\\n' })
      const deniedAfterReleaseCode = codeOf(deniedAfterRelease) ?? null
      const revokedFileAfterReleaseExists = existsSync(revokeFileA)
      const stateAfterRelease = readJson(stateFileA)
      const releaseViolation = stateAfterRelease.violations[stateAfterRelease.violations.length - 1]
      let statusAfterRelease
      try { statusAfterRelease = parseOrchStatus(await execOne(execA.agent, 'orch_mode', 'probe-status-a-released', { action: 'status' })) } catch { statusAfterRelease = undefined }
      const statusContractOk = (status) => status?.active === true && status?.preset === 'orch-executor'
        && !['writeScopes', 'writablePaths', 'readOnly', 'teamAvailable'].some(key => Object.hasOwn(status ?? {}, key))
      const statusAfterReleaseOk = statusContractOk(statusAfterRelease)
      const claimA = await execOne(execA.agent, 'team_task_update', 'probe-task-claim-a', {
        task_id: taskA.taskId, expected_revision: typeof releasedView?.revision === 'number' ? releasedView.revision : 3, action: 'claim',
      })
      const claimedView = claimA?.value
      const restoredWrite = await execOne(execA.agent, 'write', 'probe-write-after-claim', { file_path: revokeFileA, content: 'restored\\n' })
      const restoredOk = restoredWrite?.isError === false && existsSync(revokeFileA) && readFileSync(revokeFileA, 'utf8').trim() === 'restored'
      const reverifyA2 = await execOne(verA.agent, shellName, 'probe-reverify-a-2', { command: verifyACommand, description: '重新验证自 claim 恢复后的 W A' })
      const completedTaskA = await execOne(execA.agent, 'team_task_update', 'probe-task-complete-a', {
        task_id: taskA.taskId, expected_revision: typeof claimedView?.revision === 'number' ? claimedView.revision : 4, action: 'complete',
      })
      const completedTaskAView = completedTaskA?.value
      const deniedAfterComplete = await execOne(execA.agent, 'write', 'probe-denied-after-complete-task', { file_path: revokeFileA, content: 'task-completed\\n' })
      const deniedAfterCompleteCode = codeOf(deniedAfterComplete) ?? null
      const revokeFileAfterCompleteContent = existsSync(revokeFileA) ? readFileSync(revokeFileA, 'utf8').trim() : null
      const stateAfterTaskComplete = readJson(stateFileA)
      const completeTaskViolation = stateAfterTaskComplete.violations[stateAfterTaskComplete.violations.length - 1]
      let statusAfterTaskComplete
      try { statusAfterTaskComplete = parseOrchStatus(await execOne(execA.agent, 'orch_mode', 'probe-status-a-task-completed', { action: 'status' })) } catch { statusAfterTaskComplete = undefined }
      const statusAfterTaskCompleteOk = statusContractOk(statusAfterTaskComplete)
      const finalReverifyA = await execOne(verA.agent, shellName, 'probe-reverify-a-final', { command: verifyACommand, description: '最终复验 W A 产物' })
      if (coordBoundaryOk) writeBoundary(stateFileA, coordBoundaryA)
      const completeA = await execOne(coord.agent, 'orch_mode', 'probe-complete-a', { action: 'complete' })
      const completeAText = outputOf(completeA)
      const deliveredA = readJson(stateFileA)
      const exitARes = await execOne(coord.agent, 'exit_worktree', 'probe-exit-a', {})
      const afterExitADir = ctx.workingDirectory.get(coord.agent.session)
      const stateBUnchangedThroughA = raw(stateFileB) === stateBAfterVerify
      const stateBParsedAfterA = readJson(stateFileB)
      report.checks.taskRevocation = {
        reverifyA: reverifyA?.value?.exitCode ?? null,
        releasedStatus: releasedView?.status ?? null,
        deniedAfterRelease: deniedAfterReleaseCode === 'ORCH_TASK_REQUIRED', deniedAfterReleaseCode,
        deniedAfterReleaseFileExists: revokedFileAfterReleaseExists,
        deniedAfterReleaseText: outputOf(deniedAfterRelease).slice(0, 500),
        releaseViolationCount: stateAfterRelease.violations.length, lastReleaseViolation: releaseViolation ?? null,
        statusAfterReleaseOk, statusAfterRelease,
        claimStatus: claimedView?.status ?? null, claimOwner: claimedView?.owner ?? null, restoredWriteOk: restoredOk,
        reverifyAfterClaim: reverifyA2?.value?.exitCode ?? null,
        completedTaskStatus: completedTaskAView?.status ?? null,
        deniedAfterTaskComplete: deniedAfterCompleteCode === 'ORCH_TASK_REQUIRED', deniedAfterTaskCompleteCode: deniedAfterCompleteCode,
        revokeFileAfterCompleteContent,
        deniedAfterTaskCompleteText: outputOf(deniedAfterComplete).slice(0, 500),
        completeViolationCount: stateAfterTaskComplete.violations.length, lastCompleteViolation: completeTaskViolation ?? null,
        statusAfterTaskCompleteOk, statusAfterTaskComplete,
        finalReverifyExit: finalReverifyA?.value?.exitCode ?? null,
      }
      if (reverifyA?.isError !== false || reverifyA?.value?.exitCode !== 0) report.errors.push('A re-verification failed: ' + textOf(reverifyA).slice(0, 1200))
      if (releaseA?.isError !== false || releasedView?.status !== 'pending') report.errors.push('A official release failed: ' + textOf(releaseA).slice(0, 1000))
      if (deniedAfterReleaseCode !== 'ORCH_TASK_REQUIRED' || revokedFileAfterReleaseExists) report.errors.push('A write remained authorized after official release: ' + textOf(deniedAfterRelease).slice(0, 1000))
      if (stateAfterRelease.violations.length !== 0) report.errors.push('A release revocation unexpectedly recorded a write-domain violation: ' + JSON.stringify(releaseViolation ?? null))
      if (!statusAfterReleaseOk) report.errors.push('A orch_mode status after official release has wrong advisory contract: ' + JSON.stringify(statusAfterRelease ?? null))
      if (claimA?.isError !== false || claimedView?.status !== 'in_progress' || claimedView?.owner !== 'lead') report.errors.push('A self-claim after release failed: ' + textOf(claimA).slice(0, 1000))
      if (!restoredOk) report.errors.push('A write was not restored after self-claim: ' + textOf(restoredWrite).slice(0, 1000))
      if (reverifyA2?.isError !== false || reverifyA2?.value?.exitCode !== 0) report.errors.push('A re-verification after self-claim failed: ' + textOf(reverifyA2).slice(0, 1000))
      if (completedTaskA?.isError !== false || completedTaskAView?.status !== 'completed') report.errors.push('A official task complete failed: ' + textOf(completedTaskA).slice(0, 1000))
      if (deniedAfterCompleteCode !== 'ORCH_TASK_REQUIRED' || revokeFileAfterCompleteContent !== 'restored') report.errors.push('A write remained authorized after official task complete: ' + textOf(deniedAfterComplete).slice(0, 1000))
      if (stateAfterTaskComplete.violations.length !== 0) report.errors.push('A task-complete revocation unexpectedly recorded a write-domain violation: ' + JSON.stringify(completeTaskViolation ?? null))
      if (!statusAfterTaskCompleteOk) report.errors.push('A orch_mode status after official task complete has wrong advisory contract: ' + JSON.stringify(statusAfterTaskComplete ?? null))
      if (finalReverifyA?.isError !== false || finalReverifyA?.value?.exitCode !== 0) report.errors.push('A final re-verification failed: ' + textOf(finalReverifyA).slice(0, 1000))
      report.checks.aLifecycle = {
        reverifyExit: finalReverifyA?.value?.exitCode ?? null,
        reverifiedEvidence: deliveredA.evidence[deliveredA.evidence.length - 1] ?? null,
        completeOk: completeAText.includes('结单通过'),
        completeText: completeAText.slice(0, 500),
        activeAfterComplete: deliveredA.active,
        phaseAfterComplete: deliveredA.phase,
        violationsRetained: deliveredA.violations.length,
        exitOk: exitARes?.isError === false && afterExitADir === targetRepo,
        exitIsError: exitARes?.isError ?? null,
        dirAfterExit: afterExitADir ?? null,
        stateBUnchangedThroughA,
      }
      if (!report.checks.aLifecycle.reverifiedEvidence || report.checks.aLifecycle.reverifiedEvidence.stale !== false) report.errors.push('A final re-verification did not publish fresh evidence')
      if (!report.checks.aLifecycle.completeOk) report.errors.push('A complete blocked after fresh evidence: ' + completeAText.slice(0, 800))
      if (deliveredA.active !== false || deliveredA.phase !== 'deliver') report.errors.push('A complete did not close orchestration: ' + JSON.stringify({ active: deliveredA.active, phase: deliveredA.phase }))
      if (deliveredA.violations.length !== 0) report.errors.push('A advisory-only lifecycle unexpectedly recorded write-domain violations: ' + JSON.stringify(deliveredA.violations))
      if (!report.checks.aLifecycle.exitOk) report.errors.push('coordinator A exit after complete failed: ' + textOf(exitARes).slice(0, 800))
      if (!stateBUnchangedThroughA) report.errors.push('A lifecycle changed W B state/evidence/violations')
      const bTaskAfterA = taskView(execB, taskB.taskId)
      report.checks.teamTasks.bAfterA = { status: bTaskAfterA?.status ?? null, ownerIdMatches: bTaskAfterA?.ownerId === execB.agent.id, writeScopes: bTaskAfterA?.writeScopes ?? null }
      if (bTaskAfterA?.status !== 'in_progress' || bTaskAfterA?.ownerId !== execB.agent.id || JSON.stringify(bTaskAfterA?.writeScopes) !== JSON.stringify(scopesB)) report.errors.push('W B official task ownership/scopes changed by A lifecycle: ' + JSON.stringify(report.checks.teamTasks.bAfterA))
      if (Object.hasOwn(stateBParsedAfterA, 'writeScopes')) report.errors.push('W B plugin state unexpectedly contains writeScopes')
      if (stateBParsedAfterA.violations.length !== 0) report.errors.push('W B violations changed by A lifecycle: ' + JSON.stringify(stateBParsedAfterA.violations))
      if (stateBParsedAfterA.active !== true || stateBParsedAfterA.phase !== 'plan') report.errors.push('W B active/phase changed by A lifecycle: ' + JSON.stringify({ active: stateBParsedAfterA.active, phase: stateBParsedAfterA.phase }))
      const evidenceBAfterA = stateBParsedAfterA.evidence[stateBParsedAfterA.evidence.length - 1]
      if (!evidenceBAfterA || evidenceBAfterA.stale !== false || evidenceBAfterA.exitCode !== 0) report.errors.push('W B evidence no longer fresh after A lifecycle: ' + JSON.stringify(evidenceBAfterA ?? null))

      step('G11: B completes with its own fresh evidence in W B')
      if (coordBoundaryOk) writeBoundary(stateFileB, coordBoundaryB)
      const completeB = await execOne(coordB.agent, 'orch_mode', 'probe-complete-b', { action: 'complete' })
      const completeBText = outputOf(completeB)
      const deliveredB = readJson(stateFileB)
      let statusBAfterComplete
      try { statusBAfterComplete = parseOrchStatus(await execOne(execB.agent, 'orch_mode', 'probe-status-b-after-complete', { action: 'status' })) } catch { statusBAfterComplete = undefined }
      const statusBAfterCompleteOk = statusBAfterComplete?.active === false && statusBAfterComplete?.preset === 'orch-executor'
        && !['writeScopes', 'writablePaths', 'readOnly', 'teamAvailable'].some(key => Object.hasOwn(statusBAfterComplete ?? {}, key))
      report.checks.bLifecycle = {
        completeOk: completeBText.includes('结单通过'),
        completeText: completeBText.slice(0, 500),
        activeAfterComplete: deliveredB.active,
        phaseAfterComplete: deliveredB.phase,
        violations: deliveredB.violations.length,
        evidenceCount: deliveredB.evidence.length,
        statusContractOk: statusBAfterCompleteOk,
        statusAfterComplete: statusBAfterComplete,
      }
      if (!report.checks.bLifecycle.completeOk) report.errors.push('B complete blocked despite own fresh evidence: ' + completeBText.slice(0, 800))
      if (deliveredB.active !== false || deliveredB.phase !== 'deliver') report.errors.push('B complete did not close its own orchestration: ' + JSON.stringify({ active: deliveredB.active, phase: deliveredB.phase }))
      if (deliveredB.violations.length !== 0) report.errors.push('B inherited violations unexpectedly: ' + JSON.stringify(deliveredB.violations))
      if (!statusBAfterCompleteOk) report.errors.push('B status after orchestration complete does not follow the advisory status contract: ' + JSON.stringify(statusBAfterComplete ?? null))

      step('G12: directly dispatched executor still has and can use worktree tools')
      const execDirect = await inspectPreset('orch-executor')
      const directEnter = worktreeTool === undefined ? undefined : await execOne(execDirect.agent, worktreeTool, 'probe-direct-exec-enter', { name: 'probe-direct-exec', from: 'main' })
      const directDir = ctx.workingDirectory.get(execDirect.agent.session)
      const directEnterOk = directEnter?.isError === false && typeof directDir === 'string' && directDir !== targetRepo && directDir.includes('worktrees')
      const exitTool = coord.toolNames.includes('exit_worktree') ? 'exit_worktree' : undefined
      let directExitOk = true
      let directExitRes
      if (directEnterOk && exitTool !== undefined) {
        directExitRes = await execOne(execDirect.agent, exitTool, 'probe-direct-exec-exit', {})
        directExitOk = directExitRes?.isError === false && ctx.workingDirectory.get(execDirect.agent.session) === targetRepo
      }
      report.checks.directExecutorWorktree = {
        tool: worktreeTool,
        exitTool: exitTool ?? null,
        dir: directDir ?? null,
        enterOk: directEnterOk,
        exitOk: directExitOk,
        enterText: outputOf(directEnter).slice(0, 300),
        exitText: outputOf(directExitRes).slice(0, 300),
      }
      if (!directEnterOk) report.errors.push('directly dispatched executor could not use ' + String(worktreeTool) + ': ' + textOf(directEnter).slice(0, 1200))
      if (!directExitOk) report.errors.push('directly dispatched executor could not exit its worktree: ' + textOf(directExitRes).slice(0, 800))

      step('G13: final isolation checks')
      report.checks.isolation = {
        mainStateAbsent: !existsSync(mainStateFile),
        mainOrchDirAbsent: !existsSync(join(targetRepo, '.dsh-orch')),
        globalIgnoreFile,
        globalIgnoreHasWorktreePool: ignoreText.includes('.agents/worktrees/') || ignoreText.includes('.agents/'),
        stateFiles: [stateFileA, stateFileB],
      }
      if (!report.checks.isolation.mainStateAbsent || !report.checks.isolation.mainOrchDirAbsent) report.errors.push('main checkout was polluted with orchestration state: ' + JSON.stringify(report.checks.isolation))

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
  const probeSyntax = spawnSync(process.execPath, ['--check', probeJsPath], { encoding: 'utf8' })
  if (probeSyntax.status !== 0) {
    fail('[probe-dsh-bundle] 生成的探针插件语法检查失败：' + String(probeSyntax.stderr || probeSyntax.stdout || 'unknown error').slice(0, 2000))
  }

  const ptcRootOverlay = PTC_ROOT
    ? '- id: tool-registry-native\n  disabled: true\n- id: tool-registry-ptc\n  disabled: false\n'
    : ''
  const workspaceOverlay = `- id: workspace-controller\n  config:\n    documentsDirectory: ${JSON.stringify(join(runtimeHome, 'Documents'))}\n`
  writeFileSync(probePatchPath, `- insert:\n    - id: dsh-bundle-probe-runner\n      name: ${JSON.stringify(pathToFileURL(probeJsPath).href)}\n${workspaceOverlay}${ptcRootOverlay}`, 'utf8')

  log(PTC_ROOT
    ? '[probe-dsh-bundle] 3/5 启动真实 dsh web（PTC overlay：unscoped native disabled / unscoped PTC enabled）运行轻量断言...'
    : '[probe-dsh-bundle] 3/5 启动真实 dsh web 运行探针断言...')
  const webEnv = {
    ...env,
    HOME: runtimeHome,
    USERPROFILE: runtimeHome,
    XDG_CONFIG_HOME: runtimeXdg,
    GIT_CONFIG_GLOBAL: runtimeGitConfig,
  }
  const webLaunch = resolveDshLaunch(['web', '--patch', probePatchPath, '--port', '0', '--no-open'], webEnv)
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

  if (!PTC_ROOT) {
    const runtimeIgnoreText = existsSync(runtimeIgnoreFile) ? readFileSync(runtimeIgnoreFile, 'utf8') : ''
    assert(runtimeIgnoreText.includes('.agents/') && runtimeIgnoreText.includes('.dsh-orch/'), `临时全局 ignore 未写入预期规则：${runtimeIgnoreFile}`)
    console.log('[probe-dsh-bundle] PASS: 单次装卸、无自动记忆挂载、cordis:group、7 个 Preset（含零工具哨兵）、公开 agentTeam 投影与 advisory 写任务门禁、customSkillDirs、助理按工作区 ID 派发与分支查询、只读角色静态工具面、PTC 边界与正控制、协调者先行 worktree/全局 ignore、两协调者状态隔离与写后证据守卫全部真机通过。')
  } else {
    console.log('[probe-dsh-bundle] PASS (ptc-root overlay): 单次装卸、六受限预设（含零工具哨兵）靠本地 native 根屏蔽 PTC run_code 且保留预期工具面、executor 继承 unscoped PTC 的 run_code 并实际调用只读/写绑定、内置 ptc 正控制全部真机通过。')
  }
} finally {
  cleanup()
}
