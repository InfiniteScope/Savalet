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
locator:
  workspace_id: ws_blog_public
  path: content/blog/tarjan.md
  start_line: 42
  end_line: 68
  url: https://infinitescope.site/blog/tarjan   # 公开文章映射 URL（可选）
text: 支持回答所需的原文片段
content_version: blake3:9a4f...
visibility: blog-public
score: 0.89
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
| `index.search` | `{ visible_scopes, workspace_id?, query, mode: "hybrid" \| "lexical" \| "vector", top_k }` | `{ hits: Evidence[] }` |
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
