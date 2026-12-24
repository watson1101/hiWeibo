/**
 * 发微博弹窗
 *
 * 覆盖网页端发博的常用能力：
 * - 正文（2000 字上限，实时计数）
 * - 图片（最多 9 张，本地预览、可删）
 * - 话题 `#话题#`、@ 昵称、emoji 面板（都是「往光标处插入文本」，不搞富文本编辑器）
 * - 可见性：公开 / 仅自己可见 / 好友圈
 * - 定时发送（到点由主进程的调度器发出，需要应用常驻托盘）
 * - 存草稿（落到本地草稿目录，一条一个 json）
 *
 * 小尾巴说明：微博的「来自 XXX」由服务端按 source 应用标识决定，普通 cookie 会话
 * 传什么都会被忽略并回落到默认标识。设置里保留了 source 字段并会照传，但这里如实告诉
 * 用户「通常显示为微博网页版」，避免以为是自己配置错了。
 */
import { useEffect, useRef, useState } from 'react'
import type { Draft, PublishResult } from '../../../shared/types'

/** 正文上限，与主进程 compose.ts 的 MAX_CONTENT_LENGTH 保持一致 */
const MAX_CONTENT = 2000
/** 最多 9 张图，与主进程一致 */
const MAX_IMAGES = 9

/** 常用 emoji：够日常发博用，不做完整面板（真要全的话得引入数据表，收益不大） */
const EMOJIS = [
  '😀', '😄', '😁', '😂', '🤣', '😊', '😍', '😘', '😜', '🤔',
  '😏', '😴', '😭', '😡', '🥳', '😅', '🙄', '👍', '👎', '👏',
  '🙏', '💪', '❤️', '💔', '🎉', '🔥', '✨', '🌹', '☕', '🍺',
  '🌙', '☀️', '🌈', '🐶', '🐱', '📷', '🎵', '📚', '💡', '🚀'
]

/** 把时间戳转成 <input type="datetime-local"> 需要的样子（本地时区，不带秒） */
function toLocalInput(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 去掉 Electron 给 IPC 报错包的一层前缀 */
function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '').trim()
}

export function ComposeDialog({
  draft,
  onClose,
  onSaved,
  onPublished
}: {
  /** 传入即有草稿要编辑；null 表示新写一条 */
  draft: Draft | null
  onClose: () => void
  /** 存草稿/定时成功后回调，让外部刷新草稿箱 */
  onSaved: (saved: Draft) => void
  /** 直接发布成功后回调 */
  onPublished: (result: PublishResult) => void
}) {
  const [content, setContent] = useState(draft?.content ?? '')
  const [images, setImages] = useState<string[]>(draft?.images ?? [])
  const [visible, setVisible] = useState<0 | 1 | 6>(draft?.visible ?? 0)
  const [scheduleOn, setScheduleOn] = useState(Boolean(draft?.scheduledAt))
  const [scheduleAt, setScheduleAt] = useState(
    toLocalInput(draft?.scheduledAt ?? Date.now() + 10 * 60 * 1000)
  )
  const [thumbs, setThumbs] = useState<Record<string, string>>({})
  const [error, setError] = useState('')
  const [busy, setBusy] = useState<'save' | 'publish' | null>(null)
  const [emojiOpen, setEmojiOpen] = useState(false)

  const taRef = useRef<HTMLTextAreaElement>(null)

  /** 图片路径变化时补齐缩略图（主进程读文件后返回 base64，避免 file:// 被拦） */
  useEffect(() => {
    let alive = true
    const missing = images.filter((path) => !(path in thumbs))
    if (missing.length === 0) return
    void (async () => {
      const entries = await Promise.all(
        missing.map(async (path) => [path, await window.api.fileThumb(path)] as const)
      )
      if (!alive) return
      setThumbs((prev) => {
        const next = { ...prev }
        for (const [path, url] of entries) next[path] = url
        return next
      })
    })()
    return () => {
      alive = false
    }
  }, [images, thumbs])

  /**
   * 在光标处插入文本。
   * 有选中内容时用 before/after 把它包起来（这样「选中几个字点话题」就变成 #那几个字#）。
   */
  const insertText = (before: string, after = '', placeholder = ''): void => {
    const el = taRef.current
    if (!el) {
      setContent((prev) => prev + before + placeholder + after)
      return
    }
    const start = el.selectionStart
    const end = el.selectionEnd
    const selected = content.slice(start, end)
    const inner = selected || placeholder
    const next = content.slice(0, start) + before + inner + after + content.slice(end)
    if (next.length > MAX_CONTENT) {
      setError(`正文最多 ${MAX_CONTENT} 字`)
      return
    }
    setContent(next)
    // 选中刚插入的中间部分，用户可以直接覆盖成自己的内容
    const selStart = start + before.length
    const selEnd = selStart + inner.length
    requestAnimationFrame(() => {
      el.focus()
      el.setSelectionRange(selStart, selEnd)
    })
  }

  /** 选图：追加到现有图片后面，总数不超过 9 张 */
  const pickImages = async (): Promise<void> => {
    try {
      const picked = await window.api.selectImages()
      if (picked.length === 0) return
      const merged = [...images]
      for (const path of picked) {
        if (merged.length >= MAX_IMAGES) break
        if (!merged.includes(path)) merged.push(path)
      }
      setImages(merged)
      if (images.length + picked.length > MAX_IMAGES) setError(`最多 ${MAX_IMAGES} 张图，多出的已忽略`)
    } catch (err) {
      setError(cleanError(err))
    }
  }

  /** 存草稿（带定时时间就顺带定时） */
  const handleSave = async (): Promise<void> => {
    if (!content.trim() && images.length === 0) {
      setError('写点什么或选张图再存吧')
      return
    }
    const at = scheduleOn ? new Date(scheduleAt).getTime() : NaN
    if (scheduleOn && (!Number.isFinite(at) || at <= Date.now())) {
      setError('定时时间需要晚于当前时间')
      return
    }
    setBusy('save')
    setError('')
    try {
      const saved = await window.api.saveDraft({
        id: draft?.id,
        content,
        images,
        visible,
        scheduledAt: scheduleOn ? at : null
      })
      onSaved(saved)
    } catch (err) {
      setError(cleanError(err))
    } finally {
      setBusy(null)
    }
  }

  /**
   * 立即发布。
   *
   * 走「先落草稿再发送」的路径而不是直接调 publishPost，好处是：
   * 中途出错（网络断了、token 失效）内容还在草稿箱里，不会白写。
   * 新写的微博发送成功后把这条草稿删掉，避免草稿箱被发送记录塞满；
   * 本来就在编辑已有草稿的，保留成「已发送」当历史记录。
   */
  const handlePublish = async (): Promise<void> => {
    if (!content.trim() && images.length === 0) {
      setError('写点什么或选张图再发吧')
      return
    }
    setBusy('publish')
    setError('')
    const wasExisting = Boolean(draft?.id)
    try {
      const saved = await window.api.saveDraft({ id: draft?.id, content, images, visible })
      const { result } = await window.api.sendDraftNow(saved.id)
      if (!result.ok) {
        setError(result.error ?? '发布失败')
        onSaved(saved)
        return
      }
      if (!wasExisting) await window.api.removeDraft(saved.id)
      onPublished(result)
    } catch (err) {
      setError(cleanError(err))
    } finally {
      setBusy(null)
    }
  }

  const overLimit = content.length > MAX_CONTENT
  const canSubmit = (content.trim().length > 0 || images.length > 0) && !overLimit && busy === null

  return (
    <div className="mask" onClick={onClose}>
      <div className="dialog dialog-wide" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          {draft ? '编辑草稿' : '发微博'}
          <div className="spacer" />
          <button className="btn btn-sm btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="dialog-body">
          <textarea
            ref={taRef}
            className="compose-text"
            placeholder="分享新鲜事…（支持 #话题#、@昵称、emoji）"
            value={content}
            onChange={(e) => setContent(e.target.value)}
            rows={7}
          />

          <div className="compose-bar">
            <button className="btn btn-sm" onClick={() => void pickImages()}>
              <span className="compose-ico">🖼</span> 图片
            </button>
            <button className="btn btn-sm" onClick={() => insertText('#', '#', '话题')}>
              # 话题
            </button>
            <button className="btn btn-sm" onClick={() => insertText('@', '', '昵称')}>
              @ 提到
            </button>
            <button
              className={`btn btn-sm ${emojiOpen ? 'btn-primary' : ''}`}
              onClick={() => setEmojiOpen((v) => !v)}
            >
              😊 表情
            </button>
            <div className="spacer" />
            <span className={`compose-count ${overLimit ? 'over' : ''}`}>
              {content.length}/{MAX_CONTENT}
            </span>
          </div>

          {emojiOpen ? (
            <div className="emoji-panel">
              {EMOJIS.map((emoji) => (
                <button
                  key={emoji}
                  className="emoji-item"
                  onClick={() => {
                    insertText(emoji)
                    setEmojiOpen(false)
                  }}
                >
                  {emoji}
                </button>
              ))}
            </div>
          ) : null}

          {images.length > 0 ? (
            <div className="compose-imgs">
              {images.map((path, index) => (
                <div className="compose-img" key={path} title={path}>
                  {thumbs[path] ? (
                    <img src={thumbs[path]} alt="" draggable={false} />
                  ) : (
                    <div className="compose-img-ph">读取中…</div>
                  )}
                  <button
                    className="compose-img-del"
                    title="移除"
                    onClick={() => setImages(images.filter((_, i) => i !== index))}
                  >
                    ×
                  </button>
                </div>
              ))}
              {images.length < MAX_IMAGES ? (
                <button className="compose-img add" onClick={() => void pickImages()}>
                  +
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="compose-opts">
            <div className="field">
              <label>可见范围</label>
              <div className="chips">
                {[
                  { value: 0 as const, label: '公开' },
                  { value: 1 as const, label: '仅自己可见' },
                  { value: 6 as const, label: '好友圈' }
                ].map((item) => (
                  <button
                    key={item.value}
                    className={`chip chip-sm ${visible === item.value ? 'on' : ''}`}
                    onClick={() => setVisible(item.value)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="field">
              <label>发送时间</label>
              <div className="chips">
                <button
                  className={`chip chip-sm ${scheduleOn ? 'on' : ''}`}
                  onClick={() => setScheduleOn((v) => !v)}
                >
                  {scheduleOn ? '定时发送 ✓' : '立即发送'}
                </button>
              </div>
              {scheduleOn ? (
                <input
                  className="input"
                  style={{ marginTop: 8 }}
                  type="datetime-local"
                  value={scheduleAt}
                  onChange={(e) => setScheduleAt(e.target.value)}
                />
              ) : null}
            </div>
          </div>

          {error ? <div className="status-box bad">{error}</div> : null}

          <div className="hint" style={{ marginTop: 10 }}>
            小尾巴：微博的来源标识由服务端按应用授权决定，普通登录态下通常显示为「微博网页版」，
            设置里的标识会照传但不保证生效。
            {scheduleOn ? ' 定时发送需要应用保持运行（关窗口会缩到托盘）。' : ''}
          </div>
        </div>

        <div className="dialog-foot">
          <button className="btn btn-ghost btn-sm" onClick={() => void window.api.openDraftsDir()}>
            草稿目录
          </button>
          <div className="spacer" />
          <button className="btn" disabled={busy !== null} onClick={() => void handleSave()}>
            {busy === 'save' ? '保存中…' : scheduleOn ? '保存定时' : '存草稿'}
          </button>
          <button className="btn btn-primary" disabled={!canSubmit} onClick={() => void handlePublish()}>
            {busy === 'publish' ? '发布中…' : '发布'}
          </button>
        </div>
      </div>
    </div>
  )
}
