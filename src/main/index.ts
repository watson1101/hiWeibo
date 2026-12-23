/**
 * 主进程入口
 *
 * 启动顺序：固定 userData 目录 → 迁移旧版本数据 → 注入基于会话的 fetch → 注册 IPC → 建窗口。
 *
 * 为什么要显式固定 userData：Electron 默认用应用名生成目录，改名或改打包配置都会换目录，
 * 结果就是用户的登录态、保存目录、数据库配置全部「消失」。这里写死目录名，
 * 让目录位置与产品名解耦，以后改名也不会丢数据。
 */
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { BrowserWindow, app, session, shell } from 'electron'
import { sessionFetch } from './crawler/auth'
import { setFetchImpl } from './crawler/http'
import { registerIpc } from './ipc'

/** 用户数据目录名，固定不随产品名变化 */
const APP_DIR_NAME = 'hi-weibo'
/** 旧版本（hiWeiboSpider）使用的数据目录名 */
const LEGACY_DIR_NAMES = ['hi-weibo-spider', 'hiWeiboSpider']
/** 迁移时跳过的纯缓存目录，Chromium 会自行重建，没必要搬 */
const SKIP_ON_COPY = new Set([
  'Cache',
  'Code Cache',
  'DawnGraphiteCache',
  'DawnWebGPUCache',
  'GPUCache',
  'GPUPersistentCache',
  'GrShaderCache',
  'ShaderCache',
  'blob_storage',
  'Shared Dictionary',
  'Dictionaries',
  'Extension State'
])

// 必须在 app ready 之前设置，之后的 getPath('userData') 才会返回新目录
app.setPath('userData', join(app.getPath('appData'), APP_DIR_NAME))

/**
 * 旧版本的用户数据（登录态 Cookie、settings.json）迁移到新目录。
 * 仅在新目录还没有 settings.json 时执行一次，避免反复覆盖。
 */
function migrateLegacyUserData(): void {
  try {
    const appData = app.getPath('appData')
    const current = app.getPath('userData')
    // 已有配置就说明是正常启动，不再迁移
    if (existsSync(join(current, 'settings.json'))) return

    for (const name of LEGACY_DIR_NAMES) {
      const legacy = join(appData, name)
      if (!existsSync(legacy)) continue

      mkdirSync(current, { recursive: true })
      // 只搬「配置 + 登录态 + 分区元信息」，缓存目录由 Chromium 自己重建
      for (const item of ['settings.json', 'Partitions', 'Local State']) {
        const from = join(legacy, item)
        if (!existsSync(from)) continue
        cpSync(from, join(current, item), {
          recursive: true,
          filter: (src) => !SKIP_ON_COPY.has(basename(src))
        })
      }
      // 迁移一次就够，找到第一个存在的旧目录即返回
      return
    }
  } catch {
    /* 迁移失败不阻塞启动：重新登录一次即可 */
  }
}

migrateLegacyUserData()

let mainWindow: BrowserWindow | null = null

/**
 * 给媒体域名补 Referer。
 *
 * 浏览微博时图片 <img>、视频 <video> 是渲染进程直接发起的请求，走 defaultSession
 * （登录态在 persist:weibo 分区，两套 session 不共享），而图床和视频 CDN 都会校验 Referer：
 * 实测缺 Referer 一律 403，带上后图片正常、视频返回 206 且支持拖动进度条。
 *
 * 只对这两个媒体域名生效，且已有 Referer 时不覆盖，不影响其它请求。
 */
function installMediaReferer(): void {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    { urls: ['*://*.sinaimg.cn/*', '*://*.weibocdn.com/*'] },
    (details, callback) => {
      const headers = { ...details.requestHeaders }
      // 头名大小写不固定，统一判断一次
      const hasReferer = Object.keys(headers).some((key) => key.toLowerCase() === 'referer')
      if (!hasReferer) {
        // 视频 CDN 认 weibo.com，图床认移动端域名
        headers.Referer = /weibocdn\.com/i.test(details.url)
          ? 'https://weibo.com/'
          : 'https://m.weibo.cn/'
      }
      callback({ requestHeaders: headers })
    }
  )
}

/**
 * 创建主窗口。
 * sandbox 关掉是为了让 preload 能直接用 Node 侧的类型；renderer 侧仍然 contextIsolation + 无 nodeIntegration，
 * 渲染层拿不到 Node，只能通过 window.api 走 IPC。
 */
function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 820,
    minWidth: 980,
    minHeight: 640,
    show: false,
    title: 'hiWeibo',
    backgroundColor: '#0f1116',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false
    }
  })

  mainWindow.on('ready-to-show', () => mainWindow?.show())
  mainWindow.on('closed', () => {
    mainWindow = null
  })

  // 页面里的 target=_blank 等外链一律交给系统浏览器，不在应用内开新窗口
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  // 开发态加载 vite 的 dev server（支持 HMR），打包态加载构建产物
  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && rendererUrl) {
    void mainWindow.loadURL(rendererUrl)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  // Windows 任务栏归组标识，非 Windows 上是空操作
  app.setAppUserModelId('com.hongwei.hiweibo')
  // 把基于会话的 fetch 注入爬虫层，这样请求自动带登录 Cookie
  setFetchImpl(sessionFetch)
  // 浏览页的图片/视频由渲染进程直连，需要补 Referer 才不会被 CDN 拒绝
  installMediaReferer()
  registerIpc(() => mainWindow)
  createWindow()

  // macOS 上点 Dock 图标时，若没有窗口则重建
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  // macOS 的惯例是关窗不退出应用
  if (process.platform !== 'darwin') app.quit()
})