// 初始化调试数据库：hi_weibo + weibo_posts 表（与应用内「初始化数据库」等价，用于命令行/CI 场景）
import pg from 'pg'

const cfg = {
  host: '127.0.0.1',
  port: 5432,
  user: 'postgres',
  password: process.env.PGPASSWORD ?? '123456',
  database: 'hi_weibo'
}

const admin = new pg.Client({ ...cfg, database: 'postgres' })
await admin.connect()
const exists = await admin.query('select 1 from pg_database where datname = $1', [cfg.database])
if (exists.rowCount === 0) {
  await admin.query('create database "hi_weibo"')
  console.log('已创建数据库 hi_weibo')
} else {
  console.log('数据库 hi_weibo 已存在')
}
await admin.end()

const client = new pg.Client(cfg)
await client.connect()
await client.query(`create table if not exists public.weibo_posts (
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
)`)
await client.query(
  'create index if not exists weibo_posts_uid_created_idx on public.weibo_posts (uid, created_at desc)'
)
const cols = await client.query(
  "select column_name, data_type from information_schema.columns where table_name = 'weibo_posts' order by ordinal_position"
)
console.log('表结构：')
for (const row of cols.rows) console.log(` - ${row.column_name} (${row.data_type})`)
await client.end()