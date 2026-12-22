import { downloadFile } from '../crawler/http'

export type MediaKind = 'image' | 'cover' | 'video'

export interface MediaItem {
  kind: MediaKind
  url: string
  dest: string
  referer?: string
}

export interface MediaResult {
  item: MediaItem
  ok: boolean
  bytes: number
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

  async run(items: MediaItem[], onResult?: (result: MediaResult) => void): Promise<MediaResult[]> {
    const queue = [...items]
    const results: MediaResult[] = []

    const worker = async (): Promise<void> => {
      for (;;) {
        if (this.opts.signal.aborted) return
        const item = queue.shift()
        if (!item) return

        let result: MediaResult
        try {
          const res = await downloadFile(item.url, item.dest, {
            cookie: this.opts.cookie,
            referer: item.referer,
            signal: this.opts.signal,
            timeoutMs: item.kind === 'video' ? 120000 : 45000
          })
          result = { item, ok: true, bytes: res.bytes, skipped: res.skipped }
        } catch (err) {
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

    const width = Math.max(1, Math.min(this.opts.concurrency, items.length || 1))
    await Promise.all(Array.from({ length: width }, () => worker()))
    return results
  }
}