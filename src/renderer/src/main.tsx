/**
 * 渲染进程入口
 *
 * 只做一件事：把 <App /> 挂到 index.html 的 #root 上。
 * StrictMode 会在开发期重复执行副作用，用来提前暴露「监听没解绑」「依赖写错」这类问题。
 */
import React from 'react'
import ReactDOM from 'react-dom/client'
import { App } from './App'
import './styles.css'

// index.html 里必须有 id="root" 的容器，这里的断言依赖模板不被改动
ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
)
