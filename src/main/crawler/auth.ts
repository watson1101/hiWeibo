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
 * weibo.com 侧会话是否真的可用。
 *
 * 为什么要单独探一次：微博的扫码登录先在 m.weibo.cn 侧生效，weibo.com 侧的
 * ALF / SUB 要等 SSO 跳转回来才补齐。中间会有一个「m.weibo.cn 说已登录、
 * 但 weibo.com 所有接口都 403 前方有点拥堵」的半登录态。
 *
 * 返回 'ok' 可用，'no' 明确不可用（401/403 或 ok:0），'unknown' 网络或异常（不作判断依据）。
 */
async function probeWeiboApi(uid: string): Promise<'ok' | 'no' | 'unknown'> {
  if (!uid) return 'unknown'
  try {
    // 用 mymblog：这个接口对游客一律 403「前方有点拥堵，请登录后使用」，
    // 是判断 weibo.com 侧会话是否真的可用的可靠探针。
    // （profile/info 不能用——游客也能访问，会把半登录态误判成正常登录）
    const res = await gated(() =>
      sessionFetch(
        `https://weibo.com/ajax/statuses/mymblog?uid=${uid}&page=1&feature=0&since_id=&close_comment=0`,
        { headers: { Accept: 'application/json, text/plain, */*', Referer: 'https://weibo.com/' } }
      )
    )
    if (res.status === 401 || res.status === 403) return 'no'
    if (!res.ok) return 'unknown'
    const json = (await res.json()) as { ok?: number }
    return json?.ok === 1 ? 'ok' : 'no'
  } catch {
    return 'unknown'
  }
}

/**
 * 判断当前是否已登录。
 *
 * 判定顺序：
 * 1. 问 m.weibo.cn/api/config 的 data.login —— 这是权威答案
 * 2. 接口**明确回答** login:false 时直接判未登录，不再用 Cookie 兜底
 * 3. m.weibo.cn 说已登录时，再探一次 weibo.com 接口，确认不是半登录态
 * 4. 只有接口不可达 / 返回不是 JSON 时，才退回看 Cookie 特征
 *
 * 第 2 条很关键：早期版本在 login:false 时仍然走 Cookie 兜底，
 * 而微博过期后 SUB 往往还留着（值仍以 _2A25 开头），导致明明已掉线却报「已登录」，
 * 结果是扫码窗口不弹、发帖接口一直 403 invalid csrf token，用户完全无从下手。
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
      // 半登录态：m.weibo.cn 已登录但 weibo.com 还调不通，界面上不能显示「已登录」
      const probe = await probeWeiboApi(uid)
      if (probe === 'no') {
        return { loggedIn: false, message: '登录态不完整（weibo.com 会话未建立），请重新登录或粘贴 Cookie' }
      }
      // 昵称单独取一次，失败不影响登录判定
      const screenName = uid ? await fetchScreenName(uid) : undefined
      return { loggedIn: true, uid, screenName }
    }
    // 接口给了明确答复：未登录
    if (json?.data && json.data.login === false) return { loggedIn: false }
  } catch {
    /* 接口不可达时才走下面的 Cookie 判断 */
  }

  const cookies = await ses.cookies.get({ domain: '.weibo.com' })
  const sub = cookies.find((c) => c.name === 'SUB')
  const alf = cookies.find((c) => c.name === 'ALF')
  const looksLoggedIn = Boolean(sub && (alf || sub.value.startsWith('_2A25')))
  return { loggedIn: looksLoggedIn }
}

/** 只问 m.weibo.cn 的登录标志，用于扫码窗口的高频轮询（不触发 weibo.com 探测） */
async function wapLoggedIn(): Promise<boolean> {
  try {
    const res = await sessionFetch('https://m.weibo.cn/api/config', {
      headers: { Accept: 'application/json, text/plain, */*', Referer: 'https://m.weibo.cn/' }
    })
    const json = (await res.json()) as { data?: { login?: boolean } }
    return json?.data?.login === true
  } catch {
    return false
  }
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
 * - 用 2s 轮询 m.weibo.cn 的 login 标志代替监听页面跳转，因为登录成功后的跳转链路并不稳定
 * - **扫码成功后不要立刻关窗口**：m.weibo.cn 的登录先生效，weibo.com 侧的 ALF/SUB 要靠
 *   SSO 跳转回来才补齐。早期版本在这里直接 destroy，结果留下「显示已登录、接口全 403」的
 *   半登录态，发帖、看列表全部不可用。所以这里主动访问一次 weibo.com 等 SSO 落定，
 *   再用 weibo.com 自己的接口验证，验证通过才收尾。
 * - 5 分钟未完成视为超时，避免窗口悬挂导致 Promise 永不 resolve
 */
export async function openLoginWindow(): Promise<LoginState> {
  const ses = weiboSession()
  const pre = await checkLogin()
  if (pre.loggedIn) return pre

  return new Promise<LoginState>((resolve) => {
    let settled = false
    let finishing = false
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

    // 落点必须在 weibo.com 域：登录状态要写进 weibo.com 的 Cookie，
    // 若只在 passport 域完成登录，会留下「m.weibo.cn 已登录、weibo.com 全 403」的半登录态。
    void win.loadURL('https://weibo.com/newlogin?url=https%3A%2F%2Fweibo.com')

    /** 扫码成功后的收尾：先让 SSO 回 weibo.com 落 cookie，再验证接口是否真的能用 */
    const settleBySso = async (): Promise<void> => {
      if (finishing || settled) return
      finishing = true
      try {
        const state = await checkLogin()
        const uid = state.uid ?? ''
        // 已经能调 weibo.com 接口，说明 SSO 早就落好了
        if (uid && (await probeWeiboApi(uid)) === 'ok') {
          finish({ loggedIn: true, uid, screenName: state.screenName })
          return
        }
        // 主动访问一次 weibo.com，让 SSO 跳转把 ALF/SUB 写进 weibo.com 域
        await win.loadURL('https://weibo.com/').catch(() => undefined)
        await new Promise((r) => setTimeout(r, 4000))
        const after = await checkLogin()
        const afterUid = after.uid ?? uid
        const probe = afterUid ? await probeWeiboApi(afterUid) : 'no'
        if (after.loggedIn && probe !== 'no') {
          finish({ loggedIn: true, uid: afterUid, screenName: after.screenName })
          return
        }
        finish({
          loggedIn: false,
          message: '扫码成功但 weibo.com 会话没建立，请重试一次；若仍失败，改用「粘贴 Cookie」登录'
        })
      } catch {
        finish({ loggedIn: false, message: '登录校验失败，请重试' })
      } finally {
        finishing = false
      }
    }

    // 轮询：只问 m.weibo.cn 的登录标志，命中后再走 SSO 收尾
    timer = setInterval(() => {
      void (async () => {
        if (finishing || settled) return
        if (await wapLoggedIn()) void settleBySso()
      })()
    }, 2000)

    setTimeout(() => finish({ loggedIn: false, message: '登录超时，请重试' }), 5 * 60 * 1000)
  })
}