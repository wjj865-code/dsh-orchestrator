// 官方 Agent Teams agentTeam 投影与宿主服务的测试替身：视图形状与官方 TeamTaskView 一致，只读、不写盘。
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
    failure: undefined as string | undefined,
    snapshotError: undefined as unknown,
    missingKey: false,
    throwProjection: false,
    throwRoot: false,
    throwPreset: false,
    calls: { projections: 0, root: 0, presets: 0 },
  }
  const roots = new WeakMap<object, object>(), presets = new WeakMap<object, string | null>()
  const clone = (): FakeTeamTask[] => control.tasks.map(task => ({
    ...task, writeScopes: Array.isArray(task.writeScopes) ? [...task.writeScopes] : task.writeScopes,
    writeScopeWarnings: [...task.writeScopeWarnings],
  }))
  const subagents = {
    rootOf(caller: object): object {
      control.calls.root++
      if (control.throwRoot) throw new Error('agent has no live root')
      return roots.get(caller) ?? caller
    },
  }
  const sessionProjections = {
    getProjections(_session: object, keys: readonly string[]) {
      control.calls.projections++
      if (control.throwProjection) throw new Error('projection unavailable')
      if (control.snapshotError !== undefined) return { asOfSeq: 0, values: {}, meta: {}, error: control.snapshotError }
      if (control.missingKey || !keys.includes('agentTeam')) return { asOfSeq: 0, values: {}, meta: {} }
      return {
        asOfSeq: 0,
        values: { agentTeam: { enabled: control.enabled, tasks: clone(), ...control.failure === undefined ? {} : { failure: control.failure } } },
        meta: {},
      }
    },
  }
  const agentPresets = {
    presetForSession(session: object): string | null {
      control.calls.presets++
      if (control.throwPreset) throw new Error('preset unavailable')
      if (presets.has(session)) return presets.get(session) ?? null
      const header = Reflect.get(session, 'header') as { agentPreset?: unknown } | undefined
      return typeof header?.agentPreset === 'string' ? header.agentPreset : null
    },
  }
  return {
    control, subagents, sessionProjections, agentPresets,
    services: {
      get: (name: string): unknown => name === 'subagents' ? subagents
        : name === 'sessionProjections' ? sessionProjections
          : name === 'agentPresets' ? agentPresets : undefined,
    },
    setRoot(caller: object, root: object = caller): void { roots.set(caller, root) },
    setPreset(session: object, preset: string | null): void { presets.set(session, preset) },
  }
}
