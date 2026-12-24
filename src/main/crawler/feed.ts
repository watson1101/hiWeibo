/**
 * 浏览微博：关注流 / 推荐流 + 单媒体快速保存
 *
 * 两个流用的不是同一个接口，差异在这里吸收掉，上层只看到统一的 FeedPage：
 * - 关注流：weibo.com/ajax/feed/friendstimeline（桌面版结构，原生按发布时间倒序），
 *   翻页参数是上一页返回的 max_id
 * - 推荐流：m.weibo.cn/api/container/getIndex?containerid=102803（移动端卡片结构），
 *   翻页参数是页码
 *
 * 媒体解析直接复用 weibo.ts 的 parseMedia，保证「浏览」与「抓取」看到的是同一批地址。
 *
 * 注意：两个接口都要求登录态。未登录时接口返回 ok:-100 并附带登录跳转地址，
 * apiGet 已经把这种形态归一成 needLogin，界面上据此引导去扫码。
 */
import { join } from 'node:path'
import type { FeedPage, FeedPost, QuickSaveRequest, QuickSaveResult } from '../../shared/types'
import { getSettings } from '../store/settings'
import { downloadFile } from './http'
import {
  apiGet,
  guessExtension,
  parseMedia,
  parseWeiboDate,
  stripHtml,
  upgradeImageUrl,
  WeiboApiError
} from './weibo'

/** 微博原始结构，字段多变且不保证存在 */
type Raw = Record<string, any>

/** 推荐流容器 ID：102803 是「热门推荐」分类 */
const RECOMMEND_CONTAINER = '102803'
/** 每次拉取条数，与网页端首屏接近 */
const PAGE_COUNT = 20

/** 视频直链常给 http，渲染层是本地页面，统一升到 https 避免被混合内容策略拦掉 */
function toHttps(url: string): string {
  return /^http:\/\//i.test(url) ? url.replace(/^http:/i, 'https:') : url
}

/**
 * 把一条原始微博转成界面可直接渲染的结构。
 *
 * 媒体回落规则与爬虫一致：自身没有媒体时才用 retweeted_status 的，
 * 同时把原博主昵称带上，界面显示「转发自 @xxx」。
 *
 * 导出给「我的微博」复用：列表结构与浏览页完全一致，避免两处各写一套解析。
 */
export function toFeedPost(mblog: Raw): FeedPost | null {
  const id = String(mblog.idstr ?? mblog.id ?? '')
  if (!id) return null

  const user = (mblog.user ?? {}) as Raw
  const own = parseMedia(mblog)
  let images = own.images.map((img) => toHttps(img.url))
  let rawVideo = own.video
  let mediaFromRetweet = false
  let retweetedFrom: string | undefined

  const retweeted = mblog.retweeted_status as Raw | undefined
  if (retweeted) {
    const name = String(retweeted.user?.screen_name ?? '').trim()
    if (name) retweetedFrom = name
    // 只有自身既没图也没视频原片时才回落到被转发微博
    if (images.length === 0 && !rawVideo?.url) {
      const inner = parseMedia(retweeted)
      if (inner.images.length > 0 || inner.video?.url) {
        images = inner.images.map((img) => toHttps(img.url))
        rawVideo = inner.video
        mediaFromRetweet = true
      }
    }
  }

  // 视频地址常为 http，统一升到 https；只有拿到播放地址才算有效视频（封面单独存在时不算）
  const video: FeedPost['video'] = rawVideo?.url
    ? {
        url: toHttps(rawVideo.url),
        cover: rawVideo.cover ? toHttps(rawVideo.cover) : undefined,
        duration: rawVideo.duration
      }
    : undefined

  return {
    id,
    createdAt: parseWeiboDate(String(mblog.created_at ?? '')).getTime(),
    text: stripHtml(String(mblog.text_raw ?? mblog.text ?? '')),
    user: {
      uid: String(user.idstr ?? user.id ?? ''),
      name: String(user.screen_name ?? '').trim(),
      avatar: user.profile_image_url ? upgradeImageUrl(String(user.profile_image_url)) : undefined
    },
    images,
    video,
    reposts: Number(mblog.reposts_count ?? 0),
    comments: Number(mblog.comments_count ?? 0),
    attitudes: Number(mblog.attitudes_count ?? 0),
    retweetedFrom,
    mediaFromRetweet,
    isLongText: Boolean(mblog.isLongText)
  }
}

/**
 * 关注流。
 * cursor 为空代表第一页（用 since_id=0 拉最新）；之后用上一页的 max_id 往前翻。
 */
export async function fetchFollowFeed(cursor?: string): Promise<FeedPage> {
  const query = cursor
    ? `max_id=${encodeURIComponent(cursor)}&count=${PAGE_COUNT}`
    : `since_id=0&count=${PAGE_COUNT}`

  const data = await apiGet(`/ajax/feed/friendstimeline?${query}`)
  const list = (data.statuses ?? []) as Raw[]
  const posts = list.map(toFeedPost).filter((p): p is FeedPost => p !== null)

  // max_id_str 比 max_id 安全：微博 ID 已超出 JS 安全整数范围，用字符串避免精度丢失
  const next = String(data.max_id_str ?? data.max_id ?? '')
  return { posts, cursor: next, hasMore: posts.length > 0 && Boolean(next) }
}

/**
 * 推荐流（热门推荐）。
 * 移动端卡片接口，cursor 是页码，返回的 cards 里 card_type=9 的才带 mblog。
 */
export async function fetchRecommendFeed(cursor?: string): Promise<FeedPage> {
  const page = Math.max(1, Math.trunc(Number(cursor ?? '1')) || 1)
  const url = `https://m.weibo.cn/api/container/getIndex?containerid=${RECOMMEND_CONTAINER}&page=${page}&openApp=0`

  // 移动端接口必须带 m.weibo.cn 的 Referer，用 weibo.com 会被当成跨站
  const data = await apiGet(url, 20000, 'https://m.weibo.cn/')
  const cards = (data.data?.cards ?? []) as Raw[]

  const posts: FeedPost[] = []
  for (const card of cards) {
    const mblog = card?.mblog as Raw | undefined
    if (!mblog) continue
    const post = toFeedPost(mblog)
    if (post) posts.push(post)
  }

  return { posts, cursor: String(page + 1), hasMore: cards.length > 0 }
}

/** 统一入口，按 kind 分派。界面只需要调这一个 */
export async function fetchFeed(kind: 'follow' | 'recommend', cursor?: string): Promise<FeedPage> {
  return kind === 'recommend' ? fetchRecommendFeed(cursor) : fetchFollowFeed(cursor)
}

/** 去掉 Windows 文件名非法字符，并压掉首尾空格 */
function safeName(input: string): string {
  const cleaned = String(input ?? '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/[\r\n\t]/g, ' ')
    .trim()
  return cleaned.slice(0, 40) || 'weibo'
}

/**
 * Alt+左键快速保存：只存点中的那一个媒体。
 *
 * 文件平铺在「快速保存」目录下，命名 `昵称_微博ID_序号.扩展名`，
 * 同一媒体重复保存会命中已存在的文件直接跳过，不会重复下载。
 */
export async function quickSave(req: QuickSaveRequest): Promise<QuickSaveResult> {
  const url = String(req?.url ?? '').trim()
  if (!/^https?:\/\//i.test(url)) throw new WeiboApiError('媒体地址不合法，无法保存')

  const settings = await getSettings()
  const root = settings.browsing.quickSaveRoot
  if (!root) throw new WeiboApiError('请先在设置里配置「快速保存」目录')

  const kind = req.kind === 'video' ? 'video' : 'image'
  const ext = guessExtension(url, kind === 'video' ? 'mp4' : 'jpg')
  const seq = String(Math.max(1, Math.trunc(Number(req.seq) || 1))).padStart(2, '0')
  const dest = join(root, `${safeName(req.screenName)}_${safeName(req.postId)}_${seq}.${ext}`)

  // 视频 CDN 认 weibo.com 的 Referer，图床认移动端的，两者分别给
  const referer = kind === 'video' ? 'https://weibo.com/' : 'https://m.weibo.cn/'
  const result = await downloadFile(url, dest, { referer })

  return { ok: true, path: dest, skipped: result.skipped }
}
