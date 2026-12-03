# 模块接口约定

本文是跨语言（Rust ↔ TypeScript）与多 Agent（Antigravity / OpenCode / KimiWork）并行协作的唯一契约依据。字段命名一经冻结，不得在各模块内擅自发明同义字段；确需变更时，由指挥者更新本文与 `savalet-protocol` / `packages/contracts` 后再同步相关模块。

---

## 1. 请求上下文 `RequestContext`

```yaml
request_id: req_01H...
session_id: ses_01H...
message: 这篇文章讲了什么
received_at: 2026-11-18T10:30:00+08:00

viewer:
  role: guest                    # guest | owner
  user_id: anon                  # owner 时为稳定本地标识
  visible_scopes: [blog-public]  # 仅代表可见作用域列表，绝非磁盘路径列表

location:
  kind: web                      # web | local
  page_url: https://infinitescope.site/blog/example
  workspace_id: ws_blog_public   # 可选，定位当前所属工作区

session_window:
  recent_turns: 4                # 只带最近若干轮精简摘要，不重发历史长工具输出
  summary: ""                    # 会话压缩摘要（可选）
```

本地请求时 `viewer` 与 `location` 示例：

```yaml
viewer:
  role: owner
  user_id: local_owner
  visible_scopes: [blog-public, ws:savalet, ws:notes]

location:
  kind: local
  workspace_id: ws_savalet
  workspace_path: D:/SampleWork/Projects/demo
```

约束规则：
- `viewer` 必须由服务端/本地信任入口生成，严禁读取消息体里的身份自述；
- `location` 只表达当前上下文位置，绝不能扩大 `visible_scopes`；
- `page_url` 默认剥离不必要的跟踪查询参数；`workspace_path` 使用前必须经 `savalet-security` 规范化并检查边界。

---

## 2. 执行预算与模型档位 `ExecutionBudget`

```yaml
model_tier: fast                 # none | fast | main
max_steps: 1
max_input_tokens: 12000
max_output_tokens: 1500
timeout_ms: 15000
```

约束规则：
- `DIRECT_QUERY` 强制 `model_tier: none`、`max_steps: 0`；
- 预算耗尽必须中止循环并返回部分结果与明确 `warnings`（如 `BUDGET_EXHAUSTED`），严禁无限重试。

---

## 3. 路由结果 `RouteDecision`

```yaml
route: LOCAL_RAG                 # DIRECT_QUERY | LOCAL_RAG | CORPUS_PROFILE | WEB_SEARCH | AGENT_LOOP
reason: 用户询问当前文章的主要内容
planner: rule                    # rule | model
needs_web: false
budget:
  model_tier: fast
  max_steps: 1
  max_input_tokens: 12000
  max_output_tokens: 1500
  timeout_ms: 15000
```

允许的 `route` 值：

| 值 | 含义 | 默认模型档位 |
|---|---|---|
| `DIRECT_QUERY` | 直接查询日期、标签、统计、清单等结构化记录。 | `none`（0 次模型调用） |
| `LOCAL_RAG` | Rust 混合检索 + 行号切片续读后单次生成回答。 | `fast` 或 `main` |
| `CORPUS_PROFILE` | 读取 `corpus_profile` 并抽样代表原文核对后归纳。 | `main` |
| `WEB_SEARCH` | 提取本地特征后调用 `web-tools` 安全抓取/检索，分栏作答。 | `fast` / `main` |
| `AGENT_LOOP` | 在预算上限内执行多步取证或经审批的受控写入。 | `main` |

---

## 4. 文件编目记录 `FileRecord`（Rust `catalog` 核心结构）

```yaml
file_id: fl_01H...               # 跨重命名尽量稳定的内部 ID
doc_id: d_8f3a12                 # 短检索句柄（类似 QMD #docid，方便引用与续读）
workspace_id: ws_blog_public
rel_path: content/blog/tarjan.md
mime: text/markdown
size_bytes: 8420
content_hash: blake3:9a4f...
processing_depth: deep-index     # catalog-only | metadata | deep-index | code-aware | manifest-only
visibility: blog-public          # 所属可见作用域
index_state: indexed             # pending | indexed | skipped | failed | deleted
source_updated_at: 2026-10-12T08:00:00+08:00
indexed_at: 2026-11-18T10:00:00+08:00
error_message: null
```

---

## 5. 证据 `Evidence`

```yaml
evidence_id: ev_01H...
doc_id: d_8f3a12
source_type: article             # article | code | note | profile | web
source_id: post_tarjan
title: Tarjan 算法相关文章
heading: "# 算法笔记 > ## Tarjan 缩点"  # 可选，智能结构分段捕获的 Markdown 标题路径
locator:
  workspace_id: ws_blog_public
  path: content/blog/tarjan.md
  start_line: 42
  end_line: 68
  url: https://infinitescope.site/blog/tarjan   # 公开文章映射 URL（可选）
text: 支持回答所需的原文片段
context_before: 相邻前文（已按行号去重，可选）
context_after: 相邻后文（已按行号去重，可选）
context_start_line: 25           # 拼接相邻上下文后的实际起始行（可选）
context_end_line: 84             # 拼接相邻上下文后的实际结束行（可选）
content_version: blake3:9a4f...
visibility: blog-public
score: 0.89
score_breakdown:                 # 诊断/召回测试透出的各通道得分明细（可选）
  fused_score: 0.032
  lexical_rank: 1
  vector_score: 0.846
  rerank_score: 0.941
  quality_weight: 1.0
```

约束规则：
- 最终回答只能引用本次请求实际返回的 `evidence_id`；
- `text` 截断时必须保留 `doc_id`、`path`、`start_line`、`end_line` 以便续读；
- `visibility` 必须兼容当前请求的 `visible_scopes`；
- 站外抓取/搜索结果 `source_type` 必须为 `web`，`visibility` 标记为 `external-untrusted`，不可混作本地事实。

---

## 6. 目录画像与双时态变化记录 `CorpusProfile` / `ChangeRecord`

### `CorpusProfile`

```yaml
scope: blog-public
workspace_id: ws_blog_public
profile_version: cp_20261118_01
source_snapshot: merkle_blake3:7c1e...
state: fresh                     # fresh | stale | building
summary: 个人技术博客，聚焦算法竞赛、AI Agent 工程实践与开源源码阅读。
themes:
  - name: 算法竞赛
    evidence_doc_ids: [d_8f3a12, d_19b044]
    confidence: 0.94
style_observations:
  - claim: 偏好先给全局地图再逐段拆解源码
    evidence_doc_ids: [d_55a901]
representative_doc_ids: [d_8f3a12, d_55a901]
generated_at: 2026-11-18T09:50:00+08:00
generator_model: fast-v1
visibility: blog-public
```

### `ChangeRecord`（双时态）

```yaml
change_id: chg_01H...
workspace_id: ws_blog_public
file_id: fl_01H...
rel_path: content/blog/tarjan.md
change_type: modified            # added | modified | renamed | deleted
old_hash: blake3:1122...
new_hash: blake3:9a4f...
source_time: 2026-10-12T08:00:00+08:00   # 文章 frontmatter 日期 / 文件真实修改时间
detected_at: 2026-11-18T10:00:02+08:00   # 系统扫描或 Watcher 发现变更的时间
visibility: blog-public
```

约束规则：近期问题排序优先依据 `source_time`，仅在缺少来源日期时回退并明确注明使用 `detected_at`，防止重扫污染“近期更新”。

---

## 7. 局部用户画像 `UserProfileEntry` 与导出 `UserProfileExport`

### `UserProfileEntry`

```yaml
entry_id: up_01H...
user_id: local_owner
scope: ws:savalet                # global | ws:<workspace_id>
category: coding_style           # communication | coding_style | interest | workflow | constraint
key: response_conciseness
value: 技术讨论优先直接给出模块化目录结构与取舍对比
status: active                   # active | draft | rejected
origin: explicit                 # explicit | inferred
confidence: 1.0
evidence:
  source_session_id: ses_01H...
  excerpt: "我希望是能够合理解耦的模块化设计，确保后期的可维护性和可拓展性"
created_at: 2026-11-18T10:20:18+08:00
updated_at: 2026-11-18T10:20:18+08:00
visibility: owner-private        # 严禁赋予 blog-public
```

### `UserProfileExport`

```yaml
schema_version: savalet.user_profile.v1
exported_at: 2026-11-18T11:00:00+08:00
user_id: local_owner
scope_filter: [global, ws:savalet]
include_drafts: false            # 默认仅导出 active 条目
entries: []                      # 合并解析后的 UserProfileEntry[]
markdown_snippet: |
  ## User Preferences (Scope: global + ws:savalet)
  - [coding_style] 技术讨论优先直接给出模块化目录结构与取舍对比
```

约束规则：
- 公开访客请求永远无权读取或导出任何 `UserProfileEntry`；
- `inferred` 隐式提炼条目默认 `status: draft`，必须附带 `source_session_id` 与原文 `excerpt`，未确认前不参与强制导出；
- 作用域合并优先级：`ws:<workspace_id>` 覆盖同 `key` 的 `global` 条目。

---

## 8. 工具调用、权限判定、工具结果与最终回答

### `ToolCall`

```yaml
call_id: call_01H...
tool_name: blog.read             # 如 catalog.query | knowledge.search | knowledge.slice | local_notes.write | web.fetch
arguments:
  doc_id: d_8f3a12
  start_line: 42
  end_line: 68
```

### `PolicyDecision`

```yaml
allowed: false
reason_code: APPROVAL_REQUIRED   # ALLOWED | AUTH_REQUIRED | SCOPE_FORBIDDEN | ACTION_FORBIDDEN | PATH_FORBIDDEN | RATE_LIMITED | APPROVAL_REQUIRED | POLICY_ERROR
policy_version: savalet-policy-v1
approval_prompt: "确认将总结追加到 notes/tarjan-review.md 吗？"  # 仅 APPROVAL_REQUIRED 时存在
```

### `ToolResult`

```yaml
call_id: call_01H...
status: success                  # success | denied | failed | cancelled | pending_approval
content:
  title: Tarjan 算法相关文章
  text: 本次需要返回的原文片段
evidence_ids: [ev_01H...]
truncated: true
next_cursor: line:69
```

### `Answer`

```yaml
text: 回答正文
route: LOCAL_RAG
evidence_ids: [ev_01H...]
content_version: merkle_blake3:7c1e...
warnings: []
usage:
  model_calls: 1
  model_tier: fast
  input_tokens: 1850
  output_tokens: 320
  cached_tokens: 1200
  latency_ms: 640
```

回答交付前强制终审：
1. 引用的 `evidence_ids` 均在本次收集列表中真实存在；
2. 所有 `Evidence` 的 `visibility` 与 `RequestContext.viewer.visible_scopes` 兼容；
3. 站外 `web` 来源在正文中明确区分标识；
4. 无绝对服务器隐私路径或不应公开字段泄漏。

---

## 9. 插件清单 `PluginManifest`

```yaml
id: blog-public
version: 0.1.0
provides:
  routes: [DIRECT_QUERY, LOCAL_RAG, CORPUS_PROFILE]
  tools: [blog.search, blog.read, blog.recent]
requires:
  services: [ipc_client, policy_core]
hooks:
  - event: context.assemble
    matcher: scope:blog-public
    priority: 100
```

启用配置与清单分离保存；关闭插件时 `plugin-host` 同步撤销工具注册与 Hook，插件永远无权修改或关闭 `policy-core` 与 `savalet-security`。

---

## 10. Rust `savaletd` ↔ TypeScript 本地 IPC 协议（`v1`）

通信载体：本地 Unix Domain Socket（Linux/macOS）、Windows Named Pipe 或受限回环 HTTP（`127.0.0.1`），统一采用 JSON 请求/响应信封。**所有读检索类调用必须显式传入 `visible_scopes`，由 Rust 核心二次过滤。**

| IPC 方法 | 请求核心字段 | 返回核心字段 |
|---|---|---|
| `system.health` | `{}` | `{ version, workspaces_ready, index_queue_depth }` |
| `workspace.scan` | `{ workspace_id, mode: "incremental" \| "full" }` | `{ scanned_files, changes_count, dirty_dirs[] }` |
| `catalog.list` | `{ visible_scopes, workspace_id?, filters?: { processing_depth?, index_state?, path_prefix? }, limit, offset }` | `{ files: FileRecord[], total }` |
| `changes.recent` | `{ visible_scopes, workspace_id?, since?, limit }` | `{ changes: ChangeRecord[], pending_count }` |
| `index.search` | `{ visible_scopes, workspace_id?, query, mode: "hybrid" \| "lexical" \| "vector", top_k, adjacent_chunks?, rrf_vector_weight?, vector_min_score?, max_chunks_per_doc?, include_diagnostics? }` | `{ hits: Evidence[], diagnostics?: SearchDiagnostics }` |
| `index.configure` | `{ chunking?: ChunkingConfig, workspace_overrides?: Record<workspace_id, WorkspaceIndexOverride> }` | `{ applied: true, chunking: ChunkingConfig, workspace_override_count }` |
| `index.slice` | `{ visible_scopes, doc_id, start_line, end_line }` | `{ evidence: Evidence, truncated, next_cursor? }` |
| `security.check_path` | `{ visible_scopes, workspace_id, rel_path, op: "read" \| "write_note" }` | `{ allowed, resolved_rel_path?, reason_code }` |

---

## 11. TypeScript 内部模块调用边界

| 模块 | 输入 → 输出 | 禁止事项 |
|---|---|---|
| `policy-core` | `RequestContext + Action + Target → PolicyDecision` | 禁止调用 LLM；禁止依赖插件 |
| `router` | `RequestContext → RouteDecision` | 禁止读写文件；禁止授予权限 |
| `llm-gateway` | `PromptEnvelope + ExecutionBudget → ModelResponse + Usage` | 禁止跳过预算检查 |
| `profile-corpus` | `workspace_id + ChangeRecord[] / Evidence[] → CorpusProfile` | 禁止用画像取代原文作为唯一证据 |
| `profile-user` | `user_id + scope + SessionTurn[] → UserProfileEntry[] / Export` | 禁止读取或注入到 `guest` 会话 |
| `tool-runtime` | `RequestContext + ToolCall → ToolResult` | 禁止跳过 `policy-core` 校验直接执行 |
| `web-tools` | `query / url → Evidence[] (source_type: web)` | 禁止访问内网 IP 与非 HTTP(S) 协议 |
| `orchestrator` | `RequestContext → Answer / SSE Stream` | 禁止绕过 `tool-runtime` 自行执行副作用 |

---

## 12. 回答证据摘要 `EvidenceSummary`（第三波次增量）

`Answer` 在保留既有必填字段的同时，新增可选字段 `evidences?: EvidenceSummary[]`，仅包含**已通过终审且完成路径/密钥脱敏**的引用证据摘要，供 WebUI 的引用角标悬停预览与证据详情抽屉展示：

```yaml
evidence_id: ev_01H...
doc_id: doc_a83f
source_type: article             # article | code | note | web
title: Tarjan 算法与强连通分量
excerpt: 脱敏且截断至 400 字以内的可读片段
locator:
  workspace_id: ws_blog_public
  path: content/blog/tarjan.md
  start_line: 12
  end_line: 68
  url: https://infinitescope.site/blog/tarjan
visibility: blog-public
score: 0.91
```

约束：严禁将未通过 `reviewAnswer` 核验或超出 `visible_scopes` 的证据写入 `Answer.evidences`；不得出现服务器绝对路径。

---

## 13. 双版本自动鉴权协议（`deployment.mode: "local" | "server"`）

### `AuthSessionState`（`GET /api/auth/session`）

```yaml
deployment_mode: server          # local | server
authenticated: true
role: owner                      # guest | owner
auth_method: session_cookie      # none | local_auto | session_cookie | bearer_token
can_login_with_token: true
can_logout: true
```

### 鉴权端点规范（均走服务端校验，绝不信任前端传入的 `role`）

| 端点 | 方法 | 作用与安全约束 |
|---|---|---|
| `/api/auth/session` | `GET` | 返回当前请求的 `AuthSessionState`（绝不返回任何密钥、Token 或 Cookie 原文）。 |
| `/api/auth/login` | `POST` | 请求体 `{ token }`；常量时间校验 `SAVALET_OWNER_TOKEN` 通过后下发 HMAC-SHA256 签名的 `HttpOnly; SameSite=Lax; Path=/` 会话 Cookie（HTTPS 或反代 `X-Forwarded-Proto: https` 时附 `Secure`），支持后续自动鉴权。 |
| `/api/auth/logout` | `POST` | 清除并吊销服务端会话 Cookie（`Max-Age=0`）。 |
| `/api/auth/local-bootstrap` | `GET` | **仅 `deployment.mode === "local"` 且严格通过 `isDirectLoopback(req)` 时开启**；由本机启动器/桌面壳自动完成本地会话 Cookie 签发（或校验桌面壳注入的一次性启动密钥），使本地打开 GUI 免手动输入 Token；`server` 模式下强制返回 `404` / `403`。 |

> 防 CSRF 与反代说明：在 `server` 模式下，使用会话 Cookie 调用 `POST /api/admin/*` 与 `POST /api/auth/logout` 时，服务端校验 `Origin` / `Referer` 同源（或要求 `X-Requested-With` / `Content-Type: application/json`），避免跨站表单触发写操作。

---

## 14. 跨 Agent Harness 高性能协作协议（`v1`）

### 1. 单次高密度上下文打包 `ContextBriefRequest` / `ContextBriefResponse`

同时供 MCP 工具 `savalet_brief` 与 HTTP 端点 `POST /api/context/brief` 使用：

```yaml
# ContextBriefRequest
query: Tarjan 算法缩点实现与我的编码偏好
workspace_id: ws_local_notes     # 可选，受服务端 allowed_scopes 约束
include_profile: true            # 默认 true（仅返回 active 条目，且 guest 永远为空）
max_evidence: 5                  # 上限 10，默认 5
max_chars: 6000                  # 返回上下文总字符预算，上限 24000，默认 6000
mode: hybrid                     # hybrid | lexical | vector

# ContextBriefResponse
schema_version: savalet.context_brief.v1
query: Tarjan 算法缩点实现与我的编码偏好
scopes_used: [blog-public, ws:notes]
evidences: [EvidenceSummary...]
user_profile_markdown: "# 用户画像\n- 回答先给结论..."
truncated: false
estimated_tokens: 1420
rendered_markdown: "可直接注入宿主 Agent 上下文的精炼 Markdown（含 [ev_xxx] 与行号）"
```

### 2. MCP 工具表（极简 4 核心工具 + 1 兼容别名）

| 工具名 | 权限 | 用途 |
|---|---|---|
| `savalet_brief` | 只读 | **首选高频工具**：单次调用返回按预算裁剪的证据摘要 + 可选生效用户画像 Markdown，替代多轮检索/切片/画像往返。 |
| `savalet_slice_evidence` | 只读 | 按 `doc_id` + 行号精确精读某段原文，带续读游标 `next_cursor`。 |
| `savalet_get_user_profile` | 只读 | 按作用域导出当前用户画像（默认仅 `active`）。 |
| `savalet_propose_profile_draft` | 受控写草稿 | 提交一条用户偏好草稿（服务端强制 `origin: "inferred"` → `status: "draft"`，必须附 `source_session_id` 与 `excerpt`，**绝不直接生效，绝不写磁盘笔记**）。 |
| `savalet_search_evidence` | 只读（向后兼容） | 保留第二波次细粒度检索工具签名，避免既有调用方断裂。 |

### 3. MCP 双传输与接入约定

- **stdio**：`savalet-mcp` 继续支持按行分隔的 JSON-RPC 2.0；
- **Streamable HTTP**：在 `app-server` 上挂载 `POST /mcp`（JSON-RPC 2.0 请求/响应，兼容 `Accept: application/json`），强制经 `Authorization: Bearer <SAVALET_OWNER_TOKEN>`（或配置限定的公开只读作用域）鉴权，零冷启动复用常驻 `savaletd`；
- **一键接入与通用 Skill**：CLI 提供 `savalet integrate [target]` 输出 OpenCode / Claude Code / Codex / Antigravity / Hermes / ZCode 的即插即用配置片段，仓库根目录提供 [skills/savalet-context/SKILL.md](../../skills/savalet-context/SKILL.md)。
