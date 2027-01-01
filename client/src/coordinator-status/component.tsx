// 助理会话每轮回复底部的会话状态条：只读 useSessions/useSessionStatus，不接网络。
import { useEffect, useMemo, useRef, useState } from 'react'
import type { FocusEvent, KeyboardEvent } from 'react'
import { RELATIVE_TIME_REFRESH_MS } from './constants.ts'
import type { StatusTone } from './constants.ts'
import { isLatestTurn, selectCoordinatorChips } from './selector.ts'
import type {
  ChatSnapshotLike, CoordinatorChip, CoordinatorSources, SessionStatusLike, TurnLocationLike,
} from './selector.ts'

// 状态色：沿用旧 v1 的 TONE_COLOR 语义 token（旧 styles.css:306-310 的注释口径）。
const TONE_DOT: Record<StatusTone, string> = {
  running: 'var(--dsw-alias-state-business-primary, #4d6bfe)',
  waiting: 'var(--dsw-alias-state-warn-primary, #f59f0a)',
  failed: 'var(--dsw-alias-state-error-primary, #ec1313)',
  unread: 'var(--dsw-alias-state-success-primary, #01a241)',
  idle: 'var(--dsw-alias-state-idle-primary, #c4c7cc)',
}

const TONE_LABEL: Record<StatusTone, string> = {
  running: 'var(--dsw-alias-state-business-primary, #4d6bfe)',
  waiting: 'var(--dsw-alias-state-warn-label, #b45309)',
  failed: 'var(--dsw-alias-state-error-primary, #ec1313)',
  unread: 'var(--dsw-alias-state-success-label, #0f7b37)',
  idle: 'var(--dsw-alias-label-tertiary, #8a8f99)',
}

// 旧 v1 的状态图标（ui.js:35-39 的 ring/dashed/check/close/dash）：运行中留缺口的圆环，转起来才看得见。
const TONE_PATHS: Record<StatusTone, readonly string[]> = {
  running: ['M12 3a9 9 0 1 1-6.36 2.64'],
  waiting: ['M12 3a9 9 0 1 1 0 18a9 9 0 1 1 0-18'],
  failed: ['M6 6l12 12', 'M18 6L6 18'],
  unread: ['M20 6L9 17l-5-5'],
  idle: ['M6 12h12'],
}

// 宿主平台只 serve 一个 JS（没有 .css 路由），所以样式跟组件一起内联下发。
const ROW_CSS = `
.orch-coordinator-status{position:relative;display:flex;flex-wrap:wrap;align-items:center;gap:6px;min-width:0}
.orch-coordinator-chip{display:inline-flex;align-items:center;gap:6px;max-width:260px;height:24px;padding:0 9px 0 8px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:999px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#55585f);font:inherit;font-size:12px;line-height:1;white-space:nowrap;cursor:pointer;transition:background-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease),border-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}
.orch-coordinator-chip[data-orch-open='none']{cursor:default}
.orch-coordinator-chip:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));border-color:var(--dsw-alias-border-l3,rgba(0,0,0,.12))}
.orch-coordinator-chip:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:1px}
.orch-coordinator-mark{display:inline-flex;align-items:center;justify-content:center;width:12px;height:12px;flex:0 0 auto}
.orch-coordinator-title{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.orch-coordinator-sep{color:var(--dsw-alias-label-quaternary,#b6bac1)}
.orch-coordinator-meta{color:var(--dsw-alias-label-tertiary,#8a8f99);font-variant-numeric:tabular-nums}
.orch-coordinator-more{display:inline-flex;align-items:center;justify-content:center;height:24px;min-width:28px;padding:0 9px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:999px;background:var(--dsw-alias-bg-layer-1,#fff);color:var(--dsw-alias-label-secondary,#55585f);font:inherit;font-size:12px;line-height:1;font-variant-numeric:tabular-nums;white-space:nowrap;cursor:pointer;transition:background-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease),border-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}
.orch-coordinator-more:hover,.orch-coordinator-more[aria-expanded='true']{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06));border-color:var(--dsw-alias-border-l3,rgba(0,0,0,.12))}
.orch-coordinator-more:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:1px}
.orch-coordinator-popover{position:absolute;right:0;bottom:calc(100% + 8px);z-index:30;box-sizing:border-box;width:min(360px,calc(100vw - 64px));max-height:min(360px,calc(100vh - 96px));overflow-y:auto;padding:6px;border:1px solid var(--dsw-alias-border-l2,rgba(0,0,0,.1));border-radius:12px;background:var(--dsw-alias-bg-layer-1,#fff);box-shadow:var(--dsw-shadow-lv3,0 0 1px 0 rgba(0,0,0,.2),0 0 4px 0 rgba(0,0,0,.02),0 12px 32px 0 rgba(0,0,0,.08));color:var(--dsw-alias-label-primary,#1f1f1f)}
.orch-coordinator-popover-title{padding:4px 8px 6px;font-size:12px;line-height:16px;color:var(--dsw-alias-label-tertiary,#8a8f99)}
.orch-coordinator-popover-list{display:flex;flex-direction:column;gap:2px;margin:0;padding:0;list-style:none}
.orch-coordinator-row{display:flex;align-items:center;gap:6px;box-sizing:border-box;width:100%;min-width:0;min-height:30px;padding:4px 8px;border:0;border-radius:8px;background:transparent;color:var(--dsw-alias-label-secondary,#55585f);font:inherit;font-size:12px;line-height:18px;text-align:left;white-space:nowrap;cursor:pointer;transition:background-color var(--ds-transition-duration-fast,.1s) var(--ds-ease-in-out,ease)}
.orch-coordinator-row:hover,.orch-coordinator-row:focus-visible{background:var(--dsw-alias-interactive-bg-hover,rgba(38,49,72,.06))}
.orch-coordinator-row:focus-visible{outline:2px solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4d6bfe));outline-offset:-2px}
.orch-coordinator-row[data-orch-open='none']{cursor:default}
.orch-coordinator-row-title{min-width:0;flex:1 1 auto;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary,#1f1f1f)}
.orch-coordinator-spin{animation:orch-coordinator-rotate 1s linear infinite;transform-origin:50% 50%}
.orch-coordinator-dashed{stroke-dasharray:3 2.4}
@keyframes orch-coordinator-rotate{to{transform:rotate(360deg)}}
@media (prefers-reduced-motion:reduce){.orch-coordinator-spin{animation:none}.orch-coordinator-chip,.orch-coordinator-more,.orch-coordinator-row{transition:none}}
`

export interface CoordinatorStatusProps {
  readonly turn?: TurnLocationLike | number
  readonly sessionId?: string
  readonly openSession?: (sessionId: string) => void
  readonly useChat?: <T>(selector: (snapshot: ChatSnapshotLike) => T) => T
  readonly useSessions?: <T>(selector: (state: CoordinatorSources) => T) => T
  readonly useSessionStatus?: <T>(selector: (statuses: ReadonlyMap<string, SessionStatusLike>) => T) => T
}

interface LatestTurnGateProps {
  readonly turn?: TurnLocationLike | number
  readonly sessionId: string
  readonly openSession?: (sessionId: string) => void
  readonly useChat: NonNullable<CoordinatorStatusProps['useChat']>
  readonly useSessions: NonNullable<CoordinatorStatusProps['useSessions']>
  readonly useSessionStatus: NonNullable<CoordinatorStatusProps['useSessionStatus']>
}

interface ChipBodyProps {
  readonly sessionId: string
  readonly openSession?: (sessionId: string) => void
  readonly useSessions: NonNullable<CoordinatorStatusProps['useSessions']>
  readonly useSessionStatus: NonNullable<CoordinatorStatusProps['useSessionStatus']>
}

const useNow = (): number => {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), RELATIVE_TIME_REFRESH_MS)
    return () => clearInterval(timer)
  }, [])
  return now
}

function ChipMark({ tone }: { readonly tone: StatusTone }) {
  const className = [
    'orch-coordinator-icon',
    tone === 'running' ? 'orch-coordinator-spin' : '',
    tone === 'waiting' ? 'orch-coordinator-dashed' : '',
  ].filter(Boolean).join(' ')
  return (
    <span className="orch-coordinator-mark" style={{ color: TONE_DOT[tone] }} aria-hidden="true">
      <svg
        viewBox="0 0 24 24" width={12} height={12} fill="none" stroke="currentColor"
        strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round"
        className={className} focusable="false"
      >
        {TONE_PATHS[tone].map((path, index) => <path key={index} d={path} />)}
      </svg>
    </span>
  )
}

function ChipBody({ sessionId, openSession, useSessions, useSessionStatus }: ChipBodyProps) {
  const sessions = useSessions(state => state)
  const statuses = useSessionStatus(map => map)
  const now = useNow()
  const chips = useMemo(() => selectCoordinatorChips({
    ids: sessions?.ids ?? [],
    byId: sessions?.byId ?? {},
    projectionsBySession: sessions?.projectionsBySession ?? {},
    statuses,
  }, sessionId, now), [sessions, statuses, sessionId, now])
  const [moreOpen, setMoreOpen] = useState(false)
  const rootRef = useRef<HTMLDivElement | null>(null)
  const moreRef = useRef<HTMLButtonElement | null>(null)
  const hidden = chips.hidden
  const popoverOpen = moreOpen && hidden.length > 0
  const popoverId = `orch-coordinator-more-${sessionId.replace(/[^A-Za-z0-9_-]/g, '-') || 'session'}`

  useEffect(() => {
    if (hidden.length === 0) setMoreOpen(false)
  }, [hidden.length])

  useEffect(() => {
    if (!popoverOpen) return undefined
    const onPointerDown = (event: PointerEvent) => {
      const root = rootRef.current
      if (root !== null && event.target instanceof Node && !root.contains(event.target)) setMoreOpen(false)
    }
    document.addEventListener('pointerdown', onPointerDown, true)
    return () => document.removeEventListener('pointerdown', onPointerDown, true)
  }, [popoverOpen])

  if (chips.visible.length === 0) return null
  const open = typeof openSession === 'function' ? openSession : undefined
  const tooltipOf = (chip: CoordinatorChip): string => `${chip.title}｜${chip.statusDetail}｜${chip.relative}`
  const tryOpenChip = (id: string): boolean => {
    if (open === undefined) return false
    try {
      open(id)
      return true
    } catch {
      return false
    }
  }
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!popoverOpen || event.key !== 'Escape') return
    event.stopPropagation()
    setMoreOpen(false)
    moreRef.current?.focus()
  }
  const handleBlur = (event: FocusEvent<HTMLDivElement>) => {
    if (!popoverOpen) return
    const next = event.relatedTarget
    if (next instanceof Node && event.currentTarget.contains(next)) return
    setMoreOpen(false)
  }
  return (
    <div
      ref={rootRef}
      className="orch-coordinator-status"
      data-orch-coordinator-status="true"
      role="group"
      aria-label="助理会话状态"
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
    >
      <style>{ROW_CSS}</style>
      {chips.visible.map(chip => {
        const tooltip = tooltipOf(chip)
        return (
          <button
            key={chip.id}
            type="button"
            className="orch-coordinator-chip"
            data-state={chip.tone}
            data-orch-session-id={chip.id}
            data-orch-open={open === undefined ? 'none' : 'session'}
            data-orch-subagent-running={chip.runningSubagentCount}
            data-orch-child-failed={chip.failedSubagentCount}
            title={tooltip}
            aria-label={tooltip}
            onClick={open === undefined ? undefined : () => {
              if (tryOpenChip(chip.id)) setMoreOpen(false)
            }}
          >
            <ChipMark tone={chip.tone} />
            <span className="orch-coordinator-title">{chip.title}</span>
            <span aria-hidden="true" className="orch-coordinator-sep">·</span>
            <span style={{ color: TONE_LABEL[chip.tone] }}>{chip.statusLabel}</span>
            <span aria-hidden="true" className="orch-coordinator-sep">·</span>
            <span className="orch-coordinator-meta">{chip.relative}</span>
          </button>
        )
      })}
      {hidden.length > 0 ? (
        <button
          ref={moreRef}
          type="button"
          className="orch-coordinator-more"
          aria-label={popoverOpen ? `收起其余 ${hidden.length} 个会话` : `查看其余 ${hidden.length} 个会话`}
          aria-expanded={popoverOpen ? 'true' : 'false'}
          aria-controls={popoverId}
          title={popoverOpen ? `收起其余 ${hidden.length} 个会话` : `查看其余 ${hidden.length} 个会话`}
          onClick={() => setMoreOpen(value => !value)}
        >
          +{hidden.length}
        </button>
      ) : null}
      {popoverOpen ? (
        <div
          id={popoverId}
          className="orch-coordinator-popover"
          role="region"
          aria-label="其他会话"
        >
          <div className="orch-coordinator-popover-title">其他会话</div>
          <ul className="orch-coordinator-popover-list">
            {hidden.map(chip => {
              const tooltip = tooltipOf(chip)
              return (
                <li key={chip.id}>
                  <button
                    type="button"
                    className="orch-coordinator-row"
                    data-state={chip.tone}
                    data-orch-session-id={chip.id}
                    data-orch-open={open === undefined ? 'none' : 'session'}
                    data-orch-subagent-running={chip.runningSubagentCount}
                    data-orch-child-failed={chip.failedSubagentCount}
                    title={tooltip}
                    aria-label={tooltip}
                    onClick={open === undefined ? undefined : () => {
                      if (tryOpenChip(chip.id)) setMoreOpen(false)
                    }}
                  >
                    <ChipMark tone={chip.tone} />
                    <span className="orch-coordinator-row-title">{chip.title}</span>
                    <span aria-hidden="true" className="orch-coordinator-sep">·</span>
                    <span style={{ color: TONE_LABEL[chip.tone] }}>{chip.statusLabel}</span>
                    <span aria-hidden="true" className="orch-coordinator-sep">·</span>
                    <span className="orch-coordinator-meta">{chip.relative}</span>
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}
    </div>
  )
}

/** 历史轮只订阅 useChat 判断一次；会话列表/状态订阅与 30s timer 只挂在最新轮。 */
function LatestTurnGate({ turn, sessionId, openSession, useChat, useSessions, useSessionStatus }: LatestTurnGateProps) {
  const timeline = useChat(snapshot => snapshot.timeline)
  if (!isLatestTurn(turn, timeline)) return null
  return (
    <ChipBody
      key={sessionId}
      sessionId={sessionId}
      openSession={openSession}
      useSessions={useSessions}
      useSessionStatus={useSessionStatus}
    />
  )
}

/** 宿主缺少任一标准 hook 时安静退场，不伪造轮询或本地状态推导。 */
export function CoordinatorStatusChip({
  turn, sessionId, openSession, useChat, useSessions, useSessionStatus,
}: CoordinatorStatusProps) {
  if (typeof sessionId !== 'string' || typeof useChat !== 'function'
    || typeof useSessions !== 'function' || typeof useSessionStatus !== 'function') return null
  return (
    <LatestTurnGate
      turn={turn}
      sessionId={sessionId}
      openSession={openSession}
      useChat={useChat}
      useSessions={useSessions}
      useSessionStatus={useSessionStatus}
    />
  )
}
