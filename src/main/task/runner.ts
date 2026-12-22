/**
 * 任务执行器
 *
 * 一个任务的生命周期：
 *   解析区间 → 配置闸门 → 校验登录 → 定位博主 → 连库建表 → 翻页扫描 → 逐条下载 → 批量落库
 *
 * 几个刻意的设计：
 * - 扫描阶段就把区间外的微博过滤掉，避免把整页原始数据带进内存
 * - 下载按微博分片串行推进（一条微博内的多个文件才并发），这样进度条与日志顺序是稳定的
 * - 每攒 10 条微博就 flush 一次数据库，任务中断时已抓的部分不会全丢
 * - 所有对外输出都通过 emit 回调以事件形式推给渲染层，runner 本身不接触窗口
 */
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

/** 记入 source 字段，方便以后扩展别的数据来源时区分 */
const SOURCE = 'm.weibo.cn'

/** 两位补零，用于日期与文件名序号 */
function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

/**
 * 把任意文本变成合法的单层目录名。
 * Windows 的非法字符集是 \ / : * ? " < > |，另外要去掉首尾空白、结尾的点和空格
 * （Windows 不允许目录名以点或空格结尾），最后按长度截断避免超出路径限制。
 */
export function safeSegment(name: string, max = 60): string {
  const cleaned = String(name ?? '')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '')
  return (cleaned || 'unknown').slice(0, max)
}

/** 目录名用的日期前缀：YYYYMMDD */
function dateFolder(d: Date): string {
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}`
}

/**
 * 把 YYYY-MM-DD 解析成带时区的时间点。
 * 固定按 +08:00 处理：微博用户与内容都以东八区为准，
 * 用本机时区会让跨时区运行的结果不一致。start 取当天 00:00:00，end 取当天 23:59:59.999。
 */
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

/** 日志里展示用的日期：YYYY-MM-DD */
function formatDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** 一条微博的落盘计划：目录 + 要下载的文件清单 */
interface FilePlan {
  post: WeiboPost
  dir: string
  items: MediaItem[]
}

/** 一次抓取任务的执行体，一个实例只跑一次，用完即弃 */
export class TaskRunner {
  /** 取消信号，向下贯穿到下载与请求层 */
  private readonly controller = new AbortController()
  private aborted = false
  /** 上次推送进度的时间，用于做 250ms 节流 */
  private lastEmit = 0

  /** 进度快照：每次只改变化的部分，推送时整体发出去 */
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

  /**
   * 停止任务：标记状态并中断所有在途请求。
   * 两处都要设：aborted 用于循环里的主动检查，abort 用于打断正在等待的 fetch。
   */
  stop(): void {
    this.aborted = true
    this.controller.abort()
  }

  /** 任务入口：统一处理成功、被取消、异常三种收尾，保证渲染层一定能收到终态事件 */
  async start(): Promise<void> {
    try {
      this.emitProgress({ phase: 'resolving' }, true)
      const summary = await this.run()
      if (this.aborted) this.emitState('stopped', summary)
      else this.emitState('done', summary)
    } catch (err) {
      // 用户主动停止导致的异常不算错误，按 stopped 收尾
      if (this.aborted) {
        this.emitState('stopped')
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      this.log('error', message)
      this.emitState('error', undefined, message)
    }
  }

  /** 推一条日志到界面 */
  private log(level: 'info' | 'warn' | 'error' | 'success', message: string): void {
    this.emit({ taskId: this.taskId, type: 'log', log: { level, message, at: Date.now() } })
  }

  /**
   * 更新并推送进度。
   * 非强制模式下做 250ms 节流：下载大文件时 onBytes 回调非常密集，
   * 不限流会把 IPC 通道打满，导致界面卡顿。
   */
  private emitProgress(patch: Partial<TaskProgress> = {}, force = false): void {
    Object.assign(this.progress, patch)
    const now = Date.now()
    if (!force && now - this.lastEmit < 250) return
    this.lastEmit = now
    this.emit({ taskId: this.taskId, type: 'progress', progress: { ...this.progress } })
  }

  /** 推送任务状态变化（running / done / stopped / error） */
  private emitState(
    status: 'running' | 'done' | 'stopped' | 'error',
    summary?: TaskSummary,
    error?: string
  ): void {
    this.emit({ taskId: this.taskId, type: 'state', status, summary, error })
  }

  /** 主流程：解析区间 → 配闸门 → 校验登录 → 定位博主 → 连库 → 扫描 → 下载 */
  private async run(): Promise<TaskSummary> {
    const { cfg } = this
    const since = parseBound(cfg.since, 'start')
    const until = parseBound(cfg.until, 'end')
    if (since.getTime() > until.getTime()) throw new Error('开始日期不能晚于结束日期')

    // 闸门是全局的，这里配置一次即可影响之后所有请求
    const gap = configureGap(cfg.minGapMs, cfg.maxGapMs)
    this.log('info', `请求间隔：每次 ${gap.min}–${gap.max}ms 随机，且全局串行排队`)

    this.log('info', `时间区间：${formatDate(since)} ~ ${formatDate(until)}（含首尾）`)

    // 没登录就直接失败，避免发一堆注定 403 的请求（既浪费额度也增加风控风险）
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
      // 连库和建表都在任务开始时做一次，失败尽早暴露，不要等下载完才发现库连不上
      await pool.query('select 1')
      await ensureSchema(this.dbCfg, pool)
      this.log(
        'info',
        `数据库就绪：${this.dbCfg.host}:${this.dbCfg.port}/${this.dbCfg.database} → ${this.dbCfg.schema}.${this.dbCfg.table}`
      )

      const posts = await this.scan(target.uid, since, until)
      // 扫描结束后可能已被取消，此时不再继续下载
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
      // 无论成功失败都要关池，否则任务反复启动会泄漏连接
      await pool.end().catch(() => undefined)
    }
  }

  /** 组装任务摘要 */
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

  /**
   * 翻页扫描：按页拉取微博列表，收集落在 [since, until] 内的条目。
   *
   * 三个停止条件缺一不可：
   * 1. 遇到早于 since 的微博（列表按时间倒序，越过即可停）
   * 2. 本页全是没有新增内容的重复项（接口异常时会反复返回同一页）
   * 3. 页数达到上限（maxPages 默认 200，防止误配置导致无限翻页）
   */
  private async scan(uid: string, since: Date, until: Date): Promise<WeiboPost[]> {
    const posts: WeiboPost[] = []
    // seen 用于跨页去重：翻页过程中新发微博会把内容整体后移，容易重复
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
        // 翻页中途登录失效，转成明确的「请重新登录」而不是原始接口错误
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

      // 用首页第一条的 id 判断是否返回了重复页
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
        // 晚于结束日期的（置顶微博常见）直接跳过，但不代表可以停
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

  /**
   * 逐条下载并落库。
   * 按微博串行推进（而不是把全部文件一次性铺进队列），是为了让进度与日志有确定的顺序，
   * 一条微博的多个图片/视频才并发下载。
   */
  private async download(
    uid: string,
    screenName: string,
    posts: WeiboPost[],
    pool: Pool
  ): Promise<TaskSummary> {
    const { cfg } = this
    // 一级目录：博主昵称_UID，昵称做安全化处理，UID 保证唯一
    const outputDir = join(cfg.root, `${safeSegment(screenName)}_${uid}`)
    await fs.mkdir(outputDir, { recursive: true })

    // 先把每条微博要下哪些文件算清楚，这样总量、进度百分比都能提前确定
    const plans: FilePlan[] = posts.map((post) => {
      // 二级目录：日期_微博ID，同一条微博的图与视频放在一起
      const dir = join(outputDir, `${dateFolder(post.createdAt)}_${post.postId}`)
      const items: MediaItem[] = []

      if (cfg.images) {
        post.images.forEach((img, index) => {
          items.push({
            kind: 'image',
            url: img.url,
            // 序号补零，保证目录内按 img_01、img_02 自然排序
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
          // 视频 CDN 的防盗链校验看的是 weibo.com，不是移动端域名
          referer: 'https://weibo.com/'
        })
      }

      return { post, dir, items }
    })

    // 封面计入图片侧统计，视频单独统计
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
      // Cookie 留空：下载走的是注入了会话的 fetch，Cookie 由 Chromium 自动带上
      cookie: '',
      signal: this.controller.signal
    })

    let imagesDone = 0
    let videosDone = 0
    let bytes = 0
    let failed = 0
    /** 攒够一批再写库，减少事务次数 */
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
            // 跳过已有文件时 bytes 为 0，但仍然计入「已完成」的数量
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

      // 长文要额外请求一次全文接口，列表里只有截断内容
      let content = plan.post.text
      if (plan.post.isLongText) {
        const long = await fetchLongText(plan.post.postId)
        // 只有取到更长的内容才替换，避免接口异常时把正文改短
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

      // 每 10 条落一次库：任务被中途取消时，已完成的记录不会全部丢失
      if (pending.length >= 10) {
        await this.flush(pool, pending)
        pending.length = 0
      }
    }

    // 收尾把不足 10 条的尾巴写掉
    await this.flush(pool, pending)

    if (failed > 0) this.log('warn', `有 ${failed} 个文件下载失败，可重新运行任务补下（已存在的文件会自动跳过）`)
    this.log('success', `完成：${imagesDone} 个图片/封面，${videosDone} 个视频`)

    return this.summary(uid, screenName, plans.length, imagesDone, videosDone, bytes, outputDir)
  }

  /**
   * 写库。
   * 写库失败只记错误日志、不中断任务：媒体已经落盘，元数据丢了可以补跑，没必要让整批下载白做。
   */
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