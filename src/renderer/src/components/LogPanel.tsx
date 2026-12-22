/**
 * 运行日志面板
 *
 * 纯展示组件，数据由 App 通过 window.api.onTaskEvent 收集后传进来。
 * 唯一的行为是「自动滚到底」：只有用户本来就停在底部时才跟随新日志，
 * 否则会打断正在往上翻看历史的用户。
 */
import { useEffect, useRef } from 'react'
import type { LogEntry } from '../../../shared/types'

/** 时间戳 → 24 小时制 HH:MM:SS */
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

  // 日志变化后判断是否接近底部（120px 容差），接近才自动滚动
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
          // 同一毫秒可能有多条日志，key 用时间戳+下标保证唯一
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
