---
name: savalet-context
description: >-
  通过 Savalet（知侍）获取个人本地知识库证据与分域生效用户画像。支持零后台服务的
  `savalet brief` CLI（免启动守护进程、最低 Token 开销）与 MCP 工具（stdio 同样内置离线直读 SQLite 兜底）；
  优先单次打包检索，需要精确行号时再切片，长期偏好仅以 draft 草稿回流。
---

# Savalet 上下文协作规范

Savalet 是用户的本地个人知识库与分域偏好画像系统。你可以通过 **免起服务的本地 CLI**
或 **MCP 工具** 按需读取知识证据与用户偏好。
**不要假设自己能跳过权限边界读取任意磁盘、执行删除或跳过人工审核写画像。**

## 两种零门槛接入通道（按环境自动择优）

### 通道 A：零服务 CLI（免启动 `pnpm start` · 最低 Token 开销 · 首选）

如果当前环境可以执行终端命令且没有挂载 MCP（或希望省去 MCP 工具定义的常驻 Token 开销），
直接运行单跳命令即可。当 `savaletd` 未运行时会自动以**只读模式直连本地 `savalet.sqlite`**，
毫秒级返回结果，无需开后台服务或付费服务器：

```bash
# 1) 单跳检索知识库 + 分域用户画像（推荐首选）
savalet brief "你的检索关键词" --domain ai_agent --top-k 5 --max-chars 6000

# 指定知识库分区检索（按分区名、ID 或作用域匹配）
savalet brief "Claude Code 架构设计" --partition Harness-Paper --top-k 5

# 仅检索知识库（不拼接画像）
savalet brief "Tarjan 强连通分量" --no-profile

# 2) 按需读取精确行号原文（配合 brief 返回的 doc_id）
savalet slice doc_xxx --start 1 --end 80

# 3) 导出静态上下文镜像（0 LLM 调用，用于跨设备同步或网页端 AI Projects）
savalet export-pack --out ./savalet-context-pack
```

> Windows 若未将 `bin/` 加入全局 `PATH`，可直接调用仓库内启动器：
> `<你的 Savalet 仓库路径>\bin\savalet.cmd brief "你的检索关键词" --domain open_source`

### 通道 B：MCP 工具（stdio 自动拉起 + 离线直读 SQLite 兜底 / Streamable HTTP）

如果当前 Agent 已挂载 Savalet MCP（无论是 `stdio` 还是 `Streamable HTTP`），优先使用
`savalet_brief`。其中 `savalet-mcp`（stdio）同样内置了**离线直读 SQLite 兜底**：
常驻服务开着时走实时 IPC，未启动时自动无缝直读本地 SQLite 索引与用户画像。

## 三条黄金法则

1. **一跳优先**：先用 1 次 `savalet brief`（CLI）或 `savalet_brief`（MCP）拿到按预算裁剪的证据与画像，
   不要把 `list -> search -> slice` 拆成多轮来回。
2. **按需精读**：只有需要核对代码细节、具体行号或长文上下文时，
   才用返回的 `doc_id` + 行号范围调用 `savalet slice` 或 `savalet_slice_evidence`。
3. **克制回流**：只有用户**明确表达跨会话长期偏好**时，才调用 MCP 的
   `savalet_propose_profile_draft`；它永远只产生待审核草稿，
   绝不要把一次性任务、临时指令或文章内容写成画像。

## 工具速查

| 能力 | CLI 命令（免服务） | MCP 工具 | 关键约束 |
|---|---|---|---|
| 单跳上下文简报 | `savalet brief "<query>"` | `savalet_brief` | 默认首选；支持 `--domain` / `--partition` / `--max-chars`；直接返回精炼 Markdown |
| 精确行号切片 | `savalet slice <doc_id> --start N --end M` | `savalet_slice_evidence` | 单次最多 200–400 行；不暴露宿主机绝对路径 |
| 分域用户画像 | `savalet export-pack --domain <d>` | `savalet_get_user_profile` | 支持细分场景 `domain`；默认仅 `active`；公开访客永远为空 |
| 提交偏好草稿 | — | `savalet_propose_profile_draft` | 服务端强制 `draft` 待审核，必须附 `source_session_id` 与 `excerpt` |

## 场景分域参数（`domain`）

调用 `savalet brief`、`savalet_brief` 或 `savalet_get_user_profile` 时，强烈建议按当前任务场景传入 `domain`，避免跨场景偏好互相串味：

- `open_source`：开源项目与软件工程
- `math_modeling`：数学建模与科研分析
- `ai_agent`：AI / Agent / RAG 研发
- `design_ui`：前端交互与视觉设计
- `writing`：文档写作与知识整理
- `casual_chat`：日常闲聊与通识探索
- `global`：仅读取全局通用偏好（不混入细分场景）

## MCP 调用示例

```jsonc
// 1) 一次打包（按当前场景传入 domain，单跳拿到证据 + 分域画像）
{ "name": "savalet_brief", "arguments": {
  "query": "Tarjan 算法缩点实现与我的编码偏好",
  "domain": "open_source",
  "max_evidence": 5,
  "max_chars": 6000,
  "include_profile": true
} }

// 2) 仅在需要核对原文时按行号精读
{ "name": "savalet_slice_evidence", "arguments": {
  "doc_id": "doc_xxx",
  "start_line": 120,
  "end_line": 180
} }

// 3) 用户明确表达某场景下的长期偏好时，提交分域 draft 草稿
{ "name": "savalet_propose_profile_draft", "arguments": {
  "scope": "domain:open_source",
  "category": "communication",
  "key": "answer_style",
  "value": "回答先给结论，再补充依据",
  "source_session_id": "ses_xxx",
  "excerpt": "以后开源项目协作都先给结论",
  "confidence": 0.8
} }
```

## 备选：本机 HTTP 单跳调用

如果本地已启动 Savalet Web 服务（`127.0.0.1:8787`），也可以直接请求 HTTP 接口：

```bash
curl -s http://127.0.0.1:8787/api/context/brief \
  -H "Content-Type: application/json" \
  -d '{"query":"你的查询关键词","domain":"open_source","max_evidence":5,"max_chars":6000,"include_profile":true}'
```

## 引用与安全边界

- 回答中引用证据时保留 `[ev_xxx]` 与 `path:Lstart-Lend`，不要编造未返回的路径、行号或证据 ID；
- 离线直读模式严格以 `readOnly: true` 打开本地 SQLite，切片仅从数据库内已入库分块/解析缓存读取；
- 公开访客只能看到 `blog-public`，绝不会拿到用户画像或本地私人工作区内容；
- 画像草稿由本地主人逐条审核，`pending_review: true` 表示尚未生效。
