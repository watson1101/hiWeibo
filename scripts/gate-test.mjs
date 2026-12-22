// 验证请求闸门：5 个并发任务应被串行化，且两两间隔落在配置区间内
import { gated, configureGap } from '../.tmp/rate-limit.mjs'

const range = configureGap(500, 1500)
console.log('间隔区间:', range)

const stamps = []
const ends = []
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const t0 = Date.now()
await Promise.all(
  Array.from({ length: 6 }, (_, i) =>
    gated(async () => {
      stamps.push(Date.now())
      await sleep(60) // 模拟一次请求耗时
      ends.push(Date.now())
      return i
    })
  )
)

// 上一个请求结束 → 下一个请求开始 的空闲间隔
const idleGaps = stamps.slice(1).map((t, i) => t - ends[i])

console.log('各请求开始时间(相对):', stamps.map((t) => t - t0))
console.log('空闲间隔(上次结束→下次开始):', idleGaps)
console.log('开始到开始间隔:', stamps.slice(1).map((t, i) => t - stamps[i]))
console.log('总耗时:', Date.now() - t0, 'ms')
console.log('空闲间隔是否全部落在 500–1500:', idleGaps.every((g) => g >= 500 && g <= 1500))