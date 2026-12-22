/**
 * 媒体下载器
 *
 * 只解决一个问题：把一批文件用固定并发度下载完，并把每个结果回报给调用方。
 *
 * 需要注意：这里的「并发」只影响同时挂起的任务数，真实网络请求仍然被 rate-limit 的全局闸门串行化，
 * 所以调大并发不会让微博同时收到多个请求，只是让下载流水线不空转。
 */
import { downloadFile } from '../crawler/http'

export type MediaKind = 'image' | 'cover' | 'video'

export interface MediaItem {
  kind: MediaKind
  url: string
  /** 落盘的绝对路径 */
  dest: string
  /** 防盗链要求的来源页 */
  referer?: string
}

export interface MediaResult {
  item: MediaItem
  ok: boolean
  bytes: number
  /** 文件已存在而跳过，既不算失败也不产生流量 */
  skipped: boolean
  error?: string
}

export class MediaDownloader {
  constructor(
    private readonly opts: {
      concurrency: number
      cookie: string
      signal: AbortSignal
    }
  ) {}

  /**
   * 跑完一批下载。
   * 用「共享队列 + 多个 worker」模式：每个 worker 循环从队列头部取任务，
   * 队列空了就退出，因此实际并发度不会超过队列长度，也不会出现空转。
   */
  async run(items: MediaItem[], onResult?: (result: MediaResult) => void): Promise<MediaResult[]> {
    const queue = [...items]
    const results: MediaResult[] = []

    const worker = async (): Promise<void> => {
      for (;;) {
        // 任务被取消时立即退出，不再领取新任务
        if (this.opts.signal.aborted) return
        const item = queue.shift()
        if (!item) return

        let result: MediaResult
        try {
          const res = await downloadFile(item.url, item.dest, {
            cookie: this.opts.cookie,
            referer: item.referer,
            signal: this.opts.signal,
            // 视频体积大，超时单独放宽到 120s
            timeoutMs: item.kind === 'video' ? 120000 : 45000
          })
          result = { item, ok: true, bytes: res.bytes, skipped: res.skipped }
        } catch (err) {
          // 单个文件失败不影响整批，记下错误继续下一个
          result = {
            item,
            ok: false,
            bytes: 0,
            skipped: false,
            error: err instanceof Error ? err.message : String(err)
          }
        }

        results.push(result)
        onResult?.(result)
      }
    }

    // 并发度同时受配置和任务数量限制，至少 1 个 worker
    const width = Math.max(1, Math.min(this.opts.concurrency, items.length || 1))
    await Promise.all(Array.from({ length: width }, () => worker()))
    return results
  }
}
