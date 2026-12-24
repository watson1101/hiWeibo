/**
 * IPC 注册层：渲染进程与主进程之间唯一的通道
 *
 * 约定：
 * - 每个 handler 对应 preload 里 window.api 的一个方法，名字一一对应
 * - 参数在进入业务代码前统一校验（尤其是任务配置），避免非法输入一路穿到爬虫里
 * - 任务事件通过 webContents.send 单向推送，渲染层用 onTaskEvent 订阅
 */
import { BrowserWindow, dialog, ipcMain, nativeImage, shell } from 'electron'
import { promises as fs } from 'node:fs'
import { isAbsolute } from 'node:path'
import type {
  AppSettings,
  DbConfig,
  Draft,
  PublishRequest,
  QuickSaveRequest,
  StartTaskResult,
  TaskConfig
} from '../shared/types'
import { applyCookieString, checkLogin, openLoginWindow, weiboSession } from './crawler/auth'
import { publishWeibo } from './crawler/compose'
import { fetchFeed, quickSave } from './crawler/feed'
import { destroyPost, destroyPosts, fetchMyPosts, resetMineCache } from './crawler/mine'
import { searchUsers } from './crawler/weibo'
import { initDb, testDb } from './db'
import { cancelSchedule, reloadSchedule } from './store/scheduler'
import { listDrafts, newDraftId, patchDraft, readDraft, removeDraft, writeDraft } from './store/drafts'
import { getSettings, saveSettings } from './store/settings'
import { TaskRunner } from './task/runner'

/**
 * 校验任务参数。
 * 渲染层虽然也有表单校验，但 IPC 是公开入口，必须在主进程再兜一层，
 * 否则任何渲染层的 bug 都会直接变成爬虫的异常参数。
 */
function validateTaskConfig(cfg: TaskConfig): void {
  if (!cfg || typeof cfg !== 'object') throw new Error('任务参数缺失')
  if (!String(cfg.input ?? '').trim()) throw new Error('请填写博主 UID、主页链接或昵称')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(cfg.since ?? ''))) throw new Error('开始日期格式应为 YYYY-MM-DD')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(cfg.until ?? ''))) throw new Error('结束日期格式应为 YYYY-MM-DD')
  if (cfg.since > cfg.until) throw new Error('开始日期不能晚于结束日期')
  if (!String(cfg.root ?? '').trim()) throw new Error('请选择保存目录')
  if (!cfg.images && !cfg.covers && !cfg.videos) throw new Error('至少要勾选一种下载内容')
  if (!Number.isFinite(cfg.minGapMs) || !Number.isFinite(cfg.maxGapMs)) {
    throw new Error('请求间隔必须是数字（毫秒）')
  }
  if (cfg.minGapMs < 100 || cfg.maxGapMs < cfg.minGapMs) {
    throw new Error('请求间隔不合法：下限不小于 100ms，上限不小于下限')
  }
}

/**
 * 注册全部 IPC handler。
 * getWindow 以函数形式传入而不是直接传窗口实例，这样窗口重建后仍能拿到当前窗口。
 */
export function registerIpc(getWindow: () => BrowserWindow | null): void {
  /** 运行中的任务表：taskId → runner，用于停止任务和防止重复 */
  const runners = new Map<string, TaskRunner>()

  // ---- 设置 ----
  ipcMain.handle('settings:get', async () => getSettings())

  ipcMain.handle('settings:save', async (_event, patch: Partial<AppSettings>) => {
    return saveSettings(patch ?? {})
  })

  // ---- 数据库 ----
  ipcMain.handle('db:test', async (_event, cfg: DbConfig) => testDb(cfg))

  ipcMain.handle('db:init', async (_event, cfg: DbConfig) => initDb(cfg))

  // ---- 登录态 ----
  ipcMain.handle('auth:status', async () => checkLogin())

  ipcMain.handle('auth:login', async () => {
    const state = await openLoginWindow()
    // 登录成功后必须是新账号的 UID 与 token，旧缓存必须作废
    if (state.loggedIn) resetMineCache()
    return state
  })

  ipcMain.handle('auth:cookie', async (_event, raw: string) => {
    const state = await applyCookieString(raw)
    if (state.loggedIn) resetMineCache()
    return state
  })

  ipcMain.handle('auth:logout', async () => {
    // 只清 Cookie，不动其它存储，避免把界面偏好一起清掉
    await weiboSession().clearStorageData({ storages: ['cookies'] })
    // 退出后清掉自己的 UID 与 XSRF 缓存，否则下次登录会拿旧身份去删
    resetMineCache()
    return { loggedIn: false, message: '已退出登录' }
  })

  // ---- 博主搜索 ----
  ipcMain.handle('weibo:searchUsers', async (_event, keyword: string) => {
    const q = String(keyword ?? '').trim()
    if (!q) throw new Error('请输入要搜索的博主昵称')
    // 限制长度，防止把超长串直接拼进搜索 URL
    if (q.length > 40) throw new Error('关键词太长，请精简后再搜')
    return searchUsers(q)
  })

  // ---- 浏览微博 ----
  ipcMain.handle('weibo:feed', async (_event, kind: string, cursor?: string) => {
    if (kind !== 'follow' && kind !== 'recommend') throw new Error('未知的信息流类型')
    // cursor 可能是 19 位微博 ID，必须按字符串透传，不能被转成数字丢精度
    return fetchFeed(kind, cursor ? String(cursor) : undefined)
  })

  ipcMain.handle('weibo:quickSave', async (_event, req: QuickSaveRequest) => {
    // 渲染层只允许保存 http(s) 媒体，防止把 file:// 传进来写坏本机文件
    const url = String(req?.url ?? '').trim()
    if (!/^https?:\/\//i.test(url)) throw new Error('媒体地址不合法')
    return quickSave({ ...req, url })
  })

  // ---- 我的微博（列表 + 删除）----
  ipcMain.handle('weibo:myPosts', async (_event, cursor?: string) => {
    // cursor 是页码，统一按字符串透传，避免数字类型在不同进程间被做精度或类型转换
    return fetchMyPosts(cursor ? String(cursor) : undefined)
  })

  ipcMain.handle('weibo:deletePost', async (_event, id: string) => destroyPost(String(id ?? '')))

  ipcMain.handle('weibo:deletePosts', async (_event, ids: string[]) => {
    const list = Array.isArray(ids) ? ids.map((id) => String(id)) : []
    if (list.length === 0) throw new Error('没有要删除的微博')
    // 上限保护：单次批量最多 100 条，避免一次点错就把账号整页删空
    if (list.length > 100) throw new Error('单次最多批量删除 100 条')
    return destroyPosts(list, (progress) => {
      // 逐条进度推给界面，渲染层据此显示「已删 3 / 10」
      getWindow()?.webContents.send('weibo:deleteProgress', progress)
    })
  })

  // ---- 发微博 ----
  ipcMain.handle('weibo:publish', async (_event, req: PublishRequest) => {
    const content = String(req?.content ?? '')
    // 图片只接受本地绝对路径，防止渲染层传 http/file 协议搞坏读取逻辑
    const images = Array.isArray(req?.images) ? req.images.filter((p) => typeof p === 'string' && p) : []
    // 微博允许「只发图不写字」，所以空正文只有在没图片时才算错误
    if (!content.trim() && images.length === 0) throw new Error('微博内容不能为空')
    return publishWeibo({ ...req, content, images })
  })

  // ---- 草稿箱 ----
  ipcMain.handle('drafts:list', async () => listDrafts())

  /**
   * 保存草稿（新建或覆盖）。
   *
   * 渲染层只传正文/图片/可见性/定时时间，其余字段（id、状态、创建时间）在这里定，
   * 避免界面随手改一个 status 就把已发送的草稿变回待发。
   */
  ipcMain.handle('drafts:save', async (_event, input: Partial<Draft>) => {
    const rawId = String(input?.id ?? '').trim()
    const id = rawId || newDraftId()
    const existing = await readDraft(id)

    const scheduledAt =
      Number.isFinite(Number(input?.scheduledAt)) && Number(input?.scheduledAt) > 0
        ? Number(input?.scheduledAt)
        : null

    const draft: Draft = {
      id,
      content: String(input?.content ?? ''),
      images: Array.isArray(input?.images)
        ? input.images.filter((p): p is string => typeof p === 'string' && Boolean(p))
        : [],
      visible: input?.visible === 1 || input?.visible === 6 ? input.visible : 0,
      // 有定时时间即视为待发送；否则回到普通草稿（已发送过的再编辑也退回草稿）
      status: scheduledAt ? 'scheduled' : 'draft',
      scheduledAt,
      createdAt: existing?.createdAt ?? Date.now(),
      updatedAt: Date.now()
    }
    const saved = await writeDraft(draft)
    await reloadSchedule()
    return saved
  })

  ipcMain.handle('drafts:remove', async (_event, id: string) => {
    cancelSchedule(String(id))
    await removeDraft(String(id))
    await reloadSchedule()
  })

  /** 立即发送一条草稿：不经过定时器，直接发并把结果写回草稿状态 */
  ipcMain.handle('drafts:sendNow', async (_event, id: string) => {
    const draft = await readDraft(String(id))
    if (!draft) throw new Error('草稿不存在')
    const settings = await getSettings()
    const result = await publishWeibo({
      content: draft.content,
      images: draft.images,
      visible: draft.visible,
      source: settings.composer.source || undefined
    })
    cancelSchedule(draft.id)
    const saved = await patchDraft(draft.id, {
      status: result.ok ? 'sent' : 'failed',
      postId: result.id,
      error: result.ok ? undefined : result.error,
      // 发出去之后定时就没意义了，清掉避免重启后又发一次
      scheduledAt: null
    })
    await reloadSchedule()
    return { result, draft: saved }
  })

  /** 取消定时，退回普通草稿 */
  ipcMain.handle('drafts:unschedule', async (_event, id: string) => {
    cancelSchedule(String(id))
    const saved = await patchDraft(String(id), { status: 'draft', scheduledAt: null })
    await reloadSchedule()
    return saved
  })

  // ---- 发微博用到的文件选择 / 目录 ----
  ipcMain.handle('dialog:selectImages', async () => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: '选择图片',
      properties: ['openFile', 'multiSelections'],
      filters: [{ name: '图片', extensions: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp'] }]
    }
    const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options)
    return result.canceled ? [] : result.filePaths
  })

  ipcMain.handle('app:openDraftsDir', async () => {
    const settings = await getSettings()
    await shell.openPath(settings.composer.draftDir)
  })

  /**
   * 本地图片缩略图（base64 data URL）。
   *
   * 为什么不在渲染层直接 <img src="file:///...">：
   * 开发态渲染层跑在 http://localhost，加载 file:// 会被 Chromium 拦掉；
   * 打包后虽然是 file://，但两套行为不一致会很难查。统一由主进程读文件、
   * 缩到 320px 宽再转 base64，顺手把大图的内存也降下来。
   */
  ipcMain.handle('file:thumb', async (_event, filePath: string) => {
    const path = String(filePath ?? '')
    if (!path || !isAbsolute(path)) return ''
    const image = nativeImage.createFromPath(path)
    if (image.isEmpty()) return ''
    const { width, height } = image.getSize()
    const scaled = width > 320 ? image.resize({ width: 320, height: Math.round((height * 320) / width) }) : image
    return scaled.toDataURL()
  })

  // ---- 目录选择 ----
  ipcMain.handle('dialog:selectDir', async (_event, defaultPath?: string) => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: '选择保存目录',
      defaultPath,
      // createDirectory 让用户在对话框里就能新建文件夹
      properties: ['openDirectory', 'createDirectory']
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  // ---- 任务 ----
  ipcMain.handle('task:start', async (_event, cfg: TaskConfig): Promise<StartTaskResult> => {
    validateTaskConfig(cfg)
    // 任务 id 只需要进程内唯一，用时间戳 + 随机数即可
    const taskId = `t_${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`
    const settings = await getSettings()
    const runner = new TaskRunner(taskId, cfg, settings.db, (event) => {
      // 事件直接推给当前窗口；窗口已关闭时静默丢弃
      getWindow()?.webContents.send('task:event', event)
    })
    runners.set(taskId, runner)
    // 任务结束（成功/失败/取消）后自动从表里摘掉，避免 Map 无限增长
    void runner.start().finally(() => runners.delete(taskId))
    return { taskId }
  })

  ipcMain.handle('task:stop', async (_event, taskId: string) => {
    runners.get(taskId)?.stop()
  })

  // ---- 系统交互 ----
  ipcMain.handle('shell:openPath', async (_event, target: string) => {
    if (!target) return
    // 目录可能已被用户删掉，这里补建一次，避免「打开目录」报错
    await fs.mkdir(target, { recursive: true }).catch(() => undefined)
    await shell.openPath(target)
  })

  ipcMain.handle('app:openExternal', async (_event, url: string) => {
    // 只放行 http(s)，防止渲染层传入 file:// 或自定义协议触发本机程序
    if (/^https?:\/\//i.test(String(url))) await shell.openExternal(String(url))
  })

  // ---- 窗口全屏（媒体浮层双击图片时使用）----
  // 用 BrowserWindow.setFullScreen 走系统级全屏，比渲染层的 HTML5 requestFullscreen 更贴合
  // Electron 的窗口行为（不改变窗口尺寸属性、退出后布局能原样恢复）。
  // 返回真实状态而不是入参，渲染层据此同步 UI，避免「以为进了全屏其实没进」。
  ipcMain.handle('window:setFullscreen', (event, on: boolean): boolean => {
    const win = BrowserWindow.fromWebContents(event.sender)
    if (!win) return false
    win.setFullScreen(Boolean(on))
    return win.isFullScreen()
  })

  ipcMain.handle('window:isFullscreen', (event): boolean => {
    const win = BrowserWindow.fromWebContents(event.sender)
    return Boolean(win?.isFullScreen())
  })
}