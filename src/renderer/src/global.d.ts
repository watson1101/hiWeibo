/// <reference types="vite/client" />
/**
 * 渲染层的全局类型补充
 *
 * - vite/client（上一行的三斜线指令）：让 TS 认识 import.meta.env、?url 导入等 Vite 特性，
 *   注意三斜线指令必须放在文件最顶部，前面不能有其它语句
 * - *.css：CSS 在 Vite 里被当成副作用导入，类型上默认导出一个字符串
 * - window.api：把 preload 暴露的能力声明出来（实现见 src/preload/index.ts）
 */

declare module '*.css' {
  const content: string
  export default content
}

import type { HiWeiboApi } from '../../shared/types'

declare global {
  interface Window {
    api: HiWeiboApi
  }
}

export {}
