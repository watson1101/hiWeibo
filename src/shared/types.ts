/**
 * 主进程、预加载、渲染进程共用的类型定义。仅类型，不含运行时代码。
 *
 * 这里是三个进程之间的「契约」：
 * - 主进程按这些结构返回数据
 * - preload 用 HiWeiboApi 约束 window.api 的形状
 * - 渲染层按同样的类型消费，改字段时三方会同时报错，不会出现静默的不一致
 */

export interface DbConfig {
  host: string
  port: number
  database: string
  user: string
  password: string
  ssl: boolean
  /** 默认 public */
  schema: string
  /** 默认 weibo_posts */
  table: string
}

export interface DownloadConfig {
  /** 媒体保存根目录 */
  root: string
  /** 单条微博内媒体并发数 */
  concurrency: number
  /** 请求随机间隔下限（毫秒） */
  minGapMs: number
  /** 请求随机间隔上限（毫秒） */
  maxGapMs: number
}

/** 浏览微博时的配置 */
export interface BrowsingConfig {
  /** Alt+左键 快速保存的根目录（文件平铺在这一层） */
  quickSaveRoot: string
}

/** 发微博相关配置 */
export interface ComposerConfig {
  /** 草稿目录：每条草稿一个 json 文件，落在这里 */
  draftDir: string
  /** 尝试设置的小尾巴，服务端不认时回落到默认标识 */
  source: string
  /** 关闭窗口时最小化到托盘（定时发送要靠它保证进程常驻） */
  closeToTray: boolean
}

export interface AppSettings {
  db: DbConfig
  download: DownloadConfig
  browsing: BrowsingConfig
  composer: ComposerConfig
}

export interface TaskConfig {
  /** 博主 UID / 主页链接 / 昵称 */
  input: string
  /** YYYY-MM-DD，含当天 00:00:00 */
  since: string
  /** YYYY-MM-DD，含当天 23:59:59 */
  until: string
  images: boolean
  covers: boolean
  videos: boolean
  root: string
  concurrency: number
  /** 请求随机间隔下限（毫秒） */
  minGapMs: number
  /** 请求随机间隔上限（毫秒） */
  maxGapMs: number
  /** 安全上限，防止无限翻页 */
  maxPages: number
}

/** 任务的几个阶段，界面据此切换进度条的展示方式 */
export type TaskPhase =
  | 'resolving'
  | 'scanning'
  | 'downloading'
  | 'saving'
  | 'done'
  | 'stopped'
  | 'error'

export interface TaskProgress {
  phase: TaskPhase
  page: number
  /** 已扫描微博条数 */
  scanned: number
  /** 命中时间区间的条数 */
  matched: number
  imagesTotal: number
  imagesDone: number
  videosTotal: number
  videosDone: number
  bytes: number
  message?: string
  screenName?: string
}

export interface TaskSummary {
  uid: string
  screenName: string
  posts: number
  images: number
  videos: number
  bytes: number
  outputDir: string
}

export interface LogEntry {
  level: 'info' | 'warn' | 'error' | 'success'
  message: string
  at: number
}

/**
 * 主进程推给渲染层的三类事件，用 type 字段区分。
 * 'log' 追加一行日志，'progress' 覆盖进度快照，'state' 表示任务进入终态。
 */
export type TaskEvent =
  | { taskId: string; type: 'log'; log: LogEntry }
  | { taskId: string; type: 'progress'; progress: TaskProgress }
  | {
      taskId: string
      type: 'state'
      status: 'running' | 'done' | 'stopped' | 'error'
      error?: string
      summary?: TaskSummary
    }

export interface DbTestResult {
  ok: boolean
  message: string
  serverVersion?: string
  databaseExists?: boolean
  tableReady?: boolean
}

export interface LoginState {
  loggedIn: boolean
  uid?: string
  screenName?: string
  message?: string
}

/** 按昵称搜索到的一条博主结果 */
export interface UserSearchItem {
  uid: string
  screenName: string
  avatar?: string
  followers?: number
  verified?: boolean
  description?: string
}

export interface StartTaskResult {
  taskId: string
}

/* ---------------- 浏览微博 ---------------- */

/** 两个信息流：关注（我关注的博主）/ 推荐（热门推荐） */
export type FeedKind = 'follow' | 'recommend'

/** 信息流里一条微博的作者 */
export interface FeedUser {
  uid: string
  name: string
  avatar?: string
}

/** 一条可供浏览的微博（已解析好媒体地址，界面直接渲染） */
export interface FeedPost {
  id: string
  /** 发布时间（毫秒时间戳），关注流按它倒序 */
  createdAt: number
  text: string
  user: FeedUser
  /** 原图地址列表（/large/ 规格） */
  images: string[]
  video?: { url: string; cover?: string; duration?: number }
  reposts: number
  comments: number
  attitudes: number
  /** 转发场景下原博主的昵称，用于显示「转发自 @xxx」 */
  retweetedFrom?: string
  /** 媒体取自被转发微博（界面上可标注） */
  mediaFromRetweet: boolean
  isLongText?: boolean
}

/** 一页信息流 */
export interface FeedPage {
  posts: FeedPost[]
  /** 下一页游标：关注流是 max_id，推荐流是页码 */
  cursor: string
  hasMore: boolean
}

/** 删除单条微博的结果 */
export interface DeletePostResult {
  id: string
  ok: boolean
  error?: string
}

/** 批量删除时逐条推送的进度 */
export interface DeleteProgress {
  done: number
  total: number
  id: string
  ok: boolean
  error?: string
}

/** 批量删除汇总 */
export interface BatchDeleteResult {
  total: number
  deleted: number
  failed: DeletePostResult[]
  /** 是否因登录失效或风控而提前中止 */
  aborted: boolean
}

/** 发微博的请求 */
export interface PublishRequest {
  /** 正文：支持 #话题#、@昵称、emoji，上限 2000 字 */
  content: string
  /** 本地图片绝对路径，最多 9 张 */
  images?: string[]
  /** 可见性：0 公开、1 仅自己可见、6 好友圈 */
  visible?: 0 | 1 | 6
  /** 尝试设置的小尾巴（服务端不认就回落到默认标识） */
  source?: string
}

/** 发微博的结果 */
export interface PublishResult {
  ok: boolean
  /** 成功时的微博 ID */
  id?: string
  /** 微博链接 */
  url?: string
  /** 服务端实际使用的来源标识，用来确认小尾巴有没有生效 */
  source?: string
  error?: string
}

/** 草稿 / 定时任务的状态 */
export type DraftStatus = 'draft' | 'scheduled' | 'sending' | 'sent' | 'failed'

/** 定时任务的运行事件，用于推给界面刷新草稿箱 */
export interface ComposerEvent {
  type: 'sent' | 'failed'
  draft: Draft
}

/** 一条草稿，落盘为一个 json 文件 */
export interface Draft {
  id: string
  content: string
  /** 本地图片绝对路径 */
  images: string[]
  visible: 0 | 1 | 6
  status: DraftStatus
  /** 定时发送时间戳（毫秒），未定时为 null */
  scheduledAt: number | null
  createdAt: number
  updatedAt: number
  /** 发送失败或被取消时的原因 */
  error?: string
  /** 发送成功后的微博 ID */
  postId?: string
}

/** Alt+左键快速保存的请求 */
export interface QuickSaveRequest {
  url: string
  kind: 'image' | 'video'
  /** 博主昵称，用于文件名 */
  screenName: string
  /** 微博 ID，用于文件名与排重 */
  postId: string
  /** 该微博内的媒体序号，从 1 开始 */
  seq: number
}

export interface QuickSaveResult {
  ok: boolean
  /** 落盘的绝对路径 */
  path: string
  /** 目标文件已存在且非空，没有重复下载 */
  skipped: boolean
}

/**
 * 渲染层可用的能力全集，由 preload 挂到 window.api。
 * 每个方法在 src/main/ipc.ts 里都有同名的 ipcMain.handle 与之对应，
 * 新增能力时两处必须同时改，否则渲染层调用会拿到 undefined。
 */
export interface HiWeiboApi {
  getSettings(): Promise<AppSettings>
  saveSettings(patch: Partial<AppSettings>): Promise<AppSettings>
  getLoginState(): Promise<LoginState>
  loginWithQr(): Promise<LoginState>
  loginWithCookie(raw: string): Promise<LoginState>
  logout(): Promise<LoginState>
  searchUsers(keyword: string): Promise<UserSearchItem[]>
  testDb(cfg: DbConfig): Promise<DbTestResult>
  initDb(cfg: DbConfig): Promise<DbTestResult>
  selectDir(defaultPath?: string): Promise<string | null>
  startTask(cfg: TaskConfig): Promise<StartTaskResult>
  stopTask(taskId: string): Promise<void>
  openPath(path: string): Promise<void>
  openExternal(url: string): Promise<void>
  /** 让当前窗口进入 / 退出系统全屏，返回设置后的实际状态（图片双击全屏用） */
  setFullscreen(on: boolean): Promise<boolean>
  /** 查询当前窗口是否处于系统全屏 */
  isFullscreen(): Promise<boolean>
  /** 拉取一页信息流；cursor 为空表示第一页 */
  fetchFeed(kind: FeedKind, cursor?: string): Promise<FeedPage>
  /** Alt+左键：把单个媒体存到「快速保存」目录 */
  quickSave(req: QuickSaveRequest): Promise<QuickSaveResult>
  /** 拉一页「我的微博」；cursor 为空表示第一页 */
  fetchMyPosts(cursor?: string): Promise<FeedPage>
  /** 删除一条自己的微博 */
  deleteMyPost(id: string): Promise<DeletePostResult>
  /** 批量删除（主进程逐条执行，每条之间有随机间隔） */
  deleteMyPosts(ids: string[]): Promise<BatchDeleteResult>
  /** 订阅批量删除的逐条进度，返回取消订阅函数 */
  onDeleteProgress(cb: (progress: DeleteProgress) => void): () => void
  /** 发一条微博（文字 + 可选图片） */
  publishPost(req: PublishRequest): Promise<PublishResult>
  /** 列出全部草稿（按更新时间倒序） */
  listDrafts(): Promise<Draft[]>
  /** 新建或覆盖一条草稿；带 scheduledAt 即为定时发送 */
  saveDraft(draft: Partial<Draft>): Promise<Draft>
  /** 删除草稿（同时取消它的定时） */
  removeDraft(id: string): Promise<void>
  /** 立即发送一条草稿 */
  sendDraftNow(id: string): Promise<{ result: PublishResult; draft: Draft }>
  /** 取消草稿的定时，退回普通草稿 */
  cancelDraftSchedule(id: string): Promise<Draft>
  /** 弹窗选择图片，返回本地绝对路径 */
  selectImages(): Promise<string[]>
  /** 本地图片缩略图（base64 data URL），失败返回空串 */
  fileThumb(path: string): Promise<string>
  /** 用系统文件管理器打开草稿目录 */
  openDraftsDir(): Promise<void>
  /** 订阅定时发送结果，返回取消订阅函数 */
  onComposerEvent(cb: (event: ComposerEvent) => void): () => void
  onTaskEvent(cb: (event: TaskEvent) => void): () => void
}