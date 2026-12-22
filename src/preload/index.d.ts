import type { HiWeiboApi } from '../shared/types'

declare global {
  interface Window {
    api: HiWeiboApi
  }
}

export {}