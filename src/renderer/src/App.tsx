/**
 * 主界面
 *
 * 结构：顶栏（品牌 / 登录态 / 数据库状态 / 设置）+ 左侧抓取配置 + 右侧任务列表与日志。
 *
 * 状态管理全部用 useState，没有引入状态库，因为数据流只有三股：
 * 1. 表单状态（博主、区间、下载选项、目录、并发、间隔）——用户输入
 * 2. 任务状态（tasks / selected / menu）——由主进程推送的 TaskEvent 驱动
 * 3. 日志（logs）——只追加，超过 800 条截断
 *
 * 与主进程的唯一通道是 window.api，见 src/preload/index.ts。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type {
  AppSettings,
  LogEntry,
  LoginState,
  TaskConfig,
  TaskEvent,
  TaskPhase,
  TaskProgress,
  UserSearchItem
} from '../../shared/types'
import { BrowseView } from './components/BrowseView'
import { LogPanel } from './components/LogPanel'
import { LoginDialog } from './components/LoginDialog'
import { MyWeiboView } from './components/MyWeiboView'
import { SettingsDialog } from './components/SettingsDialog'
import { TaskCard } from './components/TaskCard'
import { UserSearchDialog } from './components/UserSearchDialog'

/** 界面上的一张任务卡片对应的状态 */
export interface TaskState {
  id: string
  input: string
  screenName: string
  status: 'running' | 'done' | 'stopped' | 'error'
  progress: TaskProgress
  startedAt: number
  finishedAt?: number
  error?: string
  outputDir?: string
}

/** 新任务入列时的初始进度，避免卡片上出现 undefined */
const EMPTY_PROGRESS: TaskProgress = {
  phase: 'resolving',
  page: 0,
  scanned: 0,
  matched: 0,
  imagesTotal: 0,
  imagesDone: 0,
  videosTotal: 0,
  videosDone: 0,
  bytes: 0
}

/** 终态到 TaskPhase 的映射，running 不在这里（它沿用上一帧的 phase） */
const PHASE_OF_STATUS: Record<string, TaskPhase> = {
  done: 'done',
  stopped: 'stopped',
  error: 'error'
}

/** 两位补零，用于拼日期 */
function pad(n: number): string {
  return String(n).padStart(2, '0')
}

/** Date → YYYY-MM-DD，给 <input type="date"> 用，必须是本地时区而不是 ISO 字符串 */
function formatDate(date: Date): string {
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 相对今天往前推 N 天，默认区间起点用它 */
function daysAgo(days: number): Date {
  const d = new Date()
  d.setDate(d.getDate() - days)
  return d
}

/**
 * 去掉 Electron 在 IPC 报错时自动加的包装前缀，只留下真正的原因。
 * 例如 "Error invoking remote method 'task:start': Error: 未登录" → "未登录"
 */
function cleanError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '').trim()
}

export function App() {
  /** 当前一级页面：浏览微博 / 我的微博 / 微博爬虫（三者共用顶栏与左侧导航） */
  const [page, setPage] = useState<'browse' | 'mine' | 'crawler'>('browse')

  // ---- 全局：设置与数据库状态 ----
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [dbOk, setDbOk] = useState<boolean | null>(null)
  const [dbMessage, setDbMessage] = useState('正在检测数据库…')

  // ---- 抓取表单 ----
  const [input, setInput] = useState('')
  /** 通过「搜昵称」选定的博主，用于在界面上显示「已选 @某某」 */
  const [picked, setPicked] = useState<{ uid: string; name: string } | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  // 默认抓最近 30 天
  const [since, setSince] = useState(formatDate(daysAgo(30)))
  const [until, setUntil] = useState(formatDate(new Date()))
  const [images, setImages] = useState(true)
  const [covers, setCovers] = useState(true)
  const [videos, setVideos] = useState(true)
  const [root, setRoot] = useState('')
  const [concurrency, setConcurrency] = useState(3)
  const [minGapMs, setMinGapMs] = useState(500)
  const [maxGapMs, setMaxGapMs] = useState(1500)
  const [maxPages, setMaxPages] = useState(200)

  // ---- 任务列表与交互 ----
  const [tasks, setTasks] = useState<TaskState[]>([])
  /** 多选删除用；存 id 而不是索引，任务增删时不会错位 */
  const [selected, setSelected] = useState<Set<string>>(new Set())
  /** 右键菜单的位置与所属任务 */
  const [menu, setMenu] = useState<{ x: number; y: number; taskId: string } | null>(null)
  const [logs, setLogs] = useState<LogEntry[]>([])
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [loginOpen, setLoginOpen] = useState(false)
  const [login, setLogin] = useState<LoginState | null>(null)
  const [formError, setFormError] = useState('')
  const [starting, setStarting] = useState(false)

  // 启动时拉一次配置、测一次数据库、查一次登录态
  useEffect(() => {
    // alive 防止异步返回时组件已卸载导致的 setState 警告
    let alive = true
    void (async () => {
      try {
        const loaded = await window.api.getSettings()
        if (!alive) return
        setSettings(loaded)
        setRoot(loaded.download.root)
        setConcurrency(loaded.download.concurrency)
        setMinGapMs(loaded.download.minGapMs)
        setMaxGapMs(loaded.download.maxGapMs)
        const result = await window.api.testDb(loaded.db)
        if (!alive) return
        setDbOk(result.ok)
        setDbMessage(result.message)

        const loginState = await window.api.getLoginState()
        if (!alive) return
        setLogin(loginState)
      } catch (err) {
        if (!alive) return
        setDbOk(false)
        setDbMessage(cleanError(err))
      }
    })()
    return () => {
      alive = false
    }
  }, [])

  /**
   * 订阅主进程推来的任务事件，把日志、进度、终态分别写进本地状态。
   * 只挂一次（依赖数组为空），返回的 off 在卸载时解绑。
   */
  useEffect(() => {
    const off = window.api.onTaskEvent((event: TaskEvent) => {
      // 日志：追加并限制在 800 条，防止长时间跑任务把内存吃满
      if (event.type === 'log') {
        setLogs((prev) => {
          const next = [...prev, event.log]
          return next.length > 800 ? next.slice(next.length - 800) : next
        })
        return
      }

      // 进度：只覆盖对应任务，其余卡片不动
      if (event.type === 'progress') {
        setTasks((prev) =>
          prev.map((task) =>
            task.id === event.taskId
              ? {
                  ...task,
                  progress: event.progress,
                  // screenName 首次解析出来后要回填到卡片标题
                  screenName: event.progress.screenName ?? task.screenName
                }
              : task
          )
        )
        return
      }

      // 终态：状态、错误、输出目录、结束时间一次性写入
      setTasks((prev) =>
        prev.map((task) =>
          task.id === event.taskId
            ? {
                ...task,
                status: event.status,
                error: event.error,
                outputDir: event.summary?.outputDir ?? task.outputDir,
                screenName: event.summary?.screenName ?? task.screenName,
                // running 时清空结束时间，终态时打上时间戳
                finishedAt: event.status === 'running' ? undefined : Date.now(),
                progress: {
                  ...task.progress,
                  phase: PHASE_OF_STATUS[event.status] ?? task.progress.phase
                }
              }
            : task
        )
      )
    })
    return off
  }, [])

  const runningCount = useMemo(() => tasks.filter((t) => t.status === 'running').length, [tasks])

  /** 下载相关配置（保存目录、并发、请求间隔）改动后自动落盘，重启保留 */
  const autoSaveReady = useRef(false)
  useEffect(() => {
    if (!settings) return
    if (!autoSaveReady.current) {
      autoSaveReady.current = true
      return
    }
    const trimmed = root.trim()
    if (!trimmed) return
    const cur = settings.download
    if (
      cur.root === trimmed &&
      cur.concurrency === concurrency &&
      cur.minGapMs === minGapMs &&
      cur.maxGapMs === maxGapMs
    ) {
      return
    }
    const timer = window.setTimeout(() => {
      void window.api
        .saveSettings({ download: { root: trimmed, concurrency, minGapMs, maxGapMs } })
        .then((saved) => setSettings(saved))
        .catch((err) => console.warn('保存配置失败', err))
    }, 600)
    return () => window.clearTimeout(timer)
  }, [settings, root, concurrency, minGapMs, maxGapMs])

  const handlePickDir = useCallback(async () => {
    // 传当前目录作为对话框的初始位置，用户少点几次
    const picked = await window.api.selectDir(root || undefined)
    if (picked) setRoot(picked)
  }, [root])

  /** 从昵称搜索结果里选定一个博主：把 UID 填进输入框并记下昵称用于展示 */
  const handlePickUser = useCallback((item: UserSearchItem) => {
    setInput(item.uid)
    setPicked({ uid: item.uid, name: item.screenName })
    setPickerOpen(false)
    setFormError('')
  }, [])

  /**
   * 提交任务。
   * 前端先做一遍校验给出即时反馈，主进程那边还会用 validateTaskConfig 再校验一次（IPC 是公开入口）。
   */
  const handleStart = useCallback(async () => {
    setFormError('')
    if (!input.trim()) {
      setFormError('请先填写博主 UID、主页链接，或点「搜昵称」选择博主')
      return
    }
    if (!root.trim()) {
      setFormError('请先选择保存目录')
      return
    }
    if (since > until) {
      setFormError('开始日期不能晚于结束日期')
      return
    }
    if (!images && !covers && !videos) {
      setFormError('至少要勾选一种下载内容')
      return
    }
    if (!Number.isFinite(minGapMs) || !Number.isFinite(maxGapMs) || minGapMs < 100) {
      setFormError('请求间隔不合法：下限不小于 100ms')
      return
    }
    if (maxGapMs < minGapMs) {
      setFormError('请求间隔上限不能小于下限')
      return
    }

    const cfg: TaskConfig = {
      input: input.trim(),
      since,
      until,
      images,
      covers,
      videos,
      root: root.trim(),
      concurrency,
      minGapMs,
      maxGapMs,
      maxPages
    }

    setStarting(true)
    try {
      const { taskId } = await window.api.startTask(cfg)
      // 新任务插到最前面，并只保留最近 20 张卡片，避免列表无限增长
      setTasks((prev) =>
        [
          {
            id: taskId,
            input: cfg.input,
            screenName: '',
            status: 'running' as const,
            progress: { ...EMPTY_PROGRESS },
            startedAt: Date.now()
          },
          ...prev
        ].slice(0, 20)
      )
      // 本次用的参数顺手存成默认值，下次开界面就是上次的配置
      void window.api
        .saveSettings({ download: { root: cfg.root, concurrency, minGapMs, maxGapMs } })
        .then((saved) => setSettings(saved))
    } catch (err) {
      setFormError(cleanError(err))
    } finally {
      setStarting(false)
    }
  }, [input, root, since, until, images, covers, videos, concurrency, minGapMs, maxGapMs, maxPages])

  const handleStop = useCallback((taskId: string) => {
    // 不等待结果：停止是异步的，卡片上的状态会通过 task:event 回来
    void window.api.stopTask(taskId)
  }, [])

  /** 多选：切换单个任务的选中状态 */
  const toggleSelect = useCallback((id: string) => {
    setSelected((prev) => {
      const next = new Set(prev)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }, [])

  /** 全选 / 取消全选：已全选时清空，否则全选 */
  const toggleSelectAll = useCallback(() => {
    setSelected((prev) =>
      prev.size === tasks.length && tasks.length > 0 ? new Set() : new Set(tasks.map((t) => t.id))
    )
  }, [tasks])

  /** 删除任务卡片；仍在运行的先停止，避免后台继续写文件 */
  const deleteTasks = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return
      const idSet = new Set(ids)
      for (const task of tasks) {
        if (idSet.has(task.id) && task.status === 'running') void window.api.stopTask(task.id)
      }
      setTasks((prev) => prev.filter((t) => !idSet.has(t.id)))
      setSelected((prev) => {
        const next = new Set(prev)
        for (const id of ids) next.delete(id)
        return next
      })
      setMenu(null)
    },
    [tasks]
  )

  const menuTask = useMemo(
    () => (menu ? (tasks.find((t) => t.id === menu.taskId) ?? null) : null),
    [menu, tasks]
  )

  // 右键菜单的关闭时机：点别处 / 滚动 / 按 Esc。scroll 用捕获阶段，否则列表内部滚动收不到。
  useEffect(() => {
    if (!menu) return
    const close = (): void => setMenu(null)
    window.addEventListener('click', close)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('scroll', close, true)
    }
  }, [menu])

  // 键盘：Delete/Backspace 删除选中；Esc 关菜单。
  // 先判断焦点是否在输入框里，否则在表单里按退格会把任务删掉。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      const el = event.target as HTMLElement | null
      if (el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return
      if (event.key === 'Escape') {
        setMenu(null)
        return
      }
      if ((event.key === 'Delete' || event.key === 'Backspace') && selected.size > 0) {
        // 阻止浏览器默认的「返回上一页」
        event.preventDefault()
        deleteTasks([...selected])
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selected, deleteTasks])

  /** 在系统文件管理器里打开某个目录（任务输出目录，或当前保存目录） */
  const handleOpenDir = useCallback((target: string) => {
    void window.api.openPath(target)
  }, [])

  return (
    <div className="app">
      {/* 顶栏：左侧品牌，右侧两个状态灯（微博登录态 / 数据库连通性）+ 设置入口 */}
      <header className="topbar">
        <div className="brand">
          <span>hi</span>
          <span className="accent">Weibo</span>
          <span className="ver">v0.1</span>
        </div>
        <div className="spacer" />
        <div
          className="db-pill"
          onClick={() => setLoginOpen(true)}
          title={login?.loggedIn ? '微博已登录，点击管理' : '未登录微博，点击登录'}
        >
          <span className={`dot ${login === null ? '' : login.loggedIn ? 'ok' : 'bad'}`} />
          <span className="text">
            {login === null
              ? '检测登录状态…'
              : login.loggedIn
                ? `已登录${login.screenName ? ` @${login.screenName}` : ''}`
                : '未登录微博'}
          </span>
        </div>
        <div className="db-pill" onClick={() => setSettingsOpen(true)} title={dbMessage}>
          <span className={`dot ${dbOk === null ? '' : dbOk ? 'ok' : 'bad'}`} />
          <span className="text">
            {settings
              ? `${settings.db.host}:${settings.db.port}/${settings.db.database}`
              : '读取配置中'}
          </span>
        </div>
        <button className="btn btn-sm" onClick={() => setSettingsOpen(true)}>
          设置
        </button>
      </header>

      <div className="layout">
        {/* 左侧：一级菜单常驻；抓取配置表单只在「微博爬虫」下出现 */}
        <aside className="sidebar">
          <nav className="side-nav">
            <button
              className={`nav-item ${page === 'browse' ? 'on' : ''}`}
              onClick={() => setPage('browse')}
            >
              <span className="nav-dot" />
              浏览微博
            </button>
            <button
              className={`nav-item ${page === 'mine' ? 'on' : ''}`}
              onClick={() => setPage('mine')}
            >
              <span className="nav-dot" />
              我的微博
            </button>
            <button
              className={`nav-item ${page === 'crawler' ? 'on' : ''}`}
              onClick={() => setPage('crawler')}
            >
              <span className="nav-dot" />
              微博爬虫
            </button>
          </nav>

          {page === 'crawler' ? (
            <>
          <p className="section-title">抓取配置</p>

          {/* 博主：三种填法（UID / 主页链接 / 搜昵称选人），最终都收敛成一个 UID */}
          <div className="field">
            <label>博主</label>
            <div className="row">
              <div className="field">
                <input
                  className="input"
                  placeholder="UID 或主页链接"
                  value={input}
                  onChange={(e) => {
                    const value = e.target.value
                    setInput(value)
                    if (picked && value !== picked.uid) setPicked(null)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void handleStart()
                  }}
                />
              </div>
              <button className="btn" onClick={() => setPickerOpen(true)} title="按昵称搜索博主">
                搜昵称
              </button>
            </div>
            {picked ? (
              <div className="picked">
                已选 @{picked.name}（UID {picked.uid}）
                <span
                  className="link"
                  onClick={() => {
                    setPicked(null)
                    setInput('')
                  }}
                >
                  清除
                </span>
              </div>
            ) : null}
            <div className="hint">
              填数字 UID 或主页链接；不知道 UID 就点「搜昵称」按名字查，再从结果里选一个。
            </div>
          </div>

          <div className="field">
            <label>发布时间区间</label>
            <div className="range">
              <input
                className="date"
                type="date"
                value={since}
                onChange={(e) => setSince(e.target.value)}
              />
              <span className="tilde">~</span>
              <input
                className="date"
                type="date"
                value={until}
                onChange={(e) => setUntil(e.target.value)}
              />
            </div>
          </div>

          <div className="field">
            <label>下载内容</label>
            <div className="chips">
              <label className={`chip ${images ? 'on' : ''}`}>
                <input type="checkbox" checked={images} onChange={(e) => setImages(e.target.checked)} />
                图片原图
              </label>
              <label className={`chip ${covers ? 'on' : ''}`}>
                <input type="checkbox" checked={covers} onChange={(e) => setCovers(e.target.checked)} />
                视频封面
              </label>
              <label className={`chip ${videos ? 'on' : ''}`}>
                <input type="checkbox" checked={videos} onChange={(e) => setVideos(e.target.checked)} />
                视频原片
              </label>
            </div>
          </div>

          <div className="field">
            <label>保存目录</label>
            <div className="row">
              <input className="input" value={root} onChange={(e) => setRoot(e.target.value)} />
              <button className="btn" onClick={() => void handlePickDir()}>
                浏览
              </button>
            </div>
          <div className="hint">下载文件存到这里，改完自动记住，下次启动沿用。</div>
          </div>

          <div className="field">
            <label>并发与请求间隔</label>
            <div className="row">
              <div className="field">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={6}
                  value={concurrency}
                  onChange={(e) => setConcurrency(Number(e.target.value) || 1)}
                  title="下载并发数"
                />
              </div>
              <div className="field">
                <input
                  className="input"
                  type="number"
                  min={1}
                  max={500}
                  value={maxPages}
                  onChange={(e) => setMaxPages(Number(e.target.value) || 200)}
                  title="最大翻页数"
                />
              </div>
            </div>
            <div className="row" style={{ marginTop: 8 }}>
              <div className="field">
                <input
                  className="input"
                  type="number"
                  min={100}
                  step={100}
                  value={minGapMs}
                  onChange={(e) => setMinGapMs(Number(e.target.value) || 500)}
                  title="请求间隔下限（毫秒）"
                />
              </div>
              <div className="field">
                <input
                  className="input"
                  type="number"
                  min={100}
                  step={100}
                  value={maxGapMs}
                  onChange={(e) => setMaxGapMs(Number(e.target.value) || 1500)}
                  title="请求间隔上限（毫秒）"
                />
              </div>
            </div>
            <div className="hint">
              上排：下载并发 / 最大页数；下排：请求间隔下限、上限（毫秒）。
              每次请求会在区间内随机取值，且全局串行排队。
            </div>
          </div>

          <button
            className="btn btn-primary btn-block"
            onClick={() => void handleStart()}
            disabled={starting}
          >
            {starting ? '正在启动…' : '开始抓取'}
          </button>

          {formError ? <div className="error-text">{formError}</div> : null}

          <div className="hint" style={{ marginTop: 14 }}>
            微博的内容接口需要登录态：点右上角「未登录微博」扫码登录，或在那里粘贴浏览器
            Cookie。默认每次请求随机间隔 500–1500ms，可在上方调整。
          </div>
            </>
          ) : page === 'mine' ? (
            <div className="side-tip">
              <p className="section-title">我的微博说明</p>
              <p>这里是你自己发布的微博，按发布时间倒序，滚到底自动加载更多。</p>
              <p>
                最左侧复选框勾选；鼠标悬停某条后按 <b>空格</b> 也能勾选或取消。
              </p>
              <p>
                右键可删除该条；按 <b>Delete</b> 删除当前条（当前条已勾选时，删除全部勾选）。
              </p>
              <p>勾选后点右上角「批量删除」。所有删除都会二次确认。</p>
              <p>删除逐条执行，每条之间随机间隔 0.5–1.5 秒，避免触发风控。</p>
              <p>单击图片看原图、单击视频播放，按住 Alt 再点是快速保存。</p>
              <p className="side-tip-warn">删除后无法恢复，请确认后再操作。</p>
            </div>
          ) : (
            <div className="side-tip">
              <p className="section-title">浏览说明</p>
              <p>「关注」是你关注的人发布的微博，按发布时间倒序；「推荐」是热门推荐。</p>
              <p>单击图片查看原图、单击视频直接播放，图片可左右切换。</p>
              <p>
                按住 <b>Alt</b> 再点图片或视频，直接把这一个媒体存到快速保存目录。
              </p>
              <p className="side-tip-path">快速保存：{settings?.browsing.quickSaveRoot ?? '读取中…'}</p>
              <p className="side-tip-path">可在「设置」里修改该目录。</p>
              <p>微博接口需要登录态，点右上角状态灯可登录或更换账号。</p>
            </div>
          )}
        </aside>

        <section className="content">
          {page === 'browse' ? (
            <BrowseView onNeedLogin={() => setLoginOpen(true)} />
          ) : page === 'mine' ? (
            <MyWeiboView onNeedLogin={() => setLoginOpen(true)} />
          ) : (
            <>
          {/* 任务列表：工具栏做多选/批量删除，卡片右键也有单条操作 */}
          <div className="tasks">
            <div className="tasks-toolbar">
              <p className="section-title" style={{ margin: 0 }}>
                任务 {runningCount > 0 ? `· ${runningCount} 个进行中` : ''}
              </p>
              <div className="spacer" />
              {tasks.length > 0 ? (
                <>
                  <label className={`chip chip-sm ${selected.size === tasks.length ? 'on' : ''}`}>
                    <input
                      type="checkbox"
                      checked={selected.size === tasks.length}
                      onChange={toggleSelectAll}
                    />
                    全选
                  </label>
                  {selected.size > 0 ? (
                    <>
                      <span className="task-sub">已选 {selected.size} 个</span>
                      <button className="btn btn-sm" onClick={() => deleteTasks([...selected])}>
                        删除所选
                      </button>
                      <button className="btn btn-sm btn-ghost" onClick={() => setSelected(new Set())}>
                        取消选择
                      </button>
                    </>
                  ) : (
                    <span className="task-sub">右键单条可删除</span>
                  )}
                </>
              ) : null}
            </div>

            {tasks.length === 0 ? (
              <div className="empty">
                还没有任务。
                <br />
                左侧填写博主与时间区间后点「开始抓取」。
              </div>
            ) : (
              tasks.map((task) => (
                <TaskCard
                  key={task.id}
                  task={task}
                  selected={selected.has(task.id)}
                  onToggleSelect={() => toggleSelect(task.id)}
                  onStop={() => handleStop(task.id)}
                  onOpen={() => handleOpenDir(task.outputDir ?? root)}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    if (!selected.has(task.id)) setSelected(new Set([task.id]))
                    setMenu({ x: event.clientX, y: event.clientY, taskId: task.id })
                  }}
                />
              ))
            )}
          </div>

          <LogPanel logs={logs} onClear={() => setLogs([])} />
            </>
          )}
        </section>
      </div>

      {/* 三个弹窗按需挂载，关掉即卸载，内部状态自然重置 */}
      {settingsOpen && settings ? (
        <SettingsDialog
          settings={settings}
          onClose={() => setSettingsOpen(false)}
          onSaved={(saved, result) => {
            setSettings(saved)
            setRoot(saved.download.root)
            setDbOk(result.ok)
            setDbMessage(result.message)
          }}
        />
      ) : null}

      {loginOpen ? (
        <LoginDialog
          current={login ?? { loggedIn: false }}
          onClose={() => setLoginOpen(false)}
          onChanged={setLogin}
        />
      ) : null}

      {pickerOpen ? (
        <UserSearchDialog onClose={() => setPickerOpen(false)} onPick={handlePickUser} />
      ) : null}

      {/* 右键菜单：fixed 定位，坐标夹在视口内，避免贴边时被裁掉 */}
      {menu && menuTask ? (
        <div
          className="context-menu"
          style={{
            left: Math.min(menu.x, Math.max(8, window.innerWidth - 210)),
            top: Math.min(menu.y, Math.max(8, window.innerHeight - 170))
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <button
            className="context-item"
            onClick={() => {
              setMenu(null)
              handleOpenDir(menuTask.outputDir ?? root)
            }}
          >
            打开目录
          </button>
          {menuTask.status === 'running' ? (
            <button
              className="context-item"
              onClick={() => {
                setMenu(null)
                handleStop(menuTask.id)
              }}
            >
              停止任务
            </button>
          ) : null}
          <div className="context-sep" />
          {selected.has(menuTask.id) && selected.size > 1 ? (
            <button className="context-item danger" onClick={() => deleteTasks([...selected])}>
              删除所选 {selected.size} 条
            </button>
          ) : null}
          <button className="context-item danger" onClick={() => deleteTasks([menuTask.id])}>
            删除本条
          </button>
        </div>
      ) : null}
    </div>
  )
}