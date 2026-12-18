// 左栏「主会话」入口的 React 外壳；恢复与创建逻辑在 launcher-model.ts。
import { useCallback, useEffect, useRef, useState } from 'react'
import type { LauncherIconProps, LauncherPanelProps } from './types.ts'

export const MAIN_PANEL_ID = 'orch-assistant-main'
export { ASSISTANT_PRESET, CABIN_TITLE, MAIN_SESSION_KEY, openMain } from './launcher-model.ts'

export function LauncherPanel({ openMain: open, clearPanel }: LauncherPanelProps) {
  const [error, setError] = useState<string | null>(null)
  const started = useRef(false)
  const run = useCallback(async () => {
    setError(null)
    const result = await open()
    if (result.ok) clearPanel()
    else setError(result.reason ?? '打开主会话失败')
  }, [open, clearPanel])
  useEffect(() => {
    if (started.current) return
    started.current = true
    void run()
  }, [run])
  return (
    <div style={{ padding: '64px 24px', textAlign: 'center' }}>
      <div style={{ fontSize: 14, color: 'var(--text-secondary, #888)' }}>
        {error === null ? '正在打开主会话…' : error}
      </div>
      {error === null ? null : (
        <button type="button" style={{ marginTop: 12 }} onClick={() => void run()}>重试</button>
      )}
    </div>
  )
}

// 与官方侧栏项同规格：盒子是 size × size 的正方形，墨迹在 viewBox 居中。
export function LauncherIcon({ size = 16 }: LauncherIconProps) {
  return (
    <svg
      viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
    >
      <path d="M12 3l9 9-9 9-9-9z" />
      <path d="M12 8.4l3.6 3.6-3.6 3.6-3.6-3.6z" />
    </svg>
  )
}
