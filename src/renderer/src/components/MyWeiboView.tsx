/**
 * 我的微博
 *
 * 列表直接复用浏览页的卡片样式：正文全文、图片四宫格、视频封面都在卡片里看得到，
 * 不再做二级详情弹层 —— 点击卡片只是把它标记为「当前条目」（用于 Delete / 空格键操作）。
 *
 * 交互：
 * - 卡片最左侧复选框：点击勾选 / 取消；空格键切换当前（鼠标悬停或已点选的那条）的勾选
 * - 右键：删除本条；若该条已在多选集合里，则提供「删除所选 N 条」
 * - Delete / Backspace：删除当前条目（当前条目已勾选且有多条勾选时，删所选）
 * - 右上角「批量删除」：删除所有勾选项
 * - 图片 / 视频：与浏览页一致，单击开浮层看原图、播视频，Alt+左键快速保存
 *
 * 所有删除都先弹二次确认。真正删除由主进程逐条串行执行，
 * 每条之间走全局请求间隔（默认 0.5–1.5s 随机），进度通过 IPC 事件回推到这里。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { FeedPost } from '../../../shared/types'
import { MediaViewer } from './MediaViewer'

/** 去掉 Electron 给 IPC 报错包的一层前缀 */
function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '').trim()
}

/** 列表缩略图：原图规格换 /mw690/ */
function thumb(url: string): string {
  return url.replace(/\/(large|orj1080|mw2000)\//, '/mw690/')
}

/** 时间显示：今天给时分，昨天给「昨天」，更早给月日，跨年给完整日期 */
function timeText(ms: number): string {
  if (!ms) return ''
  const date = new Date(ms)
  const now = new Date()
  const pad = (n: number): string => String(n).padStart(2, '0')
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  if (sameDay) return hm
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  if (
    date.getFullYear() === yesterday.getFullYear() &&
    date.getMonth() === yesterday.getMonth() &&
    date.getDate() === yesterday.getDate()
  ) {
    return `昨天 ${hm}`
  }
  if (date.getFullYear() === now.getFullYear()) return `${date.getMonth() + 1}-${pad(date.getDate())} ${hm}`
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 秒 → m:ss */
function durationText(seconds?: number): string {
  if (!seconds || !Number.isFinite(seconds)) return ''
  const s = Math.max(0, Math.trunc(seconds))
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`
}

/** 确认弹窗里展示的正文摘要，太长会撑爆弹窗 */
function excerpt(text: string, max = 60): string {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (!flat) return '（无正文，可能只有图片或视频）'
  return flat.length > max ? `${flat.slice(0, max)}…` : flat
}

type ViewerState =
  | { mode: 'images'; post: FeedPost; index: number }
  | { mode: 'video'; post: FeedPost }
  | null

export function MyWeiboView({ onNeedLogin }: { onNeedLogin: () => void }): React.JSX.Element {
  const [posts, setPosts] = useState<FeedPost[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [hasMore, setHasMore] = useState(true)
  /** 勾选集合，删除成功后要同步摘掉 */
  const [selected, setSelected] = useState<Set<string>>(new Set())
  /** 鼠标悬停的条目，键盘操作以它为准 */
  const [hovered, setHovered] = useState('')
  /** 点击选中的条目（悬停离开后仍然有效） */
  const [active, setActive] = useState('')
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null)
  /** 待确认的删除目标；非空即显示确认弹窗 */
  const [confirm, setConfirm] = useState<{ ids: string[] } | null>(null)
  /** 删除进度：非空表示正在删 */
  const [deleting, setDeleting] = useState<{ done: number; total: number } | null>(null)
  const [toast, setToast] = useState('')
  const [viewer, setViewer] = useState<ViewerState>(null)

  const listRef = useRef<HTMLDivElement>(null)
  // 游标、是否还有下一页、去重集合放 ref，避免滚动回调拿到旧闭包
  const stateRef = useRef({ cursor: '', hasMore: true, loading: false, seen: new Set<string>() })
  const startedRef = useRef(false)

  const loadMore = useCallback(async (opts: { reset?: boolean } = {}) => {
    const state = stateRef.current
    if (state.loading) return
    if (!opts.reset && !state.hasMore) return

    if (opts.reset) {
      state.cursor = ''
      state.hasMore = true
      state.seen = new Set()
      setHasMore(true)
    }

    state.loading = true
    setLoading(true)
    setError('')
    try {
      const page = await window.api.fetchMyPosts(state.cursor || undefined)
      const fresh = page.posts.filter((post) => !state.seen.has(post.id))
      for (const post of fresh) state.seen.add(post.id)
      state.cursor = page.cursor
      state.hasMore = page.hasMore && fresh.length > 0
      setHasMore(state.hasMore)
      setPosts((prev) => (opts.reset ? fresh : [...prev, ...fresh]))
    } catch (err) {
      setError(cleanError(err))
      state.hasMore = false
      setHasMore(false)
    } finally {
      state.loading = false
      setLoading(false)
    }
  }, [])

  // 首次进入拉第一页；成功后不再重复
  useEffect(() => {
    if (startedRef.current) return
    startedRef.current = true
    void loadMore()
  }, [loadMore])

  // 订阅逐条删除进度
  useEffect(() => {
    return window.api.onDeleteProgress((progress) => {
      setDeleting({ done: progress.done, total: progress.total })
    })
  }, [])

  // toast 3.5s 自动消失
  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(''), 3500)
    return () => window.clearTimeout(timer)
  }, [toast])

  const toggleSelect = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  /** 全选 / 取消全选（只针对已经加载出来的条目） */
  const toggleSelectAll = useCallback(() => {
    setSelected((prev) =>
      prev.size === posts.length && posts.length > 0 ? new Set() : new Set(posts.map((p) => p.id))
    )
  }, [posts])

  /**
   * 键盘与右键实际作用的条目。
   * 优先 React 记录的悬停项；但鼠标刚进入列表、还没触发 onMouseEnter 时 React 状态可能是空的，
   * 所以再用 CSS 的 `:hover` 从 DOM 反查一次，避免空格键落到「上一次点击的那条」上。
   */
  const resolveCurrentId = useCallback((): string => {
    if (hovered) return hovered
    const hoverEl = document.querySelector<HTMLElement>('.my-item:hover')
    if (hoverEl?.dataset.id) return hoverEl.dataset.id
    return active
  }, [hovered, active])

  /**
   * 执行删除。单条也走批量接口同一条链路（主进程逐条 + 间隔），
   * 这样「一条」和「多条」的行为、风控节奏完全一致。
   */
  const runDelete = useCallback(async (ids: string[]) => {
    if (ids.length === 0 || deleting) return
    setConfirm(null)
    setMenu(null)
    setDeleting({ done: 0, total: ids.length })
    try {
      const result =
        ids.length === 1
          ? await window.api.deleteMyPost(ids[0]).then((r) => ({
              total: 1,
              deleted: r.ok ? 1 : 0,
              failed: r.ok ? [] : [{ id: r.id, ok: false, error: r.error }],
              aborted: false
            }))
          : await window.api.deleteMyPosts(ids)

      const failedIds = new Set(result.failed.map((item) => item.id))
      const successIds = ids.filter((id) => !failedIds.has(id))
      // 只移除删除成功的条目；失败的留在列表里，方便重试
      setPosts((prev) => prev.filter((post) => !successIds.includes(post.id)))
      setSelected((prev) => {
        const next = new Set(prev)
        for (const id of successIds) next.delete(id)
        return next
      })

      if (result.failed.length === 0) {
        setToast(`已删除 ${result.deleted} 条微博`)
      } else {
        const firstError = result.failed[0]?.error ?? '未知原因'
        setToast(
          `已删除 ${result.deleted} 条，失败 ${result.failed.length} 条${result.aborted ? '（已因风控或登录失效中止）' : ''}：${firstError}`
        )
      }
    } catch (err) {
      setToast(`删除失败：${cleanError(err)}`)
    } finally {
      setDeleting(null)
    }
  }, [deleting])

  /** 请求删除：统一走确认弹窗 */
  const askDelete = useCallback((ids: string[]) => {
    const unique = [...new Set(ids.filter(Boolean))]
    if (unique.length === 0 || deleting) return
    setConfirm({ ids: unique })
  }, [deleting])

  // 键盘：空格勾选、Delete 删除、Esc 关菜单/弹窗
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const el = event.target as HTMLElement | null
      if (event.key === 'Escape') {
        setMenu(null)
        setConfirm(null)
        return
      }
      if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) {
        // 复选框自己会处理空格，但输入框里的 Delete 不该删微博，统一放行
        return
      }
      const id = resolveCurrentId()
      if (!id) return
      if (event.key === ' ') {
        // 阻止默认的空格滚动（以及被聚焦控件吃掉）
        event.preventDefault()
        toggleSelect(id)
        return
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault()
        // 当前条目已被勾选时，语义是「删掉我选中的这些」
        if (selected.has(id)) askDelete([...selected])
        else askDelete([id])
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [resolveCurrentId, selected, toggleSelect, askDelete])

  // 右键菜单的关闭时机：点别处 / 滚动 / Esc
  useEffect(() => {
    if (!menu) return
    const close = (): void => setMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [menu])

  const saveMedia = useCallback(
    async (post: FeedPost, url: string, kind: 'image' | 'video', seq: number) => {
      try {
        const result = await window.api.quickSave({
          url,
          kind,
          screenName: post.user.name,
          postId: post.id,
          seq
        })
        setToast(result.skipped ? `已存在，未重复下载：${result.path}` : `已保存 → ${result.path}`)
      } catch (err) {
        setToast(`保存失败：${cleanError(err)}`)
      }
    },
    []
  )

  const handleImageClick = (event: React.MouseEvent, post: FeedPost, index: number): void => {
    const url = post.images[index]
    if (!url) return
    if (event.altKey) {
      event.preventDefault()
      event.stopPropagation()
      void saveMedia(post, url, 'image', index + 1)
      return
    }
    setViewer({ mode: 'images', post, index })
  }

  const handleVideoClick = (event: React.MouseEvent, post: FeedPost): void => {
    const url = post.video?.url
    if (!url) return
    if (event.altKey) {
      event.preventDefault()
      event.stopPropagation()
      void saveMedia(post, url, 'video', 1)
      return
    }
    setViewer({ mode: 'video', post })
  }

  const handleScroll = (): void => {
    const el = listRef.current
    if (!el) return
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 800) void loadMore()
  }

  const confirmPosts = confirm ? posts.filter((post) => confirm.ids.includes(post.id)) : []
  const menuPost = menu ? posts.find((post) => post.id === menu.id) ?? null : null

  return (
    <div className="my-view">
      <div className="my-toolbar">
        <span className="my-title">我的微博</span>
        {posts.length > 0 ? <span className="task-sub">已加载 {posts.length} 条</span> : null}
        <div className="spacer" />
        {deleting ? (
          <span className="my-progress">
            正在删除 {deleting.done} / {deleting.total} …（每条间隔 0.5–1.5s）
          </span>
        ) : null}
        {selected.size > 0 ? <span className="task-sub">已选 {selected.size} 条</span> : null}
        {posts.length > 0 ? (
          <label className={`chip chip-sm ${selected.size === posts.length ? 'on' : ''}`}>
            <input
              type="checkbox"
              checked={selected.size === posts.length && posts.length > 0}
              onChange={toggleSelectAll}
            />
            全选
          </label>
        ) : null}
        <button
          className="btn btn-sm btn-danger"
          disabled={selected.size === 0 || Boolean(deleting)}
          onClick={() => askDelete([...selected])}
        >
          批量删除
        </button>
        <button className="btn btn-sm btn-ghost" disabled={loading || Boolean(deleting)} onClick={() => void loadMore({ reset: true })}>
          刷新
        </button>
      </div>

      <div className="feed-list" ref={listRef} onScroll={handleScroll}>
        {error ? (
          <div className="feed-error">
            <div>{error}</div>
            <div className="feed-error-actions">
              {/登录|login|signin|403|432/i.test(error) ? (
                <button className="btn btn-sm btn-primary" onClick={onNeedLogin}>
                  去登录
                </button>
              ) : null}
              <button className="btn btn-sm" onClick={() => void loadMore({ reset: true })}>
                重试
              </button>
            </div>
          </div>
        ) : null}

        {posts.map((post) => (
          <div
            key={post.id}
            data-id={post.id}
            className={`my-item ${selected.has(post.id) ? 'on' : ''} ${active === post.id ? 'act' : ''}`}
            onMouseEnter={() => setHovered(post.id)}
            onMouseLeave={() => setHovered((prev) => (prev === post.id ? '' : prev))}
            onClick={() => setActive(post.id)}
            onContextMenu={(event) => {
              event.preventDefault()
              setActive(post.id)
              setMenu({ x: event.clientX, y: event.clientY, id: post.id })
            }}
          >
            <input
              className="my-check"
              type="checkbox"
              checked={selected.has(post.id)}
              onChange={() => toggleSelect(post.id)}
              onClick={(event) => event.stopPropagation()}
              title="勾选后可在右上角批量删除"
            />

            <article className="feed-card">
              <header className="feed-head">
                {post.user.avatar ? (
                  <img className="feed-avatar" src={thumb(post.user.avatar)} alt="" draggable={false} />
                ) : (
                  <div className="feed-avatar ph" />
                )}
                <div className="feed-user">
                  <div className="feed-name">{post.user.name || '未知博主'}</div>
                  <div className="feed-time">{timeText(post.createdAt)}</div>
                </div>
              </header>

              {post.retweetedFrom ? (
                <div className="feed-retweet">
                  转发自 @{post.retweetedFrom}
                  {post.mediaFromRetweet ? <span className="feed-retweet-note">（媒体来自原微博）</span> : null}
                </div>
              ) : null}

              {post.text ? <p className="feed-text">{post.text}</p> : null}

              {post.images.length > 0 ? (
                <div className={`feed-grid n${Math.min(post.images.length, 9)}`}>
                  {post.images.map((url, index) => (
                    <div
                      className="feed-thumb"
                      key={`${post.id}-${index}`}
                      onClick={(event) => handleImageClick(event, post, index)}
                      title="单击查看原图 · Alt+左键 保存"
                    >
                      <img src={thumb(url)} alt="" draggable={false} loading="lazy" />
                    </div>
                  ))}
                </div>
              ) : null}

              {post.video?.url ? (
                <div className="feed-video" onClick={(event) => handleVideoClick(event, post)} title="单击播放 · Alt+左键 保存原片">
                  {post.video.cover ? (
                    <img className="feed-video-cover" src={thumb(post.video.cover)} alt="" draggable={false} />
                  ) : (
                    <div className="feed-video-cover ph" />
                  )}
                  <span className="feed-play">▶</span>
                  {post.video.duration ? <span className="feed-duration">{durationText(post.video.duration)}</span> : null}
                </div>
              ) : null}

              <footer className="feed-stats">
                <span>转发 {post.reposts}</span>
                <span>评论 {post.comments}</span>
                <span>赞 {post.attitudes}</span>
              </footer>
            </article>
          </div>
        ))}

        {loading ? <div className="feed-loading">加载中…（请求间隔 0.5–1.5s）</div> : null}
        {!loading && !error && posts.length === 0 ? (
          <div className="empty">还没有加载到微博。点右上角「刷新」试试。</div>
        ) : null}
        {!loading && !error && posts.length > 0 && !hasMore ? <div className="feed-end">已经到底了</div> : null}
      </div>

      {toast ? <div className="toast">{toast}</div> : null}

      {/* 右键菜单：单条删除，或删除全部勾选 */}
      {menu && menuPost ? (
        <div
          className="context-menu"
          style={{
            left: Math.min(menu.x, Math.max(8, window.innerWidth - 210)),
            top: Math.min(menu.y, Math.max(8, window.innerHeight - 150))
          }}
          onClick={(event) => event.stopPropagation()}
        >
          {selected.has(menuPost.id) && selected.size > 1 ? (
            <button className="context-item danger" onClick={() => askDelete([...selected])}>
              删除所选 {selected.size} 条
            </button>
          ) : null}
          <button className="context-item danger" onClick={() => askDelete([menuPost.id])}>
            删除这条微博
          </button>
        </div>
      ) : null}

      {/* 删除确认：单条与批量都走这里 */}
      {confirm ? (
        <div className="mask" onClick={() => setConfirm(null)}>
          <div className="dialog" onClick={(event) => event.stopPropagation()}>
            <div className="dialog-head">
              {confirm.ids.length > 1 ? `确认删除这 ${confirm.ids.length} 条微博？` : '确认删除这条微博？'}
            </div>
            <div className="dialog-body">
              <div className="my-confirm-list">
                {confirmPosts.slice(0, 3).map((post) => (
                  <div className="my-confirm-item" key={post.id}>
                    <span className="my-confirm-time">{timeText(post.createdAt)}</span>
                    <span className="my-confirm-text">{excerpt(post.text)}</span>
                  </div>
                ))}
                {confirm.ids.length > 3 ? (
                  <div className="my-confirm-more">… 以及另外 {confirm.ids.length - 3} 条</div>
                ) : null}
              </div>
              <p className="my-confirm-warn">
                删除后无法恢复。实际删除会逐条执行，每条之间随机间隔 0.5–1.5 秒以避免触发风控。
              </p>
            </div>
            <div className="dialog-foot">
              <button className="btn btn-ghost" onClick={() => setConfirm(null)}>
                取消
              </button>
              <button className="btn btn-danger" onClick={() => void runDelete(confirm.ids)}>
                确认删除
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {viewer ? (
        <MediaViewer
          post={viewer.post}
          mode={viewer.mode}
          index={viewer.mode === 'images' ? viewer.index : 0}
          onClose={() => setViewer(null)}
          onIndex={(index) => setViewer({ mode: 'images', post: viewer.post, index })}
          onSave={(url, kind, seq) => void saveMedia(viewer.post, url, kind, seq)}
        />
      ) : null}
    </div>
  )
}
