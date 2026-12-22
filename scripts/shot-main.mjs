/** 截主界面 */
import { writeFileSync, mkdirSync } from 'node:fs'
import { REDACT } from './redact.mjs'
const PORT = process.env.CDP_PORT ?? '9222'
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page' && /hiWeibo/.test(t.title))
const ws = new WebSocket(page.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
ws.addEventListener('message', (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    pending.get(m.id)(m)
    pending.delete(m.id)
  }
})
await new Promise((r) => ws.addEventListener('open', r))
const send = (method, params = {}) => {
  const mid = ++id
  return new Promise((resolve) => {
    pending.set(mid, resolve)
    ws.send(JSON.stringify({ id: mid, method, params }))
  })
}
const shot = await send('Runtime.evaluate', { expression: REDACT, awaitPromise: true, returnByValue: true })
void shot
const png = await send('Page.captureScreenshot', { format: 'png' })
mkdirSync('docs', { recursive: true })
writeFileSync('docs/main-window.png', Buffer.from(png.result.data, 'base64'))
console.log('已保存 docs/main-window.png')
ws.close()