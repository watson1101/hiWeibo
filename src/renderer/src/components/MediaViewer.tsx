/**
 * 浏览时的媒体浮层
 *
 * 两种形态共用一层遮罩：
 * - 图片：单张大图 + 左右切换该条微博的所有图片
 * - 视频：内嵌播放器，带原生控件
 *
 * 交互约定：
 * - 单击左右箭头或按 ←/→ 切图，Esc 或点遮罩关闭
 * - Alt+左键 直接把当前媒体存到「快速保存」目录
 * - 图片始终请求 /large/ 原图，缩略图只在列表里用
 */
import { useEffect } from 'react'
import type { FeedPost } from '../../../shared/types'

interface Props {
  post: FeedPost
  mode: 'images' | 'video'
  index: number
  onClose: () => void
  onIndex: (index: number) => void
  /** Alt+左键：保存单个媒体 */
  onSave: (url: string, kind: 'image' | 'video', seq: number) => void
}

export function MediaViewer({ post, mode, index, onClose, onIndex, onSave }: Props): React.JSX.Element {
  const images = post.images
  const total = mode === 'video' ? 1 : images.length
  const current = mode === 'video' ? (post.video?.url ?? '') : (images[index] ?? '')

  // 键盘：Esc 关闭，图片模式下左右切图
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        onClose()
        return
      }
      if (mode !== 'images' || total <= 1) return
      if (event.key === 'ArrowLeft') onIndex((index - 1 + total) % total)
      if (event.key === 'ArrowRight') onIndex((index + 1) % total)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mode, index, total, onClose, onIndex])

  const handleAltSave = (event: React.MouseEvent): void => {
    if (!event.altKey) return
    // 按住 Alt 时不触发浏览器/系统的默认行为（如「另存为」）
    event.preventDefault()
    event.stopPropagation()
    onSave(current, mode === 'video' ? 'video' : 'image', mode === 'video' ? 1 : index + 1)
  }

  return (
    <div className="viewer-mask" onClick={onClose}>
      <div className="viewer-bar" onClick={(e) => e.stopPropagation()}>
        <span className="viewer-title">
          @{post.user.name}
          {mode === 'images' && total > 1 ? ` · ${index + 1} / ${total}` : ''}
        </span>
        <div className="spacer" />
        <span className="viewer-tip">Alt+左键 保存</span>
        <button className="btn btn-sm" onClick={() => onSave(current, mode === 'video' ? 'video' : 'image', mode === 'video' ? 1 : index + 1)}>
          保存
        </button>
        <button className="btn btn-sm btn-ghost" onClick={onClose}>
          关闭
        </button>
      </div>

      <div className="viewer-stage" onClick={(e) => e.stopPropagation()}>
        {mode === 'video' && post.video?.url ? (
          <video
            className="viewer-video"
            src={post.video.url}
            poster={post.video.cover}
            controls
            autoPlay
            onClick={handleAltSave}
          />
        ) : (
          <img
            className="viewer-img"
            src={current}
            alt=""
            draggable={false}
            onClick={handleAltSave}
          />
        )}

        {mode === 'images' && total > 1 ? (
          <>
            <button
              className="viewer-arrow left"
              onClick={() => onIndex((index - 1 + total) % total)}
              title="上一张（←）"
            >
              ‹
            </button>
            <button
              className="viewer-arrow right"
              onClick={() => onIndex((index + 1) % total)}
              title="下一张（→）"
            >
              ›
            </button>
          </>
        ) : null}
      </div>

      {mode === 'images' && total > 1 ? (
        <div className="viewer-strip" onClick={(e) => e.stopPropagation()}>
          {images.map((url, i) => (
            <img
              key={`${url}-${i}`}
              className={i === index ? 'on' : ''}
              src={url.replace(/\/(large|orj1080|mw2000)\//, '/mw690/')}
              alt=""
              draggable={false}
              onClick={() => onIndex(i)}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}
