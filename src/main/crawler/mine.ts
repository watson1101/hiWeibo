/**
 * 我的微博：列表 + 删除
 *
 * 两个接口的实测结论（2026-12-24 真机验证）：
 * - 列表：`weibo.com/ajax/statuses/mymblog?uid=<自己>&page=N`，与爬虫抓任意博主同一条通路，
 *   返回结构一致，所以直接复用 feed.ts 的 toFeedPost，界面渲染与浏览页保持完全一致。
 * - 删除：`POST weibo.com/ajax/statuses/destroy`，body 为 `id=<微博id>`，
 *   必须带 `x-xsrf-token`。不带会直接 403 `{"ok":0,"message":"invalid csrf token"}`；
 *   带对了但 id 不存在则返回 `{"ok":0,"message":"该微博不存在","error_code":20101}`。
 *
 * XSRF-TOKEN 有三个坑，都在这里吸收掉：
 * 1. 它的 domain 是 `weibo.com`（不带前导点），用 `cookies.get({ domain: '.weibo.com' })` 查不到，
 *    必须按 URL 查：`{ url: 'https://weibo.com/' }`。
 * 2. 它不是随 HTTP 响应头 Set-Cookie 下发的，而是 weibo.com 页面里的脚本写进 cookie 的，
 *    所以冷启动或 cookie 被清后，必须真实加载一次页面才会出现 —— 见 bootstrapToken()。
 * 3. 它会随会话失效（返回 invalid csrf token），因此删除时允许强制刷新一次再重试。
 *
 * 删除严格逐条进行，每条都经过 rate-limit 的 gated()，天然满足「每个请求之间随机间隔 0.5–1.5s」，
 * 不会出现并发删除导致的风控突发。
 */
import { BrowserWindow } from 'electron'
import type {
  BatchDeleteResult,
  DeletePostResult,
  DeleteProgress,
  FeedPage,
  FeedPost
} from '../../shared/types'
import { checkLogin, weiboSession } from './auth'
import { toFeedPost } from './feed'
import { fetchJson } from './http'
import { apiGet, WeiboApiError } from './weibo'

type Raw = Record<string, any>

/** XSRF-TOKEN 只挂在 weibo.com 这个域上，查询与请求都必须用这个 URL */
const TOKEN_URL = 'https://weibo.com/'

/** 进程内缓存，避免每翻一页、每删一条都多跑一次 token 探测或登录校验 */
let tokenCache = ''
let uidCache = ''

/**
 * 账号切换 / 退出登录后调用，丢掉可能已失效的缓存。
 * 不清的话会出现「换了号还在删旧号微博」这种事故。
 */
export function resetMineCache(): void {
  tokenCache = ''
  uidCache = ''
}

/** 从 cookie 里读 XSRF-TOKEN；cookie 值是 URL 编码的，用之前必须解码 */
async function readToken(): Promise<string> {
  const cookies = await weiboSession().cookies.get({ url: TOKEN_URL })
  const found = cookies.find((c) => c.name === 'XSRF-TOKEN')
  return found ? decodeURIComponent(found.value) : ''
}

/**
 * 冷启动时 token 还不存在：开一个隐藏窗口真实加载一次 weibo.com，
 * 页面脚本跑起来后 cookie 就写进去了。加载完立刻销毁，不打扰用户。
 */
async function bootstrapToken(): Promise<string> {
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      partition: 'persist:weibo',
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  try {
    await win.loadURL(TOKEN_URL).catch(() => undefined)
    // 页面脚本是异步写入的，轮询几次比固定 sleep 更稳
    for (let i = 0; i < 20; i++) {
      const token = await readToken()
      if (token) return token
      await new Promise((resolve) => setTimeout(resolve, 300))
    }
    return ''
  } finally {
    win.destroy()
  }
}

/** 取删除 / 发博所需的 csrf token；force 用于 token 失效后的强制刷新 */
export async function ensureXsrfToken(force = false): Promise<string> {
  if (!force && tokenCache) return tokenCache
  let token = await readToken()
  if (!token) token = await bootstrapToken()
  if (!token) {
    throw new WeiboApiError('拿不到微博的删除令牌（XSRF-TOKEN），请重新登录微博后再试', true)
  }
  tokenCache = token
  return token
}

/** 取自己的 UID：删除/列表都要用，成功后缓存 */
async function myUid(): Promise<string> {
  if (uidCache) return uidCache
  const state = await checkLogin()
  if (!state.loggedIn || !state.uid) {
    throw new WeiboApiError('请先登录微博，再查看「我的微博」', true)
  }
  uidCache = state.uid
  return uidCache
}

/**
 * 拉一页自己的微博，按发布时间倒序（接口原生顺序）。
 * cursor 是页码，从 1 开始；返回空页即代表到底了。
 */
export async function fetchMyPosts(cursor?: string): Promise<FeedPage> {
  const uid = await myUid()
  const page = Math.max(1, Math.trunc(Number(cursor ?? '1')) || 1)
  const data = await apiGet(
    `/ajax/statuses/mymblog?uid=${uid}&page=${page}&feature=0&since_id=&close_comment=0`
  )
  const list = (data.data?.list ?? []) as Raw[]
  const posts = list.map(toFeedPost).filter((p): p is FeedPost => p !== null)
  return { posts, cursor: String(page + 1), hasMore: posts.length > 0 }
}

/**
 * 删除一条自己的微博。
 *
 * 注意：这里**不能**再套一层 gated()。fetchJson → fetchText 内部已经走了一次
 * rate-limit 闸门，外面再包一层会变成「自己等自己」，整个队列永久死锁。
 * 单层的 gated() 已经保证每条删除请求之间都有 0.5–1.5s 的随机间隔。
 */
export async function destroyPost(id: string): Promise<DeletePostResult> {
  const postId = String(id ?? '').trim()
  if (!/^\d{5,25}$/.test(postId)) return { id: postId, ok: false, error: '微博 ID 不合法' }

  // retries 固定 1：删除是写操作，重试可能把「已删成功但响应超时」误判成「该微博不存在」
  const send = async (token: string): Promise<Raw> =>
    fetchJson<Raw>('https://weibo.com/ajax/statuses/destroy', {
      method: 'POST',
      referer: 'https://weibo.com/',
      timeoutMs: 20000,
      retries: 1,
      body: `id=${encodeURIComponent(postId)}`,
      extraHeaders: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-XSRF-TOKEN': token
      }
    })

  let data = await send(await ensureXsrfToken())
  // token 过期时刷新一次再试，这是实测里最常见的失败形态
  if (/csrf/i.test(String(data?.message ?? ''))) {
    data = await send(await ensureXsrfToken(true))
  }

  const ok = data?.ok === 1 || data?.ok === '1'
  return ok ? { id: postId, ok: true } : { id: postId, ok: false, error: String(data?.message ?? '删除失败') }
}

/**
 * 批量删除：严格逐条、串行执行。
 *
 * 每条的进度通过 onProgress 回调推给界面（主进程再转发成 IPC 事件），
 * 一旦撞上登录失效或被风控，立即停下并返回已处理的部分结果 —— 继续硬删只会让账号更危险。
 */
export async function destroyPosts(
  ids: string[],
  onProgress?: (progress: DeleteProgress) => void
): Promise<BatchDeleteResult> {
  const queue = ids.map((id) => String(id).trim()).filter(Boolean)
  const failed: DeletePostResult[] = []
  let deleted = 0
  let aborted = false

  for (let i = 0; i < queue.length; i++) {
    const id = queue[i]
    let result: DeletePostResult
    try {
      result = await destroyPost(id)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      result = { id, ok: false, error: message }
      failed.push(result)
      onProgress?.({ done: i + 1, total: queue.length, id, ok: false, error: message })
      // 登录失效 / 风控 / token 拿不到：后续必然全失败，直接中止
      if (/登录|频繁|拥堵|csrf|令牌/i.test(message)) {
        aborted = true
        break
      }
      continue
    }

    if (result.ok) deleted++
    else failed.push(result)
    onProgress?.({ done: i + 1, total: queue.length, id, ok: result.ok, error: result.error })
  }

  return { total: queue.length, deleted, failed, aborted }
}
