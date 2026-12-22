import { promises as fs } from 'node:fs'
import { join } from 'node:path'
import type { Pool } from 'pg'
import type { DbConfig, TaskConfig, TaskEvent, TaskPhase, TaskProgress, TaskSummary } from '../../shared/types'
import { checkLogin, LOGIN_HINT } from '../crawler/auth'
import { configureGap } from '../crawler/rate-limit'
import {
  fetchLongText,
  fetchStatuses,
  guessExtension,
  resolveTarget,
  WeiboApiError,
  type WeiboPost
} from '../crawler/weibo'
import { createPool, ensureSchema, upsertPosts, type PostRow } from '../db'
import { MediaDownloader, type MediaItem } from './downloader'

const SOURCE = 'm.weibo.cn'

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function safeSegment(name: string, max = 60): string {
  const cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
  return (cleaned || 'unknown').slice(0, max)
}

function dateFolder(d: Date): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`
}

function parseBound(value: string, mode: 'start' | 'end'): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value ?? '').trim())
  if (!m) throw new Error('日期格式应为 YYYY-MM-DD')
  const iso =
    mode === 'start'
      ? `${m[1]}-${m[2]}-${m[3]}T00:00:00.000+08:00`
      : `${m[1]}-${m[2]}-${m[3]}T23:59:59.999+08:00`
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) throw new Error('日期无效')
  return date
}

function formatDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

interface FilePlan {
  post: WeiboPost
  dir: string
  items: MediaItem[]
}

export class TaskRunner {
  private readonly controller = new AbortController()
  private aborted = false
  private lastEmit = 0

  private progress: TaskProgress = {
    phase: 'resolving',
    page: 0,
    scanned: 0,
    matched: 0,
    imagesTotal: 0,
    imagesDone: 0,
    videosTotal: 0,
    videosDone: 0,
    bytes: 0
  }

  constructor(
    private readonly taskId: string,
    private readonly cfg: TaskConfig,
    private readonly dbCfg: DbConfig,
    private readonly emit: (event: TaskEvent) => void
  ) {}

  stop(): void {
    this.aborted = true
    this.controller.abort()
  }

  async start(): Promise<void> {
    try {
      this.emitProgress({ phase: 'resolving' }, true)
      const summary = await this.run()
      if (this.aborted) this.emitState('stopped', summary)
      else this.emitState('done', summary)
    } catch (err) {
      if (this.aborted) {
        this.emitState('stopped')
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      this.log('error', message)
      this.emitState('error', undefined, message)
    }
  }

  private log(level: 'info' | 'warn' | 'error' | 'success', message: string): void {
    this.emit({ taskId: this.taskId, type: 'log', log: { level, message, at: Date.now() } })
  }

  private emitProgress(patch: Partial<TaskProgress> = {}, force = false): void {
    Object.assign(this.progress, patch)
    const now = Date.now()
    if (!force && now - this.lastEmit < 250) return
    this.lastEmit = now
    this.emit({ taskId: this.taskId, type: 'progress', progress: { ...this.progress } })
  }

  private emitState(
    status: 'running' | 'done' | 'stopped' | 'error',
    summary?: TaskSummary,
    error?: string
  ): void {
    this.emit({ taskId: this.taskId, type: 'state', status, summary, error })
  }

  private async run(): Promise<TaskSummary> {
    const { cfg } = this
    const since = parseBound(cfg.since, 'start')
    const until = parseBound(cfg.until, 'end')
    if (since.getTime() > until.getTime()) throw new Error('开始日期不能晚于结束日期')

    const gap = configureGap(cfg.minGapMs, cfg.maxGapMs)
    this.log('info', `请求间隔：每次 ${gap.min}–${gap.max}ms 随机，且全局串行排队`)

    this.log('info', `时间区间：${formatDate(since)} ~ ${formatDate(until)}（含首尾）`)

    const login = await checkLogin()
    if (!login.loggedIn) throw new Error(LOGIN_HINT)
    this.log('info', `登录状态正常${login.screenName ? `（@${login.screenName}）` : ''}`)

    const target = await resolveTarget(cfg.input)
    this.log(
      'success',
      `定位到博主 @${target.screenName}（UID ${target.uid}，粉丝 ${target.profile.followers ?? 0}）`
    )
    this.emitProgress({ screenName: target.screenName }, true)

    const pool = createPool(this.dbCfg)
    try {
      await pool.query('select 1')
      await ensureSchema(this.dbCfg, pool)
      this.log(
        'info',
        `数据库就绪：${this.dbCfg.host}:${this.dbCfg.port}/${this.dbCfg.database} → ${this.dbCfg.schema}.${this.dbCfg.table}`
      )

      const posts = await this.scan(target.uid, since, until)
      if (this.aborted) {
        return this.summary(target.uid, target.screenName, posts.length, 0, 0, 0, cfg.root)
      }

      this.log('info', `扫描完成，命中 ${posts.length} 条微博`)
      if (posts.length === 0) {
        this.log('warn', '该区间内没有可下载的微博，请检查日期或博主')
        return this.summary(target.uid, target.screenName, 0, 0, 0, 0, cfg.root)
      }

      return await this.download(target.uid, target.screenName, posts, pool)
    } finally {
      await pool.end().catch(() => undefined)
    }
  }

  private summary(
    uid: string,
    screenName: string,
    posts: number,
    images: number,
    videos: number,
    bytes: number,
    outputDir: string
  ): TaskSummary {
    return { uid, screenName, posts, images, videos, bytes, outputDir }
  }

  private async scan(uid: string, since: Date, until: Date): Promise<WeiboPost[]> {
    const posts: WeiboPost[] = []
    const seen = new Set<string>()
    const maxPages = Math.max(1, Math.min(500, this.cfg.maxPages || 200))
    let page = 1
    let scanned = 0
    let lastFirstId = ''

    while (!this.aborted && page <= maxPages) {
      this.emitProgress({ phase: 'scanning', page }, true)

      let res
      try {
        res = await fetchStatuses(uid, page)
      } catch (err) {
        if (err instanceof WeiboApiError && err.needLogin) {
          throw new Error(LOGIN_HINT)
        }
        throw err
      }

      if (!res.posts.length) {
        this.log('warn', `第 ${page} 页没有数据，翻页结束`)
        break
      }
      if (page === 1 && res.total) {
        this.log('info', `博主主页显示约 ${res.total} 条微博`)
      }

      const firstId = res.posts[0].postId
      if (firstId === lastFirstId) {
        this.log('warn', '接口返回了重复页，提前结束扫描')
        break
      }
      lastFirstId = firstId

      let hitOlder = false
      let newOnPage = 0
      for (const post of res.posts) {
        if (seen.has(post.postId)) continue
        seen.add(post.postId)
        newOnPage++
        scanned++
        if (post.createdAt.getTime() > until.getTime()) continue
        if (post.createdAt.getTime() < since.getTime()) {
          hitOlder = true
          continue
        }
        posts.push(post)
      }

      this.emitProgress({ scanned, matched: posts.length }, true)
      this.log('info', `第 ${page} 页：新增 ${newOnPage} 条，区间内累计 ${posts.length} 条`)

      if (hitOlder) {
        this.log('info', '已越过开始日期，扫描结束')
        break
      }
      if (newOnPage === 0) {
        this.log('warn', '本页没有新内容，扫描结束')
        break
      }

      page++
    }

    return posts
  }

  private async download(
    uid: string,
    screenName: string,
    posts: WeiboPost[],
    pool: Pool
  ): Promise<TaskSummary> {
    const { cfg } = this
    const outputDir = join(cfg.root, `${safeSegment(screenName)}_${uid}`)
    await fs.mkdir(outputDir, { recursive: true })

    const plans: FilePlan[] = posts.map((post) => {
      const dir = join(outputDir, `${dateFolder(post.createdAt)}_${post.postId}`)
      const items: MediaItem[] = []

      if (cfg.images) {
        post.images.forEach((img, index) => {
          items.push({
            kind: 'image',
            url: img.url,
            dest: join(dir, `img_${pad2(index + 1)}.${guessExtension(img.url)}`),
            referer: 'https://m.weibo.cn/'
          })
        })
      }
      if (cfg.covers && post.video?.cover) {
        items.push({
          kind: 'cover',
          url: post.video.cover,
          dest: join(dir, `cover.${guessExtension(post.video.cover)}`),
          referer: 'https://m.weibo.cn/'
        })
      }
      if (cfg.videos && post.video?.url) {
        items.push({
          kind: 'video',
          url: post.video.url,
          dest: join(dir, `video.${guessExtension(post.video.url, 'mp4')}`),
          referer: 'https://weibo.com/'
        })
      }

      return { post, dir, items }
    })

    const imagesTotal = plans.reduce(
      (sum, plan) => sum + plan.items.filter((i) => i.kind !== 'video').length,
      0
    )
    const videosTotal = plans.reduce(
      (sum, plan) => sum + plan.items.filter((i) => i.kind === 'video').length,
      0
    )
    this.emitProgress({ imagesTotal, videosTotal }, true)
    this.log(
      'info',
      `待下载 ${imagesTotal} 个图片/封面、${videosTotal} 个视频，覆盖 ${plans.length} 条微博`
    )

    const downloader = new MediaDownloader({
      concurrency: cfg.concurrency,
      cookie: '',
      signal: this.controller.signal
    })

    let imagesDone = 0
    let videosDone = 0
    let bytes = 0
    let failed = 0
    const pending: PostRow[] = []

    for (let index = 0; index < plans.length; index++) {
      if (this.aborted) break
      const plan = plans[index]

      this.emitProgress(
        {
          phase: 'downloading',
          message: `第 ${index + 1}/${plans.length} 条 · ${plan.items.length} 个文件 · ${formatDate(plan.post.createdAt)}`
        },
        true
      )

      if (plan.items.length > 0) {
        await downloader.run(plan.items, (result) => {
          if (result.ok) {
            bytes += result.bytes
            if (result.item.kind === 'video') videosDone++
            else imagesDone++
          } else {
            failed++
            this.log('warn', `下载失败：${result.item.dest} — ${result.error}`)
          }
          this.emitProgress({ imagesDone, videosDone, bytes })
        })
      }

      let content = plan.post.text
      if (plan.post.isLongText) {
        const long = await fetchLongText(plan.post.postId)
        if (long && long.length > content.length) content = long
      }

      pending.push({
        postId: plan.post.postId,
        uid,
        screenName,
        createdAt: plan.post.createdAt,
        content,
        reposts: plan.post.reposts,
        comments: plan.post.comments,
        attitudes: plan.post.attitudes,
        picCount: plan.post.images.length,
        videoCount: plan.post.video?.url ? 1 : 0,
        isRetweet: plan.post.isRetweet,
        postUrl: `https://m.weibo.cn/detail/${plan.post.postId}`,
        mediaDir: plan.items.length > 0 ? plan.dir : '',
        source: SOURCE
      })

      if (pending.length >= 10) {
        await this.flush(pool, pending)
        pending.length = 0
      }
    }

    await this.flush(pool, pending)

    if (failed > 0) this.log('warn', `有 ${failed} 个文件下载失败，可重新运行任务补下（已存在的文件会自动跳过）`)
    this.log('success', `完成：${imagesDone} 个图片/封面，${videosDone} 个视频`)

    return this.summary(uid, screenName, plans.length, imagesDone, videosDone, bytes, outputDir)
  }

  private async flush(pool: Pool, rows: PostRow[]): Promise<void> {
    if (rows.length === 0) return
    this.emitProgress({ phase: 'saving' }, true)
    try {
      const written = await upsertPosts(pool, this.dbCfg, rows)
      this.log('info', `写入数据库 ${written} 条微博记录`)
    } catch (err) {
      this.log('error', `写入数据库失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }
}