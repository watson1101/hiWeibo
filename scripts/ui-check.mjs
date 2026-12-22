// 通过 CDP 检查渲染进程是否正常加载、window.api 是否注入
const endpoint = `http://127.0.0.1:${process.env.CDP_PORT ?? '9222'}/json/list`

async function main() {
  let targets
  for (let i = 0; i < 20; i++) {
    try {
      const res = await fetch(endpoint)
      targets = await res.json()
      if (targets.length) break
    } catch {
      /* 等待调试端口就绪 */
    }
    await new Promise((r) => setTimeout(r, 500))
  }
  if (!targets || !targets.length) {
    console.log('未能连上调试端口')
    process.exit(1)
  }

  const page = targets.find((t) => t.type === 'page') ?? targets[0]
  console.log('目标页面:', page.title, '|', page.url)

  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })

  let seq = 0
  const pending = new Map()
  ws.onmessage = (event) => {
    const msg = JSON.parse(event.data)
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg)
      pending.delete(msg.id)
    }
  }

  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = ++seq
      pending.set(id, resolve)
      ws.send(JSON.stringify({ id, method, params }))
    })

  const evaluate = async (expression) => {
    const res = await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true
    })
    return res.result?.result?.value
  }

  console.log('window.api 类型:', await evaluate('typeof window.api'))
  console.log('api 方法数:', await evaluate('window.api ? Object.keys(window.api).length : 0'))
  console.log('chip 数量:', await evaluate("document.querySelectorAll('.chip').length"))
  console.log('任务卡片数:', await evaluate("document.querySelectorAll('.task').length"))
  console.log('页面文本片段:')
  console.log(await evaluate('document.body.innerText.slice(0, 400)'))
  console.log('存在错误提示:', await evaluate("document.querySelectorAll('.error-text').length"))

  ws.close()
}

main().catch((err) => {
  console.error('检查失败:', err.message)
  process.exit(1)
})