/**
 * 浏览微博
 *
 * 两个 tab：
 * - 关注：我关注的人发的微博，接口原生按发布时间倒序
 * - 推荐：热门推荐，不保证时间顺序
 *
 * 两个 tab 各自维护自己的列表、游标和「是否还有下一页」，切回来时不重新拉取。
 * 滚动接近底部自动加载下一页，请求本身仍走主进程的全局随机间隔（0.5–1.5s），
 * 所以加载会有可感知的延迟，这是刻意的。
 *
 * 媒体交互：单击看大图/播视频（遮罩浮层），Alt+左键 直接把该媒体存到「快速保存」目录。
 */
import { useCallback, useEffect, useRef, useState } from 'react'
import type { Draft, FeedKind, FeedPost } from '../../../shared/types'
import { ComposeDialog } from './ComposeDialog'
import { DraftsDialog } from './DraftsDialog'
import { MediaViewer } from './MediaViewer'

const TABS: { key: FeedKind; label: string }[] = [
  { key: 'follow', label: '关注' },
  { key: 'recommend', label: '推荐' }
]

/** 去掉 Electron 给 IPC 报错包的一层前缀 */
function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '').trim()
}

/** 列表缩略图：把原图规格换成 /mw690/，省带宽也好排版 */
function thumb(url: string): string {
  return url.replace(/\/(large|orj1080|mw2000)\//, '/mw690/')
}

/** 时间显示：今天只给时分，昨天给「昨天」，更早给月日，跨年给完整日期 */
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

interface FeedState {
  posts: FeedPost[]
  loading: boolean
  error: string
  /** 是否还有下一页（渲染用，真正的判断逻辑在 ref 里） */
  hasMore: boolean
  loadMore: (opts?: { reset?: boolean }) => Promise<void>
}

/**
 * 一个信息流的加载器。
 *
 * 游标、hasMore、loading、去重集合都放在 ref 里，而不是 state：
 * 滚动回调与异步返回都可能拿到旧的闭包，用 ref 才能保证「同一时刻只发一个请求」。
 */
function useFeed(kind: FeedKind): FeedState {
  const [posts, setPosts] = useState<FeedPost[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [hasMore, setHasMore] = useState(true)
  const ref = useRef({ cursor: '', hasMore: true, loading: false, seen: new Set<string>() })

  const loadMore = useCallback(
    async (opts: { reset?: boolean } = {}) => {
      const state = ref.current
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
        const page = await window.api.fetchFeed(kind, state.cursor || undefined)
        // 两个流的翻页都会有轻微重叠，按 id 去重，避免滚动加载出现重复卡片
        const fresh = page.posts.filter((post) => !state.seen.has(post.id))
        for (const post of fresh) state.seen.add(post.id)
        state.cursor = page.cursor
        state.hasMore = page.hasMore
        setHasMore(page.hasMore)
        setPosts((prev) => (opts.reset ? fresh : [...prev, ...fresh]))
      } catch (err) {
        setError(cleanError(err))
        // 出错后停止自动重试，由用户点「重试」或切 tab 再触发
        state.hasMore = false
        setHasMore(false)
      } finally {
        state.loading = false
        setLoading(false)
      }
    },
    [kind]
  )

  return { posts, loading, error, hasMore, loadMore }
}

type ViewerState =
  | { mode: 'images'; post: FeedPost; index: number }
  | { mode: 'video'; post: FeedPost }
  | null

export function BrowseView({ onNeedLogin }: { onNeedLogin: () => void }): React.JSX.Element {
  const [tab, setTab] = useState<FeedKind>('follow')
  const [toast, setToast] = useState('')
  const [viewer, setViewer] = useState<ViewerState>(null)
  /** 发微博弹窗：null 关闭；'new' 新写一条；Draft 编辑已有草稿 */
  const [composer, setComposer] = useState<'new' | Draft | null>(null)
  const [draftsOpen, setDraftsOpen] = useState(false)
  const follow = useFeed('follow')
  const recommend = useFeed('recommend')
  const active = tab === 'follow' ? follow : recommend
  const listRef = useRef<HTMLDivElement>(null)
  const startedRef = useRef<Set<FeedKind>>(new Set())
  // 给首次加载的 effect 一个稳定引用，避免把整个 follow/recommend 对象写进依赖
  const followRef = useRef(follow)
  const recommendRef = useRef(recommend)
  followRef.current = follow
  recommendRef.current = recommend

  /**
   * 首次进入某个 tab 时拉第一页；已加载过就不再拉。
   * 依赖里只放 tab：follow/recommend 是每次渲染新建的对象，放进来会让 effect 每次重渲染都跑一遍。
   */
  useEffect(() => {
    if (startedRef.current.has(tab)) return
    startedRef.current.add(tab)
    const target = tab === 'follow' ? followRef.current : recommendRef.current
    void target.loadMore()
  }, [tab])

  /** toast 3.5 秒后自动消失 */
  useEffect(() => {
    if (!toast) return
    const timer = window.setTimeout(() => setToast(''), 3500)
    return () => window.clearTimeout(timer)
  }, [toast])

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

  /** 点图片：Alt 直接存，否则开浮层 */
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

  /** 点视频：Alt 直接存原片，否则开浮层播放 */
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

  /** 滚到距底 800px 时预取下一页 */
  const handleScroll = (): void => {
    const el = listRef.current
    if (!el) return
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 800) void active.loadMore()
  }

  return (
    <div className="browse">
      <div className="feed-tabs">
        {TABS.map((item) => (
          <button
            key={item.key}
            className={`feed-tab ${tab === item.key ? 'on' : ''}`}
            onClick={() => setTab(item.key)}
          >
            {item.label}
          </button>
        ))}
        <div className="spacer" />
        <button className="btn btn-sm btn-ghost" onClick={() => setDraftsOpen(true)}>
          草稿箱
        </button>
        <button className="btn btn-sm btn-primary" onClick={() => setComposer('new')}>
          发微博
        </button>
        <button className="btn btn-sm btn-ghost" onClick={() => void active.loadMore({ reset: true })}>
          刷新
        </button>
      </div>

      <div className="feed-list" ref={listRef} onScroll={handleScroll}>
        {active.error ? (
          <div className="feed-error">
            <div>{active.error}</div>
            <div className="feed-error-actions">
              {/* 登录态失效是最常见的原因，给一个直达登录的按钮 */}
              {/登录|login|signin|403|432/i.test(active.error) ? (
                <button className="btn btn-sm btn-primary" onClick={onNeedLogin}>
                  去登录
                </button>
              ) : null}
              <button className="btn btn-sm" onClick={() => void active.loadMore({ reset: true })}>
                重试
              </button>
            </div>
          </div>
        ) : null}

        {active.posts.map((post) => (
          <article className="feed-card" key={post.id}>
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
              <div
                className="feed-video"
                onClick={(event) => handleVideoClick(event, post)}
                title="单击播放 · Alt+左键 保存原片"
              >
                {post.video.cover ? (
                  <img className="feed-video-cover" src={thumb(post.video.cover)} alt="" draggable={false} />
                ) : (
                  <div className="feed-video-cover ph" />
                )}
                <span className="feed-play">▶</span>
                {post.video.duration ? (
                  <span className="feed-duration">{durationText(post.video.duration)}</span>
                ) : null}
              </div>
            ) : null}

            <footer className="feed-stats">
              <span>转发 {post.reposts}</span>
              <span>评论 {post.comments}</span>
              <span>赞 {post.attitudes}</span>
            </footer>
          </article>
        ))}

        {active.loading ? <div className="feed-loading">加载中…（请求间隔 0.5–1.5s）</div> : null}
        {!active.loading && !active.error && active.posts.length === 0 ? (
          <div className="empty">这里还没有内容。下拉刷新或换个 tab 试试。</div>
        ) : null}
        {!active.loading && !active.error && active.posts.length > 0 && !active.hasMore ? (
          <div className="feed-end">已经到底了</div>
        ) : null}
      </div>

      {toast ? <div className="toast">{toast}</div> : null}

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

      {draftsOpen ? (
        <DraftsDialog
          onClose={() => setDraftsOpen(false)}
          onEdit={(draft) => {
            setDraftsOpen(false)
            setComposer(draft)
          }}
        />
      ) : null}

      {composer ? (
        <ComposeDialog
          draft={composer === 'new' ? null : composer}
          onClose={() => setComposer(null)}
          onSaved={(saved) => {
            // 存草稿/存定时后关窗，并提示落地位置（定时还需要应用常驻）
            setComposer(null)
            setToast(saved.scheduledAt ? `已保存，将在 ${new Date(saved.scheduledAt).toLocaleString()} 发出` : '已存入草稿箱')
          }}
          onPublished={(result) => {
            setComposer(null)
            setToast(result.source ? `已发布（来源：${result.source}）` : '已发布')
            // 自己刚发的微博通常就在关注流里，刷新一下能让用户马上看到结果
            void active.loadMore({ reset: true })
          }}
        />
      ) : null}
    </div>
  )
}
