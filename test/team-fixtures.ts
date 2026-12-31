// 官方 Team 公开投影测试替身：只实现生产读取链使用的 subagents.rootOf 与 sessionProjections.getProjections，不模拟写盘。
export interface FakeTeamTask {
  readonly id: string
  readonly status: string
  readonly ownerId?: string
  readonly writeScopes: unknown
  readonly writeScopeWarnings: readonly string[]
}

export const teamTask = (ownerId: string, paths: readonly string[], status = 'in_progress', id = `task-${ownerId}-${paths.join('-') || 'empty'}`): FakeTeamTask => ({
  id, status, ownerId, writeScopes: [...paths], writeScopeWarnings: [],
})

export const fakeTeam = (options: { enabled?: boolean; tasks?: FakeTeamTask[]; failure?: unknown } = {}) => {
  const control = {
    enabled: options.enabled ?? true,
    tasks: [...(options.tasks ?? [])],
    failure: options.failure,
    throwRootOf: false,
    throwGetProjections: false,
    missingSubagents: false,
    missingProjections: false,
    missingView: false,
    tasksNotArray: false,
    snapshotError: undefined as unknown,
    calls: { rootOf: 0, projections: 0 },
    lastSubject: undefined as unknown,
  }
  const roots = new WeakMap<object, object>()
  const subagents = {
    rootOf(caller: object): object {
      control.calls.rootOf++
      if (control.throwRootOf) throw new Error('agent has no live root')
      return roots.get(caller) ?? caller
    },
  }
  const sessionProjections = {
    getProjections(subject: unknown, keys?: unknown): unknown {
      control.calls.projections++
      control.lastSubject = subject
      if (control.throwGetProjections) throw new Error('projection registry offline')
      if (Array.isArray(keys) && !keys.includes('agentTeam')) return { values: {}, meta: {} }
      if (control.missingView) return { values: {}, meta: {} }
      const tasks = control.tasksNotArray
        ? { not: 'an array' }
        : control.tasks.map(task => ({
          ...task, writeScopes: Array.isArray(task.writeScopes) ? [...task.writeScopes] : task.writeScopes, writeScopeWarnings: [...task.writeScopeWarnings],
        }))
      const view = { enabled: control.enabled, tasks, ...control.failure === undefined ? {} : { failure: control.failure } }
      const snapshot: Record<string, unknown> = { values: { agentTeam: view }, meta: { agentTeam: { stateVersion: 7 } } }
      if (control.snapshotError !== undefined) snapshot.error = control.snapshotError
      return snapshot
    },
  }
  return {
    control,
    subagents,
    sessionProjections,
    services: {
      get: (name: string): unknown => name === 'subagents' && !control.missingSubagents ? subagents
        : name === 'sessionProjections' && !control.missingProjections ? sessionProjections : undefined,
    },
    setRoot(caller: object, root: object = caller): void { roots.set(caller, root) },
  }
}
