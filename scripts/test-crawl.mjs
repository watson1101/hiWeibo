// 真实抓取验证：1 页、仅图片、1 天范围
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
  const today = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  const day = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`

  const cfg = {
    input: '2803301701',
    since: day,
    until: day,
    images: true,
    covers: false,
    videos: false,
    root: 'C:\\workspace\\github\\hiWeibo\\.tmp-test',
    concurrency: 3,
    minGapMs: 500,
    maxGapMs: 1500,
    maxPages: 1
  }

  const started = await cdp.evaluate(
    `window.api.startTask(${JSON.stringify(cfg)}).then(r => JSON.stringify(r)).catch(e => 'ERR: ' + e.message)`
  )
  console.log('任务标识:', started, '| 区间:', day)

  for (let i = 0; i < 40; i++) {
    await sleep(4000)
    const line = await cdp.evaluate(
      "(document.querySelector('.task')?.innerText ?? '').replace(/\\n/g, ' | ')"
    )
    if (line) console.log(`[${(i + 1) * 4}s]`, line.slice(0, 160))
    const done = await cdp.evaluate(
      "!!document.querySelector('.task .badge.done, .task .badge.error, .task .badge.stopped')"
    )
    if (done) break
  }

  console.log('\n--- 日志尾部 ---')
  console.log(
    await cdp.evaluate(
      "Array.from(document.querySelectorAll('.log-line')).slice(-14).map(e => e.innerText.replace(/\\n/g,' ')).join('\\n')"
    )
  )

  cdp.close()
}

main().catch((err) => {
  console.error('失败:', err.message)
  process.exit(1)
})