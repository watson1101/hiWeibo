import { contextBridge, ipcRenderer } from 'electron'
import type {
  AppSettings,
  DbConfig,
  DbTestResult,
  LoginState,
  StartTaskResult,
  TaskConfig,
  TaskEvent,
  UserSearchItem
} from '../shared/types'

const api = {
  getSettings: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch: Partial<AppSettings>): Promise<AppSettings> =>
    ipcRenderer.invoke('settings:save', patch),
  getLoginState: (): Promise<LoginState> => ipcRenderer.invoke('auth:status'),
  loginWithQr: (): Promise<LoginState> => ipcRenderer.invoke('auth:login'),
  loginWithCookie: (raw: string): Promise<LoginState> => ipcRenderer.invoke('auth:cookie', raw),
  logout: (): Promise<LoginState> => ipcRenderer.invoke('auth:logout'),
  searchUsers: (keyword: string): Promise<UserSearchItem[]> =>
    ipcRenderer.invoke('weibo:searchUsers', keyword),
  testDb: (cfg: DbConfig): Promise<DbTestResult> => ipcRenderer.invoke('db:test', cfg),
  initDb: (cfg: DbConfig): Promise<DbTestResult> => ipcRenderer.invoke('db:init', cfg),
  selectDir: (defaultPath?: string): Promise<string | null> =>
    ipcRenderer.invoke('dialog:selectDir', defaultPath),
  startTask: (cfg: TaskConfig): Promise<StartTaskResult> => ipcRenderer.invoke('task:start', cfg),
  stopTask: (taskId: string): Promise<void> => ipcRenderer.invoke('task:stop', taskId),
  openPath: (path: string): Promise<void> => ipcRenderer.invoke('shell:openPath', path),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('app:openExternal', url),
  onTaskEvent: (cb: (event: TaskEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: TaskEvent): void => cb(payload)
    ipcRenderer.on('task:event', handler)
    return () => {
      ipcRenderer.off('task:event', handler)
    }
  }
}

contextBridge.exposeInMainWorld('api', api)