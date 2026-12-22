/** 造两张卡、勾选、开右键菜单并截图 */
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
  if (r.result?.exceptionDetails) return { error: r.result.exceptionDetails.exception?.description }
  return r.result?.result?.value
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

for (const uid of ['9999999993', '9999999994']) {
  await evaluate(`(() => {
    const input = document.querySelectorAll('.sidebar input.input')[0]
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, '${uid}')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    const btn = [...document.querySelectorAll('.sidebar button')].find((b) => b.textContent.trim() === '开始抓取')
    btn.click()
  })()`)
  await sleep(3000)
}
await sleep(1500)

// 勾选第二张卡，演示多选状态
await evaluate(`(() => {
  const boxes = document.querySelectorAll('.task .task-check input')
  if (boxes[1]) boxes[1].click()
})()`)
await sleep(300)

// 在第一张卡上右键
await evaluate(`(() => {
  const card = document.querySelector('.task')
  card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 700, clientY: 300 }))
})()`)
await sleep(400)

const info = await evaluate(`(() => ({
  cards: document.querySelectorAll('.task').length,
  selectedCards: document.querySelectorAll('.task.selected').length,
  menuItems: [...document.querySelectorAll('.context-item')].map((b) => b.textContent.trim()),
  toolbar: document.querySelector('.tasks-toolbar')?.innerText.replace(/\\n+/g, ' | ') ?? ''
}))()`)
console.log(JSON.stringify(info, null, 2))

await evaluate(REDACT)
const shot = await send('Page.captureScreenshot', { format: 'png' })
mkdirSync('docs', { recursive: true })
writeFileSync('docs/task-manage.png', Buffer.from(shot.result.data, 'base64'))

// 收尾：全选删除，恢复空状态
await evaluate(`(() => {
  document.body.click()
  const box = document.querySelector('.tasks-toolbar input[type=checkbox]')
  if (box && !box.checked) box.click()
})()`)
await sleep(300)
await evaluate(`(() => {
  const btn = [...document.querySelectorAll('.tasks-toolbar button')].find((b) => b.textContent.trim() === '删除所选')
  if (btn) btn.click()
})()`)
await sleep(600)
console.log('清理后任务数:', await evaluate(`document.querySelectorAll('.task').length`))
ws.close()