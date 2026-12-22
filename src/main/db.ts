/**
 * PostgreSQL 持久化层
 *
 * 设计取舍：
 * - 只依赖 pg 驱动，不做 ORM，表和索引都用 SQL 直接建，便于用户改 schema / 表名
 * - 所有标识符（schema、表名）一律走 quoteIdent，避免用户填了特殊字符导致 SQL 语法错误或注入
 * - 写入使用 post_id 主键 UPSERT，重复抓取同一区间只会更新元数据，不会产生重复行
 */
import { Pool } from 'pg'
import type { DbConfig, DbTestResult } from '../shared/types'

/** 一条微博在库表里的形态（字段与 weibo_posts 表一一对应） */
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
  /** 本条微博的媒体目录，没有媒体时为空串 */
  mediaDir: string
  source: string
}

/** 给标识符加双引号并转义内部双引号，防止用户输入的 schema/表名破坏 SQL */
export function quoteIdent(name: string): string {
  return `"${String(name).replace(/"/g, '""')}"`
}

/** 拼出 schema.table 的完整引用形式 */
export function tableRef(cfg: DbConfig): string {
  return `${quoteIdent(cfg.schema)}.${quoteIdent(cfg.table)}`
}

/**
 * 创建连接池。
 * database 参数可覆盖 cfg.database，用于「连 postgres 库去建目标库」这类管理操作。
 * max 控制在 4，配合抓取的串行节奏，没必要开大池子。
 */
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

/** 建表语句。scraped_at 只在首次插入时写，updated_at 每次 UPSERT 都会刷新 */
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

/**
 * 索引名要跟随表名变化，但标识符长度有限制（63 字节），
 * 所以把非法字符替换掉并截断到 60 字符，避免建索引时报名字过长。
 */
function indexName(cfg: DbConfig): string {
  return `${cfg.table}_uid_created_idx`.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 60)
}

/**
 * 确保 schema、表、索引存在。
 * 传入 pool 时复用调用方的连接（initDb 已经建好库，不必再开一个池）。
 */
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

/**
 * 测试连接，并把常见失败翻译成用户能看懂的话。
 *
 * 返回 ok:false 而不抛错，是为了让设置界面能稳定展示「哪里不对」，
 * 而不是弹一个原始驱动异常。错误码含义：
 * - 3D000  数据库不存在（可以点「初始化数据库」自动建）
 * - 28P01 / 28000  认证失败
 * - ECONNREFUSED 等  网络层连不上
 */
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

/**
 * 初始化数据库：先连 postgres 库建目标库（若不存在），再建 schema / 表 / 索引。
 * 最后用 testDb 复用同一套检查逻辑回收结果，避免两处判断不一致。
 */
export async function initDb(cfg: DbConfig): Promise<DbTestResult> {
  // 建库必须连到已存在的 postgres 库，不能连目标库本身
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

/** 参与写入的列，顺序必须与下方 values.push 的顺序严格一致 */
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

/**
 * 批量 UPSERT 微博行，返回受影响行数。
 *
 * 两条关键考虑：
 * - 分块（80 行/批）：一次拼几百个占位符会触碰 PostgreSQL 的参数上限，也可能让单条 SQL 过长
 * - on conflict 只更新元数据，不动 scraped_at，这样能看出「这条是什么时候第一次采到的」
 */
export async function upsertPosts(pool: Pool, cfg: DbConfig, rows: PostRow[]): Promise<number> {
  if (rows.length === 0) return 0

  let written = 0
  const chunkSize = 80
  for (let start = 0; start < rows.length; start += chunkSize) {
    const chunk = rows.slice(start, start + chunkSize)
    const values: unknown[] = []
    const tuples: string[] = []

    // 按 (行, 列) 顺序铺平参数，占位符编号必须与 values 的 push 顺序一一对应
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