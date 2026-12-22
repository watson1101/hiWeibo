/** 验证任务卡右键删除 / 多选批量删除 */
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
const count = () => evaluate(`document.querySelectorAll('.task').length`)

// 1) 造两张任务卡（无效 UID，会快速失败，不影响数据）：走界面真实流程
for (const uid of ['9999999991', '9999999992']) {
  await evaluate(`(() => {
    const input = document.querySelectorAll('.sidebar input.input')[0]
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(input, '${uid}')
    input.dispatchEvent(new Event('input', { bubbles: true }))
    const btn = [...document.querySelectorAll('.sidebar button')].find((b) => b.textContent.trim() === '开始抓取')
    btn.click()
    return 'started'
  })()`)
  await sleep(3500)
}
await sleep(2000)
console.log('造卡后任务数:', await count())

// 2) 右键第一张卡
const menu = await evaluate(`(() => {
  const card = document.querySelector('.task')
  if (!card) return 'no-card'
  card.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 520, clientY: 260 }))
  return 'dispatched'
})()`)
await sleep(400)
const menuInfo = await evaluate(`(() => {
  const m = document.querySelector('.context-menu')
  return m ? { open: true, items: m.innerText.split('\\n').filter(Boolean), pos: { x: Math.round(m.getBoundingClientRect().x), y: Math.round(m.getBoundingClientRect().y) } } : { open: false }
})()`)
console.log('右键菜单:', menu, JSON.stringify(menuInfo, null, 2))

// 3) 点「删除本条」
await evaluate(`(() => {
  const btn = [...document.querySelectorAll('.context-item')].find((b) => b.textContent.trim() === '删除本条')
  if (btn) btn.click()
})()`)
await sleep(600)
console.log('删除单条后任务数:', await count())

// 4) 全选 + 删除所选
const all = await evaluate(`(() => {
  const box = document.querySelector('.tasks-toolbar input[type=checkbox]')
  if (!box) return 'no-checkbox'
  box.click()
  return 'clicked'
})()`)
await sleep(400)
const selText = await evaluate(`document.querySelector('.tasks-toolbar')?.innerText.replace(/\\n+/g, ' | ') ?? ''`)
console.log('全选后工具栏:', all, '|', selText)

await evaluate(`(() => {
  const btn = [...document.querySelectorAll('.tasks-toolbar button')].find((b) => b.textContent.trim() === '删除所选')
  if (btn) btn.click()
})()`)
await sleep(800)
console.log('批量删除后任务数:', await count())
console.log('无任务时提示:', await evaluate(`document.querySelector('.empty')?.innerText.replace(/\\n+/g, ' ') ?? '(无提示)'`))

ws.close()