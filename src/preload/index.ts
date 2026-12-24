/**
 * 预加载脚本：把主进程能力以 window.api 的形式暴露给渲染层
 *
 * 安全约束：渲染进程开着 contextIsolation 且没有 nodeIntegration，
 * 它拿不到 ipcRenderer，只能通过这里显式暴露的方法调用主进程。
 * 每个方法都只是薄薄一层转发，不在这里做业务判断。
 */
import { contextBridge, ipcRenderer } from 'electron'
import type {
  AppSettings,
  BatchDeleteResult,
  ComposerEvent,
  DbConfig,
  DbTestResult,
  DeletePostResult,
  DeleteProgress,
  Draft,
  FeedKind,
  FeedPage,
  LoginState,
  PublishRequest,
  PublishResult,
  QuickSaveRequest,
  QuickSaveResult,
  StartTaskResult,
  TaskConfig,
  TaskEvent,
  UserSearchItem
} from '../shared/types'

const api = {
  // ---- 设置 ----
  getSettings: (): Promise<AppSettings> => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch: Partial<AppSettings>): Promise<AppSettings> =>
    ipcRenderer.invoke('settings:save', patch),

  // ---- 登录态 ----
  getLoginState: (): Promise<LoginState> => ipcRenderer.invoke('auth:status'),
  loginWithQr: (): Promise<LoginState> => ipcRenderer.invoke('auth:login'),
  loginWithCookie: (raw: string): Promise<LoginState> => ipcRenderer.invoke('auth:cookie', raw),
  logout: (): Promise<LoginState> => ipcRenderer.invoke('auth:logout'),

  // ---- 微博 ----
  searchUsers: (keyword: string): Promise<UserSearchItem[]> =>
    ipcRenderer.invoke('weibo:searchUsers', keyword),

  // ---- 浏览微博 ----
  fetchFeed: (kind: FeedKind, cursor?: string): Promise<FeedPage> =>
    ipcRenderer.invoke('weibo:feed', kind, cursor),
  quickSave: (req: QuickSaveRequest): Promise<QuickSaveResult> =>
    ipcRenderer.invoke('weibo:quickSave', req),

  // ---- 我的微博（列表 + 删除）----
  fetchMyPosts: (cursor?: string): Promise<FeedPage> =>
    ipcRenderer.invoke('weibo:myPosts', cursor),
  deleteMyPost: (id: string): Promise<DeletePostResult> =>
    ipcRenderer.invoke('weibo:deletePost', id),
  deleteMyPosts: (ids: string[]): Promise<BatchDeleteResult> =>
    ipcRenderer.invoke('weibo:deletePosts', ids),
  /** 批量删除时逐条推送的进度，返回取消订阅函数 */
  onDeleteProgress: (cb: (progress: DeleteProgress) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: DeleteProgress): void => cb(payload)
    ipcRenderer.on('weibo:deleteProgress', handler)
    return () => {
      ipcRenderer.off('weibo:deleteProgress', handler)
    }
  },

  publishPost: (req: PublishRequest): Promise<PublishResult> => ipcRenderer.invoke('weibo:publish', req),

  // ---- 草稿箱 / 定时发送 ----
  listDrafts: (): Promise<Draft[]> => ipcRenderer.invoke('drafts:list'),
  saveDraft: (draft: Partial<Draft>): Promise<Draft> => ipcRenderer.invoke('drafts:save', draft),
  removeDraft: (id: string): Promise<void> => ipcRenderer.invoke('drafts:remove', id),
  sendDraftNow: (id: string): Promise<{ result: PublishResult; draft: Draft }> =>
    ipcRenderer.invoke('drafts:sendNow', id),
  cancelDraftSchedule: (id: string): Promise<Draft> => ipcRenderer.invoke('drafts:unschedule', id),
  /** 选图对话框，返回本地绝对路径数组 */
  selectImages: (): Promise<string[]> => ipcRenderer.invoke('dialog:selectImages'),
  /** 本地图片缩略图（base64 data URL），失败返回空串 */
  fileThumb: (path: string): Promise<string> => ipcRenderer.invoke('file:thumb', path),
  openDraftsDir: (): Promise<void> => ipcRenderer.invoke('app:openDraftsDir'),
  /** 定时任务到点后的结果推送（成功/失败），返回取消订阅函数 */
  onComposerEvent: (cb: (event: ComposerEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: ComposerEvent): void => cb(payload)
    ipcRenderer.on('composer:event', handler)
    return () => {
      ipcRenderer.off('composer:event', handler)
    }
  },

  // ---- 数据库 ----
  testDb: (cfg: DbConfig): Promise<DbTestResult> => ipcRenderer.invoke('db:test', cfg),
  initDb: (cfg: DbConfig): Promise<DbTestResult> => ipcRenderer.invoke('db:init', cfg),

  // ---- 系统 ----
  selectDir: (defaultPath?: string): Promise<string | null> =>
    ipcRenderer.invoke('dialog:selectDir', defaultPath),

  // ---- 任务 ----
  startTask: (cfg: TaskConfig): Promise<StartTaskResult> => ipcRenderer.invoke('task:start', cfg),
  stopTask: (taskId: string): Promise<void> => ipcRenderer.invoke('task:stop', taskId),

  openPath: (path: string): Promise<void> => ipcRenderer.invoke('shell:openPath', path),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke('app:openExternal', url),

  // ---- 窗口全屏（媒体浮层双击图片）----
  setFullscreen: (on: boolean): Promise<boolean> => ipcRenderer.invoke('window:setFullscreen', on),
  isFullscreen: (): Promise<boolean> => ipcRenderer.invoke('window:isFullscreen'),

  /**
   * 订阅任务事件。
   * 返回取消订阅函数：组件卸载时必须调用，否则热更新或重复挂载会导致同一个事件被处理多次。
   */
  onTaskEvent: (cb: (event: TaskEvent) => void): (() => void) => {
    const handler = (_event: Electron.IpcRendererEvent, payload: TaskEvent): void => cb(payload)
    ipcRenderer.on('task:event', handler)
    return () => {
      ipcRenderer.off('task:event', handler)
    }
  }
}

contextBridge.exposeInMainWorld('api', api)