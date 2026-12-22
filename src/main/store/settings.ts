import { app, safeStorage } from 'electron'
import { promises as fs } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AppSettings, DbConfig, DownloadConfig } from '../../shared/types'

const ENC_PREFIX = 'enc:v1:'

const DB_NAME = 'hi_weibo'
/** 旧版本使用的库名，读配置时自动迁移到新库名 */
const LEGACY_DB_NAMES = ['weibo_spider']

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
    }
  }
}

function settingsFile(): string {
  return join(app.getPath('userData'), 'settings.json')
}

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

function decryptPassword(stored: string): string {
  if (!stored) return ''
  if (!stored.startsWith(ENC_PREFIX)) return stored
  try {
    return safeStorage.decryptString(Buffer.from(stored.slice(ENC_PREFIX.length), 'base64'))
  } catch {
    return ''
  }
}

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

let cache: AppSettings | null = null

export async function getSettings(): Promise<AppSettings> {
  if (cache) return structuredClone(cache)

  const base = defaults()
  let raw: Record<string, unknown> = {}
  try {
    raw = JSON.parse(await fs.readFile(settingsFile(), 'utf-8')) as Record<string, unknown>
  } catch {
    /* 首次运行或文件损坏，用默认值 */
  }

  const dbRaw = (raw.db ?? {}) as Record<string, unknown>
  const merged: AppSettings = {
    db: normalizeDb(
      { ...dbRaw, password: decryptPassword(String(dbRaw.password ?? '')) },
      base.db
    ),
    download: normalizeDownload(raw.download, base.download)
  }

  cache = merged
  return structuredClone(merged)
}

export async function saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const current = await getSettings()
  const next: AppSettings = {
    db: normalizeDb(patch.db, current.db),
    download: normalizeDownload(patch.download, current.download)
  }
  cache = next

  const target = settingsFile()
  await fs.mkdir(dirname(target), { recursive: true })
  const payload = {
    db: { ...next.db, password: encryptPassword(next.db.password) },
    download: next.download
  }
  const tmp = `${target}.tmp`
  await fs.writeFile(tmp, JSON.stringify(payload, null, 2), 'utf-8')
  await fs.rename(tmp, target)

  return structuredClone(next)
}