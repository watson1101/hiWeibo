/**
 * 给渲染进程的 window 补上 api 字段的类型声明。
 * 实际实现在 src/preload/index.ts，这里只负责让 TS 在 renderer 里认识 window.api。
 */
import type { HiWeiboApi } from '../shared/types'

declare global {
  interface Window {
    api: HiWeiboApi
  }
}

export {}
