import { cpSync, existsSync, mkdirSync } from 'node:fs'
import { basename, join } from 'node:path'
import { BrowserWindow, app, shell } from 'electron'
import { sessionFetch } from './crawler/auth'
import { setFetchImpl } from './crawler/http'
import { registerIpc } from './ipc'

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

app.setPath('userData', join(app.getPath('appData'), APP_DIR_NAME))

/**
 * 旧版本的用户数据（登录态 Cookie、settings.json）迁移到新目录。
 * 仅在新目录还没有 settings.json 时执行一次，避免反复覆盖。
 */
function migrateLegacyUserData(): void {
  try {
    const appData = app.getPath('appData')
    const current = app.getPath('userData')
    if (existsSync(join(current, 'settings.json'))) return

    for (const name of LEGACY_DIR_NAMES) {
      const legacy = join(appData, name)
      if (!existsSync(legacy)) continue

      mkdirSync(current, { recursive: true })
      for (const item of ['settings.json', 'Partitions', 'Local State']) {
        const from = join(legacy, item)
        if (!existsSync(from)) continue
        cpSync(from, join(current, item), {
          recursive: true,
          filter: (src) => !SKIP_ON_COPY.has(basename(src))
        })
      }
      return
    }
  } catch {
    /* 迁移失败不阻塞启动：重新登录一次即可 */
  }
}

migrateLegacyUserData()

let mainWindow: BrowserWindow | null = null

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

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })

  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (!app.isPackaged && rendererUrl) {
    void mainWindow.loadURL(rendererUrl)
  } else {
    void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  app.setAppUserModelId('com.hongwei.hiweibo')
  setFetchImpl(sessionFetch)
  registerIpc(() => mainWindow)
  createWindow()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})