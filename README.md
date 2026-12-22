# hiWeibo

微博指定博主的配图原图 / 视频封面 / 视频原片批量下载工具，Electron + React + TypeScript 开发，元数据写入 PostgreSQL。

![主界面](docs/main-window.png)

## 功能

- 按博主 UID / 主页链接抓取，或点「搜昵称」按昵称搜索博主后从候选列表里选（显示头像、UID、粉丝数、认证、简介），支持指定发布时间区间（含首尾两天）
- 下载原图（新浪图床 `/large/` 规格，即博主上传尺寸）、视频封面、视频原片
- 媒体按微博分文件夹落盘：`博主昵称_UID/YYYYMMDD_微博ID/`
- 每条微博一行写入 PostgreSQL，可配置主机、端口、库名、用户名、密码、Schema、表名（密码用 Windows DPAPI 加密后保存）
- 单任务实时进度（扫描页数 / 命中条数 / 图片 / 视频 / 已下载体积）与运行日志
- 下载并发可调、请求间隔可调（默认每次 500–1500ms 随机，全局串行排队），已存在的文件自动跳过（可重复运行补下）
- 保存目录、并发、请求间隔改完即自动写入配置文件（`%APPDATA%\hi-weibo\settings.json`），重启后沿用；默认目录为「图片\hiWeibo」，也可在「设置 → 默认保存目录」里修改
- 从旧版本（hiWeiboSpider）升级时，首次启动会自动把旧目录的 `settings.json` 与登录态（`Partitions`）迁移过来，无需重新登录

## 环境要求

- Node.js >= 20（开发时使用 Node 22）
- pnpm（仓库使用 `node-linker=hoisted`，避免打包时软链问题）
- 可访问的 PostgreSQL 9.6+（调试环境：WSL Ubuntu-22.04 中的 PostgreSQL 14，`127.0.0.1:5432`），默认库名 `hi_weibo`

## 开发与构建

```bash
pnpm install
pnpm dev          # 开发模式（HMR）
pnpm typecheck    # 类型检查
pnpm build        # 编译到 out/
pnpm dist         # 打包 Windows 安装包到 dist/（hiWeibo-0.1.0-Setup.exe）
```

npm 用户把 `pnpm` 换成 `npm run` 即可（`npm run dev` / `npm run build` / `npm run typecheck` / `npm run dist`）。

## 使用流程

1. 启动应用，点右上角「未登录微博」→「打开窗口扫码登录」，或粘贴浏览器 Cookie
2. 左侧填博主 UID（如 `1234567890`）或主页链接 `https://weibo.com/u/1234567890`；不知道 UID 就点「搜昵称」，输入昵称搜索后点某个结果的「选用」，会自动回填 UID 并显示「已选 @昵称」
3. 选发布时间区间、勾选要下载的内容、选保存目录
4. 点「开始抓取」，在任务卡片看进度，在日志区看细节

按昵称搜索博主：

![按昵称搜索](docs/search-dialog.png)

任务列表支持多选与右键菜单（打开目录 / 删除）：

![任务管理](docs/task-manage.png)

保存目录、并发、请求间隔与数据库连接都在设置里改，改完即存：

![设置](docs/settings-dialog.png)

## 数据库

首次使用点「设置 → 初始化数据库」，会自动建库（默认 `hi_weibo`）、建表（`weibo_posts`）、建索引。旧版本的 `weibo_spider` 库名会自动映射到 `hi_weibo`。表结构：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| post_id | text (PK) | 微博 ID |
| uid | text | 博主 UID |
| screen_name | text | 博主昵称 |
| created_at | timestamptz | 发布时间 |
| content | text | 正文（长文已展开，HTML 已剥离） |
| reposts_count | integer | 转发数 |
| comments_count | integer | 评论数 |
| attitudes_count | integer | 点赞数 |
| pic_count | integer | 图片数 |
| video_count | integer | 视频数 |
| is_retweet | boolean | 是否转发 |
| post_url | text | 微博链接 |
| media_dir | text | 本条媒体的本地目录 |
| source | text | 数据来源 |
| scraped_at / updated_at | timestamptz | 采集与更新时间 |

以 `post_id` 为主键做 UPSERT，重复抓取只会更新元数据，不会产生重复行。

## 已知限制

- 微博已关闭游客态内容接口（`m.weibo.cn` 返回 `ok:-100`，`weibo.com/ajax/statuses/mymblog` 返回 403），必须登录后才能抓取列表，这是平台限制，不是本工具的选择。
- 昵称搜索优先走移动端用户搜索接口，失败时回退网页版用户搜索页解析；结果按 UID 去重，最多 20 条。搜索同样走请求间隔闸门。
- 翻页依赖 `mymblog` 的 `page` 参数，超深历史（通常几百页以后）可能被平台截断，建议按时间区间分段抓。
- 视频地址带时效签名，过期后需重跑任务；已下载文件会跳过，只补失败项。
- 请求间隔默认每次 500–1500ms 随机，可在界面调整上下限。所有对微博的请求（翻页、长文、图片、视频）都走同一道全局闸门，串行执行，不会出现并发突发。下限不要低于 500ms。

## 合规

仅用于下载公开可见、且你有权保存的内容，请控制频率、避免给平台造成压力，不要用于传播他人作品或商业用途。