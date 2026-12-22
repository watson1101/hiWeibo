import { BrowserWindow, dialog, ipcMain, shell } from 'electron'
import { promises as fs } from 'node:fs'
import type { AppSettings, DbConfig, StartTaskResult, TaskConfig } from '../shared/types'
import { applyCookieString, checkLogin, openLoginWindow, weiboSession } from './crawler/auth'
import { searchUsers } from './crawler/weibo'
import { initDb, testDb } from './db'
import { getSettings, saveSettings } from './store/settings'
import { TaskRunner } from './task/runner'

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

export function registerIpc(getWindow: () => BrowserWindow | null): void {
  const runners = new Map<string, TaskRunner>()

  ipcMain.handle('settings:get', async () => getSettings())

  ipcMain.handle('settings:save', async (_event, patch: Partial<AppSettings>) => {
    return saveSettings(patch ?? {})
  })

  ipcMain.handle('db:test', async (_event, cfg: DbConfig) => testDb(cfg))

  ipcMain.handle('db:init', async (_event, cfg: DbConfig) => initDb(cfg))

  ipcMain.handle('auth:status', async () => checkLogin())

  ipcMain.handle('auth:login', async () => openLoginWindow())

  ipcMain.handle('auth:cookie', async (_event, raw: string) => applyCookieString(raw))

  ipcMain.handle('auth:logout', async () => {
    await weiboSession().clearStorageData({ storages: ['cookies'] })
    return { loggedIn: false, message: '已退出登录' }
  })

  ipcMain.handle('weibo:searchUsers', async (_event, keyword: string) => {
    const q = String(keyword ?? '').trim()
    if (!q) throw new Error('请输入要搜索的博主昵称')
    if (q.length > 40) throw new Error('关键词太长，请精简后再搜')
    return searchUsers(q)
  })

  ipcMain.handle('dialog:selectDir', async (_event, defaultPath?: string) => {
    const win = getWindow()
    const options: Electron.OpenDialogOptions = {
      title: '选择保存目录',
      defaultPath,
      properties: ['openDirectory', 'createDirectory']
    }
    const result = win
      ? await dialog.showOpenDialog(win, options)
      : await dialog.showOpenDialog(options)
    if (result.canceled || result.filePaths.length === 0) return null
    return result.filePaths[0]
  })

  ipcMain.handle('task:start', async (_event, cfg: TaskConfig): Promise<StartTaskResult> => {
    validateTaskConfig(cfg)
    const taskId = `t_${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`
    const settings = await getSettings()
    const runner = new TaskRunner(taskId, cfg, settings.db, (event) => {
      getWindow()?.webContents.send('task:event', event)
    })
    runners.set(taskId, runner)
    void runner.start().finally(() => runners.delete(taskId))
    return { taskId }
  })

  ipcMain.handle('task:stop', async (_event, taskId: string) => {
    runners.get(taskId)?.stop()
  })

  ipcMain.handle('shell:openPath', async (_event, target: string) => {
    if (!target) return
    await fs.mkdir(target, { recursive: true }).catch(() => undefined)
    await shell.openPath(target)
  })

  ipcMain.handle('app:openExternal', async (_event, url: string) => {
    if (/^https?:\/\//i.test(String(url))) await shell.openExternal(String(url))
  })
}