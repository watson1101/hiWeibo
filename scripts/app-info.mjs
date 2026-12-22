/** 读界面基本信息：标题、品牌、登录态、配置 */
const PORT = process.env.CDP_PORT ?? '9222'
const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json()
const page = list.find((t) => t.type === 'page')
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
const ev = (expression) =>
  new Promise((resolve) => {
    const i = ++id
    pending.set(i, (m) => resolve(m.result?.result?.value))
    ws.send(
      JSON.stringify({
        id: i,
        method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true }
      })
    )
  })

console.log(
  JSON.stringify(
    {
      pageTitle: await ev('document.title'),
      brand: await ev(`document.querySelector('.brand').innerText.split('\\n').join('')`),
      login: await ev('window.api.getLoginState()'),
      saveRoot: await ev('window.api.getSettings().then((s) => s.download.root)'),
      apiMethods: await ev('Object.keys(window.api).length')
    },
    null,
    2
  )
)
ws.close()