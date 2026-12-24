/**
 * 配置读写
 *
 * 配置文件位于 userData/settings.json，包含数据库连接与下载参数两部分。
 *
 * 三个设计点：
 * 1. 密码用 Electron 的 safeStorage（Windows 走 DPAPI）加密后存盘，前缀 enc:v1: 标记密文；
 *    系统不支持加密时退回明文，保证功能可用
 * 2. 读盘时一律经过 normalize*，把脏数据、越界值夹回合法范围，避免手改配置把应用搞崩
 * 3. 进程内缓存 cache，避免每次 IPC 都读盘；写盘走「临时文件 + rename」保证原子性
 */
import { app, safeStorage } from 'electron'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import type {
  AppSettings,
  BrowsingConfig,
  ComposerConfig,
  DbConfig,
  DownloadConfig
} from '../../shared/types'

/** 密文前缀，用于区分明文与 safeStorage 加密后的值 */
const ENC_PREFIX = 'enc:v1:'

const DB_NAME = 'hi_weibo'
/** 旧版本使用的库名，读配置时自动迁移到新库名 */
const LEGACY_DB_NAMES = ['weibo_spider']

/** 默认配置：数据库指向本机 5432，下载目录放在系统图片目录下 */
function defaults(): AppSettings {
  return {
    db: {
      host: '127.0.0.1',
      port: 5432,
      database: DB_NAME,
      user: 'postgres',
      password: '123456',
      ssl: false,
      schema: 'public',
      table: 'weibo_posts'
    },
    download: {
      root: join(app.getPath('pictures'), 'hiWeibo'),
      concurrency: 3,
      minGapMs: 500,
      maxGapMs: 1500
    },
    browsing: {
      // 浏览页 Alt+左键 的落盘位置，独立于抓取任务的保存目录，避免混在一起
      quickSaveRoot: join(app.getPath('pictures'), 'hiWeibo', 'quick-save')
    },
    composer: {
      // 草稿放在文档目录下，用户能在资源管理器里直接找到、备份、手改
      draftDir: join(app.getPath('documents'), 'hiWeibo', 'drafts'),
      // 微博的「来自」由服务端按应用标识决定，这里只是尽力尝试，不保证生效
      source: 'hiWeibo',
      // 定时发送依赖进程常驻，默认开启关闭到托盘
      closeToTray: true
    }
  }
}

/** 配置文件路径，依赖 index.ts 里固定过的 userData 目录 */
function settingsFile(): string {
  return join(app.getPath('userData'), 'settings.json')
}

/** 加密密码；加密不可用或抛错时退回明文，宁可降低安全性也不让用户存不了配置 */
function encryptPassword(plain: string): string {
  if (!plain) return ''
  try {
    if (safeStorage.isEncryptionAvailable()) {
      return ENC_PREFIX + safeStorage.encryptString(plain).toString('base64')
    }
  } catch {
    /* 落到明文 */
  }
  return plain
}

/** 解密密码；解不开时返回空串，让用户重新填，而不是抛错阻塞启动 */
function decryptPassword(stored: string): string {
  if (!stored) return ''
  if (!stored.startsWith(ENC_PREFIX)) return stored
  try {
    return safeStorage.decryptString(Buffer.from(stored.slice(ENC_PREFIX.length), 'base64'))
  } catch {
    return ''
  }
}

/**
 * 规整数据库配置。
 * 除类型转换外还负责一次旧值迁移：历史上默认库名是 weibo_spider，
 * 老配置文件读进来会被自动改成 hi_weibo，避免用户升级后连到已不存在的库。
 */
function normalizeDb(input: unknown, base: DbConfig): DbConfig {
  const raw = (input ?? {}) as Record<string, unknown>
  const port = Number(raw.port ?? base.port)
  const rawDatabase = String(raw.database ?? base.database).trim()
  return {
    host: String(raw.host ?? base.host).trim() || base.host,
    port: Number.isFinite(port) && port > 0 && port < 65536 ? Math.trunc(port) : base.port,
    database: LEGACY_DB_NAMES.includes(rawDatabase) ? DB_NAME : rawDatabase || base.database,
    user: String(raw.user ?? base.user).trim() || base.user,
    password: typeof raw.password === 'string' ? raw.password : base.password,
    ssl: Boolean(raw.ssl ?? base.ssl),
    schema: String(raw.schema ?? base.schema).trim() || 'public',
    table: String(raw.table ?? base.table).trim() || 'weibo_posts'
  }
}

/**
 * 规整下载配置。
 * 并发夹到 1–6，间隔夹到 100–60000ms 并保证 max >= min，
 * 因为这些值一旦为 0 或负数，闸门会退化成「无间隔」，直接撞微博风控。
 */
function normalizeDownload(input: unknown, base: DownloadConfig): DownloadConfig {
  const raw = (input ?? {}) as Record<string, unknown>
  const concurrency = Number(raw.concurrency ?? base.concurrency)
  const minGap = Number(raw.minGapMs ?? base.minGapMs)
  const maxGap = Number(raw.maxGapMs ?? base.maxGapMs)

  const safeMin = Number.isFinite(minGap)
    ? Math.min(60000, Math.max(100, Math.trunc(minGap)))
    : base.minGapMs
  const safeMaxRaw = Number.isFinite(maxGap)
    ? Math.min(60000, Math.max(100, Math.trunc(maxGap)))
    : base.maxGapMs

  return {
    root: String(raw.root ?? base.root).trim() || base.root,
    concurrency: Number.isFinite(concurrency)
      ? Math.min(6, Math.max(1, Math.trunc(concurrency)))
      : base.concurrency,
    minGapMs: safeMin,
    maxGapMs: Math.max(safeMin, safeMaxRaw)
  }
}

/**
 * 规整浏览配置。
 * 只做去空兜底：目录为空会让 Alt+左键 无处可写，必须回落到默认值。
 */
function normalizeBrowsing(input: unknown, base: BrowsingConfig): BrowsingConfig {
  const raw = (input ?? {}) as Record<string, unknown>
  return {
    quickSaveRoot: String(raw.quickSaveRoot ?? base.quickSaveRoot).trim() || base.quickSaveRoot
  }
}

/**
 * 规整发微博配置。
 * 草稿目录为空会让草稿无处可存，必须回落默认值；
 * source 允许留空（表示不尝试自定义小尾巴），但去空白后为空时保留空串。
 */
function normalizeComposer(input: unknown, base: ComposerConfig): ComposerConfig {
  const raw = (input ?? {}) as Record<string, unknown>
  return {
    draftDir: String(raw.draftDir ?? base.draftDir).trim() || base.draftDir,
    source: String(raw.source ?? base.source).trim(),
    closeToTray: raw.closeToTray === undefined ? base.closeToTray : Boolean(raw.closeToTray)
  }
}

/** 进程内缓存；null 表示还没读过盘 */
let cache: AppSettings | null = null
/**
 * 同步读取 composer 配置（进程内缓存）。
 * 给窗口 close 这类「必须同步判断」的场景用；没读过盘时返回 null，调用方按默认值处理。
 */
export function cachedComposerConfig(): ComposerConfig | null {
  return cache ? { ...cache.composer } : null
}

/**
 * 读取配置。
 * 首次调用读盘并与默认值合并，之后直接返回缓存副本（structuredClone 防止调用方改坏缓存）。
 */
export async function getSettings(): Promise<AppSettings> {
  if (cache) return structuredClone(cache)

  const base = defaults()
  let raw: Record<string, unknown> = {}
  try {
    raw = JSON.parse(await fs.readFile(settingsFile(), 'utf-8')) as Record<string, unknown>
  } catch {
    /* 首次运行或文件损坏，用默认值 */
  }

  // 盘上是密文，先用默认配置补齐结构，再把密码解密成明文交给内存
  const dbRaw = (raw.db ?? {}) as Record<string, unknown>
  const merged: AppSettings = {
    db: normalizeDb(
      { ...dbRaw, password: decryptPassword(String(dbRaw.password ?? '')) },
      base.db
    ),
    download: normalizeDownload(raw.download, base.download),
    browsing: normalizeBrowsing(raw.browsing, base.browsing),
    composer: normalizeComposer(raw.composer, base.composer)
  }

  cache = merged
  return structuredClone(merged)
}

/**
 * 保存配置（整体覆盖式）。
 * patch 里没给的字段沿用当前值，因此调用方可以只传变更的那一部分。
 * 写盘用「写临时文件 → rename」，避免进程在写入中途被杀导致配置文件半截损坏。
 */
export async function saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const current = await getSettings()
  const next: AppSettings = {
    db: normalizeDb(patch.db, current.db),
    download: normalizeDownload(patch.download, current.download),
    browsing: normalizeBrowsing(patch.browsing, current.browsing),
    composer: normalizeComposer(patch.composer, current.composer)
  }
  cache = next

  const target = settingsFile()
  await fs.mkdir(dirname(target), { recursive: true })
  const payload = {
    db: { ...next.db, password: encryptPassword(next.db.password) },
    download: next.download,
    browsing: next.browsing,
    composer: next.composer
  }
  const tmp = `${target}.tmp`
  await fs.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf-8')
  await fs.rename(tmp, target)

  return structuredClone(next)
}