/**
 * 全局请求闸门（防封核心）
 *
 * 任意两次向微博发起的请求之间，强制一个随机间隔 [minGap, maxGap]（默认 500–1500ms），
 * 且同一时刻只允许一个请求在途（串行排队），避免并发突发触发风控。
 * 翻页、长文补全、图片与视频下载全部走同一道闸门。
 */

export const DEFAULT_GAP_MIN_MS = 500
export const DEFAULT_GAP_MAX_MS = 1500
export const GAP_LIMIT_MIN_MS = 100
export const GAP_LIMIT_MAX_MS = 60000

let gapMin = DEFAULT_GAP_MIN_MS
let gapMax = DEFAULT_GAP_MAX_MS

let chain: Promise<void> = Promise.resolve()
let lastFinishedAt = 0
let lastGapMs = 0

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/** 设置随机间隔区间，非法值会自动夹到合法范围，并保证 max >= min */
export function configureGap(min: number, max: number): { min: number; max: number } {
  gapMin = clamp(min, GAP_LIMIT_MIN_MS, GAP_LIMIT_MAX_MS)
  gapMax = clamp(max, gapMin, GAP_LIMIT_MAX_MS)
  return { min: gapMin, max: gapMax }
}

export function currentGapRange(): { min: number; max: number } {
  return { min: gapMin, max: gapMax }
}

/** 每次取一个新的随机值 */
export function randomGapMs(): number {
  return gapMin + Math.floor(Math.random() * (gapMax - gapMin + 1))
}

export function lastGap(): number {
  return lastGapMs
}

/**
 * 在闸门内执行一次网络请求。
 * 同一时刻只有一个任务能进入，且进入前会补足随机间隔。
 */
export async function gated<T>(task: () => Promise<T>): Promise<T> {
  const previous = chain
  let release: () => void = () => undefined
  chain = new Promise<void>((resolve) => {
    release = resolve
  })

  await previous

  try {
    if (lastFinishedAt > 0) {
      const target = randomGapMs()
      const elapsed = Date.now() - lastFinishedAt
      const wait = target - elapsed
      lastGapMs = target
      if (wait > 0) await sleep(wait)
    } else {
      lastGapMs = 0
    }

    return await task()
  } finally {
    lastFinishedAt = Date.now()
    release()
  }
}