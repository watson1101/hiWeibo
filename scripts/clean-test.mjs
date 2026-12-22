// 清空调试用测试数据（默认清空整张表，慎用）
import pg from 'pg'

const client = new pg.Client({
  host: '127.0.0.1',
  port: 5432,
  user: 'postgres',
  password: process.env.PGPASSWORD ?? '123456',
  database: 'hi_weibo'
})
await client.connect()
const res = await client.query("delete from weibo_posts where uid = '2803301701'")
console.log('已清理测试记录:', res.rowCount)
await client.end()