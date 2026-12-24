/**
 * 定时发送调度器
 *
 * 职责：把「到点该发的草稿」变成真实请求。
 *
 * 几个刻意的设计取舍：
 * 1. 进程常驻才有可能到点发出去，所以主进程配合托盘（关窗口不退出）。窗口可能被隐藏、
 *    甚至被销毁，因此通知统一走回调，由 ipc 层自己判断窗口是否还在。
 * 2. 应用重启后重新扫描草稿目录，把未来的任务重新挂上定时器。
 * 3. **已经过期的任务不自动补发**。用户可能几天没开应用，此时突然把他上周写的内容发出去，
 *    比不发更糟。这类任务统一标成 failed 并在草稿箱里显示原因，让用户自己决定要不要手动发。
 * 4. 同一时刻只会有一个发送在跑：微博写接口共用 http.ts 的全局闸门，天然串行，
 *    这里不需要再排队。
 */
import type { ComposerEvent, Draft } from '../../shared/types'
import { publishWeibo } from '../crawler/compose'
import { getSettings } from '../store/settings'
import { listDrafts, patchDraft } from '../store/drafts'

/** draftId -> 定时器句柄 */
const timers = new Map<string, NodeJS.Timeout>()

/** 通知回调，由 ipc 层注入；窗口不存在时自己忽略即可 */
let notify: (event: ComposerEvent) => void = () => undefined

/** setTimeout 的延迟上限是 2^31-1 毫秒（约 24.8 天），超过要分段等 */
const MAX_DELAY = 2 ** 31 - 1

/** 清掉所有已挂的定时器 */
function clearAll(): void {
  for (const timer of timers.values()) clearTimeout(timer)
  timers.clear()
}

/**
 * 真正执行一条草稿的发送。
 * 发送前把状态改成 sending，避免界面在发送过程中还能重复点「立即发送」。
 */
async function fire(draft: Draft): Promise<void> {
  timers.delete(draft.id)
  const sending = await patchDraft(draft.id, { status: 'sending', error: undefined })
  if (!sending) return

  try {
    const settings = await getSettings()
    const result = await publishWeibo({
      content: sending.content,
      images: sending.images,
      visible: sending.visible,
      // 草稿里没记 source 时回落到设置里的默认值
      source: settings.composer.source || undefined
    })

    if (result.ok) {
      const done = await patchDraft(draft.id, {
        status: 'sent',
        postId: result.id,
        error: undefined
      })
      if (done) notify({ type: 'sent', draft: done })
    } else {
      const failed = await patchDraft(draft.id, {
        status: 'failed',
        error: result.error ?? '发送失败'
      })
      if (failed) notify({ type: 'failed', draft: failed })
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    const failed = await patchDraft(draft.id, { status: 'failed', error: message })
    if (failed) notify({ type: 'failed', draft: failed })
  }
}

/**
 * 给一条草稿挂定时器。
 * 时间差超过 24.8 天时先等一段再重新算，避免 setTimeout 直接溢出成立即执行。
 */
function arm(draft: Draft): void {
  if (draft.scheduledAt === null) return
  const delay = draft.scheduledAt - Date.now()
  if (delay <= 0) return

  const wait = Math.min(delay, MAX_DELAY)
  const timer = setTimeout(() => {
    if (wait < delay) {
      // 还没到点，重新挂一次
      timers.delete(draft.id)
      arm(draft)
      return
    }
    void fire(draft)
  }, wait)

  timers.set(draft.id, timer)
}

/**
 * 重新加载全部定时任务。
 * 增删改草稿后都要调一次，保证内存里的定时器与磁盘上的草稿一致。
 */
export async function reloadSchedule(): Promise<{ pending: number }> {
  clearAll()
  const drafts = await listDrafts()
  for (const draft of drafts) {
    if (draft.status !== 'scheduled' || draft.scheduledAt === null) continue

    if (draft.scheduledAt <= Date.now()) {
      // 过期任务不补发，标成失败让用户自己决定
      const failed = await patchDraft(draft.id, {
        status: 'failed',
        error: '定时时间已过但应用当时没有运行，未自动补发，请确认后手动发送'
      })
      if (failed) notify({ type: 'failed', draft: failed })
      continue
    }
    arm(draft)
  }
  return { pending: timers.size }
}

/** 取消某条草稿的定时（改回草稿状态时用） */
export function cancelSchedule(id: string): void {
  const timer = timers.get(id)
  if (timer) {
    clearTimeout(timer)
    timers.delete(id)
  }
}

/** 启动调度器：注入通知回调，并加载现有任务 */
export async function startScheduler(onEvent: (event: ComposerEvent) => void): Promise<void> {
  notify = onEvent
  await reloadSchedule()
}
