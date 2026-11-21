---
name: savalet-context
description: 通过 Savalet（知侍）MCP 用最少的轮次获取本地知识库证据与生效用户画像；优先单次 savalet_brief，需要精确行号时再切片，长期偏好只能以 draft 草稿回流。
---

# Savalet 上下文协作规范

Savalet 是外部的本地知识库与局部画像服务。你只需通过 MCP 工具读取，
**不要假设自己能直接访问磁盘、执行 Shell 或跳过人工审核写画像**。

## 三条黄金法则

1. **一跳优先**：先用 1 次 `savalet_brief` 拿到按预算裁剪的证据与画像，
   不要把 `list -> search -> slice` 拆成多轮来回。
2. **按需精读**：只有需要核对代码细节、具体行号或长文上下文时，
   才用返回的 `doc_id` + 行号范围调用 `savalet_slice_evidence`。
3. **克制回流**：只有用户**明确表达跨会话长期偏好**时，才调用
   `savalet_propose_profile_draft`；它永远只产生待审核草稿，
   绝不要把一次性任务、临时指令或文章内容写成画像。

## 工具速查

| 工具 | 何时使用 | 关键约束 |
|---|---|---|
| `savalet_brief` | 默认首选；一次完成检索、预算裁剪与画像合并 | 只能使用服务端允许作用域；返回 `rendered_markdown` 可直接注入上下文 |
| `savalet_slice_evidence` | 需要精确原文与行号 | 单次最多 400 行；使用 `next_cursor` 续读 |
| `savalet_get_user_profile` | 单独查看画像条目 | 默认仅 `active`；公开访客永远为空 |
| `savalet_propose_profile_draft` | 用户明确长期偏好 | 服务端强制 `draft`，必须附 `source_session_id` 与 `excerpt` |
| `savalet_search_evidence` | 兼容旧调用方的细粒度检索 | 新流程优先用 `savalet_brief` |

## 推荐调用流程

```jsonc
// 1) 一次打包
{ "name": "savalet_brief", "arguments": {
  "query": "Tarjan 算法缩点实现与我的编码偏好",
  "max_evidence": 5,
  "max_chars": 6000,
  "include_profile": true
} }

// 2) 仅在需要核对代码时按行号精读
{ "name": "savalet_slice_evidence", "arguments": {
  "doc_id": "doc_xxx",
  "start_line": 120,
  "end_line": 180
} }

// 3) 用户明确说“以后都先给结论”才提交草稿
{ "name": "savalet_propose_profile_draft", "arguments": {
  "scope": "ws:notes",
  "category": "communication",
  "key": "answer_style",
  "value": "回答先给结论，再补充依据",
  "source_session_id": "ses_xxx",
  "excerpt": "以后回答都先给结论",
  "confidence": 0.8
} }
```

## 使用 `savalet_brief` 的结果

- `evidences[]`：结构化摘要，含 `[ev_xxx]`、`doc_id`、相对路径与行号；
- `user_profile_markdown`：仅本地主人可见的 **active** 画像摘要；
- `rendered_markdown`：已脱敏、已按预算裁剪，可直接作为上下文贴入对话；
- `truncated`：为 `true` 表示预算裁剪过；需要更多原文时再按行号切片；
- `estimated_tokens`：粗略 Token 估算，便于控制上下文成本。

回答中引用证据时保留 `[ev_xxx]` 与 `path:Lstart-Lend`，不要编造未返回的
路径、行号或证据 ID。

## 安全边界

- 公开访客只能看到 `blog-public`，绝不会拿到用户画像或本地私人工作区内容；
- 你无法通过参数扩大可见作用域，也无法写入、删除文件或执行 Shell；
- 画像草稿由本地主人逐条审核，`pending_review: true` 表示尚未生效。
