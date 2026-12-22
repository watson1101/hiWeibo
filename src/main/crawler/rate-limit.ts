/**
 * 全局请求闸门（防封核心）
 *
 * 任意两次向微博发起的请求之间，强制一个随机间隔 [minGap, maxGap]（默认 500–1500ms），
 * 且同一时刻只允许一个请求在途（串行排队），避免并发突发触发风控。
 * 翻页、长文补全、图片与视频下载全部走同一道闸门。
 */

export const DEFAULT_GAP_MIN_MS = 500
export const DEFAULT_GAP_MAX_MS = 1500
/** 允许配置的下限，低于 500ms 对微博来说过于激进，这里只放到 100ms */
export const GAP_LIMIT_MIN_MS = 100
export const GAP_LIMIT_MAX_MS = 60000

/** 当前生效的间隔区间（毫秒），由 configureGap 修改 */
let gapMin = DEFAULT_GAP_MIN_MS
let gapMax = DEFAULT_GAP_MAX_MS

/**
 * 串行队列的队尾。
 * 每个请求把自己的完成信号挂到 chain 上，后来的请求先 await 前一个的完成信号，
 * 于是天然形成"一次只跑一个"的队列，不需要额外的锁或信号量。
 */
let chain: Promise<void> = Promise.resolve()
/** 上一次请求「结束」的时刻（不是开始），间隔从上一次结束算起 */
let lastFinishedAt = 0
/** 最近一次实际抽到的间隔，用于界面展示与自检 */
let lastGapMs = 0

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** 把任意输入夹到 [min, max]，非数字时退回 min */
function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/** 设置随机间隔区间，非法值会自动夹到合法范围，并保证 max >= min */
export function configureGap(min: number, max: number): { min: number; max: number } {
  gapMin = clamp(min, GAP_LIMIT_MIN_MS, GAP_LIMIT_MAX_MS)
  // 以夹过的 gapMin 作下界，保证区间不会反向
  gapMax = clamp(max, gapMin, GAP_LIMIT_MAX_MS)
  return { min: gapMin, max: gapMax }
}

/** 读取当前区间，供设置界面回显 */
export function currentGapRange(): { min: number; max: number } {
  return { min: gapMin, max: gapMax }
}

/** 每次取一个新的随机值 */
export function randomGapMs(): number {
  return gapMin + Math.floor(Math.random() * (gapMax - gapMin + 1))
}

/** 最近一次抽到的间隔（毫秒），0 表示还没发生过等待 */
export function lastGap(): number {
  return lastGapMs
}

/**
 * 在闸门内执行一次网络请求。
 * 同一时刻只有一个任务能进入，且进入前会补足随机间隔。
 *
 * 用法约束：调用方不要再嵌套 gated（会自己等自己，直接死锁）。
 * 需要复用的「带 Cookie 的 fetch」应当只包一层，由外层统一过闸。
 */
export async function gated<T>(task: () => Promise<T>): Promise<T> {
  // 记住队尾，自己则成为新的队尾
  const previous = chain
  let release: () => void = () => undefined
  chain = new Promise<void>((resolve) => {
    release = resolve
  })

  // 排在前一个请求之后
  await previous

  try {
    if (lastFinishedAt > 0) {
      // 目标间隔是随机的，实际等待 = 目标间隔 - 已经过去的时间
      const target = randomGapMs()
      const elapsed = Date.now() - lastFinishedAt
      const wait = target - elapsed
      lastGapMs = target
      if (wait > 0) await sleep(wait)
    } else {
      // 进程内第一个请求，不需要等待
      lastGapMs = 0
    }

    return await task()
  } finally {
    // 无论成功、失败还是被取消，都要记录结束时刻并交出队尾，否则队列会永久卡住
    lastFinishedAt = Date.now()
    release()
  }
}