import { BrowserWindow, session } from 'electron'
import type { LoginState } from '../../shared/types'
import { gated } from './rate-limit'

const PARTITION = 'persist:weibo'

export function weiboSession(): Electron.Session {
  return session.fromPartition(PARTITION)
}

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

async function sessionFetch(url: string, init?: RequestInit): Promise<Response> {
  const ses = weiboSession()
  const fn = (ses as unknown as { fetch?: FetchLike }).fetch
  if (typeof fn === 'function') return fn.call(ses, url, init)
  return fetch(url, init)
}

export { sessionFetch }

const LOGIN_HINT =
  '尚未登录微博。请点击右上角「登录」扫码，或在登录面板里粘贴浏览器 Cookie。'

export { LOGIN_HINT }

/** 通过 m.weibo.cn 的 config 接口判断登录态，失败时回退到 Cookie 特征判断 */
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

/** 把浏览器里复制的 Cookie 串写入会话 */
export async function applyCookieString(raw: string): Promise<LoginState> {
  const ses = weiboSession()
  const pairs = String(raw ?? '')
    .split(/[;\n]/)
    .map((s) => s.trim())
    .filter(Boolean)

  let applied = 0
  for (const pair of pairs) {
    const index = pair.indexOf('=')
    if (index <= 0) continue
    const name = pair.slice(0, index).trim()
    const value = pair.slice(index + 1).trim()
    if (!name || !value) continue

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

  const state = await checkLogin()
  if (!state.loggedIn) {
    return { loggedIn: false, message: 'Cookie 已写入，但登录校验未通过，可能已过期或不是登录态 Cookie' }
  }
  return state
}

/** 打开内置登录窗口，扫码完成后自动关闭 */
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

    void win.loadURL(
      'https://passport.weibo.com/sso/signin?entry=miniblog&source=miniblog&url=https%3A%2F%2Fweibo.com'
    )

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