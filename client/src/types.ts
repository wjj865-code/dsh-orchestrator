// 只声明客户端实际用到的宿主最小接口；宿主服务形状变化时按可选能力降级。
export interface SessionsService {
  create?: (options: { workspaceId?: string; cwd?: string; agentPreset?: string }) => Promise<string>
}

export interface WorkspaceView {
  workspaceId?: string
  title?: string
  path?: string
}

export interface WorkspaceListSnapshot {
  items?: WorkspaceView[]
}

export interface WorkspacesService {
  list?: {
    getSnapshot?: () => WorkspaceListSnapshot | null | undefined
  }
}

export interface SlotService {
  inject(slot: string, run: () => unknown): unknown
  register(spec: Record<string, unknown>, component: unknown): unknown
}

/** 宿主 configForms 快照（0.3.0-rc.2 子集）：value 是 schema 解析后的节。 */
export interface ConfigFormSnapshot<T> {
  readonly status: 'loading' | 'ready' | 'unavailable'
  readonly value: T | undefined
  readonly base: unknown
  readonly user: unknown
  readonly revision: number | undefined
  readonly writable: boolean
}

/** 一次原子写入中的单个 path 操作。 */
export type SettingsPathOp =
  | { readonly op: 'set'; readonly path: readonly string[]; readonly value: unknown }
  | { readonly op: 'unset'; readonly path: readonly string[] }

/** 宿主配置表单句柄：快照、订阅与单次 mutate。 */
export interface ConfigForm<T> {
  getSnapshot(): ConfigFormSnapshot<T>
  subscribe(listener: () => void): () => void
  mutate(ops: readonly SettingsPathOp[], expectedRevision?: number): Promise<boolean>
}

export interface ConfigFormsService {
  get<T>(entryId: string): ConfigForm<T>
}

export interface HostCtx {
  get?: (name: string) => unknown
  layout: { selectPanel: (key: string | null) => unknown }
  slots: SlotService
  configForms: ConfigFormsService
  uiWorkspace: { openSession: (target: string) => unknown }
}

export interface OpenMainResult {
  ok: boolean
  reason?: string
}

export interface LauncherPanelProps {
  openMain: () => Promise<OpenMainResult>
  clearPanel: () => unknown
}

export interface LauncherIconProps {
  size?: number
}
