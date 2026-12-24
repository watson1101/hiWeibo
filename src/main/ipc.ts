/**
 * IPC 注册层：渲染进程与主进程之间唯一的通道
 *
 * 约定：
 * - 每个 handler 对应 preload 里 window.api 的一个方法，名字一一对应
 * - 参数在进入业务代码前统一校验（尤其是任务配置），避免非法输入一路穿到爬虫里
 * - 任务事件通过 webContents.send 单向推送，渲染层用 onTaskEvent 订阅
 */
import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { promises as fs } from 'node:fs'
import type { AppSettings, DbConfig, QuickSaveRequest, StartTaskResult, TaskConfig } from '../shared/types'
import { applyCookieString, checkLogin, openLoginWindow, weiboSession } from './crawler/auth'
import { fetchFeed, quickSave } from './crawler/feed'
import { destroyPost, destroyPosts, fetchMyPosts, resetMineCache } from './crawler/mine'
import { searchUsers } from './crawler/weibo'
import { initDb, testDb } from './db'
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