// 端到端：从渲染进程发起任务，验证 IPC → runner → 事件回传 → 日志面板
const endpoint = 'http://127.0.0.1:9222/json/list'

async function connect() {
  const targets = await (await fetch(endpoint)).json()
  const page = targets.find((t) => t.type === 'page')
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
  const evaluate = (expression) =>
    new Promise((resolve) => {
      const id = ++seq
      pending.set(id, (msg) => resolve(msg.result?.result?.value))
      ws.send(
        JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: { expression, returnByValue: true, awaitPromise: true }
        })
      )
    })
  return { evaluate, close: () => ws.close() }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function main() {
  const cdp = await connect()

  const cfg = {
    input: '2803301701',
    since: '2026-11-17',
    until: '2026-12-17',
    images: true,
    covers: true,
    videos: true,
    root: 'C:\\workspace\\github\\hiWeibo\\.tmp-test',
    concurrency: 3,
    delayMs: 1500,
    maxPages: 5
  }

  const started = await cdp.evaluate(
    `window.api.startTask(${JSON.stringify(cfg)}).then(r => JSON.stringify(r)).catch(e => 'ERR: ' + e.message)`
  )
  console.log('启动结果:', started)

  await sleep(5000)

  console.log('\n--- 日志面板内容 ---')
  console.log(await cdp.evaluate("document.querySelector('.logs-body')?.innerText ?? '(无)'"))

  console.log('\n--- 任务卡片 ---')
  console.log(await cdp.evaluate("document.querySelectorAll('.task').length"))

  cdp.close()
}

main().catch((err) => {
  console.error('失败:', err.message)
  process.exit(1)
})