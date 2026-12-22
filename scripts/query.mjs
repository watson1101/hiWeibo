// 查库内已入库的微博条数与媒体数量，用于下载后核对
import pg from 'pg'

const client = new pg.Client({
  host: '127.0.0.1',
  port: 5432,
  user: 'postgres',
  password: process.env.PGPASSWORD ?? '123456',
  database: 'hi_weibo'
})
await client.connect()

const count = await client.query('select count(*)::int as n, sum(pic_count)::int as pics, sum(video_count)::int as vids from weibo_posts')
console.log('汇总:', count.rows[0])

const rows = await client.query(
  `select post_id, uid, screen_name, created_at, pic_count, video_count, left(regexp_replace(content, '\\s+', ' ', 'g'), 70) as content
   from weibo_posts order by created_at desc limit 6`
)
for (const r of rows.rows) {
  console.log(`- ${r.post_id} | ${r.created_at?.toISOString?.() ?? r.created_at} | 图${r.pic_count} 视频${r.video_count} | ${r.content}`)
}

await client.end()