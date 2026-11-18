---
doc_id: d_notes_reading_list
title: 开源项目阅读清单
workspace_id: ws_notes
visibility: ws:notes
source_type: note
published_at: 2026-10-20T09:00:00Z
updated_at: 2026-11-10T12:00:00Z
tags: ["开源", "阅读清单", "学习方法"]
summary: 记录准备阅读的开源项目与每次阅读要回答的问题。
---

# 开源项目阅读清单

## 正在读

- Savalet：重点看 Rust 数据面与 TypeScript 控制面的边界，以及 `policy-core` 的默认拒绝策略。
- InfBlog：观察文章 frontmatter 的发布/更新时间如何影响“最近更新”排序。

## 阅读方法

每次读一个陌生项目，先回答四个问题：

1. 入口在哪里，进程如何启动？
2. 数据从产生到消费经过哪些模块？
3. 哪些能力是核心、不可被插件关闭的？
4. 出错时错误如何传播，日志是否足以定位？

## 待读

- [ ] 一个使用 SQLite FTS5 做混合检索的项目。
- [ ] 一个把权限判定放在模型之外的项目。
