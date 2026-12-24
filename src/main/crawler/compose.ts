/**
 * 发微博
 *
 * 接口（2026-12 实测）：
 * - 发文字：`POST https://weibo.com/ajax/statuses/update`
 *   body: `content=<正文>&visible=0`，必须带 `X-XSRF-TOKEN`（与删除接口同一个 token）
 *   成功返回 `{"ok":1,"data":{"id":"...","text":"..."}}`，失败返回 `ok:0` + `message`
 * - 发图片：`weibo.com/ajax/upload/image` 不存在（实测 404），真实上传走图床域名
 *   `POST https://picupload.weibo.com/interface/pic_upload.php?...`，body 直接放图片二进制，
 *   拿到 pid 后再把 `pic_id=<pid1,pid2>` 一起提交给 update 接口
 * - 只发图不写字是允许的（网页端也支持），所以「正文为空」只有在一张图都没有时才算错误
 * - 小尾巴：微博的「来自 XXX」由服务端根据 source 应用标识决定。接口虽然接受 source 参数，
 *   但普通 cookie 会话没有备案应用，服务端会忽略它并回落到默认标识（网页端是「微博 weibo.com」）。
 *   因此这里照传 source，但不承诺生效 —— 返回结果里如实带回服务端实际使用的 source。
 *
 * 所有请求都走 http.ts 的全局闸门，因此发布与抓取共享同一套 0.5–1.5s 随机间隔，
 * 不会因为「连点发微博」而形成突发请求。
 */
import type { PublishRequest, PublishResult } from '../../shared/types'
import { checkLogin } from './auth'
import { fetchJson } from './http'
import { ensureXsrfToken } from './mine'

type Raw = Record<string, any>

/** 正文长度上限：微博正文（含话题、@）限制 2000 字，超出直接本地拦下来 */
export const MAX_CONTENT_LENGTH = 2000
/** 单条微博最多 9 张图 */
export const MAX_IMAGES = 9

/** 可见性取值：0 公开、1 仅自己可见、6 好友圈 */
export type VisibleScope = 0 | 1 | 6

/** 把接口返回的失败信息整理成一句能看懂的话 */
function explain(data: Raw): string {
  const message = String(data?.message ?? '').trim()
  if (/csrf/i.test(message)) return '登录令牌已失效，请重新登录微博后再发'
  if (/登录|newlogin/i.test(message)) return '登录态已失效，请重新登录微博'
  if (/频繁|操作过快|太快/i.test(message)) return '操作过于频繁，请稍后再发'
  if (/敏感|违规|审核/i.test(message)) return `内容未通过校验：${message}`
  if (message) return message
  const code = data?.error_code ?? data?.errno
  return code ? `发布失败（错误码 ${code}）` : '发布失败'
}

/**
 * 发布一条微博。
 *
 * 逐字段说明为什么这么传：
 * - content 用 URLSearchParams 编码，中文、#话题#、@昵称、emoji 都能安全通过
 * - visible 显式传，避免服务端沿用上一次的选择导致「只想自己看」的草稿被公开
 * - source 只是尝试，服务端不接受就回落，返回值里会带回真实生效的标识
 */
export async function publishWeibo(req: PublishRequest): Promise<PublishResult> {
  const content = String(req?.content ?? '')
  const pics = Array.isArray(req?.images) ? req.images.filter(Boolean) : []
  // 微博支持「只发图」，所以空正文只要带了图片就是合法的
  if (!content.trim() && pics.length === 0) return { ok: false, error: '微博内容不能为空' }
  if (content.length > MAX_CONTENT_LENGTH) {
    return { ok: false, error: `正文最多 ${MAX_CONTENT_LENGTH} 字，当前 ${content.length} 字` }
  }
  if (pics.length > MAX_IMAGES) {
    return { ok: false, error: `最多只能发 ${MAX_IMAGES} 张图，当前 ${pics.length} 张` }
  }

  const token = await ensureXsrfToken()

  const body = new URLSearchParams()
  body.set('content', content)
  body.set('visible', String(req?.visible ?? 0))
  if (req?.source) body.set('source', String(req.source))
  // 图片先逐张上传拿 pid，再随正文一起提交
  if (pics.length > 0) {
    const pids: string[] = []
    for (const file of pics) {
      const pid = await uploadImage(file, token)
      pids.push(pid)
    }
    body.set('pic_id', pids.join(','))
  }

  const data = await fetchJson<Raw>('https://weibo.com/ajax/statuses/update', {
    method: 'POST',
    referer: 'https://weibo.com/',
    timeoutMs: 30000,
    // 发博是写操作，不重试：重试可能重复发出一条
    retries: 1,
    body: body.toString(),
    extraHeaders: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'X-XSRF-TOKEN': token
    }
  })

  if (data?.ok === 1 || data?.ok === '1') {
    const created = data?.data ?? {}
    const id = String(created?.id ?? created?.idstr ?? '')
    return {
      ok: true,
      id,
      // 服务端实际使用的来源标识，用来确认小尾巴有没有生效
      source: String(created?.source ?? ''),
      url: id ? `https://weibo.com/${String(created?.user?.id ?? '')}/${id}` : undefined
    }
  }

  // token 过期是实测里最常见的失败形态，刷新一次再发
  if (/csrf/i.test(String(data?.message ?? ''))) {
    const fresh = await ensureXsrfToken(true)
    const retry = await fetchJson<Raw>('https://weibo.com/ajax/statuses/update', {
      method: 'POST',
      referer: 'https://weibo.com/',
      timeoutMs: 30000,
      retries: 1,
      body: body.toString(),
      extraHeaders: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-XSRF-TOKEN': fresh
      }
    })
    if (retry?.ok === 1 || retry?.ok === '1') {
      const created = retry?.data ?? {}
      const id = String(created?.id ?? created?.idstr ?? '')
      return { ok: true, id, source: String(created?.source ?? '') }
    }
    return { ok: false, error: explain(retry) }
  }

  return { ok: false, error: explain(data) }
}

/**
 * 上传一张图片，返回微博图床的 pid。
 *
 * 接口走图床专用域名 `picupload.weibo.com/interface/pic_upload.php`（weibo.com/ajax 下没有上传路径，实测 404）。
 * 传参方式不是 multipart，而是：
 * - query 里带 `data=1&p=1&app=miniblog&s=json&file_source=1&url=weibo.com/u/<uid>&nick=@<昵称>`
 * - body 直接放图片原始二进制
 *
 * 返回形如：
 * `{"code":"A00006","data":{"count":1,"pics":{"pic_1":{"pid":"..."}},"data":"<base64 的 JSON>"}}`
 * pid 优先从 pics 里取；个别情况只给 base64 的 data 字段，再解一层兜底。
 */
export async function uploadImage(filePath: string, token: string): Promise<string> {
  const { readFile } = await import('node:fs/promises')
  const buffer = await readFile(filePath)

  // url / nick 不是必须，但带上更贴近网页端行为，减少被判定为异常请求的概率
  const state = await checkLogin()
  const uid = state.uid ?? ''
  const nick = state.screenName ? `@${state.screenName}` : ''

  const qs = new URLSearchParams({
    data: '1',
    p: '1',
    url: uid ? `weibo.com/u/${uid}` : '',
    markpos: '1',
    nick,
    marks: '0',
    app: 'miniblog',
    s: 'json',
    pri: 'null',
    file_source: '1'
  })

  const data = await fetchJson<Raw>(
    `https://picupload.weibo.com/interface/pic_upload.php?${qs.toString()}`,
    {
      method: 'POST',
      referer: 'https://weibo.com/',
      timeoutMs: 90000,
      retries: 1,
      body: buffer as unknown as string,
      extraHeaders: {
        'Content-Type': 'application/octet-stream',
        'X-XSRF-TOKEN': token
      }
    }
  )

  const pics = data?.data?.pics
  let pid = String(pics?.pic_1?.pid ?? pics?.pic?.pid ?? data?.data?.pic_id ?? '')

  // 兜底：pics 没给时，data.data 里是一段 base64 的 JSON
  if (!pid && typeof data?.data?.data === 'string') {
    try {
      const decoded = JSON.parse(Buffer.from(data.data.data, 'base64').toString('utf8')) as Raw
      pid = String(decoded?.pics?.pic_1?.pid ?? decoded?.pics?.[0]?.pid ?? '')
    } catch {
      pid = ''
    }
  }

  if (!pid) throw new Error(`图片上传失败：${data?.message ?? data?.code ?? '未返回 pid'}`)
  return pid
}
