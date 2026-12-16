import type { SentinelFields, WatchdogFields } from './model.ts'

// 浏览端不能加载含 Node 依赖的服务端默认源；test/client 的契约用例逐键绑定两个插件行的 Config 与运行端默认值。
export const DEFAULT_WATCHDOG_FIELDS: WatchdogFields = {
  idleWatchdog: true,
  idleWatchdogMinutes: 15,
  idleWatchdogIntervalMinutes: 5,
  maxActiveTaskSessions: 4,
}

export const DEFAULT_SENTINEL_FIELDS: SentinelFields = {
  sentinel: false,
  sentinelIntervalMinutes: 5,
  sentinelMinAgeMinutes: 10,
  sentinelRecheckMinutes: 15,
  sentinelStallMinutes: 20,
  sentinelDuplicateMinutes: 60,
  sentinelMaxAuditsPerHour: 6,
  sentinelMaxNoticesPerHour: 3,
  sentinelContextChars: 16000,
  progressHeartbeat: true,
  progressHeartbeatMinutes: 10,
  progressStallMinutes: 20,
  progressCooldownMinutes: 15,
  progressSourceNotice: false,
}
