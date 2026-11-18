# InfBlog 公开文章快照（评测夹具）

## 来源

- 数据源：`https://infinitescope.site/feed.xml`（InfBlog 公开 RSS）
- 抓取日期：2026-11-18
- 抓取方式：读取 feed 的 `<item>` / `<content:encoded>`，把 HTML 正文转为 Markdown，保留图片链接、代码块与原文结构；不补写、不删改技术结论。
- 快照范围：从 feed 的 15 篇文章中选取 8 篇，覆盖任务要求的 Tarjan、回溯、最近点对，以及不同发布/更新时间的文章。
- 每篇 frontmatter 的 `source: infblog-feed-snapshot-2026-11-18` 表示其来源。

## 文章清单

| doc_id | 文件 | 发布时间 (`published_at`) | 更新时间 (`updated_at`) | 主题 |
|---|---|---|---|---|
| `d_infblog_network_algo` | `content/blog/network-algorithms-01.md` | 2026-11-06 | 2026-11-06 | 计算机网络中的算法设计 |
| `d_infblog_remote_host` | `content/blog/remote-host.md` | 2026-10-29 | 2026-10-29 | 异地组网与远程主机 |
| `d_infblog_closest_pair` | `content/blog/closest-pair.md` | 2026-10-17 | **2026-10-21（夹具标注）** | 分治、最近点对 |
| `d_infblog_reading_oss` | `content/blog/reading-open-source.md` | 2026-10-13 | 2026-10-13 | 阅读开源项目 |
| `d_infblog_tarjan` | `content/blog/tarjan-scc.md` | 2026-09-03 | **2026-11-12（夹具标注）** | Tarjan、强连通分量 |
| `d_infblog_backtracking` | `content/blog/backtracking.md` | 2026-08-29 | 2026-08-29 | 回溯、递归、剪枝 |
| `d_infblog_blog_retro` | `content/blog/blog-retrospective.md` | 2026-08-24 | 2026-08-24 | 博客建设复盘 |
| `d_infblog_typescript` | `content/blog/typescript-tutorial.md` | 2025-04-27 | 2025-04-27 | TypeScript 教程（旧文章） |

> **关于 `updated_at`**：`published_at` 均来自 feed 的 `pubDate`。两篇带“夹具标注”的 `updated_at` 是为了验证双时态排序（`source_time` 优先于 `detected_at`）而标注的测试修订时间，**不代表线上文章的真实修订时间**；对应文件的 frontmatter 中有 `snapshot_note` 说明。其余文章的 `updated_at` 暂与发布时间相同。

## 评测用途

1. `DIRECT_QUERY`：验证“最近更新”按 `source_time` 排序，而不是按全量重扫的 `detected_at` 或数组插入顺序；
2. `LOCAL_RAG`：为 Tarjan、回溯、最近点对提供真实行号切片与锚点；
3. `CORPUS_PROFILE`：为整体主题与写作风格归纳提供多篇代表原文；
4. `WEB_SEARCH`：用本地主题特征构造站外推荐问题（站外结果本身不在本快照内）。

## 注意

- 本快照只包含公开博客内容，不包含任何本地私人笔记、`user_profile` 或 `.env`。
- 图片只保留原始 `/uploads/...` 路径，不做下载；评测不依赖图片内容。
- 个别 HTML 表格在转换时被展开为逐行文本；技术结论与关键词保持原样。
