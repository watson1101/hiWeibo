/**
 * HTTP 请求与文件下载
 *
 * 职责：
 * - 统一请求头（UA / Referer / 移动端标识），避免各接口各拼一套
 * - 所有真实网络 IO 都包在 rate-limit 的 gated() 里，保证全局串行 + 随机间隔
 * - 下载采用「先写 .part 再 rename」，中断不会留下半截文件被误判为已完成
 *
 * 注意：fetchImpl 由主进程注入为 Electron 的 session.fetch，
 * 请求会自动带上 persist:weibo 分区里的登录 Cookie，无需手动拼 Cookie 头。
 */
import { createWriteStream } from 'node:fs'
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { gated } from './rate-limit'

/** 伪装成桌面版 Chrome，与微博网页端保持一致，降低被识别为爬虫的概率 */
export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/** 默认用 Node 自带 fetch；主进程启动时会替换成 Electron 的 session.fetch */
let fetchImpl: FetchLike = (input, init) => fetch(input, init)

/** 由主进程注入基于 Chromium 网络栈与会话 Cookie 的 fetch（Electron 的 session.fetch） */
export function setFetchImpl(impl: FetchLike): void {
  fetchImpl = impl
}

export interface RequestOptions {
  /** 手动指定 Cookie，仅在没有注入 session.fetch 的场景（如独立脚本）使用 */
  cookie?: string
  referer?: string
  timeoutMs?: number
  signal?: AbortSignal
  retries?: number
  /** HTTP 方法，默认 GET。删除微博这类写操作才用 POST */
  method?: 'GET' | 'POST'
  /** 请求体。写接口用 application/x-www-form-urlencoded 形式 */
  body?: string
  /** 接口专用请求头，例如删除接口要求的 X-XSRF-TOKEN */
  extraHeaders?: Record<string, string>
}

/** 组装请求头：默认按移动端接口的形态发，调用方可用 extra 覆盖 */
function buildHeaders(opts: RequestOptions, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    Referer: opts.referer ?? 'https://m.weibo.cn/',
    // 这两个头让微博按移动端 PWA 处理，返回结构与网页端一致
    'MWeibo-Pwa': '1',
    'X-Requested-With': 'XMLHttpRequest',
    ...extra
  }
  if (opts.cookie) headers.Cookie = opts.cookie
  return headers
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * 组合超时信号与调用方的取消信号。
 * AbortSignal.any 需要较新的运行时，Electron 45 自带的 Node 已满足。
 */
function composeSignal(opts: RequestOptions): AbortSignal | undefined {
  const timeout = opts.timeoutMs ?? 15000
  const signals: AbortSignal[] = [AbortSignal.timeout(timeout)]
  if (opts.signal) signals.push(opts.signal)
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals)
}

/**
 * 取文本，带重试。
 * 429（限流）和 5xx 视为可重试，退避时间随尝试次数递增并加入抖动。
 */
export async function fetchText(url: string, opts: RequestOptions = {}): Promise<string> {
  const retries = opts.retries ?? 3
  let lastError: unknown

  for (let attempt = 1; attempt <= retries; attempt++) {
    if (opts.signal?.aborted) throw new Error('已取消')
    try {
      const text = await gated(async () => {
        const res = await fetchImpl(url, {
          method: opts.method ?? 'GET',
          headers: buildHeaders(opts, opts.extraHeaders),
          body: opts.body,
          signal: composeSignal(opts)
        })
        const body = await res.text()
        // 429 / 5xx 当作临时故障，进入下一次重试
        if (res.status === 429 || res.status >= 500) {
          throw new Error(`HTTP ${res.status}`)
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${body.slice(0, 120)}`)
        return body
      })
      return text
    } catch (err) {
      lastError = err
      if (opts.signal?.aborted) throw new Error('已取消')
      if (attempt === retries) break
      // 递增退避 + 0-400ms 抖动，避免多个任务在同一时刻重试形成尖峰
      await sleep(700 * attempt + Math.floor(Math.random() * 400))
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

/** 取 JSON。微博在未登录或风控时会返回 HTML，这里给出可读的报错 */
export async function fetchJson<T>(url: string, opts: RequestOptions = {}): Promise<T> {
  const text = await fetchText(url, opts)
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(`响应不是合法 JSON：${text.slice(0, 120)}`)
  }
}

export interface DownloadResult {
  /** 本次真正写入的字节数，跳过时是 0 */
  bytes: number
  /** 目标文件已存在且非空，未重复下载 */
  skipped: boolean
}

/**
 * 下载文件到 dest。
 *
 * 不做断点续传：微博图片体积小、视频地址带时效签名，重下比续传更可靠。
 * 默认跳过已存在且非空的文件，因此任务可以反复跑，只补缺失项。
 */
export async function downloadFile(
  url: string,
  dest: string,
  opts: RequestOptions & { onBytes?: (bytes: number) => void; force?: boolean } = {}
): Promise<DownloadResult> {
  await fs.mkdir(dirname(dest), { recursive: true })

  // 已存在且非空即视为完成；size 为 0 说明上次写到一半被中断，需要重下
  if (!opts.force) {
    try {
      const stat = await fs.stat(dest)
      if (stat.size > 0) return { bytes: 0, skipped: true }
    } catch {
      /* 文件不存在，正常下载 */
    }
  }

  // 先写临时文件，成功后再原子重命名，避免半截文件被误判为已完成
  const tmp = `${dest}.part`
  const retries = opts.retries ?? 2
  let lastError: unknown

  for (let attempt = 1; attempt <= retries; attempt++) {
    if (opts.signal?.aborted) throw new Error('已取消')
    try {
      return await gated(async () => {
        const res = await fetchImpl(url, {
          headers: buildHeaders(opts, { Accept: '*/*' }),
          // 媒体文件较大，超时给到 60s
          signal: composeSignal({ ...opts, timeoutMs: opts.timeoutMs ?? 60000 })
        })
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)

        const expected = Number(res.headers.get('content-length') ?? 0)
        let received = 0
        // Transform 只顺路统计字节并回调进度，不做数据变换
        const counter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            received += chunk.length
            opts.onBytes?.(chunk.length)
            cb(null, chunk)
          }
        })

        await pipeline(
          Readable.fromWeb(res.body as unknown as import('node:stream/web').ReadableStream),
          counter,
          createWriteStream(tmp)
        )

        // 有 Content-Length 时校验完整性，防止连接中断造成的静默截断
        if (expected > 0 && received !== expected) {
          throw new Error(`下载不完整 ${received}/${expected}`)
        }

        await fs.rename(tmp, dest)
        return { bytes: received, skipped: false }
      })
    } catch (err) {
      lastError = err
      // 失败要清掉临时文件，否则下次的 stat 检查可能读到残留
      await fs.rm(tmp, { force: true }).catch(() => undefined)
      if (opts.signal?.aborted) throw new Error('已取消')
      if (attempt === retries) break
      await sleep(600 * attempt)
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

export { sleep }
