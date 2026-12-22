import { fetchJson, fetchText } from './http'
import type { UserSearchItem } from '../../shared/types'

type Raw = Record<string, any>

export interface WeiboImage {
  url: string
  pid?: string
}

export interface WeiboVideo {
  url?: string
  cover?: string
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

async function apiGet(path: string, timeoutMs = 20000): Promise<Raw> {
  const url = path.startsWith('http') ? path : `https://weibo.com${path}`

  let data: Raw
  try {
    data = await fetchJson<Raw>(url, { timeoutMs, referer: 'https://weibo.com/' })
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    if (/请登录|登录后|signin|passport|403/i.test(message)) {
      throw new WeiboApiError('微博接口要求登录，请先登录后再抓取', true)
    }
    throw new WeiboApiError(message)
  }

  if (!data || (data.ok !== 1 && data.ok !== '1')) {
    const msg = String(data?.message ?? data?.msg ?? '接口返回异常')
    throw new WeiboApiError(msg, /登录|登陆|验证|频繁|拥堵/.test(msg))
  }
  return data
}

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

function parseMedia(mblog: Raw): { images: WeiboImage[]; video?: WeiboVideo } {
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

  const pageInfo = mblog.page_info as Raw | undefined
  let video: WeiboVideo | undefined
  if (pageInfo && (pageInfo.type === 'video' || pageInfo.media_info)) {
    const media = (pageInfo.media_info ?? {}) as Raw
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

function parseMblog(mblog: Raw): WeiboPost | null {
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

export async function fetchStatuses(uid: string, page: number): Promise<StatusPage> {
  const data = await apiGet(
    `/ajax/statuses/mymblog?uid=${uid}&page=${page}&feature=0&since_id=&close_comment=0`
  )
  const list = (data.data?.list ?? []) as Raw[]
  const posts = list.map(parseMblog).filter((p): p is WeiboPost => p !== null)
  const total = Number(data.data?.total ?? NaN)

  return { posts, total: Number.isFinite(total) ? total : undefined }
}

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