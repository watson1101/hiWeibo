import { useEffect, useRef } from 'react'
import type { LogEntry } from '../../../shared/types'

function time(at: number): string {
  return new Date(at).toLocaleTimeString('zh-CN', { hour12: false })
}

export function LogPanel({
  logs,
  onClear
}: {
  logs: LogEntry[]
  onClear: () => void
}) {
  const bodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const el = bodyRef.current
    if (!el) return
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120
    if (nearBottom) el.scrollTop = el.scrollHeight
  }, [logs])

  return (
    <div className="logs">
      <div className="logs-head">
        <span>运行日志</span>
        <span style={{ color: '#4d5566' }}>{logs.length} 条</span>
        <div className="spacer" />
        <button className="btn btn-sm btn-ghost" onClick={onClear}>
          清空
        </button>
      </div>
      <div className="logs-body" ref={bodyRef}>
        {logs.length === 0 ? (
          <div style={{ color: '#4d5566' }}>暂无日志</div>
        ) : (
          logs.map((log, index) => (
            <div key={`${log.at}-${index}`} className={`log-line ${log.level}`}>
              <span className="log-time">{time(log.at)}</span>
              <span className="log-msg">{log.message}</span>
            </div>
          ))
        )}
      </div>
    </div>
  )
}