/**
 * 验证「保存目录」是否改完即存、重启保留
 * 用法：node scripts/root-persist.mjs get
 *      node scripts/root-persist.mjs set "D:\WeiboSpiderTest"
 */
const PORT = process.env.CDP_PORT ?? '9222'
const [mode, value] = process.argv.slice(2)

const res = await fetch(`http://127.0.0.1:${PORT}/json/list`)
const list = await res.json()
const page = list.find((t) => t.type === 'page' && /hiWeibo/.test(t.title))
if (!page) throw new Error('没找到应用页面')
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

// 保存目录是左侧第 4 个字段里的 input
const ROOT_INPUT = `.sidebar .field:nth-of-type(4) input.input`

if (mode === 'get') {
  const current = await evaluate(`(() => ({
    input: document.querySelector(${JSON.stringify(ROOT_INPUT)})?.value ?? '',
    stored: window.api.getSettings().then((s) => s.download.root)
  }))()`)
  const stored = await evaluate(`window.api.getSettings().then((s) => s.download.root)`)
  console.log(JSON.stringify({ input: current.input, stored }, null, 2))
} else if (mode === 'set') {
  const result = await evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(ROOT_INPUT)})
    if (!el) return 'no-input'
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
    setter.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event('input', { bubbles: true }))
    return 'typed'
  })()`)
  await sleep(2000)
  const stored = await evaluate(`window.api.getSettings().then((s) => s.download.root)`)
  console.log(JSON.stringify({ typed: result, stored }, null, 2))
}

ws.close()