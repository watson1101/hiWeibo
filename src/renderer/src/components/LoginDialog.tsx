/**
 * 微博登录弹窗
 *
 * 两条路：内置窗口扫码/账号登录，或直接粘贴浏览器 Cookie。
 * 真正的会话读写都在主进程（src/main/crawler/auth.ts），这里只负责触发与展示结果，
 * 拿到新的 LoginState 后通过 onChanged 回传给 App 更新顶栏状态灯。
 */
import { useState } from 'react'
import type { LoginState } from '../../../shared/types'

export function LoginDialog({
  current,
  onClose,
  onChanged
}: {
  current: LoginState
  onClose: () => void
  onChanged: (state: LoginState) => void
}) {
  // 用具体值而不是 boolean，好在按钮上分别显示「等待登录中…」「验证中…」
  const [busy, setBusy] = useState<'qr' | 'cookie' | 'logout' | null>(null)
  const [cookieText, setCookieText] = useState('')
  const [message, setMessage] = useState(
    current.loggedIn
      ? `当前已登录${current.screenName ? ` @${current.screenName}` : ''}`
      : '当前未登录'
  )
  const [ok, setOk] = useState(current.loggedIn)

  /** 打开内置浏览器窗口，等用户扫码；主进程最多等 5 分钟 */
  const handleQr = async (): Promise<void> => {
    setBusy('qr')
    setMessage('已打开登录窗口，请在新窗口里扫码或登录，成功后会自动关闭…')
    try {
      const state = await window.api.loginWithQr()
      setOk(state.loggedIn)
      setMessage(
        state.loggedIn
          ? `登录成功${state.screenName ? `：@${state.screenName}` : ''}`
          : state.message ?? '未完成登录'
      )
      if (state.loggedIn) onChanged(state)
    } catch (err) {
      setOk(false)
      setMessage(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  /** 粘贴 Cookie 登录：主进程会按第一个 '=' 切分、写入两个域后复核一次才返回成功 */
  const handleCookie = async (): Promise<void> => {
    if (!cookieText.trim()) {
      setMessage('请先粘贴 Cookie')
      return
    }
    setBusy('cookie')
    try {
      const state = await window.api.loginWithCookie(cookieText)
      setOk(state.loggedIn)
      setMessage(
        state.loggedIn
          ? `登录成功${state.screenName ? `：@${state.screenName}` : ''}`
          : state.message ?? 'Cookie 无效'
      )
      if (state.loggedIn) {
        setCookieText('')
        onChanged(state)
      }
    } catch (err) {
      setOk(false)
      setMessage(err instanceof Error ? err.message : String(err))
    } finally {
      setBusy(null)
    }
  }

  /** 退出：只清 Cookie，不动配置文件和已下载的文件 */
  const handleLogout = async (): Promise<void> => {
    setBusy('logout')
    try {
      const state = await window.api.logout()
      setOk(false)
      setMessage('已退出登录')
      onChanged(state)
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="mask" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          微博登录
          <div className="spacer" />
          <button className="btn btn-sm btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="dialog-body">
          <p className="hint" style={{ marginTop: 0, marginBottom: 12 }}>
            微博的内容接口需要登录态才能访问。登录信息只保存在本机的应用会话目录里，
            不会写进配置文件，也不会上传。
          </p>

          <div style={{ display: 'flex', gap: 8 }}>
            <button className="btn btn-primary" disabled={busy !== null} onClick={() => void handleQr()}>
              {busy === 'qr' ? '等待登录中…' : '打开窗口扫码登录'}
            </button>
            <button className="btn" disabled={busy !== null} onClick={() => void handleLogout()}>
              {busy === 'logout' ? '处理中…' : '退出登录'}
            </button>
          </div>

          <div style={{ marginTop: 18, marginBottom: 8, color: 'var(--muted)', fontSize: 12 }}>
            或者粘贴浏览器里的 Cookie（登录 weibo.com 后按 F12 → Network → 任意请求的 Cookie 请求头）
          </div>
          <textarea
            className="input"
            style={{ height: 84, resize: 'vertical', fontFamily: 'Consolas, monospace', fontSize: 11.5 }}
            placeholder="SUB=_2A25...; SUBP=0033...; SSOLoginState=..."
            value={cookieText}
            onChange={(e) => setCookieText(e.target.value)}
          />
          <div style={{ display: 'flex', justifyContent: 'flex-end', marginTop: 8 }}>
            <button className="btn" disabled={busy !== null} onClick={() => void handleCookie()}>
              {busy === 'cookie' ? '验证中…' : '应用 Cookie'}
            </button>
          </div>

          <div className={`status-box ${ok ? 'ok' : 'bad'}`}>
            {message}
          </div>
        </div>
      </div>
    </div>
  )
}