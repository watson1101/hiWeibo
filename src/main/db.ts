import { Pool } from 'pg'
import type { DbConfig, DbTestResult } from '../shared/types'

export interface PostRow {
  postId: string
  uid: string
  screenName: string
  createdAt: Date
  content: string
  reposts: number
  comments: number
  attitudes: number
  picCount: number
  videoCount: number
  isRetweet: boolean
  postUrl: string
  mediaDir: string
  source: string
}

export function quoteIdent(name: string): string {
  return `"${String(name).replace(/"/g, '""')}"`
}

export function tableRef(cfg: DbConfig): string {
  return `${quoteIdent(cfg.schema)}.${quoteIdent(cfg.table)}`
}

export function createPool(cfg: DbConfig, database = cfg.database): Pool {
  return new Pool({
    host: cfg.host,
    port: cfg.port,
    database,
    user: cfg.user,
    password: cfg.password,
    ssl: cfg.ssl ? { rejectUnauthorized: false } : undefined,
    max: 4,
    connectionTimeoutMillis: 8000,
    idleTimeoutMillis: 10000,
    application_name: 'hiWeibo'
  })
}

function tableSql(cfg: DbConfig): string {
  return `create table if not exists ${tableRef(cfg)} (
  post_id          text primary key,
  uid              text not null,
  screen_name      text,
  created_at       timestamptz,
  content          text,
  reposts_count    integer not null default 0,
  comments_count   integer not null default 0,
  attitudes_count  integer not null default 0,
  pic_count        integer not null default 0,
  video_count      integer not null default 0,
  is_retweet       boolean not null default false,
  post_url         text,
  media_dir        text,
  source           text,
  scraped_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
)`
}

function indexName(cfg: DbConfig): string {
  return `${cfg.table}_uid_created_idx`.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 60)
}

export async function ensureSchema(cfg: DbConfig, pool?: Pool): Promise<void> {
  const own = !pool
  const p = pool ?? createPool(cfg)
  try {
    await p.query(`create schema if not exists ${quoteIdent(cfg.schema)}`)
    await p.query(tableSql(cfg))
    await p.query(
      `create index if not exists ${quoteIdent(indexName(cfg))} on ${tableRef(cfg)} (uid, created_at desc)`
    )
  } finally {
    if (own) await p.end().catch(() => undefined)
  }
}

export async function testDb(cfg: DbConfig): Promise<DbTestResult> {
  const pool = createPool(cfg)
  try {
    const version = await pool.query<{ version: string }>('select version()')
    const reg = await pool.query<{ t: string | null }>('select to_regclass($1) as t', [
      `${cfg.schema}.${cfg.table}`
    ])
    const tableReady = Boolean(reg.rows[0]?.t)
    return {
      ok: true,
      message: tableReady
        ? '连接成功，目标表已就绪'
        : '连接成功，目标表尚未创建（开始抓取时会自动建表）',
      serverVersion: String(version.rows[0]?.version ?? ''),
      databaseExists: true,
      tableReady
    }
  } catch (err) {
    const e = err as { code?: string; message?: string }
    if (e.code === '3D000') {
      return {
        ok: false,
        message: `数据库「${cfg.database}」不存在，点『初始化数据库』可自动创建`,
        databaseExists: false
      }
    }
    if (e.code === '28P01' || e.code === '28000') {
      return { ok: false, message: '用户名或密码不正确', databaseExists: true }
    }
    if (e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT' || e.code === 'EHOSTUNREACH') {
      return {
        ok: false,
        message: `无法连接 ${cfg.host}:${cfg.port}，请确认数据库已启动、端口可访问`,
        databaseExists: false
      }
    }
    return { ok: false, message: e.message ?? '未知错误', databaseExists: false }
  } finally {
    await pool.end().catch(() => undefined)
  }
}

export async function initDb(cfg: DbConfig): Promise<DbTestResult> {
  const admin = createPool(cfg, 'postgres')
  try {
    const exists = await admin.query('select 1 from pg_database where datname = $1', [cfg.database])
    if (exists.rowCount === 0) {
      await admin.query(`create database ${quoteIdent(cfg.database)}`)
    }
  } catch (err) {
    const e = err as { code?: string; message?: string }
    if (e.code === '28P01' || e.code === '28000') {
      return { ok: false, message: '用户名或密码不正确，无法创建数据库', databaseExists: false }
    }
    if (e.code === 'ECONNREFUSED') {
      return { ok: false, message: `无法连接 ${cfg.host}:${cfg.port}`, databaseExists: false }
    }
    return { ok: false, message: e.message ?? '创建数据库失败', databaseExists: false }
  } finally {
    await admin.end().catch(() => undefined)
  }

  await ensureSchema(cfg)
  return testDb(cfg)
}

const COLUMNS = [
  'post_id',
  'uid',
  'screen_name',
  'created_at',
  'content',
  'reposts_count',
  'comments_count',
  'attitudes_count',
  'pic_count',
  'video_count',
  'is_retweet',
  'post_url',
  'media_dir',
  'source'
] as const

export async function upsertPosts(pool: Pool, cfg: DbConfig, rows: PostRow[]): Promise<number> {
  if (rows.length === 0) return 0

  let written = 0
  const chunkSize = 80
  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize)
    const values: unknown[] = []
    const tuples: string[] = []

    chunk.forEach((row, i) => {
      const base = i * COLUMNS.length
      tuples.push(`(${COLUMNS.map((_, idx) => `$${base + idx + 1}`).join(', ')})`)
      values.push(
        row.postId,
        row.uid,
        row.screenName,
        row.createdAt,
        row.content,
        row.reposts,
        row.comments,
        row.attitudes,
        row.picCount,
        row.videoCount,
        row.isRetweet,
        row.postUrl,
        row.mediaDir,
        row.source
      )
    })

    const sql = `
      insert into ${tableRef(cfg)} (${COLUMNS.join(', ')})
      values ${tuples.join(', ')}
      on conflict (post_id) do update set
        screen_name = excluded.screen_name,
        created_at = excluded.created_at,
        content = excluded.content,
        reposts_count = excluded.reposts_count,
        comments_count = excluded.comments_count,
        attitudes_count = excluded.attitudes_count,
        pic_count = excluded.pic_count,
        video_count = excluded.video_count,
        is_retweet = excluded.is_retweet,
        post_url = excluded.post_url,
        media_dir = excluded.media_dir,
        source = excluded.source,
        updated_at = now()
    `
    const res = await pool.query(sql, values)
    written += res.rowCount ?? 0
  }

  return written
}