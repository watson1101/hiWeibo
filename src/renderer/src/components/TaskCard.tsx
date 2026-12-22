/**
 * 任务卡片：一张卡对应一个抓取任务
 *
 * 纯展示组件，所有状态都来自 App，交互通过回调回传。
 * 交互约定：单击复选框或双击卡片切换选中，右键出菜单，运行中显示「停止」否则显示「打开目录」。
 */
import type { TaskPhase } from '../../../shared/types'
import type { TaskState } from '../App'

/** 任务阶段的中文文案 */
const PHASE_LABEL: Record<TaskPhase, string> = {
  resolving: '解析博主信息',
  scanning: '扫描微博列表',
  downloading: '下载媒体文件',
  saving: '写入数据库',
  done: '已完成',
  stopped: '已停止',
  error: '出错'
}

/** 字节数转可读单位，小于 1KB 不显示小数 */
function formatBytes(n: number): string {
  if (!n) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB']
  let value = n
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index++
  }
  return `${value.toFixed(index === 0 || value >= 100 ? 0 : 1)} ${units[index]}`
}

export function TaskCard({
  task,
  selected,
  onToggleSelect,
  onStop,
  onOpen,
  onContextMenu
}: {
  task: TaskState
  selected: boolean
  onToggleSelect: () => void
  onStop: () => void
  onOpen: () => void
  onContextMenu: (event: React.MouseEvent) => void
}) {
  const p = task.progress
  const total = p.imagesTotal + p.videosTotal
  const done = p.imagesDone + p.videosDone
  // 还没有总数时给一个象征性进度（扫描阶段 8%、更早 3%），让用户知道任务没卡死
  const percent =
    total > 0
      ? Math.min(100, Math.round((done / total) * 100))
      : task.status === 'done'
        ? 100
        : p.phase === 'scanning'
          ? 8
          : 3

  // 昵称解析出来后就显示 @昵称，否则退回显示用户填的原始输入
  const title = task.screenName ? `@${task.screenName}` : task.input
  const badgeClass =
    task.status === 'running' ? 'running' : task.status === 'done' ? 'done' : task.status

  return (
    <div
      className={`task ${selected ? 'selected' : ''}`}
      onContextMenu={onContextMenu}
      onDoubleClick={onToggleSelect}
    >
      <div className="task-head">
        <label className={`task-check ${selected ? 'on' : ''}`} title="勾选后可批量删除">
          <input type="checkbox" checked={selected} onChange={onToggleSelect} />
        </label>
        <span className="task-title">{title}</span>
        <span className={`badge ${badgeClass}`}>
          {task.status === 'running' ? '进行中' : task.status === 'done' ? '完成' : task.status === 'error' ? '失败' : '已停止'}
        </span>
        <span className="spacer" />
        <span className="task-sub">
          {PHASE_LABEL[p.phase]}
          {p.phase === 'scanning' ? ` · 第 ${p.page} 页` : ''}
        </span>
        {task.status === 'running' ? (
          <button className="btn btn-sm btn-ghost" onClick={onStop}>
            停止
          </button>
        ) : (
          <button className="btn btn-sm btn-ghost" onClick={onOpen}>
            打开目录
          </button>
        )}
      </div>

      <div className={`bar ${task.status === 'done' ? 'done' : ''}`}>
        <i style={{ width: `${percent}%` }} />
      </div>

      {p.message && task.status === 'running' ? <div className="phase-line">{p.message}</div> : null}

      <div className="stats">
        <span>
          已扫描 <b>{p.scanned}</b> 条
        </span>
        <span>
          区间命中 <b>{p.matched}</b> 条
        </span>
        <span>
          图片 <b>{p.imagesDone}</b>
          {p.imagesTotal ? ` / ${p.imagesTotal}` : ''}
        </span>
        <span>
          视频 <b>{p.videosDone}</b>
          {p.videosTotal ? ` / ${p.videosTotal}` : ''}
        </span>
        <span>
          已下载 <b>{formatBytes(p.bytes)}</b>
        </span>
      </div>

      {task.error ? <div className="error-text">{task.error}</div> : null}
    </div>
  )
}