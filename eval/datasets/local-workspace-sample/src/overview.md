---
doc_id: d_local_workspace_overview
title: 示例代码工作区结构说明
workspace_id: ws_savalet
visibility: ws:savalet
source_type: note
published_at: 2026-11-05T07:30:00Z
updated_at: 2026-11-15T10:00:00Z
tags: ["项目结构", "索引", "示例工作区"]
summary: 说明本地示例代码工作区的目录布局与模块职责。
---

# 示例代码工作区结构

本工作区用于验证 Savalet 对代码仓库的目录导航与符号检索能力，结构刻意保持简单：

- `src/tarjan.ts`：Tarjan 强连通分量（SCC）实现，包含 `findStronglyConnectedComponents` 与 `countPopularNodes` 两个导出函数；
- `src/retry.ts`：指数退避重试工具，核心函数为 `retryWithBackoff`，负责失败重试与等待时间计算；
- `src/overview.md`：当前这份结构说明，供目录画像与导航类问题抽样使用。

设计约束：

1. 每个文件只承担一个明确主题，方便按文件定位证据；
2. 代码注释解释变量含义与复杂度，不依赖外部文档；
3. 笔记与代码分属不同工作区，验证跨工作区作用域隔离。

后续如果要增加新的示例模块，应同步更新本说明，避免目录画像与实际结构不一致。
