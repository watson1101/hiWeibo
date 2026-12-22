/** 打开搜索弹窗并截图，用于交付展示 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { REDACT } from './redact.mjs'

const PORT = process.env.CDP_PORT ?? '9222'
const res = await fetch(`http://127.0.0.1:${PORT}/json/list`)
const list = await res.json()
const page = list.find((t) => t.type === 'page' && /hiWeibo/.test(t.title))
const ws = new WebSocket(page.webSocketDebuggerUrl)

let id = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const msg = JSON.parse(ev.data)
  if (msg.id && pending.has(msg.id)) {
    pending.get(msg.id)(msg)
    pending.delete(msg.id)
  }
})
await new Promise((r) => ws.addEventListener('open', r))

function send(method, params = {}) {
  const mid = ++id
  return new Promise((resolve) => {
    pending.set(mid, resolve)
    ws.send(JSON.stringify({ id: mid, method, params }))
  })
}

const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  return r.result?.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 确保页面已加载，打开弹窗、搜索并等待结果
await evaluate(`(() => {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '搜昵称')
  if (!btn) return 'no-button'
  btn.click(); return 'ok'
})()`)
await sleep(500)
await evaluate(`(() => {
  const el = document.querySelector('.dialog input.input')
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  setter.call(el, '人民日报')
  el.dispatchEvent(new Event('input', { bubbles: true }))
})()`)
await sleep(300)
await evaluate(`(() => {
  const btn = [...document.querySelectorAll('.dialog button')].find((b) => b.textContent.trim() === '搜索')
  btn.click()
})()`)
await sleep(4500)

await evaluate(REDACT)
const shot = await send('Page.captureScreenshot', { format: 'png' })
mkdirSync('docs', { recursive: true })
writeFileSync('docs/search-dialog.png', Buffer.from(shot.result.data, 'base64'))
console.log('已保存 docs/search-dialog.png')

// 关掉弹窗，恢复界面
await evaluate(`(() => {
  const btn = [...document.querySelectorAll('.dialog button')].find((b) => b.textContent.trim() === '关闭')
  if (btn) btn.click()
})()`)
ws.close()