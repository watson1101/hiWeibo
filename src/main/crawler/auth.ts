/**
 * 登录态管理
 *
 * 微博已关闭免登录的内容接口（游客态一律 432 / ok:-100 / 403），因此必须先登录。
 * 这里提供两条路径：
 * 1. 内置窗口扫码（passport 单点登录页），每 2s 轮询 config 接口判断是否登录成功
 * 2. 从浏览器粘贴 Cookie 串，直接写入会话
 *
 * 登录态存在 Electron 的 persist:weibo 分区里，进程重启后仍然有效。
 */
import { BrowserWindow, session } from 'electron'
import type { LoginState } from '../../shared/types'
import { gated } from './rate-limit'

/** 持久化分区名：Cookie、localStorage 都落在这个分区对应的磁盘目录 */
const PARTITION = 'persist:weibo'

/** 取微博专用的会话，所有微博请求（页面、接口、图片）都走它 */
export function weiboSession(): Electron.Session {
  return session.fromPartition(PARTITION)
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

/**
 * 基于会话的 fetch：自动携带该分区内的 Cookie。
 *
 * 注意这里刻意不加 gated()：它会被 http.ts 的 fetchText/downloadFile 包在闸门内，
 * 若在此处再加一层闸门，外层等内层、内层等外层，会直接死锁。
 */
async function sessionFetch(url: string, init?: RequestInit): Promise<Response> {
  const ses = weiboSession()
  const fn = (ses as unknown as { fetch?: FetchLike }).fetch
  if (typeof fn === 'function') return fn.call(ses, url, init)
  // 老版本 Electron 没有 session.fetch，退回全局 fetch（会丢 Cookie，仅作兜底）
  return fetch(url, init)
}

export { sessionFetch }

const LOGIN_HINT =
  '尚未登录微博。请点击右上角「登录」扫码，或在登录面板里粘贴浏览器 Cookie。'

export { LOGIN_HINT }

/**
 * 判断当前是否已登录。
 * 优先问接口（m.weibo.cn/api/config 的 data.login 是权威答案），
 * 接口不可达时退回看 Cookie 特征：有 SUB 且（有 ALF 或 SUB 以 _2A25 开头）。
 */
export async function checkLogin(): Promise<LoginState> {
  const ses = weiboSession()

  try {
    const res = await gated(() =>
      sessionFetch('https://m.weibo.cn/api/config', {
        headers: {
          Accept: 'application/json, text/plain, */*',
          Referer: 'https://m.weibo.cn/'
        }
      })
    )
    const json = (await res.json()) as {
      data?: { login?: boolean; uid?: string | number }
    }
    if (json?.data?.login) {
      const uid = String(json.data.uid ?? '')
      // 昵称单独取一次，失败不影响登录判定
      const screenName = uid ? await fetchScreenName(uid) : undefined
      return { loggedIn: true, uid, screenName }
    }
  } catch {
    /* 接口不可达时走 Cookie 判断 */
  }

  const cookies = await ses.cookies.get({ domain: '.weibo.com' })
  const sub = cookies.find((c) => c.name === 'SUB')
  const alf = cookies.find((c) => c.name === 'ALF')
  const looksLoggedIn = Boolean(sub && (alf || sub.value.startsWith('_2A25')))
  return { loggedIn: looksLoggedIn }
}

/** 取当前登录账号的昵称，仅用于界面显示，失败返回 undefined */
async function fetchScreenName(uid: string): Promise<string | undefined> {
  try {
    const res = await gated(() =>
      sessionFetch(`https://weibo.com/ajax/profile/info?uid=${uid}`, {
        headers: { Accept: 'application/json, text/plain, */*', Referer: 'https://weibo.com/' }
      })
    )
    const json = (await res.json()) as { data?: { user?: { screen_name?: string } } }
    return json?.data?.user?.screen_name
  } catch {
    return undefined
  }
}

/**
 * 把浏览器里复制的 Cookie 串写入会话。
 * 兼容 `a=1; b=2` 与换行分隔两种复制格式，同时写到 weibo.com 与 m.weibo.cn 两个域，
 * 因为内容接口在 weibo.com，判登录与搜索在 m.weibo.cn。
 * 写入后用 checkLogin 复核，避免用户复制了不完整或已过期的串却提示成功。
 */
export async function applyCookieString(raw: string): Promise<LoginState> {
  const ses = weiboSession()
  const pairs = String(raw ?? '')
    .split(/[;\n]/)
    .map((s) => s.trim())
    .filter(Boolean)

  let applied = 0
  for (const pair of pairs) {
    // 只按第一个 = 切分，Cookie 值本身可能含 =
    const index = pair.indexOf('=')
    if (index <= 0) continue
    const name = pair.slice(0, index).trim()
    const value = pair.slice(index + 1).trim()
    if (!name || !value) continue

    // 同一份 Cookie 要落到两个域，否则会出现「能判登录但抓不到内容」的怪状态
    const targets: Array<{ url: string; domain: string }> = [
      { url: 'https://weibo.com/', domain: '.weibo.com' },
      { url: 'https://m.weibo.cn/', domain: '.weibo.cn' }
    ]
    for (const target of targets) {
      try {
        await ses.cookies.set({
          url: target.url,
          domain: target.domain,
          name,
          value,
          path: '/',
          secure: true
        })
        applied++
      } catch {
        /* 个别非法 Cookie 忽略 */
      }
    }
  }

  if (applied === 0) {
    return { loggedIn: false, message: '没有解析到有效的 Cookie，请确认复制的是完整 Cookie 串' }
  }

  // 写完必须复核：Cookie 存在不代表是有效登录态
  const state = await checkLogin()
  if (!state.loggedIn) {
    return { loggedIn: false, message: 'Cookie 已写入，但登录校验未通过，可能已过期或不是登录态 Cookie' }
  }
  return state
}

/**
 * 打开内置登录窗口，扫码完成后自动关闭。
 *
 * 实现要点：
 * - 窗口与主界面共用 persist:weibo 会话，登录成功即等于主界面已登录
 * - 不做页面注入或自动点按，纯粹让用户手动扫码，规避模拟操作风险
 * - 用 2s 轮询 config 接口代替监听页面跳转，因为微博登录成功后的跳转链路并不稳定
 * - 5 分钟未完成视为超时，避免窗口悬挂导致 Promise 永不 resolve
 */
export async function openLoginWindow(): Promise<LoginState> {
  const ses = weiboSession()
  const pre = await checkLogin()
  if (pre.loggedIn) return pre

  return new Promise<LoginState>((resolve) => {
    let settled = false
    let timer: NodeJS.Timeout | null = null

    const win = new BrowserWindow({
      width: 480,
      height: 720,
      title: '登录微博',
      autoHideMenuBar: true,
      backgroundColor: '#ffffff',
      webPreferences: {
        session: ses,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false
      }
    })

    const finish = (state: LoginState): void => {
      if (settled) return
      settled = true
      if (timer) clearInterval(timer)
      try {
        win.destroy()
      } catch {
        /* 已关闭 */
      }
      resolve(state)
    }

    win.on('closed', () => {
      if (!settled) {
        settled = true
        if (timer) clearInterval(timer)
        resolve({ loggedIn: false, message: '登录窗口已关闭' })
      }
    })

    // 微博的单点登录页，登录成功后由下面的轮询负责收尾，不依赖页面跳转
    void win.loadURL(
      'https://passport.weibo.com/sso/signin?entry=miniblog&source=miniblog&url=https%3A%2F%2Fweibo.com'
    )

    // 轮询判登录：成功即关闭窗口
    timer = setInterval(() => {
      void (async () => {
        try {
          const state = await checkLogin()
          if (state.loggedIn) finish(state)
        } catch {
          /* 继续等待 */
        }
      })()
    }, 2000)

    setTimeout(() => finish({ loggedIn: false, message: '登录超时，请重试' }), 5 * 60 * 1000)
  })
}