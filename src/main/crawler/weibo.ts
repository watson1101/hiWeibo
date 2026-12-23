/**
 * 微博接口解析层
 *
 * 职责：把微博返回的 JSON / HTML 转成程序内部结构，不负责发请求的重试与限速（那是 http.ts 的事）。
 *
 * 三个容易踩的坑，都在这里集中处理：
 * 1. 图片有新旧两套结构：移动端是 pics[]，桌面版是 pic_ids[] + pic_infos{}，必须都支持
 * 2. 视频地址有多个档位且带时效签名，要按优先级挑一个能用的
 * 3. 转发微博的媒体在 retweeted_status 里，自身为空的要回落到被转发内容
 */
import { fetchJson, fetchText } from './http'
import type { UserSearchItem } from '../../shared/types'

/** 微博返回结构的原始形态：字段多变且不保证存在，统一按 any 处理 */
type Raw = Record<string, any>

export interface WeiboImage {
  /** 已升级为原图规格的地址 */
  url: string
  /** 图片 ID，可用于去重与排查 */
  pid?: string
}

export interface WeiboVideo {
  /** 视频原片地址，部分内容只有封面没有原片 */
  url?: string
  cover?: string
  /** 时长（秒） */
  duration?: number
}

export interface WeiboPost {
  postId: string
  bid?: string
  createdAt: Date
  text: string
  reposts: number
  comments: number
  attitudes: number
  images: WeiboImage[]
  video?: WeiboVideo
  isRetweet: boolean
  /** 转发场景下，媒体取自被转发微博 */
  mediaFromRetweet: boolean
  isLongText: boolean
}

export interface WeiboProfile {
  uid: string
  screenName: string
  avatar?: string
  followers?: number
  statuses?: number
  description?: string
}

export interface ResolvedTarget {
  uid: string
  screenName: string
  profile: WeiboProfile
}

export class WeiboApiError extends Error {
  readonly needLogin: boolean

  constructor(message: string, needLogin = false) {
    super(message)
    this.name = 'WeiboApiError'
    this.needLogin = needLogin
  }
}

const MONTHS: Record<string, number> = {
  Jan: 0,
  Feb: 1,
  Mar: 2,
  Apr: 3,
  May: 4,
  Jun: 5,
  Jul: 6,
  Aug: 7,
  Sep: 8,
  Oct: 9,
  Nov: 10,
  Dec: 11
}

/** 解析 "Wed Dec 17 10:00:00 +0800 2026" 这类微博时间戳 */
export function parseWeiboDate(input: string): Date {
  const text = String(input ?? '').trim()
  const m = /^[A-Za-z]{3} ([A-Za-z]{3}) (\d{1,2}) (\d{2}):(\d{2}):(\d{2}) ([+-])(\d{2})(\d{2}) (\d{4})$/.exec(
    text
  )
  if (!m) {
    const fallback = new Date(text)
    return Number.isNaN(fallback.getTime()) ? new Date() : fallback
  }
  const [, mon, day, hh, mm, ss, sign, offHour, offMin, year] = m
  const offsetMinutes = (sign === '-' ? -1 : 1) * (Number(offHour) * 60 + Number(offMin))
  const utc = Date.UTC(
    Number(year),
    MONTHS[mon] ?? 0,
    Number(day),
    Number(hh),
    Number(mm),
    Number(ss)
  )
  return new Date(utc - offsetMinutes * 60000)
}

/**
 * 去掉 HTML 标签并还原常见实体。
 * 微博正文常带 <a> 话题链接和 <br>，入库前统一转成纯文本。
 */
export function stripHtml(html: string): string {
  return String(html ?? '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim()
}

const SIZE_SEGMENT = /\/(orj1080|orj360|mw2000|mw1024|mw690|bmiddle|thumb150|thumb300|thumbnail|small|wap180|large|original|crop\.[0-9.]+)\//

/** 把缩略图地址升级为原图地址（新浪图床 /large/ 即博主上传的原图） */
export function upgradeImageUrl(url: string): string {
  const raw = String(url ?? '').trim()
  if (!raw) return ''
  if (SIZE_SEGMENT.test(raw)) return raw.replace(SIZE_SEGMENT, '/large/')
  return raw
}

/** 从 URL 路径推断扩展名，只接受媒体类后缀，其它一律用兜底值 */
export function guessExtension(url: string, fallback = 'jpg'): string {
  try {
    const pathname = new URL(url).pathname
    const m = /\.([A-Za-z0-9]{2,5})$/.exec(pathname)
    if (m) {
      const ext = m[1].toLowerCase()
      if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'mp4', 'mov', 'm4v'].includes(ext)) return ext
    }
  } catch {
    /* 非法 URL，用兜底 */
  }
  return fallback
}

/**
 * 从用户输入里提取 UID。
 * 支持纯数字、weibo.com/u/{uid}、weibo.com/{uid}、m.weibo.cn/u/{uid}、?uid={uid} 等形态，
 * 全部不匹配时返回 null，由调用方给出「请输入 UID 或主页链接」的提示。
 */
export function extractUid(input: string): string | null {
  const text = String(input ?? '').trim()
  if (/^\d{5,20}$/.test(text)) return text

  const patterns = [
    /weibo\.c(?:n|om)\/u\/(\d{5,20})/i,
    /weibo\.c(?:n|om)\/profile\/(\d{5,20})/i,
    /m\.weibo\.cn\/u\/(\d{5,20})/i,
    /[?&]uid=(\d{5,20})/i,
    /weibo\.c(?:n|om)\/(\d{10,20})(?:[/?#]|$)/i
  ]
  for (const p of patterns) {
    const m = p.exec(text)
    if (m) return m[1]
  }
  return null
}

/**
 * 统一封装 web 端 ajax 接口。
 *
 * 关键是把各种失败形态归一：
 * - 网络层报错里出现「请登录 / 403 / passport」→ 标记 needLogin，界面据此引导去登录
 * - 业务层 ok !== 1 → 用接口给的 message 作为错误信息，并根据关键字判断是否属于风控/登录问题
 * 这样上层只需要判断 error.needLogin，不需要理解微博的各种错误码。
 *
 * referer 参数用于移动端接口（m.weibo.cn），桌面版接口才带 weibo.com 的 Referer。
 */
export async function apiGet(
  path: string,
  timeoutMs = 20000,
  referer = 'https://weibo.com/'
): Promise<Raw> {
  const url = path.startsWith('http') ? path : `https://weibo.com${path}`

  let data: Raw
  try {
    data = await fetchJson<Raw>(url, { timeoutMs, referer })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (/请登录|登录后|signin|passport|403/i.test(message)) {
      throw new WeiboApiError('微博接口要求登录，请先登录后再抓取', true)
    }
    throw new WeiboApiError(message)
  }

  if (!data || (data.ok !== 1 && data.ok !== '1')) {
    // 微博未登录时不一定给 message，而是给一个 login/signin 的跳转 url，两处一起看
    const rawMsg = String(data?.message ?? data?.msg ?? '')
    const hint = `${rawMsg} ${String(data?.url ?? '')}`
    const needLogin = /登录|登陆|验证|频繁|拥堵|signin|login/i.test(hint)
    throw new WeiboApiError(
      rawMsg || (needLogin ? '微博接口要求登录，请先登录后再试' : '接口返回异常'),
      needLogin
    )
  }
  return data
}

/** 把用户输入（UID 或主页链接）解析成确定的目标博主，顺带把昵称取回来 */
export async function resolveTarget(input: string): Promise<ResolvedTarget> {
  const uid = extractUid(input)
  if (!uid) {
    throw new WeiboApiError(
      '请输入数字 UID 或博主主页链接（例如 https://weibo.com/u/1234567890）。不知道 UID 可以用「搜昵称」按名字查。'
    )
  }
  const profile = await fetchProfile(uid)
  return { uid, screenName: profile.screenName, profile }
}

/** 读取博主资料。用户不存在 / 已注销 / 被限制访问时接口不给 user 字段，据此报错 */
export async function fetchProfile(uid: string): Promise<WeiboProfile> {
  const data = await apiGet(`/ajax/profile/info?uid=${uid}`)
  const user = data.data?.user as Raw | undefined
  if (!user) {
    throw new WeiboApiError(`读取博主信息失败（UID ${uid}），可能账号不存在、已注销或被限制访问`)
  }

  return {
    uid: String(user.id ?? user.idstr ?? uid),
    screenName: String(user.screen_name ?? uid),
    avatar: user.profile_image_url ? upgradeImageUrl(String(user.profile_image_url)) : undefined,
    followers: Number(user.followers_count ?? 0),
    statuses: Number(user.statuses_count ?? 0),
    description: user.description ? stripHtml(String(user.description)) : undefined
  }
}

/**
 * 从一条微博里解析图片与视频。
 *
 * 图片两套结构都要读（历史 bug 就出在只读了 pics[]，导致桌面版接口一张图都拿不到）：
 * - 移动端：mblog.pics[]，每项有 large / largest / url
 * - 桌面版：mblog.pic_ids[] 给顺序，mblog.pic_infos{pid} 给地址
 * 用 seen 集合去重，因为两套结构可能同时存在同一张图。
 *
 * 导出给信息流（feed.ts）复用：浏览用的结构与爬取用的完全一致。
 */
export function parseMedia(mblog: Raw): { images: WeiboImage[]; video?: WeiboVideo } {
  const images: WeiboImage[] = []
  const seen = new Set<string>()

  const push = (url: string, pid?: string): void => {
    const normalized = upgradeImageUrl(url)
    if (!normalized || seen.has(normalized)) return
    seen.add(normalized)
    images.push({ url: normalized, pid })
  }

  // 旧结构：pics[]（移动端接口）
  for (const pic of (mblog.pics ?? []) as Raw[]) {
    push(
      String(pic?.large?.url ?? pic?.largest?.url ?? pic?.url ?? ''),
      pic?.pid ? String(pic.pid) : undefined
    )
  }

  // 新结构：pic_ids[] + pic_infos{}（桌面版接口）
  const infos = mblog.pic_infos as Record<string, Raw> | undefined
  if (infos && typeof infos === 'object') {
    const ids = Array.isArray(mblog.pic_ids) ? (mblog.pic_ids as string[]) : Object.keys(infos)
    for (const id of ids) {
      const info = infos[String(id)]
      if (!info) continue
      push(
        String(info.largest?.url ?? info.large?.url ?? info.bmiddle?.url ?? info.thumbnail?.url ?? ''),
        info.pid ? String(info.pid) : String(id)
      )
    }
  }

  // 视频：只有 page_info.type 为 video 或带 media_info 才是视频微博
  const pageInfo = mblog.page_info as Raw | undefined
  let video: WeiboVideo | undefined
  if (pageInfo && (pageInfo.type === 'video' || pageInfo.media_info)) {
    const media = (pageInfo.media_info ?? {}) as Raw
    // 按清晰度从高到低挑，第一个可用的即目标；排序依据是微博实际下发字段
    const candidates = [
      media.mp4_1080p_mp4,
      media.mp4_720p_mp4,
      media.mp4_hd_url,
      media.stream_url_hd,
      media.stream_url,
      media.mp4_sd_url,
      media.mp4_ld_mp4
    ]
    const url = candidates.find((u) => typeof u === 'string' && /^https?:\/\//.test(u)) as
      | string
      | undefined
    const cover = upgradeImageUrl(
      String(pageInfo.page_pic?.url ?? media.big_pic_info?.pic_big?.url ?? '')
    )
    if (url || cover) {
      video = { url, cover: cover || undefined, duration: Number(media.duration ?? 0) || undefined }
    }
  }

  return { images, video }
}

/**
 * 把一条原始微博转成内部结构，解析失败（缺 idstr）时返回 null 由上层过滤。
 *
 * 转发逻辑：自身没有媒体时才回落到 retweeted_status，
 * 因为「我的转发+评论」这类内容自己的图其实是配图，不应该被原微博覆盖。
 *
 * 导出给 feed.ts 复用，保证浏览与抓取两条链路解析口径一致。
 */
export function parseMblog(mblog: Raw): WeiboPost | null {
  const postId = String(mblog.idstr ?? mblog.id ?? '')
  if (!postId) return null

  const own = parseMedia(mblog)
  const retweeted = mblog.retweeted_status as Raw | undefined
  const isRetweet = Boolean(retweeted)

  let images = own.images
  let video = own.video
  let mediaFromRetweet = false

  if (isRetweet && images.length === 0 && !video) {
    const rt = parseMedia(retweeted as Raw)
    if (rt.images.length > 0 || rt.video) {
      images = rt.images
      video = rt.video
      mediaFromRetweet = true
    }
  }

  return {
    postId,
    bid: mblog.bid ? String(mblog.bid) : undefined,
    createdAt: parseWeiboDate(String(mblog.created_at ?? '')),
    text: stripHtml(String(mblog.text_raw ?? mblog.text ?? '')),
    reposts: Number(mblog.reposts_count ?? 0),
    comments: Number(mblog.comments_count ?? 0),
    attitudes: Number(mblog.attitudes_count ?? 0),
    images,
    video,
    isRetweet,
    mediaFromRetweet,
    isLongText: Boolean(mblog.isLongText)
  }
}

export interface StatusPage {
  posts: WeiboPost[]
  total?: number
}

/**
 * 拉取某一页微博列表。
 * feature=0 表示「原创+转发全部」，close_comment=0 保持默认评论设置，与网页端请求一致。
 * total 只有第一页才有意义，用于估算翻页上限。
 */
export async function fetchStatuses(uid: string, page: number): Promise<StatusPage> {
  const data = await apiGet(
    `/ajax/statuses/mymblog?uid=${uid}&page=${page}&feature=0&since_id=&close_comment=0`
  )
  const list = (data.data?.list ?? []) as Raw[]
  const posts = list.map(parseMblog).filter((p): p is WeiboPost => p !== null)
  const total = Number(data.data?.total ?? NaN)

  return { posts, total: Number.isFinite(total) ? total : undefined }
}

/**
 * 取长文正文（isLongText 为 true 的微博，列表接口只给截断后的 text）。
 * 失败返回空串而不是抛错：正文缺失不应让整条微博抓取失败，媒体才是主要目标。
 */
export async function fetchLongText(postId: string): Promise<string> {
  try {
    const data = await apiGet(`/ajax/statuses/longtext?id=${postId}`)
    const content = data.data?.longTextContent ?? data.data?.longText
    return content ? stripHtml(String(content)) : ''
  } catch {
    return ''
  }
}

/* ---------------- 按昵称搜索博主 ---------------- */

/** 补全协议头：接口里常给 //wx1.sinaimg.cn/... 这种省略协议的形式 */
function normalizeUrl(input: unknown): string {
  const raw = String(input ?? '').trim()
  if (!raw) return ''
  if (raw.startsWith('//')) return `https:${raw}`
  if (/^https?:\/\//i.test(raw)) return raw
  return `https://${raw}`
}

/** "1.2万" / "1.58亿" / 12345 → 数字 */
function parseCount(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value)
  const text = String(value ?? '').replace(/[,\s]/g, '')
  const m = /([\d.]+)\s*(万|亿)?/.exec(text)
  if (!m) return 0
  const n = Number(m[1])
  if (!Number.isFinite(n)) return 0
  if (m[2] === '万') return Math.round(n * 10000)
  if (m[2] === '亿') return Math.round(n * 100000000)
  return Math.round(n)
}

/**
 * 把搜索结果里的 user 对象转成界面用的候选条目。
 * UID 不合法直接丢弃；粉丝数接口可能给数字也可能给「1.2万」这种字符串，两种都处理。
 */
function toSearchItem(user: Raw): UserSearchItem | null {
  const uid = String(user.id ?? user.idstr ?? '')
  if (!/^\d{5,20}$/.test(uid)) return null
  const followers = Number(user.followers_count ?? 0) || parseCount(user.followers_count_str)
  const verifiedType = Number(user.verified_type ?? 0)
  return {
    uid,
    screenName: String(user.screen_name ?? uid),
    avatar: normalizeUrl(user.profile_image_url ?? user.avatar_hd ?? ''),
    followers: Number.isFinite(followers) ? followers : 0,
    verified: Boolean(user.verified) || verifiedType > 0 || verifiedType === -1,
    description: user.description ? stripHtml(String(user.description)) : undefined
  }
}

/** 递归收集接口结构里所有形如 { user: {...} } 的节点 */
function collectUsers(node: unknown, out: Map<string, UserSearchItem>, depth = 0): void {
  if (!node || typeof node !== 'object' || depth > 8) return
  if (Array.isArray(node)) {
    for (const child of node) collectUsers(child, out, depth + 1)
    return
  }
  const rec = node as Raw
  if (rec.user && typeof rec.user === 'object') {
    const item = toSearchItem(rec.user as Raw)
    if (item && !out.has(item.uid)) out.set(item.uid, item)
  }
  for (const key of ['cards', 'card_group', 'card_group_list']) {
    if (rec[key]) collectUsers(rec[key], out, depth + 1)
  }
}

/** s.weibo.com 用户搜索页的 HTML 兜底解析 */
function collectUsersFromHtml(html: string, out: Map<string, UserSearchItem>): void {
  const blocks = String(html ?? '').split(/<div class="card card-wrap"/).slice(1)
  for (const block of blocks) {
    const uid = /(?:weibo\.com\/u\/|uid=)(\d{5,20})/.exec(block)?.[1]
    if (!uid || out.has(uid)) continue
    const name = /class="name"[^>]*>([\s\S]*?)<\/a>/.exec(block)?.[1]
    const avatar = /<img[^>]+src="([^"]+)"/.exec(block)?.[1]
    const fans = /粉丝[\s\S]{0,12}?([\d.,]+)\s*(万|亿)?/.exec(block)
    const desc = /class="(?:txt|info)"[^>]*>([\s\S]*?)<\/p>/.exec(block)?.[1]
    out.set(uid, {
      uid,
      screenName: stripHtml(name ?? '') || uid,
      avatar: normalizeUrl(avatar ?? ''),
      followers: fans ? parseCount(`${fans[1]}${fans[2] ?? ''}`) : 0,
      description: desc ? stripHtml(desc) : undefined
    })
  }
}

/**
 * 按昵称搜索博主，返回候选列表供界面选择。
 * 优先移动端搜索接口（结构稳定），失败再退回网页版搜索页解析。
 */
export async function searchUsers(keyword: string, limit = 20): Promise<UserSearchItem[]> {
  const q = String(keyword ?? '').trim()
  if (!q) throw new WeiboApiError('请输入要搜索的博主昵称')

  const found = new Map<string, UserSearchItem>()
  let lastError: unknown

  try {
    const containerId = `100103type=3&q=${q}`
    const data = await fetchJson<Raw>(
      `https://m.weibo.cn/api/container/getIndex?containerid=${encodeURIComponent(containerId)}&page_type=searchall`,
      {
        timeoutMs: 20000,
        referer: `https://m.weibo.cn/search?containerid=${encodeURIComponent(containerId)}`
      }
    )
    collectUsers(data?.data?.cards, found)
  } catch (err) {
    lastError = err
  }

  if (found.size === 0) {
    try {
      const html = await fetchText(
        `https://s.weibo.com/user?q=${encodeURIComponent(q)}&Refer=weibo_user`,
        { timeoutMs: 20000, referer: 'https://s.weibo.com/' }
      )
      collectUsersFromHtml(html, found)
    } catch (err) {
      lastError = err
    }
  }

  const list = [...found.values()].slice(0, limit)
  if (list.length === 0) {
    const detail = lastError instanceof Error ? lastError.message : ''
    throw new WeiboApiError(
      `没搜到匹配「${q}」的博主${detail ? `（${detail.slice(0, 80)}）` : ''}。可换个关键词，或直接填 UID / 主页链接。`,
      /登录|signin|403|432/i.test(detail)
    )
  }
  return list
}