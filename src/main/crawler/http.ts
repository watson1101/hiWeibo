import { createWriteStream } from 'node:fs'
import { promises as fs } from 'node:fs'
import { dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { gated } from './rate-limit'

export const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

let fetchImpl: FetchLike = (input, init) => fetch(input, init)

/** 由主进程注入基于 Chromium 网络栈与会话 Cookie 的 fetch（Electron 的 session.fetch） */
export function setFetchImpl(impl: FetchLike): void {
  fetchImpl = impl
}

export interface RequestOptions {
  cookie?: string
  referer?: string
  timeoutMs?: number
  signal?: AbortSignal
  retries?: number
}

function buildHeaders(opts: RequestOptions, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
    Referer: opts.referer ?? 'https://m.weibo.cn/',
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

function composeSignal(opts: RequestOptions): AbortSignal | undefined {
  const timeout = opts.timeoutMs ?? 15000
  const signals: AbortSignal[] = [AbortSignal.timeout(timeout)]
  if (opts.signal) signals.push(opts.signal)
  return signals.length === 1 ? signals[0] : AbortSignal.any(signals)
}

export async function fetchText(url: string, opts: RequestOptions = {}): Promise<string> {
  const retries = opts.retries ?? 3
  let lastError: unknown

  for (let attempt = 1; attempt <= retries; attempt++) {
    if (opts.signal?.aborted) throw new Error('已取消')
    try {
      const text = await gated(async () => {
        const res = await fetchImpl(url, {
          headers: buildHeaders(opts),
          signal: composeSignal(opts)
        })
        const body = await res.text()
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
      await sleep(700 * attempt + Math.floor(Math.random() * 400))
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

export async function fetchJson<T>(url: string, opts: RequestOptions = {}): Promise<T> {
  const text = await fetchText(url, opts)
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error(`响应不是合法 JSON：${text.slice(0, 120)}`)
  }
}

export interface DownloadResult {
  bytes: number
  skipped: boolean
}

export async function downloadFile(
  url: string,
  dest: string,
  opts: RequestOptions & { onBytes?: (bytes: number) => void; force?: boolean } = {}
): Promise<DownloadResult> {
  await fs.mkdir(dirname(dest), { recursive: true })

  if (!opts.force) {
    try {
      const stat = await fs.stat(dest)
      if (stat.size > 0) return { bytes: 0, skipped: true }
    } catch {
      /* 文件不存在，正常下载 */
    }
  }

  const tmp = `${dest}.part`
  const retries = opts.retries ?? 2
  let lastError: unknown

  for (let attempt = 1; attempt <= retries; attempt++) {
    if (opts.signal?.aborted) throw new Error('已取消')
    try {
      return await gated(async () => {
        const res = await fetchImpl(url, {
          headers: buildHeaders(opts, { Accept: '*/*' }),
          signal: composeSignal({ ...opts, timeoutMs: opts.timeoutMs ?? 60000 })
        })
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`)

        const expected = Number(res.headers.get('content-length') ?? 0)
        let received = 0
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

        if (expected > 0 && received !== expected) {
          throw new Error(`下载不完整 ${received}/${expected}`)
        }

        await fs.rename(tmp, dest)
        return { bytes: received, skipped: false }
      })
    } catch (err) {
      lastError = err
      await fs.rm(tmp, { force: true }).catch(() => undefined)
      if (opts.signal?.aborted) throw new Error('已取消')
      if (attempt === retries) break
      await sleep(600 * attempt)
    }
  }

  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

export { sleep }