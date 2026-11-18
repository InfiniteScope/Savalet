---
doc_id: d_notes_tarjan_review
title: Tarjan 复习笔记与待办
workspace_id: ws_notes
visibility: ws:notes
source_type: note
published_at: 2026-11-02T09:00:00Z
updated_at: 2026-11-17T08:20:00Z
tags: ["算法", "Tarjan", "复习笔记"]
summary: 整理 Tarjan 算法的关键结论、常见错误与后续待办。
---

# Tarjan 复习笔记

## 结论

- Tarjan 用一次 DFS 求出所有强连通分量，时间复杂度是 O(V + E)。
- `dfn[u]` 记录访问次序，`low[u]` 记录从 u 出发能回到的最小访问次序。
- 当 `low[u] == dfn[u]` 时，栈中从 u 到栈顶的节点构成一个强连通分量。
- 解决“受欢迎的牛”时，缩点后只统计出度为 0 的分量；若这样的分量多于一个，答案就是 0。

## 待办

- [ ] 补一张“low 值回溯更新”的手绘图，避免只看代码记不住。
- [ ] 把递归写法改写成显式栈版本，比较可读性与常数开销。
- [ ] 给 `countPopularNodes` 增加一个“多个零出度分量”的单元测试。
- [ ] 和 Kosaraju 算法做一次复杂度与实践对比。

## 易错点

1. 访问到已经在栈中的邻居时，用 `dfn[v]` 更新 `low[u]`，不是 `low[v]`。
2. 已经出栈的节点不能再用作强连通分量的回溯目标。
3. 图可能不连通，主循环要对每个未访问节点启动一次 DFS。
