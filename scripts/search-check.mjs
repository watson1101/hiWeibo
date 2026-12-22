/** 用 CDP 驱动界面验证「按昵称搜索博主」 */
const PORT = process.env.CDP_PORT ?? '9222'

async function getPage() {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/list`)
  const list = await res.json()
  const page = list.find((t) => t.type === 'page' && /hiWeibo/.test(t.title))
  if (!page) throw new Error('没找到应用页面')
  return page.webSocketDebuggerUrl
}

const ws = new WebSocket(await getPage())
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

async function evaluate(expression) {
  const res = await send('Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true
  })
  if (res.result?.exceptionDetails) {
    return { error: res.result.exceptionDetails.exception?.description ?? '异常' }
  }
  return res.result?.result?.value
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 1) 直接调 API 看接口是否通
const apiResult = await evaluate(`
  window.api.searchUsers('人民日报').then((list) => ({
    count: list.length,
    first: list.slice(0, 3).map((u) => ({ uid: u.uid, name: u.screenName, fans: u.followers, verified: u.verified }))
  })).catch((e) => ({ error: String(e && e.message || e) }))
`)
console.log('接口层结果:', JSON.stringify(apiResult, null, 2))

// 2) 打开搜索弹窗，输入关键词并搜索
await evaluate(`(() => {
  const btn = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '搜昵称')
  if (!btn) return 'no-button'
  btn.click()
  return 'clicked'
})()`)
await sleep(600)

await evaluate(`(() => {
  const el = document.querySelector('.dialog input.input')
  if (!el) return 'no-input'
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  setter.call(el, '人民日报')
  el.dispatchEvent(new Event('input', { bubbles: true }))
  return 'typed'
})()`)
await sleep(300)

await evaluate(`(() => {
  const btn = [...document.querySelectorAll('.dialog button')].find((b) => b.textContent.trim() === '搜索')
  if (!btn) return 'no-search-button'
  btn.click()
  return 'searched'
})()`)
await sleep(4000)

const listView = await evaluate(`(() => {
  const items = [...document.querySelectorAll('.user-item')]
  return {
    count: items.length,
    samples: items.slice(0, 3).map((it) => it.innerText.replace(/\\n+/g, ' | ').trim())
  }
})()`)
console.log('弹窗列表:', JSON.stringify(listView, null, 2))

// 3) 选用第一个，检查回填
const pick = await evaluate(`(() => {
  const item = document.querySelector('.user-item')
  if (!item) return 'no-item'
  item.click()
  return 'picked'
})()`)
await sleep(600)

const after = await evaluate(`(() => ({
  inputValue: document.querySelector('.sidebar input.input')?.value ?? '',
  pickedText: document.querySelector('.picked')?.innerText ?? '',
  dialogOpen: Boolean(document.querySelector('.dialog'))
}))()`)
console.log('选用后:', pick, JSON.stringify(after, null, 2))

ws.close()