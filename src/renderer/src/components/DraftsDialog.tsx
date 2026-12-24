/**
 * 草稿箱
 *
 * 草稿就是草稿目录里的一个个 json（见主进程 store/drafts.ts），这里只负责列出来 + 几个动作：
 * 编辑、立即发送、取消定时、删除。
 *
 * 定时到点后主进程会推 composer:event，所以这个弹窗开着时能实时看到状态从
 * 「定时中」变成「已发送」或「失败」，不用手动刷新。
 */
import { useCallback, useEffect, useState } from 'react'
import type { ComposerEvent, Draft, DraftStatus } from '../../../shared/types'

/** 状态徽标：颜色靠 class 后缀区分 */
const STATUS_TEXT: Record<DraftStatus, string> = {
  draft: '草稿',
  scheduled: '定时中',
  sending: '发送中',
  sent: '已发送',
  failed: '失败'
}

/** 去掉 Electron 给 IPC 报错包的一层前缀 */
function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '').trim()
}

/** 时间显示：完整到分钟，草稿箱不需要「今天/昨天」这种相对表达 */
function timeText(ms: number | null): string {
  if (!ms) return ''
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function DraftsDialog({
  onClose,
  onEdit
}: {
  onClose: () => void
  /** 点「编辑」时把草稿交给上层去开发微博弹窗 */
  onEdit: (draft: Draft) => void
}) {
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busyId, setBusyId] = useState('')
  const [toast, setToast] = useState('')

  const refresh = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      setDrafts(await window.api.listDrafts())
    } catch (err) {
      setError(cleanError(err))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  /** 定时任务的结果推送：刷新列表即可，状态都在磁盘上 */
  useEffect(() => {
    const off = window.api.onComposerEvent((event: ComposerEvent) => {
      void refresh()
      setToast(event.type === 'sent' ? '定时微博已发出' : `定时发送失败：${event.draft.error ?? ''}`)
    })
    return off
  }, [refresh])

  /** toast 3.5 秒自动消失 */
  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(''), 3500)
    return () => window.clearTimeout(timer)
  }, [toast])

  const sendNow = async (draft: Draft): Promise<void> => {
    setBusyId(draft.id)
    setError('')
    try {
      const { result } = await window.api.sendDraftNow(draft.id)
      if (result.ok) setToast('已发送')
      else setError(result.error ?? '发送失败')
      await refresh()
    } catch (err) {
      setError(cleanError(err))
    } finally {
      setBusyId('')
    }
  }

  const cancelSchedule = async (draft: Draft): Promise<void> => {
    setBusyId(draft.id)
    try {
      await window.api.cancelDraftSchedule(draft.id)
      setToast('已取消定时')
      await refresh()
    } catch (err) {
      setError(cleanError(err))
    } finally {
      setBusyId('')
    }
  }

  const remove = async (draft: Draft): Promise<void> => {
    const ok = window.confirm('删除这条草稿？删除后无法恢复。')
    if (!ok) return
    setBusyId(draft.id)
    try {
      await window.api.removeDraft(draft.id)
      await refresh()
    } catch (err) {
      setError(cleanError(err))
    } finally {
      setBusyId('')
    }
  }

  return (
    <div className="mask" onClick={onClose}>
      <div className="dialog dialog-wide" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          草稿箱
          <div className="spacer" />
          <button className="btn btn-sm btn-ghost" onClick={() => void window.api.openDraftsDir()}>
            打开目录
          </button>
          <button className="btn btn-sm" disabled={loading} onClick={() => void refresh()}>
            刷新
          </button>
        </div>

        <div className="dialog-body">
          {error ? <div className="status-box bad">{error}</div> : null}

          {loading && drafts.length === 0 ? <div className="hint">读取中…</div> : null}

          {!loading && drafts.length === 0 ? (
            <div className="empty">草稿箱还是空的。写点内容点「存草稿」就会出现在这里。</div>
          ) : null}

          <div className="draft-list">
            {drafts.map((draft) => (
              <div className={`draft-item st-${draft.status}`} key={draft.id}>
                <div className="draft-main">
                  <div className="draft-text">{draft.content.trim() || '（只有图片）'}</div>
                  <div className="draft-meta">
                    <span className={`draft-badge st-${draft.status}`}>{STATUS_TEXT[draft.status]}</span>
                    {draft.images.length > 0 ? <span>{draft.images.length} 张图</span> : null}
                    {draft.visible === 1 ? <span>仅自己可见</span> : null}
                    {draft.visible === 6 ? <span>好友圈</span> : null}
                    {draft.scheduledAt ? <span>定时 {timeText(draft.scheduledAt)}</span> : null}
                    <span>更新 {timeText(draft.updatedAt)}</span>
                  </div>
                  {draft.error ? <div className="draft-error">{draft.error}</div> : null}
                </div>
                <div className="draft-ops">
                  <button
                    className="btn btn-sm"
                    disabled={busyId === draft.id || draft.status === 'sending'}
                    onClick={() => onEdit(draft)}
                  >
                    编辑
                  </button>
                  <button
                    className="btn btn-sm btn-primary"
                    disabled={busyId === draft.id || draft.status === 'sending'}
                    onClick={() => void sendNow(draft)}
                  >
                    {busyId === draft.id ? '处理中…' : '发送'}
                  </button>
                  {draft.status === 'scheduled' ? (
                    <button
                      className="btn btn-sm btn-ghost"
                      disabled={busyId === draft.id}
                      onClick={() => void cancelSchedule(draft)}
                    >
                      取消定时
                    </button>
                  ) : null}
                  <button
                    className="btn btn-sm btn-danger"
                    disabled={busyId === draft.id}
                    onClick={() => void remove(draft)}
                  >
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="dialog-foot">
          <div className="hint" style={{ marginRight: 'auto' }}>
            草稿保存在本地目录，一条一个 json，可以直接备份或复制。
          </div>
          <button className="btn" onClick={onClose}>
            关闭
          </button>
        </div>

        {toast ? <div className="toast">{toast}</div> : null}
      </div>
    </div>
  )
}
