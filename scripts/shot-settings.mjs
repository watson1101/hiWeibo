/** 打开设置弹窗截图 */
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
const evaluate = async (expression) => {
  const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
  return r.result?.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

await evaluate(`(() => {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '设置')
  if (btn) btn.click()
})()`)
await sleep(1200)
const info = await evaluate(`(() => {
  const d = document.querySelector('.dialog')
  return {
    open: Boolean(d),
    text: d ? d.innerText.slice(0, 260).replace(/\\n+/g, ' | ') : '',
    rootValue: d?.querySelector('input.input')?.value ?? ''
  }
})()`)
console.log(JSON.stringify(info, null, 2))
await evaluate(REDACT)
const shot = await send('Page.captureScreenshot', { format: 'png' })
mkdirSync('docs', { recursive: true })
writeFileSync('docs/settings-dialog.png', Buffer.from(shot.result.data, 'base64'))
await evaluate(`(() => {
  const btn = [...document.querySelectorAll('.dialog button')].find((b) => b.textContent.trim() === '取消')
  if (btn) btn.click()
})()`)
ws.close()