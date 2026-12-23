/**
 * 设置弹窗：数据库连接参数 + 默认保存目录
 *
 * 表单值都放在本地 state 里，点「保存」才落盘——这样用户改了一半就关掉不会污染配置。
 * 密码序列化由主进程用 DPAPI(safeStorage) 加密，本组件拿到的只是明文回显值。
 */
import { useState } from 'react'
import type { AppSettings, DbConfig, DbTestResult } from '../../../shared/types'

export function SettingsDialog({
  settings,
  onClose,
  onSaved
}: {
  settings: AppSettings
  onClose: () => void
  onSaved: (saved: AppSettings, result: DbTestResult) => void
}) {
  // 拷贝一份，避免直接改动 props
  const [db, setDb] = useState<DbConfig>({ ...settings.db })
  const [root, setRoot] = useState(settings.download.root)
  const [quickSaveRoot, setQuickSaveRoot] = useState(settings.browsing.quickSaveRoot)
  const [busy, setBusy] = useState<'test' | 'init' | 'save' | null>(null)
  const [result, setResult] = useState<DbTestResult | null>(null)

  /** 选择目录，取消则保持原值 */
  async function pickDir(): Promise<void> {
    const picked = await window.api.selectDir(root || undefined)
    if (picked) setRoot(picked)
  }

  /** 选择「快速保存」目录（浏览页 Alt+左键 的落盘位置） */
  async function pickQuickDir(): Promise<void> {
    const picked = await window.api.selectDir(quickSaveRoot || undefined)
    if (picked) setQuickSaveRoot(picked)
  }

  /** 泛型化的单字段更新，省掉为 8 个输入框各写一个 handler */
  function patch<K extends keyof DbConfig>(key: K, value: DbConfig[K]): void {
    setDb((prev) => ({ ...prev, [key]: value }))
  }

  /** 测试连接：只探测，不建库 */
  const runTest = async (): Promise<DbTestResult> => {
    setBusy('test')
    try {
      const res = await window.api.testDb(db)
      setResult(res)
      return res
    } finally {
      setBusy(null)
    }
  }

  /**
   * 初始化数据库：库不存在时先连 postgres 建库，再建表与索引。
   * 可重复执行，已存在则跳过。
   */
  const runInit = async (): Promise<void> => {
    setBusy('init')
    try {
      setResult(await window.api.initDb(db))
    } finally {
      setBusy(null)
    }
  }

  /**
   * 保存：先落盘，再用保存后的配置测一次连接，把结果回传给 App 更新顶栏状态灯。
   * 下载相关的其余字段（并发、间隔）沿用当前 settings，不在这里覆盖。
   */
  const runSave = async (): Promise<void> => {
    setBusy('save')
    try {
      const saved = await window.api.saveSettings({
        db,
        download: { ...settings.download, root: root.trim() || settings.download.root },
        browsing: { quickSaveRoot: quickSaveRoot.trim() || settings.browsing.quickSaveRoot }
      })
      const res = await window.api.testDb(saved.db)
      onSaved(saved, res)
      onClose()
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="mask" onClick={onClose}>
      <div className="dialog" onClick={(e) => e.stopPropagation()}>
        <div className="dialog-head">
          数据库设置
          <div className="spacer" />
          <button className="btn btn-sm btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>

        <div className="dialog-body">
          <div className="field">
            <label>默认保存目录（爬虫任务）</label>
            <div className="row">
              <div className="field">
                <input
                  className="input"
                  value={root}
                  onChange={(e) => setRoot(e.target.value)}
                  placeholder="例如 D:\WeiboMedia"
                />
              </div>
              <button className="btn" onClick={() => void pickDir()}>
                浏览
              </button>
            </div>
            <div className="hint">下载的图片与视频存到这个目录下，按「博主_UID / 日期_微博ID」分层。</div>
          </div>

          <div className="field">
            <label>快速保存目录（浏览微博时 Alt+左键）</label>
            <div className="row">
              <div className="field">
                <input
                  className="input"
                  value={quickSaveRoot}
                  onChange={(e) => setQuickSaveRoot(e.target.value)}
                  placeholder="例如 D:\WeiboQuick"
                />
              </div>
              <button className="btn" onClick={() => void pickQuickDir()}>
                浏览
              </button>
            </div>
            <div className="hint">
              文件平铺在这一层，命名为「博主昵称_微博ID_序号.jpg/mp4」，同名不会重复下载。
            </div>
          </div>

          <p className="section-title" style={{ marginTop: 18 }}>
            数据库
          </p>

          <div className="grid-2">
            <div className="field">
              <label>主机</label>
              <input className="input" value={db.host} onChange={(e) => patch('host', e.target.value)} />
            </div>
            <div className="field">
              <label>端口</label>
              <input
                className="input"
                type="number"
                value={db.port}
                onChange={(e) => patch('port', Number(e.target.value) || 5432)}
              />
            </div>
            <div className="field">
              <label>数据库</label>
              <input
                className="input"
                value={db.database}
                onChange={(e) => patch('database', e.target.value)}
              />
            </div>
            <div className="field">
              <label>用户名</label>
              <input className="input" value={db.user} onChange={(e) => patch('user', e.target.value)} />
            </div>
            <div className="field">
              <label>密码</label>
              <input
                className="input"
                type="password"
                value={db.password}
                onChange={(e) => patch('password', e.target.value)}
              />
            </div>
            <div className="field">
              <label>SSL</label>
              <label className={`chip ${db.ssl ? 'on' : ''}`} style={{ width: '100%' }}>
                <input type="checkbox" checked={db.ssl} onChange={(e) => patch('ssl', e.target.checked)} />
                {db.ssl ? '已启用' : '未启用'}
              </label>
            </div>
            <div className="field">
              <label>Schema</label>
              <input className="input" value={db.schema} onChange={(e) => patch('schema', e.target.value)} />
            </div>
            <div className="field">
              <label>表名</label>
              <input className="input" value={db.table} onChange={(e) => patch('table', e.target.value)} />
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, marginTop: 14 }}>
            <button className="btn" disabled={busy !== null} onClick={() => void runTest()}>
              {busy === 'test' ? '测试中…' : '测试连接'}
            </button>
            <button className="btn" disabled={busy !== null} onClick={() => void runInit()}>
              {busy === 'init' ? '初始化中…' : '初始化数据库'}
            </button>
          </div>

          {result ? (
            <div className={`status-box ${result.ok ? 'ok' : 'bad'}`}>
              <div>{result.message}</div>
              {result.serverVersion ? (
                <div style={{ opacity: 0.7, marginTop: 4 }}>{result.serverVersion}</div>
              ) : null}
            </div>
          ) : (
            <div className="hint" style={{ marginTop: 12 }}>
              密码使用系统凭据加密（DPAPI）后保存在本地配置中。
              「初始化数据库」会在库不存在时自动创建，并建好目标表与索引。
            </div>
          )}
        </div>

        <div className="dialog-foot">
          <button className="btn" onClick={onClose}>
            取消
          </button>
          <button className="btn btn-primary" disabled={busy !== null} onClick={() => void runSave()}>
            {busy === 'save' ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  )
}