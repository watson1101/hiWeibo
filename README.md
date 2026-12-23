# hiWeibo

微博浏览与抓取工具：左侧「浏览微博」看关注流和热门推荐，图片可看原图、视频直接播放，按住 Alt 左键一键保存；左侧「微博爬虫」按博主批量下载配图原图 / 视频封面 / 视频原片，元数据写入 PostgreSQL。Electron + React + TypeScript 开发。

![浏览微博](docs/browse-follow.png)

## 功能

两个一级页面，左侧菜单切换：

**浏览微博**

- 「关注」：读取你关注的人的微博，按发布时间倒序；「推荐」：热门推荐流
- 滚动到底自动加载下一页，请求仍走全局随机间隔
- 单击图片看原图（左右切换、底部缩略图条、方向键切换），单击视频直接用内嵌播放器播放，支持拖动进度条
- 按住 `Alt` 再点图片或视频，只把这一个媒体存到「快速保存」目录，文件名 `博主昵称_微博ID_序号.jpg/mp4`，已存在则跳过
- 快速保存目录默认「图片\hiWeibo\quick-save」，可在「设置 → 快速保存目录」修改

**微博爬虫**

- 按博主 UID / 主页链接抓取，或点「搜昵称」按昵称搜索博主后从候选列表里选（显示头像、UID、粉丝数、认证、简介），支持指定发布时间区间（含首尾两天）
- 下载原图（新浪图床 `/large/` 规格，即博主上传尺寸）、视频封面、视频原片
- 媒体按微博分文件夹落盘：`博主昵称_UID/YYYYMMDD_微博ID/`
- 每条微博一行写入 PostgreSQL，可配置主机、端口、库名、用户名、密码、Schema、表名（密码用 Windows DPAPI 加密后保存）
- 单任务实时进度（扫描页数 / 命中条数 / 图片 / 视频 / 已下载体积）与运行日志
- 下载并发可调、请求间隔可调（默认每次 500–1500ms 随机，全局串行排队），已存在的文件自动跳过（可重复运行补下）
- 保存目录、快速保存目录、并发、请求间隔改完即自动写入配置文件（`%APPDATA%\hi-weibo\settings.json`），重启后沿用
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
2. 左侧点「浏览微博」即可刷关注流 / 推荐流；想批量下载素材就点「微博爬虫」
3. 爬虫页：左侧填博主 UID（如 `1234567890`）或主页链接 `https://weibo.com/u/1234567890`；不知道 UID 就点「搜昵称」，输入昵称搜索后点某个结果的「选用」，会自动回填 UID 并显示「已选 @昵称」
4. 选发布时间区间、勾选要下载的内容、选保存目录
5. 点「开始抓取」，在任务卡片看进度，在日志区看细节

爬虫页：

![微博爬虫页](docs/crawler-window.png)

按昵称搜索博主：

![按昵称搜索](docs/search-dialog.png)

任务列表支持多选与右键菜单（打开目录 / 删除）：

![任务管理](docs/task-manage.png)

保存目录、快速保存目录、并发、请求间隔与数据库连接都在设置里改，改完即存：

![设置](docs/settings-dialog.png)

## 媒体是怎么显示/播放的

微博的图床（`*.sinaimg.cn`）和视频 CDN（`*.weibocdn.com`）都校验 Referer，缺少时一律返回 403。浏览页的图片与视频是渲染进程直接请求的（走的是 `defaultSession`，与登录态所在的 `persist:weibo` 分区相互独立），因此主进程启动时会为这两个域名注入 Referer（图床用 `m.weibo.cn`、视频用 `weibo.com`），已有 Referer 的请求不覆盖，不影响其它站点。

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
- 浏览页的关注流 / 推荐流同样需要登录态：未登录时接口返回 `ok:-100` 并带登录跳转地址，界面会给出「去登录」按钮。
- 「关注」按发布时间倒序（接口原生顺序）；「推荐」是热门推荐，不保证时间顺序。
- 关注流翻页时相邻两页可能有少量重叠，界面按微博 ID 去重后展示，不会出现重复卡片。
- 昵称搜索优先走移动端用户搜索接口，失败时回退网页版用户搜索页解析；结果按 UID 去重，最多 20 条。搜索同样走请求间隔闸门。
- 翻页依赖 `mymblog` 的 `page` 参数，超深历史（通常几百页以后）可能被平台截断，建议按时间区间分段抓。
- 视频地址带时效签名，过期后需重跑任务；已下载文件会跳过，只补失败项。浏览页同理，久放后点播放可能失效，刷新即可。
- 请求间隔默认每次 500–1500ms 随机，可在界面调整上下限。所有对微博的请求（翻页、长文、图片、视频、快速保存）都走同一道全局闸门，串行执行，不会出现并发突发。下限不要低于 500ms。

## 合规

仅用于下载公开可见、且你有权保存的内容，请控制频率、避免给平台造成压力，不要用于传播他人作品或商业用途。