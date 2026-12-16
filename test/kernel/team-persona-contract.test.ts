import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const patch = readFileSync(new URL('../../cordis.patch.yml', import.meta.url), 'utf8')

test('随包 persona 与写域 SSOT 一致：不再指示已删除的 orch_mode scope，并保留只读报告通道', () => {
  for (const stale of ['orch_mode start/scope', '实际授权仍靠 orch_mode scope', 'orch_mode scope', 'start/scope']) {
    assert.equal(patch.includes(stale), false, `cordis.patch.yml 不应残留现行旧契约：${stale}`)
  }
  assert.match(patch, /确认官方 Agent Teams 可用且本 Team 无遗留 in_progress 任务后 orch_mode start/)
  assert.match(patch, /team_task_create\/edit 的 write_scopes/)
  assert.match(patch, /通过 reassign 分配给具名子代理/)
  assert.match(patch, /受管非 Lead 不可 claim 或编辑 write_scopes/)
  assert.match(patch, /子代理只写自己名下 in_progress 任务的范围/)
  assert.match(patch, /运行时越界\/只读\/受保护分支仍由执行后 Git 后检强制且不回滚/)
  assert.match(patch, /orch_write_report/)
})
