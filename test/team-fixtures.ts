// 官方 Team 只读视图的测试替身：返回与官方相同的分离任务视图，不模拟写盘。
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

export const fakeTeam = (options: { enabled?: boolean; tasks?: FakeTeamTask[] } = {}) => {
  const control = {
    enabled: options.enabled ?? true,
    tasks: [...(options.tasks ?? [])],
    throwEnabled: false,
    throwList: false,
    calls: { enabled: 0, list: 0 },
  }
  const agentTeams = {
    isEnabled(_caller: unknown): boolean {
      control.calls.enabled++
      if (control.throwEnabled) throw new Error('team mode unavailable')
      return control.enabled
    },
    listTasks(_caller: unknown): FakeTeamTask[] {
      control.calls.list++
      if (control.throwList) throw new Error('task board unavailable')
      return control.tasks.map(task => ({ ...task, writeScopes: Array.isArray(task.writeScopes) ? [...task.writeScopes] : task.writeScopes, writeScopeWarnings: [...task.writeScopeWarnings] }))
    },
  }
  const roots = new WeakMap<object, object>()
  const subagents = {
    rootOf(caller: object): object {
      const root = roots.get(caller)
      if (root === undefined) throw new Error('agent has no live root')
      return root
    },
  }
  return {
    control,
    agentTeams,
    subagents,
    services: {
      get: (name: string): unknown => name === 'agentTeams' ? agentTeams : name === 'subagents' ? subagents : undefined,
    },
    setRoot(caller: object, root: object = caller): void { roots.set(caller, root) },
  }
}
