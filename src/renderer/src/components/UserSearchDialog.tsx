/**
 * 按昵称搜索博主
 *
 * 搜索走主进程（同样受全局请求闸门约束），返回带认证、粉丝数的候选列表，
 * 用户点一行即选定，UID 回填到主表单。用于「不知道博主 UID」的场景。
 */
import { useCallback, useState } from 'react'
import type { UserSearchItem } from '../../../shared/types'

interface Props {
  onClose: () => void
  onPick: (item: UserSearchItem) => void
}

/** 粉丝数按中文习惯缩写：1.2 万 / 3.45 亿 */
function formatCount(n?: number): string {
  if (!n || n <= 0) return '—'
  if (n >= 100000000) return `${(n / 100000000).toFixed(2)} 亿`
  if (n >= 10000) return `${(n / 10000).toFixed(1)} 万`
  return String(n)
}

/** 去掉 Electron 给 IPC 报错包的前缀，和 App.tsx 里的同名函数保持一致 */
function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '').trim()
}

export function UserSearchDialog({ onClose, onPick }: Props) {
  const [keyword, setKeyword] = useState('')
  const [results, setResults] = useState<UserSearchItem[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [searched, setSearched] = useState(false)

  /** 执行搜索。空关键词直接提示，不发请求；失败时清空列表并展示原因 */
  const run = useCallback(async () => {
    const q = keyword.trim()
    if (!q) {
      setError('请输入博主昵称')
      return
    }
    setError('')
    setLoading(true)
    try {
      const list = await window.api.searchUsers(q)
      setResults(list)
      setSearched(true)
    } catch (err) {
      setResults([])
      setSearched(true)
      setError(cleanError(err))
    } finally {
      setLoading(false)
    }
  }, [keyword])

  return (
    <div className="mask" onClick={onClose}>
      <div className="dialog" style={{ width: 580 }} onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">按昵称搜索博主</div>
        <div className="dialog-body">
          <div className="row">
            <div className="field">
              <input
                className="input"
                placeholder="输入博主昵称，例如 人民日报"
                value={keyword}
                autoFocus
                onChange={(e) => setKeyword(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void run()
                }}
              />
            </div>
            <button className="btn btn-primary" onClick={() => void run()} disabled={loading}>
              {loading ? '搜索中…' : '搜索'}
            </button>
          </div>
          <div className="hint">
            搜索结果来自微博用户搜索，每次请求仍会走随机间隔（500–1500ms）。
          </div>

          {error ? <div className="error-text">{error}</div> : null}

          {results.length > 0 ? (
            <div className="user-list">
              {results.map((item) => (
                <div
                  key={item.uid}
                  className="user-item"
                  onClick={() => onPick(item)}
                  title={`选用 ${item.screenName}（UID ${item.uid}）`}
                >
                  {item.avatar ? (
                    <img src={item.avatar} alt="" />
                  ) : (
                    <div className="avatar-ph" />
                  )}
                  <div className="u-body">
                    <div className="u-name">
                      <span>{item.screenName}</span>
                      {item.verified ? <span className="u-verify">✓ 认证</span> : null}
                    </div>
                    <div className="u-meta">
                      UID {item.uid} · 粉丝 {formatCount(item.followers)}
                    </div>
                    {item.description ? <div className="u-desc">{item.description}</div> : null}
                  </div>
                  <button
                    className="btn btn-sm"
                    onClick={(e) => {
                      e.stopPropagation()
                      onPick(item)
                    }}
                  >
                    选用
                  </button>
                </div>
              ))}
            </div>
          ) : null}

          {searched && !loading && !error && results.length === 0 ? (
            <div className="status-box">没搜到匹配的博主，换个关键词试试，或直接用 UID / 主页链接。</div>
          ) : null}
        </div>
        <div className="dialog-foot">
          <button className="btn" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  )
}