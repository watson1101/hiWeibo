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
 * - 图片模式下：滚轮上下滚动切换上一张/下一张，Alt+滚轮缩放（以鼠标位置为中心），
 *   放大后按住左键拖动平移
 * - 图片模式下双击进入/退出系统全屏（窗口真全屏 + 隐藏顶栏与缩略图条），
 *   全屏后滚轮切图、Alt+滚轮缩放的逻辑保持不变
 * - 图片始终请求 /large/ 原图，缩略图只在列表里用
 */
import { useCallback, useEffect, useRef, useState } from 'react'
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

/** 缩放上下限：0.4 倍足够把长图整体塞进窗口，8 倍够看清原图细节 */
const MIN_SCALE = 0.4
const MAX_SCALE = 8
/** 滚轮每一格的缩放系数（乘除关系，保证放大再缩小能回到原位） */
const WHEEL_STEP = 1.15
/** 滚轮切图：累积滚动量达到该值才翻一张（鼠标滚轮一格通常是 100/120） */
const SWITCH_THRESHOLD = 60
/** 滚轮切图冷却时间（毫秒）：防止触控板惯性滚动一次翻过好几张 */
const SWITCH_COOLDOWN = 220

/** 缩放视图：scale=1 且偏移为 0 时即「适应窗口」的初始状态 */
interface ViewState {
  scale: number
  x: number
  y: number
}

const INITIAL_VIEW: ViewState = { scale: 1, x: 0, y: 0 }

/** 夹到允许区间，避免滚轮一直转把图片缩成一个点或放到糊 */
function clampScale(scale: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale))
}

export function MediaViewer({ post, mode, index, onClose, onIndex, onSave }: Props): React.JSX.Element {
  const images = post.images
  const total = mode === 'video' ? 1 : images.length
  const current = mode === 'video' ? (post.video?.url ?? '') : (images[index] ?? '')

  // 图片的缩放/平移状态。只用一个对象，避免 scale 与 offset 分开更新出现一帧错位
  const [view, setView] = useState<ViewState>(INITIAL_VIEW)
  const [dragging, setDragging] = useState(false)
  // 是否处于系统全屏。真实状态以主进程为准，这里只做 UI 同步
  const [fullscreen, setFullscreen] = useState(false)
  const fullscreenRef = useRef(false)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const dragRef = useRef<{ sx: number; sy: number; ox: number; oy: number } | null>(null)
  // 滚轮切图的累积量与上次切图时间：触控板一次滑动会连发很多 wheel 事件，需要合并
  const wheelAccRef = useRef(0)
  const lastSwitchRef = useRef(0)

  /** 统一入口：改全屏状态；退出全屏时顺带把缩放还原成适应窗口 */
  const applyFullscreen = useCallback((on: boolean): void => {
    fullscreenRef.current = on
    setFullscreen(on)
    if (!on) setView(INITIAL_VIEW)
  }, [])

  /**
   * 以鼠标位置为中心缩放
   *
   * 推导：把容器中心当原点，鼠标点 m 处的图像坐标 p = (m - offset) / scale。
   * 想让 p 在缩放后仍落在 m 处，新偏移 o' = m - p * scale' = m - (m - o) * k，
   * 其中 k = scale' / scale。这样滚轮不会把图片「推走」。
   */
  const zoomAt = useCallback((clientX: number, clientY: number, factor: number): void => {
    const el = stageRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const mx = clientX - rect.left - rect.width / 2
    const my = clientY - rect.top - rect.height / 2
    setView((v) => {
      const scale = clampScale(v.scale * factor)
      // 已经顶到上下限时直接返回原状态，避免无意义的偏移漂移
      if (scale === v.scale) return v
      const k = scale / v.scale
      return { scale, x: mx - (mx - v.x) * k, y: my - (my - v.y) * k }
    })
  }, [])

  // 切换图片或切换形态时，缩放状态必须回到初始值，否则会「接着上一张的放大倍数」
  useEffect(() => {
    setView(INITIAL_VIEW)
  }, [index, mode])

  // 滚轮交互：默认切换图片，按住 Alt 才是缩放。
  // 必须用原生 addEventListener 且 passive:false —— React 的 onWheel 在 root 上是 passive
  // 监听器，里面调 preventDefault 无效还会报错，浮层下面的页面会被一起滚走。
  useEffect(() => {
    const el = stageRef.current
    if (!el || mode !== 'images') return
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault()
      // Alt+滚轮缩放。触控板双指捏合在 Chromium 里表现为 ctrl+wheel，
      // 同样归到缩放，否则捏合会被误判成「切图」而乱翻页。
      if (event.altKey || event.ctrlKey) {
        zoomAt(event.clientX, event.clientY, event.deltaY < 0 ? WHEEL_STEP : 1 / WHEEL_STEP)
        return
      }
      // 只有一张图时没有「切换」可言，滚轮不做任何事
      if (total <= 1) return
      const now = Date.now()
      // 冷却期内忽略滚动，并清空累积，避免惯性滚动攒够量后连着翻好几张
      if (now - lastSwitchRef.current < SWITCH_COOLDOWN) {
        wheelAccRef.current = 0
        return
      }
      wheelAccRef.current += event.deltaY
      if (Math.abs(wheelAccRef.current) < SWITCH_THRESHOLD) return
      // 向下滚（deltaY > 0）看下一张，向上滚看上一张
      const step = wheelAccRef.current > 0 ? 1 : -1
      wheelAccRef.current = 0
      lastSwitchRef.current = now
      onIndex((index + step + total) % total)
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => el.removeEventListener('wheel', onWheel)
  }, [mode, total, index, onIndex, zoomAt])

  // 全屏状态可能与本地不一致（用户用系统快捷键或手势退出），窗口尺寸变化后回查一次
  useEffect(() => {
    const sync = (): void => {
      void window.api.isFullscreen().then((on) => {
        if (fullscreenRef.current !== on) applyFullscreen(on)
      })
    }
    window.addEventListener('resize', sync)
    return () => window.removeEventListener('resize', sync)
  }, [applyFullscreen])

  // 浮层关闭时如果还停在全屏，必须还原，否则主界面会一直占满屏幕
  useEffect(() => {
    return () => {
      if (fullscreenRef.current) void window.api.setFullscreen(false)
    }
  }, [])

  /** 双击：进入/退出系统全屏。以主进程返回的真实状态为准 */
  const toggleFullscreen = useCallback(async (): Promise<void> => {
    const actual = await window.api.setFullscreen(!fullscreenRef.current)
    applyFullscreen(actual)
  }, [applyFullscreen])

  // 键盘：Esc 关浮层（全屏中先退全屏），图片模式下左右切图
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        // 全屏时第一次 Esc 只退全屏，符合「先进哪层先退哪层」的直觉
        if (fullscreenRef.current) void toggleFullscreen()
        else onClose()
        return
      }
      if (mode !== 'images' || total <= 1) return
      if (event.key === 'ArrowLeft') onIndex((index - 1 + total) % total)
      if (event.key === 'ArrowRight') onIndex((index + 1) % total)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [mode, index, total, onClose, onIndex, toggleFullscreen])

  const handleAltSave = (event: React.MouseEvent): void => {
    if (!event.altKey) return
    // 按住 Alt 时不触发浏览器/系统的默认行为（如「另存为」）
    event.preventDefault()
    event.stopPropagation()
    onSave(current, mode === 'video' ? 'video' : 'image', mode === 'video' ? 1 : index + 1)
  }

  /** 开始拖动平移。未放大（scale<=1）时不拖，避免轻微晃动就把图片推偏 */
  const handlePointerDown = (event: React.PointerEvent<HTMLImageElement>): void => {
    if (event.button !== 0 || event.altKey) return
    if (view.scale <= 1) return
    dragRef.current = { sx: event.clientX, sy: event.clientY, ox: view.x, oy: view.y }
    // 指针捕获让鼠标移出图片范围后仍能继续拖动；个别环境（合成事件、已失效的 pointerId）会抛错，忽略即可
    try {
      event.currentTarget.setPointerCapture(event.pointerId)
    } catch {
      /* 忽略：没有捕获也能拖，只是移出图片后中断 */
    }
    setDragging(true)
  }

  const handlePointerMove = (event: React.PointerEvent<HTMLImageElement>): void => {
    const drag = dragRef.current
    if (!drag) return
    const x = drag.ox + (event.clientX - drag.sx)
    const y = drag.oy + (event.clientY - drag.sy)
    setView((v) => ({ ...v, x, y }))
  }

  const endDrag = (event: React.PointerEvent<HTMLImageElement>): void => {
    if (!dragRef.current) return
    dragRef.current = null
    setDragging(false)
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId)
    }
  }

  const imageClass = ['viewer-img', view.scale !== 1 ? 'zoomed' : '', dragging ? 'dragging' : '']
    .filter(Boolean)
    .join(' ')

  return (
    <div className={`viewer-mask${fullscreen ? ' fullscreen' : ''}`} onClick={onClose}>
      <div className="viewer-bar" onClick={(e) => e.stopPropagation()}>
        <span className="viewer-title">
          @{post.user.name}
          {mode === 'images' && total > 1 ? ` · ${index + 1} / ${total}` : ''}
        </span>
        <div className="spacer" />
        <span className="viewer-tip">
          {mode === 'images' ? '滚轮切换 · Alt+滚轮缩放 · 双击全屏 · Alt+左键 保存' : 'Alt+左键 保存'}
        </span>
        <button className="btn btn-sm" onClick={() => onSave(current, mode === 'video' ? 'video' : 'image', mode === 'video' ? 1 : index + 1)}>
          保存
        </button>
        <button className="btn btn-sm btn-ghost" onClick={onClose}>
          关闭
        </button>
      </div>

      <div className="viewer-stage" ref={stageRef} onClick={(e) => e.stopPropagation()}>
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
            className={imageClass}
            src={current}
            alt=""
            draggable={false}
            style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
            onClick={handleAltSave}
            onDoubleClick={(e) => {
              e.stopPropagation()
              void toggleFullscreen()
            }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={endDrag}
            onPointerCancel={endDrag}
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
