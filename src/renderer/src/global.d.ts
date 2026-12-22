/// <reference types="vite/client" />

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