import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { WRITABLE_PRESETS } from '../../src/guards.ts'

const patch = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')
const PRESETS = ['orch-assistant', 'orch-coordinator', 'orch-explorer', 'orch-planner', 'orch-executor', 'orch-verifier', 'orch-sentinel']

const presetBlock = (preset: string): string => {
  const start = patch.indexOf(`id: ${preset}-preset`)
  assert.notEqual(start, -1, `cordis.patch.yml 缺少 ${preset}`)
  const next = patch.indexOf('\n        - id: ', start + 1)
  return patch.slice(start, next === -1 ? undefined : next)
}

test('有写能力预设集合与 cordis.patch.yml 的挂载面一致：只有挂起 tool-fs write/edit/applyPatch 的预设进入 WRITABLE_PRESETS', () => {
  const writableFromPatch = PRESETS.filter(preset => {
    const block = presetBlock(preset)
    return /name: '@deepseek-ai\/dsh-tool-fs'/.test(block) && /write:\s*true/.test(block)
  })
  assert.deepEqual([...WRITABLE_PRESETS].sort(), writableFromPatch.sort())
  assert.deepEqual([...WRITABLE_PRESETS], ['orch-executor'], '当前仅执行者挂全套文件写工具；只读三角色只保留 Shell 验证命令')
  for (const readonly of ['orch-explorer', 'orch-planner', 'orch-verifier']) {
    assert.match(presetBlock(readonly), /read: true[\s\S]*?write: false[\s\S]*?edit: false[\s\S]*?applyPatch: false/, `${readonly} 应在挂载层关闭写文件工具`)
  }
})

test('随包 persona 与新写任务门禁一致：不再指示已删除的 orch_mode scope/自授权拒绝，写域只是 advisory，保留只读报告通道', () => {
  for (const stale of ['orch_mode start/scope', '实际授权仍靠 orch_mode scope', 'orch_mode scope', 'start/scope']) {
    assert.equal(patch.includes(stale), false, `cordis.patch.yml 不应残留现行旧契约：${stale}`)
  }
  assert.match(patch, /确认官方 Agent Teams 可用且本 Team 无遗留 in_progress 任务后 orch_mode start/)
  assert.match(patch, /team_task_create\/edit 的 write_scopes/)
  assert.match(patch, /再由 Lead reassign 给具名执行者/)
  assert.match(patch, /执行者自行创建\/claim/)
  assert.match(patch, /有写能力的执行者写前须持有本人 in_progress 且 write_scopes 非空的任务/)
  assert.match(patch, /write_scopes 仅是官方任务上的 advisory 声明/)
  assert.match(patch, /受保护分支改动与证据失效仍由执行后 Git 后检发现且不回滚/)
  for (const stale of ['受管非 Lead 不可 claim', 'ORCH_TEAM_WRITE_SCOPE_DENIED', '写域后检', '默认只读，不主动改文件、不写盘，越界失败不回滚']) {
    assert.equal(patch.includes(stale), false, `cordis.patch.yml 不应残留旧写域契约：${stale}`)
  }
  assert.match(patch, /orch_write_report/)
  assert.match(patch, /executor-protocol/)
})
