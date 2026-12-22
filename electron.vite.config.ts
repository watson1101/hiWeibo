/**
 * electron-vite 构建配置（三份独立构建：main / preload / renderer）
 *
 * 关键取舍：
 * - externalizeDepsPlugin：把 dependencies 里的包（electron、pg 等）标记为外部依赖，
 *   不打进 bundle，运行时从 node_modules 加载。原生模块和大包必须这样，否则会出问题。
 * - renderer 的 server.fs.allow 放开到 src：渲染层要 import '../../shared/types'，
 *   默认只允许 root 目录内的文件访问，不放行会 403。
 * - 产物目录由 electron-vite 的约定决定（out/main、out/preload、out/renderer），
 *   主进程 index.ts 里加载页面时用的就是这个路径。
 */
import { resolve } from 'node:path'
import react from '@vitejs/plugin-react'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        // 入口固定为 src/main/index.ts，对应 package.json 的 main 字段（构建后在 out/main）
        input: { index: resolve(__dirname, 'src/main/index.ts') }
      }
    }
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts') }
      }
    }
  },
  renderer: {
    // root 指向 src/renderer，index.html 就在这一层
    root: resolve(__dirname, 'src/renderer'),
    resolve: {
      alias: {
        // 用 '@renderer/xxx' 代替一长串相对路径
        '@renderer': resolve(__dirname, 'src/renderer/src')
      }
    },
    server: {
      fs: {
        // 允许读取 src 下的共享类型文件，否则 dev server 会拒绝跨 root 的 import
        allow: [resolve(__dirname, 'src')]
      }
    },
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/renderer/index.html') }
      }
    },
    plugins: [react()]
  }
})
