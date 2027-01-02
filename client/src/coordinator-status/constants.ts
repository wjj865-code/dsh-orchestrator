// 会话状态 chip 的常量化契约：preset id 以 cordis.patch.yml 的静态 Preset 为准。
// 协调者: id: orch-coordinator-preset / id: orch-coordinator。
// 探索者: id: orch-explorer-preset / id: orch-explorer。
// 执行者: id: orch-executor-preset / id: orch-executor。
// 助理:   id: orch-assistant-preset / id: orch-assistant。
export const COORDINATOR_AGENT_PRESET = 'orch-coordinator'
export const EXPLORER_AGENT_PRESET = 'orch-explorer'
export const EXECUTOR_AGENT_PRESET = 'orch-executor'
export const ASSISTANT_AGENT_PRESET = 'orch-assistant'

// 助理会直接创建会话的 preset（同源 src/roles/assistant.ts 的 ASSISTANT_AGENT_PRESETS）：
// chip 只列这些；planner / verifier 是协调者通过 subagent 派出的子会话，按子会话规则排除。
export const ASSISTANT_SESSION_PRESETS: readonly string[] = [
  COORDINATOR_AGENT_PRESET,
  EXPLORER_AGENT_PRESET,
  EXECUTOR_AGENT_PRESET,
]

export const MAX_VISIBLE_COORDINATORS = 2
export const RELATIVE_TIME_REFRESH_MS = 30_000

export const MINUTE_MS = 60_000
export const HOUR_MS = 3_600_000
export const DAY_MS = 86_400_000

export const UNTITLED_COORDINATOR = '—'
export const UNKNOWN_RELATIVE_TIME = '—'

export type StatusTone = 'running' | 'waiting' | 'failed' | 'unread' | 'idle'

export interface StatusPresentation {
  readonly label: string
  readonly tone: StatusTone
}

export const STATUS_RUNNING: StatusPresentation = { label: '运行中', tone: 'running' }
export const STATUS_WAITING: StatusPresentation = { label: '待你处理', tone: 'waiting' }
export const STATUS_FAILED: StatusPresentation = { label: '失败', tone: 'failed' }
export const STATUS_UNREAD: StatusPresentation = { label: '待查看', tone: 'unread' }
export const STATUS_IDLE: StatusPresentation = { label: '空闲', tone: 'idle' }
