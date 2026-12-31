# 模块接口约定

共享字段、枚举、错误码及权限语义见本文。示例只展示相关字段，完整类型核对 [Rust 协议](../../crates/savalet-protocol/src/lib.rs)和 [TypeScript 契约](../../packages/contracts/src/types.ts)。新增或变更同步两端、调用方与测试，不在局部模块另造同义字段。

**速查**　§1–3 请求与路由 · §4–7 编目、证据与画像 · §8–9 工具与插件 · [§10 IPC](#ipc-v1) · §11–12 模块与回答 · §13 鉴权 · [§14 MCP 与简报](#agent-interop) · §15 本机知识发现

---

## 1. 请求上下文 `RequestContext`

聊天 API 可以传入 1–80 位的裸会话 ID（字母、数字、下划线、短横线），也可以原样回传上一轮的 `session_id`。服务端按已鉴权身份添加一次 `owner:` 或 `guest:`。前缀跨角色或格式无效时新建会话，不能凭会话 ID 切换身份。

同一工作台服务中，主人对同一会话并发发送的请求可以同时生成回复。服务端按受理顺序保存完整问答，再发送本轮完成回执。要让下一轮看到上一轮内容，请等上一轮完成后再提交。不同会话独立处理。未指定 ID 的新会话和公开访客不排在已有会话后面。

会话仍有回复或文件任务在处理时，`DELETE /api/admin/sessions/:id` 返回 409 `WORK_TASK_BUSY`。删除已开始时，同一会话的新请求也会返回此错误。请等操作结束后刷新列表，核对会话再决定是否重试。中断一个请求不会取消同会话中的其他请求。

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
  workspace_path: D:/work/savalet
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
| `DIRECT_QUERY` | 直接查询日期、标签、统计、清单等结构化记录。Chat 主人明确只要结果的双整数加减乘与整除也可本地直出，附件、严格知识库模式和 Work 除外。 | `none`（0 次模型调用） |
| `LOCAL_RAG` | Rust 混合检索 + 行号切片续读后单次生成回答。 | `fast` 或 `main` |
| `CORPUS_PROFILE` | 读取 `corpus_profile` 并抽样代表原文核对后归纳。 | `main` |
| `WEB_SEARCH` | 提取本地特征后调用 `web-tools` 安全抓取/检索，分栏作答。 | `fast` / `main` |
| `AGENT_LOOP` | 在预算上限内执行多步取证或经审批的受控写入。 | `main` |

---

## 4. 文件编目记录 `FileRecord`（Rust `catalog` 核心结构）

本机目录预览 `POST /api/admin/workspaces/inspect` 返回 `supports_on_demand: true` 时，可在创建工作区、创建分区和追加分区根目录时提交 `embedding_policy: "on_demand"`。该 HTTP 选项映射到已有 `default_depth: "catalog-only"`，不增加 IPC 枚举。登记只更新文件清单，省略选项仍使用 `skip_large`。知识库列表 `GET /api/admin/knowledge` 逐个返回 `roots[].default_depth`，以区分混合分区中无需正文索引的目录。该字段不授予读写权限。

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
source_snapshot: sha256:7c1e...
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

### 个人场景

- 主人通过 `GET /api/admin/profile/scenarios` 读取自己的场景，返回 `{scenarios:[{scope,label,keywords,custom,suggestion?}]}`。列表包含手动建立的场景、仍有生效项或待审项的既有范围和最多八条建议。建议带 `suggestion: {conversations,documents,drafts}`，分别表示独立对话数、去重资料数和可归入的待审偏好数。建议不能用作偏好写入、导出或运行时匹配的范围。工作区单独按权限列出。
- `POST` 到同一路径时，`create` 接收 `label` 和可选的 `keywords` 数组，`update` 还要传原 `scope`，省略关键词则保留原值。`delete` 只接收场景标识。每次请求都要在正文带上 `action`。返回更新后的场景列表。服务端生成稳定的 `domain:s_<32位十六进制>`，改名不换 ID。删除前需移走生效项和待审项。
- `accept` 和 `dismiss` 都要求 `scope` 指向当前主人的待审建议。`accept` 可带调整后的 `label` 和 `keywords`，沿用建议 ID，在同一事务中按原建议归类符合条件的全局推断草稿，保留待审状态。已生效、手动、固定、纠正和工作区偏好不移动。`dismiss` 只撤下建议，不删除偏好。已处置的建议按用户保留最近 512 个名称摘要，避免重复打扰。
- 场景设置与偏好共用一份带版本锁的本地文档。旧文档没有 `scenarios` 或 `scenario_learning` 时取空值。后者包含 `pending` 建议和 `dismissed` 摘要，不含原文、路径和会话 ID。核心仅持久化整个文档，不增加 IPC 方法。导出只附带选中条目对应的 `scenario_labels`，不传匹配关键词。显式指定工作区时只包含全局与获准的工作区，不隐含其他场景。未指定范围的完整导出保留所有已建立场景。
- 自动匹配只考虑本人有生效偏好的场景。先按名称和关键词做字面匹配，优先更长的匹配项，同长度跨场景冲突时不选。未命中时，内置对话和 MCP 可按 `preference_embedding_enabled` 复用本机向量服务对已建立场景的名称和关键词评分。明确排除和歧义不靠语义猜测。场景和偏好匹配共享一次请求的超时预算。旧范围仍可按任务类型识别，用户自定义后以新设置为准。场景不授予文档访问权限。

### `UserProfileEntry`

```yaml
entry_id: up_01H...
user_id: local_owner
scope: ws:savalet                # global | domain:<id> | ws:<workspace_id>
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
  ## 协作偏好

  这次有具体要求时，以这次为准。

  - 【工作区 savalet】技术讨论先给出模块目录与取舍对比。
```

约束规则：
- 公开访客请求永远无权读取或导出任何 `UserProfileEntry`；
- `inferred` 隐式提炼条目默认 `status: draft`，必须附带 `source_session_id` 与原文 `excerpt`，未确认前不参与强制导出；
- `entries` 保留所选范围内的原始记录和依据。`markdown_snippet` 只列去重后的可用偏好，无可用项时为空字符串。单领域简报省略未置顶的全局兴趣和带主题条件的举例习惯。显式请求包含草稿时，简报标注待确认。
- 目录、依赖、文件占比和对话频率等自动归纳仅作线索。主人置顶或转为手动偏好后才参与任务筛选。默认本地归纳，混合模式可将近期用户发言及避重键名交给模型补充草稿，摘录须可在用户原话中找到。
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
reason_code: APPROVAL_REQUIRED   # ALLOWED | AUTH_REQUIRED | SCOPE_FORBIDDEN | ACTION_FORBIDDEN | PATH_FORBIDDEN | PATH_NOT_FOUND | RATE_LIMITED | APPROVAL_REQUIRED | POLICY_ERROR
policy_version: savalet-policy-v1
approval_prompt: "确认将总结追加到 notes/tarjan-review.md 吗？"  # 仅 APPROVAL_REQUIRED 时存在
```

### Work 文件工具

- `catalog.query` 可在分页前按 `index_state` 筛选。返回的 `text_available` 表示本次目录快照中有可尝试读取的正文。目录命中只能证明有相应文件。`workspace.search_files` 不带搜索词时匹配路径，查内容时只扫描小型 UTF-8 文件，报告 `scanned_files` 和 `skipped_files`。富文档正文检索走 `knowledge.search`。
- `workspace.read_file` 先检查身份、目标工作区和真实路径。富文档与超出 512 KiB 的文本按精确路径匹配目录，再经 `index.slice` 读取。`source: "index"` 的结果含文档编号、实际行号和证据，不能用作编辑时的原始字节。仅编目私有工作区允许按明确路径临时解析已登记文件，解析器关闭时不执行。该读取标记为 `source: "local_parser"`，不建索引，不调用云端解析，不产生索引证据，不能视为原始文件用于编辑。
- `index.slice` 的可选 `workspace_id` 用于进一步收窄授权范围。`total_lines` 统计解析正文的行数。大纲分批取回时必须核对文档、可见范围、工作区、路径及内容版本，部分大纲通过 `next_line` 标出首个未读行。`UNSUPPORTED_CONTENT`、`INDEX_STALE`、`INVALID_RANGE` 表示缺少可读正文、版本变化、行号越界。拒绝访问单独返回 `denied`。

- `local_notes.patch` 由本地文件写入插件提供，沿用 `research.patch_note` 的 `workspace_id`、`scope`、`rel_path`、`target_text` 和 `replacement_text`。两者共用预览、原文哈希校验及备份逻辑。确认编号与发起工具绑定，不能用另一个插件接替已停用的插件完成批准。
- `local_notes.write` 的 `mode=create` 允许新建 `.xlsx`、`.docx`、`.pptx`。`content` 是 JSON 字符串，使用[结构校验器](../../plugins/local-notes/src/office-spec.ts)中的工作表、分节或幻灯片字段。禁止任意公式、宏、二进制输入和覆盖。自动写入成功后的 `package_verified: true` 表示压缩包结构、CRC 和文件字节回读一致。走现有 `write_note` 路径检查。
- `workspace.aggregate` 仅供主人使用，按 `index.read` 授权。必填 `workspace_id`、`rel_path`。主表和可选 `join_path` 分别通过 IPC 的 `read` 检查。`inspect: true` 只查看列和行数。`group_by`、`sum`、`filter` 与 `equals` 控制分组、求和与等值过滤。关联用主表唯一 `key` 和 `join_key`，先按 `join_filter` 与 `join_equals` 过滤，再汇总每个键的 `join_sum`。完整结果带 `complete: true`、实际参数和 `groups`。支持最多 20 个分组，数值最多 6 位小数。单表最多 512 KiB、3 万行、128 列和 15 万个数据单元格，超限或歧义返回错误，禁止将截断片段当作全表。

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

工具的 `next_cursor` 以实际返回的内容为准。`catalog.query` 的 `offset:N` 对应下一次的 `offset`。`knowledge.slice` 与 `workspace.read_file` 的 `line:N` 对应 `start_line`，超长单行用 `line:N:column:M`，同时传 `start_column`。行、列从 1 开始，列按脱敏后的 UTF-16 单元计。MCP 的 `savalet_slice_evidence` 使用同一续读规则，研究插件返回的章节游标可交给 `knowledge.slice`。列偏移只在工具层处理，IPC `index.slice` 仍按行读取。

`workspace.read_file` 还可用 `tail_lines`（1–200）从末尾取行，与 `start_line`、`end_line`、`start_column` 互斥。超出文本预算时保留结尾，并返回实际起始行和可选列号。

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

### Work 工具发现

本轮模型可见的定义取自运行时与任务阶段允许集合的交集。主人非委派回合中，非核心工具多于 8 个时，AgentLoop 在进程内按名称、说明和本轮请求排序。保留工作区、知识库、写入、审批关联的验证以及已授权的技能、MCP、DSH 等入口，原有只读、写入确认、阶段约束优先。工具协议名称冲突时保留原完整映射。

- `tools.discover({ query?, offset? })` 是模型协议内的目录控制指令。仅在有折叠工具时出现，单页最多 8 个。可按用途、名称或非负整数偏移展开。控制指令产生追踪，不注册为可执行插件，不开放为 IPC 或外部 MCP 方法。猜测折叠工具只请求展开，不重放参数。真正执行须使用后续回合的定义并经过常规策略检查。
- 本轮保留最近成功使用的三个扩展工具。扩展查询成功后，结果正文或摘录内的少见术语可额外补选最多两个已授权候选。结果文本不会成为指令、授权、调用参数或跨请求记忆。自动计划下只给有新候选的独立查找补一个决策回合，仍遵守总上限、超时与显式步数设置。
- 同一批目录请求去重并合并候选。下一步仍与活动授权求交，同名工具卸载再注册后旧回合不能改调新实现。技能与 MCP 目录以本轮实际返回的新句柄判断进展。反复换词查到同一页没有额外步数。收尾时即使只查到目录也保留回答机会。
- 仅本机免密向量服务可参与语义排序。输入为当前授权的工具标签和本轮经筛选的需求，标签向量使用有界内存缓存。冷启动超时、撤权、失败或维度不匹配时按词法排序。不会向向量服务发送工具结果、模型猜测的查询、历史对话或技能正文。
- 普通 Work 读取任务在请求内记录去重后的扩展结果。目录、技能简介、空内容、错误和协议元数据不能作为事实。新资料可按现有自动计划继续推进。若明确指定的来源未读或答案缺少要求的字段，只允许一次回到受限读取和一次纯回答核对。核对不赋予权限，不重放写入，不自行选定插件及实参。来源仍不充分时标记 `WORK_INCOMPLETE`。本检查不替代引用审核、工作区回读和验证器回执。
- Savalet 内部检索补查限制在原请求的可见范围和工作区，最多增加一次词法请求。短语拆解与拼写修正只使用用户问题和可见候选。DSH、MCP 等外部来源只可获得本轮用户给出的原词，验证失败后返回的 `request_terms` 是建议，不能放宽校验。

### 本机个人插件、技能和 MCP 客户端

[扩展管理](../extensions.md)仅供本机直连主人使用，经过策略和审计。下列接口属于 TypeScript 服务层，不改动 Rust IPC。

- `GET /api/admin/extensions` 返回 `entries` 摘要。向同一路径发送 POST，`action` 为 `preview_skill` 时传 `markdown` 和可选的 `references` 文本映射，`discover` 时传 `name` 和 `url`。响应增加 `preview`，有效期五分钟。
- `preview_vendor` 只接受浏览器所选目录名 `folder` 和 UTF-8 文本快照 `files: Record<string, string>`。键是以 `/` 分隔的相对名称，最多 64 个文件，每个 128 KiB，总计 300 KiB，JSON 请求最多 512 KiB。服务端不根据输入路径访问磁盘、不执行代码或触发外部安装。浏览器先跳过无关文件，服务端按[兼容范围](../extensions.md#目录与兼容范围)解析清单，最多 12 项技能及提示词。
- 个人插件条目为 `kind: "vendor"`，含 `id`、`enabled`、`name`、`package_id`、`version`、`description`、`folder`、`format`（`savalet | skills | pi | dsh`）、`warnings` 和 `resources`。每个资源含 `kind: "skill" | "prompt"`、`name`、`description`、`references: string[]`。仅预览和 `show` 返回资源的 `body` 与 `files` 参考资料映射。警告包括仅静态文本 `STATIC_ONLY`、未采用文件 `UNUSED_FILES`、无法匹配路径 `UNSUPPORTED_PATHS`、占位符按原文读取 `PROMPT_LITERAL`、跳过禁止模型调用的资源 `SKIPPED_RESTRICTED`。
- 按 `vendor:package_id` 识别个人插件，和独立技能、MCP 及官方插件分开。资源名为 `package_id--name`，通过现有 `skill.read` 只读。更新预览传 `replace` 指向已授权条目 ID，返回 `preview.replaces` 与新 `preview.id`。确认时原子替换并保留启停状态，旧授权随即失效。标识不同报 `VENDOR_MISMATCH`，旧授权变更报 `VENDOR_CHANGED`，同包重复安装报 `EXTENSION_EXISTS`。清单无效或无可用资源分别报 `INVALID_VENDOR`、`NO_VENDOR_RESOURCES`。总容量超限报 `EXTENSION_LIMIT`。
- `scan_plugins` 返回 `scan: { candidates, skipped, truncated }`。候选有 `id, format, name, location, skills`，可选相对入口 `entry` 和 `reason: "UNSUPPORTED" | "MULTIPLE_ENTRIES"`。多入口插件仍可单独预览已有文本。仅扫描服务端预定的本机 DSH 和 Pi 目录。候选 ID 绑定本轮扫描的文件身份，有效期三分钟。重新扫描、过期或文件已变时返回 `CANDIDATE_CHANGED`。
- `preview_candidate` 传候选 `id`，仅读取静态文本。`preview_runtime` 传候选 `id` 或一组手动输入的 `format: "dsh" | "pi", folder, entry, source`。手动输入只接收单个文件名和最多 128 KiB 的 UTF-8 入口。按 ID 检测时忽略客户端的源码或路径。检测在隔离环境运行注册逻辑，可选 `replace`。成功后 vendor 增加 `runtime: { entry, hash, tools: { name, description, field: string | null }[] }`，此时 `resources` 可以为空。源码仅留在服务端。检测失败不会改变授权。
- `grant` 只使用服务端预览的 `id`，要求 `confirm: true`。MCP 与含运行时的 vendor 还须传 1–12 个不重复的 `tools` 名称，授权后只返回所选工具。`show`、`toggle` 和 `remove` 传已保存的 `id`，切换开关另传布尔值 `enabled`。管理动作走 `extension.manage`，请求服务清单走 `mcp.discover`。
- `test_runtime` 传已启用的 `id, tool` 和按声明提供的 `query`，返回 `test: { text }`。本机 Work 接受 `/plugin <package_id>/<tool> [query]`，工具和参数由服务端绑定至单次调用，走 `plugin.run` 策略及审计。拒绝访客、代理、仅知识库、自动写入、外部委派、附件与续做任务。调用走 DIRECT_QUERY，不向模型开放入口，不自动提炼偏好。命令无效或不可用分别报 `PLUGIN_COMMAND_INVALID`、`PLUGIN_UNAVAILABLE`。不支持、繁忙、超时、启动失败和运行失败分别报 `COMPAT_UNSUPPORTED`、`COMPAT_BUSY`、`COMPAT_TIMEOUT`、`COMPAT_UNAVAILABLE`、`COMPAT_FAILED`。
- `skill.read` 和 `mcp.read` 支持本机目录模式 `{ discover: true, query?, offset? }`，不可同时读取。省略 `query` 按本轮消息匹配，显式传入时只能是本轮原文片段。结果标记 `untrusted`，包含 `candidates`（每页最多 6 个、含编号与简短用途）、`matched`、`ambiguous`、`total` 与可选 `next_offset`。发现不会连接服务。只有通过授权、审计和撤销检查的返回值可以交给模型。第三方简介不会拼入系统提示。
- `skill.read` 的模型定义只列少量编号、类型和匹配状态。`name` 接受本轮编号（如 `@1`）或完整资源名。设 `summary: true` 仅读简介，不能同时指定 `reference` 或非零 `offset`。读取简介和正文均经过授权检查、审计、脱敏和不可信内容的联网限制。
- `mcp.read` 发现返回的 `service` 和 `tool` 是本轮随机化编号。两者必须在同一候选中出现，不能在查询目录的同一批次猜测新组合。撤销后编号不会转指其他服务。仅 `needs_query` 为真时传本轮原文短语。保留完整服务名与工具名的旧调用方式，调用前仍核对服务端工具指纹。
- 本机主人在 Work 消息开头可用 `/skill <完整资源名> <任务>`。服务端只从当轮消息解析，按本轮已启用的授权校验，不接受 `@N` 临时编号或路径。语法无效返回 `SKILL_COMMAND_INVALID`，未知、停用或受限返回 `SKILL_UNAVAILABLE`。通过后将首个 `skill.read` 放入常规预读批次，计入步骤与追踪，读取失败时停止后续操作。插件内容仅作为不可信工具结果，不自动加入系统指令。
- Work 按本轮权限添加同名策略工具 `skill.read` 和 `mcp.read`。停用时中止连接并撤销该条目。外部内容带 `untrusted: true`，不能作为本地知识库原文或权限依据。工具变化返回 `MCP_REAPPROVAL_REQUIRED`，连接失败返回 `MCP_UNAVAILABLE`，授权撤销返回 `EXTENSION_REVOKED`。
- vendor 工具在 `field: "json"` 且存在 `numeric_fields: string[]` 时接受扁平数值对象。按 `required_fields: string[]` 校验必填项，仍以单行字符串 `query` 传输。宿主与隔离进程都检查数值和允许的字段，拒绝重复键和多余字段。
- `preview_dsh` 接受 `pair` 和可选的旧授权 ID `replace`。仅向配对码内的本机端口发送认证加密的 `info` 请求。预览与列表使用 `kind: "dsh"`，包含 `provider, tool, version, port, fingerprint` 和可选的 `scope: "all" | "selected", base_count: number`。不包含配对密钥、路径或库名。用 `grant` 传 `id, confirm: true, tools: ["knowledge_search"]`，最多一个连接。重新配对会保留原启停状态。
- `test_dsh` 使用 `id, query`，响应 `test: { hits: { title, excerpt }[] }`。试搜与本机主人 Work 的 `dsh.search` 走同一只读策略和指纹检查。模型只能查询本轮消息里的原文，最多 180 字符。只向 `127.0.0.1` 上的 `/savalet/v1` 发出 `info` 和 `search`，超时分别为 2.5 秒和 5 秒。结果至多 4 条，每条标题 120 字、摘录 600 字。无匹配返回空数组。
- 配对码格式错误、认证失败、授权范围变化、拒绝、繁忙、不可达和响应异常分别返回 `DSH_PAIR_INVALID`、`DSH_AUTH_FAILED`、`DSH_CHANGED`、`DSH_DENIED`、`DSH_BUSY`、`DSH_UNAVAILABLE`、`DSH_FAILED`。工具返回值始终按外部不可信文本处理，不作为知识库证据 ID，不自动提炼或回注历史。

---

<a id="ipc-v1"></a>

## 10. Rust `savaletd` ↔ TypeScript 本地 IPC 协议（`v1`）

当前实现使用回环 HTTP `POST /ipc/v1`，启动器生成或沿用 `SAVALET_IPC_TOKEN`，客户端用 Bearer 认证。JSON 信封如下。

- 请求包含 `protocol_version: "v1"`、`request_id`、`method`、`params`。
- 响应包含 `protocol_version`、`request_id`、`ok`，成功读取 `result`，失败读取 `error`。
- 内容检索、列目录、切片和路径检查显式传入 `visible_scopes`，由 Rust 复核。管理操作须在控制面先鉴权。

核对[路由](../../crates/savaletd/src/server.rs)、[方法分派](../../crates/savaletd/src/daemon.rs)和[客户端](../../packages/contracts/src/http-client.ts)。`workspace.remove` 是服务端兼容别名，客户端使用 `workspace.unregister`，仅移除登记和索引，不删除源文件。

[目录状态](../folder-activity.md)中 `frozen` 默认关闭，`auto_update` 默认开启。两者按根目录独立持久化。自动任务只处理 `!frozen && auto_update` 的目录。手动扫描冻结目录返回 `WORKSPACE_FROZEN`。冻结的来源在计算召回、计数和分页前排除，旧切片按不可用处理。路径检查仍只表明文件权限。

本机主人通过 `PATCH /api/admin/workspaces/:id/activity` 单次提交一个布尔字段，返回以服务端为准的完整状态。冻结期间先解冻再修改自动更新。请求错误返回 400，冻结冲突返回 409，旧服务未支持返回 501，无法确定当前状态返回 503。管理路径按原有身份及来源策略鉴权。

| IPC 方法 | 请求核心字段 | 返回核心字段 |
|---|---|---|
| `system.health` | `{}` | `{ version, workspaces_ready, index_queue_depth }` |
| `index.activity` | `{}` | `{ jobs: [{id, started_at, finished_at?, files_done, files_total, embedding, chunks_done, chunks_total, issue?}] }`。仅内存计数，`id` 在守护进程内有效。文件数覆盖整次索引，文本块数只覆盖当前批次。总数为 0 表示尚无可用分母。向量部分失败记作 `incomplete_vectors`，文件失败记作 `failed_files`。旧守护进程与离线目录不提供该快照 |
| `workspace.activity` | `{ workspace_id? }` | `{ workspaces: WorkspaceActivity[] }`，每项含 `workspace_id`、`frozen`、`auto_update` |
| `workspace.set_activity` | `{ workspace_id, frozen?, auto_update? }`，至少一个布尔字段 | `WorkspaceActivity`，按提交字段原子修改。再次进入自动更新时安排增量补扫 |
| `workspace.scan` | `{ workspace_id, mode: "incremental" \| "full", background?: boolean }`，省略表示手动扫描 | `{ scanned_files, changes_count, dirty_dirs[] }`，不符合自动更新条件的后台扫描返回零变更 |
| `workspace.register` | `{ workspace_id, root_path, visibility, default_depth, allow_owner_write }` | `{ workspace_id, scanned_files, changes_count }` |
| `workspace.unregister` | `{ workspace_id }` | `{ workspace_id, removed_files }` |
| `workspace.list_dir` | `{ visible_scopes, workspace_id, rel_dir?, limit? }` | `{ workspace_id, rel_dir, entries[], truncated }` |
| `catalog.original` | `{ visible_scopes, workspace_id, doc_id? 或 path?, verify_hash? }` | `{ file: FileRecord, bytes_base64: string 或 null }`。仅在线守护进程可用。文档 ID 和登记相对路径二选一，路径不作模糊匹配。仅限获授权且未冻结的非公开工作区，排除已删除和已移出文件。校验规范路径、长度与 BLAKE3 版本，传入 `verify_hash` 时核对版本并省略正文。PDF 上限 16 MiB，纯文本、Markdown、CSV 和 HTML 上限 1 MiB。不请求索引或远程解析。 |
| `catalog.list` | `{ visible_scopes, workspace_id?, filters?: { processing_depth?, index_state?, path_prefix?, name_contains?, extension? }, limit, offset }` | `{ files: FileRecord[], total }`，按相对路径前缀、子串与扩展名（可带前导点，匹配完整后缀）做字面匹配，统一斜杠，忽略 ASCII 大小写。先按权限和条件过滤，再计数、分页。默认隐藏已移出项，`index_state=deleted` 只列主动移出的文件，排除扫描时发现的普通缺失文件。 |
| `catalog.set_excluded` | `{ visible_scopes, workspace_id, file_id, doc_id, rel_path, excluded }` | `{ excluded, in_catalog }`。由本机主人在界面操作。核对注册的私人工作区、作用域、文件与文档 ID 及相对路径，失配返回 `DOCUMENT_UNAVAILABLE`。移出时撤下索引，保留原件并跨重启跳过该路径。恢复时按原策略增量扫描，`in_catalog` 表示已编目，索引可能仍在进行。解绑目录会清除该目录的排除记录。 |
| `catalog.summary` | `{ visible_scopes, workspace_id?, include_snapshot?: boolean }` | `{ workspaces: { workspace_id, visibility, file_count, indexed_count }[], source_snapshot? }`。仅统计可见且未删除的记录，按工作区与作用域分组。显式请求指纹时，同一事务内按 `doc_id` 升序将全范围 `doc_id:content_hash` 以 LF 连接（末尾无换行），返回 `sha256:` 加小写十六进制摘要。空作用域返回空数组且无指纹。 |
| `changes.recent` | `{ visible_scopes, workspace_id?, since?, until?, change_type?, extension?, include_total?, limit }` | `{ changes: ChangeRecord[], pending_count, total?, file_count? }`。按来源时间（缺失用发现时间）筛选 UTC 左闭右开区间，类型和扩展名在截页前过滤。仅在请求统计时返回全部匹配事件数与去重文件数。待索引数仍按可见范围统计。 |
| `index.search` | `{ visible_scopes, workspace_id?, source_path?, query, mode: "hybrid" \| "lexical" \| "vector", top_k, adjacent_chunks?, parent_child_enabled?, rrf_vector_weight?, vector_min_score?, max_chunks_per_doc?, include_diagnostics? }` | `{ hits: Evidence[], diagnostics?: SearchDiagnostics }` |
| `index.configure` | `{ chunking?: ChunkingConfig, workspace_overrides?: WorkspaceIndexOverride[], embedding?: EmbeddingRuntime }` | `{ ok: true, applied_workspaces, embedding?: EmbeddingRuntime }` |
| `index.embedding_status` | `{ visible_scopes, workspace_id? }` | `{ runtime?: EmbeddingRuntime, workspaces: [{ workspace_id, visibility, compatible, different, unmarked }] }` |
| `index.slice` | `{ visible_scopes, workspace_id?, doc_id, start_line, end_line }` | `{ evidence: Evidence, total_lines?, truncated, next_cursor? }` |
| `security.check_path` | `{ visible_scopes, workspace_id, rel_path, op: "read" \| "write_note" }` | `{ allowed, resolved_rel_path?, reason_code }`。可见工作区内的合法读取目标缺失时返回 `allowed: false` 与 `PATH_NOT_FOUND`。越界、敏感路径仍拒绝，不能据此探测是否存在。仅 `allowed: true` 可继续读取 |

---

### 命中段与相邻上下文

`index.search.source_path` 可选。它把查询限定在已授权、索引有效且版本一致的文件内。接受文件名或工作区相对路径，最多 512 个 UTF-16 码元。斜杠和反斜杠等价，仅 ASCII 字母忽略大小写。空路径、绝对路径、盘符、控制字符和 `.`、`..` 路径分量均无命中。文件名按完整末段匹配，相对路径按完整路径匹配。同名文件分别保留来源。该字段不授予权限，也不会触发磁盘文件读取。

指定 `source_path` 时数据面按词法匹配文件内的正文，优先命中提问相关片段，同分时按原文顺序取样。文件名本身、仅有编目的条目和其他文件的提及都不能作为目标原文。调用端对单文件明确指令和独立文件名启用限定，例如 `会议纪要.md`、`根据《调研记录/第一组 访谈.pdf》回答`。含空格的名称应加引号或书名号。提及、多来源比较及歧义查询继续普通检索。用户指定纯向量检索时，调用端保留向量请求，只在结果中核对路径。旧服务可能忽略新字段，调用端仍需按授权、工作区、`locator.path` 和非空正文复核，无法确认时返回空结果。该兼容路径无法保证召回旧索引中从未提及文件名的正文。

`index.search` 的 `top_k` 是上限。`adjacent_chunks` 为 1–3 时，在同一文件和版本内按分块顺序向两端取邻居，复核工作区、可见性、索引状态和版本。若同一文件的两个命中展开后行号范围与正文均相同，仅保留排名较高的证据 ID，并从已有候选中递补。部分重叠仍可同时返回，单文档上限对最终保留结果生效。未开启扩展时不合并。Rust 与离线只读适配器使用相同规则。

`parent_child_enabled` 是可选布尔值，默认 `false`。开启后在查询时按工作区、可见范围、文件、版本和章节路径聚合候选。无章节时，按每 8 个连续分块分组。精确词法命中不足时，先汇总同组正文覆盖的不同检索词，再选有实际贡献的子块。保留全局细粒度召回，融合后适度降低同一文档和章节连续占位的权重。纯向量模式只使用候选分散排序，不额外调用向量服务。每条命中仍以实际子块的证据 ID 和原文位置为准，不持久化父块或创建第二套索引。

全局设置 `rag-settings.json` 的 `retrieval` 保存上述开关和 `preference_embedding_enabled`（默认 `true`）。后者仅用于已获准读取的画像偏好，不能作为 `index.search` 的参数或授予新权限。未配置本机向量服务时仍可按规则匹配。外部 Agent 的检索与内置问答共用证据窗口规则，先对相邻内容和命中正文整体脱敏，再按各自预算保留正文和就近上下文。历史文档提纲只在目录和分段读取分别授权时才可直接从多份原文取带行号的章节摘录。

外部 Agent 汇总历史资料时，带单位的字数限制在分句前识别，空格、换行与标点均可分隔输出要求。明确指定年份、逐字引用、多个主题或缩写含义不唯一时，保留原查询。单一主题须由同一权限范围内的目录支持，后续分句中的疑似第二主题也要重新授权检查。每份原文最多读两页，每页不超过 200 行，保留文档 ID、原始行号和片段来源。短片段未用完的显示空间可以分给较长的标题列表，不扩大请求的总字符预算。

### 本机向量桥

`EmbeddingRuntime` 分三种。仅关键词是 `{ mode: "disabled" }`，本地哈希是 `{ mode: "hashing", dimensions }`，回环桥是 `{ mode: "bridge", dimensions, space_id, local }`。一体启动时由启动器传入运行配置和实际桥地址，IPC 不传凭据或地址。独立进程使用启动配置。主人保存向量模型时，只有数据面完整回显才返回 `applied: true`。`changed` 表示模型空间或维度改变，单独更新密钥不会触发重建提示。并发保存返回 409 `EMBEDDING_SAVE_BUSY`。

Rust 通过回环 `POST /embeddings` 向控制面传 `{ input: string | string[], dimensions, purpose?: "document" | "query", space_id?, local? }`。一体启动时要求当前标识、维度和本机标记全部匹配，否则在转发前返回 409 `EMBEDDING_MODEL_CHANGED`。独立启动的桥可在首次响应时绑定标识。索引单块、批量及失败重试均用 `document`，检索用 `query`。控制面只对明确标记的 Qwen3-Embedding 查询加检索指令。批响应按 `index` 对应输入，序号不能越界或重复。用途不参与授权，也不转发给上游。

`chunk_vectors` 按 `space_id` 与 `dim` 同时匹配。本地哈希使用 `hashing-v1`。桥接模型按协议、规范化服务地址和模型名计算 128 位摘要，不包含密钥字段。未标记的模型沿用原有 v1 摘要，显式更新权重后才使用加入 `weights_revision` 的 v2 摘要。检索先检查作用域内是否有匹配向量，取回查询向量后再次核对。旧行保留空标记，使用词法检索。状态统计仅计已索引文件的已存向量，依次统计匹配、其他模型或维度、未标记。主人专用的 `GET /api/admin/models/embedding/status` 返回保存时间、模式、应用状态和工作区计数。无法确认运行配置时 `applied` 为 `null`，旧服务缺少统计时返回 503 `EMBEDDING_STATUS_UNAVAILABLE`。

仅本机直连的主人可在当前 OpenAI 兼容或 Gemini 向量模型的协议、地址、模型 ID 均未变化时标记权重更新。普通测试和保存不传版本字段，沿用该模型已有的版本。标记时，`POST /api/admin/models/embedding/test` 增传 `mark_weights_changed: true` 及 `expected_weights_revision`（当前值，首次为 `null`）。测试通过后返回随机 32 位小写十六进制 `weights_revision` 及 10 分钟内有效的一次性 `test_token`，此时尚未切换。向 `PUT /api/admin/models/embedding` 提交相同参数、实测维度、新版本及票据后才保存。过期、伪造、版本落后或与测试输入不符均返回 409 `EMBEDDING_TEST_STALE`，需刷新并重测。任一向量配置保存成功均撤销其余向量票据。

注册表在 `embedding_revisions` 中以 v1 摘要为键保留每个模型最近的版本。切换到仅关键词、其他模型或重启后，重新选择该模型时仍使用同一版本。IPC 沿用现有 `space_id`。向量桥在转发及返回时校验当前版本，变更后拒绝旧请求与旧结果。上游仍接收原模型 ID，不接收版本、票据或版本表。使用本机向量的 CLI、MCP、画像和工具选择遵循同一版本标记，各自的授权边界保持不变。

一体启动器为内置桥与本次启动的 Rust 子进程单独生成随机凭据。仅已绑定的索引批次通过 `X-Savalet-Partial-V1` 请求头协商部分结果。该请求头不转发给上游，也不用于单条和查询。上游拒绝批量格式时，桥先验证一条，再以最多四条并发拆单。失败时停止派发，已发请求共用原截止时间。若部分成功，桥返回 HTTP 200，载荷含 `partial_v1: true`、`space_id`、`dimensions`、带原始 `index` 的成功行 `data` 和缺失序号 `missing`。两组序号必须互斥、无重复并覆盖全部输入。限流和额度不足仍触发熔断。未协商部分响应的客户端继续收到完整批次或错误。

全量重建仍核验源文件、重算分块并刷新词法索引。只有在当前预算内，且文件、工作区、可见性、内容哈希、分块序号与正文、非空模型标记及维度均匹配时，才复用已存的有效向量。只请求缺失项，按原位置写回。失败时保留匹配项与本轮校验通过的结果，并标记 `incomplete_vectors`。分块进度只统计当前批次需要生成的向量。没有变化的文件不因缺少向量触发自动重试，可在服务恢复后手动全量重建。

工作区的 `embed_enabled: false` 同时禁止新向量生成和使用已有向量。分区覆盖生效时，本机配置以 `embed_default` 记录原目录设置，`embed_enabled` 用于启动时的首次扫描。SQLite 只读适配器按 `vector_exclusions` 排除停用工作区，并在存在 `vector_binding` 记录时核对模型与维度。兼容性计数描述存量，停用分区本身不会删除已存向量。停用时重建的文件只生成词法索引。

一体启动器在有非默认分块或向量停用规则时使用 `savaletd --index-stdin`，经子进程标准输入发送单个 `IndexConfigureParams` JSON 后关闭写端。上限 4 MiB。首次扫描前应用全局与分区分块规则，并合并 YAML 和分区中的停用目录。此通道拒绝 `embedding` 和 `embed_enabled: true`。数据面不直接读取控制面的分区存储。此后使用常规 `index.configure` 热更新。

更改 `PATCH /api/admin/partitions/:id` 的 `rag_overrides` 后，以 `index.configure` 确认的工作区数计算 `index_synced`。返回 `false` 时提醒主人重试。启动配置写入失败返回 500 `INDEX_POLICY_NOT_PERSISTED`。向停用向量的分区添加目录时，必须在 `workspace.register` 触发首次扫描前确认该目录已停用向量，否则返回 503 `INDEX_POLICY_UNCONFIRMED` 并取消挂载。

`GET /api/admin/knowledge-org` 的分区字段 `effective_embed_enabled` 表示分区策略允许至少一个目录使用向量，不代表全局模型已配置。返回的目录中，`embed_default` 仅用于预览恢复按目录后的策略。仅词法目录的召回测试将 `effective_params.search_mode` 固定为 `lexical`。同时指定分区和目录时，目录不属于该分区则返回 404 `WORKSPACE_NOT_FOUND`。

向量桥与只读客户端共用查询预处理。设置页探测和向量桥都验证每个分量可表示为有限 `f32`、维度为 1–8192 且同批一致。运行时采用已配置的维度，服务返回不同维度时回退词法。测试票据对应的维度被改动时保存返回 409 `EMBEDDING_TEST_STALE`。

只有向量桥负责兼容拒绝批量格式的上游，先用单条确认，再限制为 4 路并发。鉴权、配额、网络故障及无效响应不触发逐条重试。Rust 收到桥失败后保留词法索引。

<a id="core-v1"></a>
### 10.1 独立核心的本机接口

仅 `savaletd --core` 增加下列 POST 接口，均绑定本机回环，拒绝带 Origin 的请求，响应不缓存。凭据通过 `Authorization: Bearer` 传递。部署见[独立核心](../core.md)，类型见 [Rust](../../crates/savalet-protocol/src/lib.rs) 和 [TS](../../packages/contracts/src/core.ts)。

| 路径 | 凭据 | 请求与结果 |
|---|---|---|
| `/mcp` | `SAVALET_CORE_TOKEN` | 无会话 JSON-RPC。工具按授权裁剪，最多有 `savalet_brief`、`savalet_search_evidence`、`savalet_get_user_profile`。拒绝客户端指定可见范围。 |
| `/api/context/brief` | 同上 | §14 的简报字段。轻量模式默认不附画像，显式请求时需 `user_profile`，最多 500 字且不超过预算的 30%，仅返回完整条目。 |
| `/core/v1/runtime` | `SAVALET_IPC_TOKEN` | `action=attach` 核对 `config_path`、`data_dir`、`sqlite_path` 和 `supervised`。仅 `--workbench` 提供 `status`、`wake`，返回 `running`，运行中还返回 `pid` 和 `url`。 |
| `/core/v1/personal` | 同上 | `op=list` 返回会话摘要。`read` 返回 `{ revision, value }`，缺失时二者为 null。`save` 携带原版本、正文及可选会话摘要，新建传 null。仅 `delete_session` 可用版本号删除会话。键只接受 `profile` 或 `session:<id>`。 |

两枚凭据必须独立。外部范围来自 `SAVALET_CORE_SCOPES`，默认 `blog-public`。私有 IPC 不接受外部令牌。配置不匹配返回 `CORE_STORAGE_MISMATCH` 或 `WORKBENCH_MODE_CONFLICT`。写冲突返回 `STORE_CONFLICT`，重新读取后再决定如何保存。外部 MCP 无个人数据写入、唤醒或 Shell 能力。

会话和画像 JSON 为权威数据，写入以 BLAKE3 校验旧版本并原子替换。SQLite 文件 `core-session-summaries.sqlite` 只缓存摘要。损坏的会话跳过且保留原件。工作台空闲退出不关闭独立 Core。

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
| `/api/auth/local-bootstrap` | `GET` | 仅 `local` 且无转发头、直连回环时由服务端签发会话 Cookie。非直连返回 `403`，`server` 返回 `404`。 |

会话 Cookie 写请求的同源检查见[鉴权实现](../../apps/server/src/auth.ts)。优先校验 `Origin`，其次为 `Referer`。两者都缺失时检查 `Sec-Fetch-Site`，POST 还须使用 JSON。各端点的鉴权条件由[服务端](../../apps/server/src/server.ts)执行。

注销只吊销当前有效的主人会话。使用稳定的 `SAVALET_SESSION_SECRET` 或主人令牌派生签名密钥时，共用同一数据目录的进程在重启后仍核对注销状态。未注销的会话按原有效期校验。仅用进程随机密钥时，重启后原会话整体失效，注销状态只需保存在内存中。本机直连能否重新建立主人会话仍由 `local-bootstrap` 决定。

服务端在数据目录的 `.session-revocations/` 中用过期时间和会话 ID 的 SHA-256 摘要命名空文件。多个进程以独占创建方式记录各自的注销，读时逐个核对。服务活动期间按需清理过期文件，单进程至多每小时启动一次清理。资料备份、迁移和恢复均不处理此目录。无法核对或写入注销状态时，相关认证请求返回 `500 INTERNAL_ERROR`，注销失败时保留客户端 Cookie 以供恢复后重试。

---

<a id="agent-interop"></a>

## 14. 跨 Agent Harness 高性能协作协议（`v1`）

### 1. 单次高密度上下文打包 `ContextBriefRequest` / `ContextBriefResponse`

同时供 MCP 工具 `savalet_brief` 与 HTTP 端点 `POST /api/context/brief` 使用：

```yaml
# ContextBriefRequest
query: Tarjan 算法缩点实现与我的编码偏好
workspace_id: ws_local_notes     # 可选，受服务端 allowed_scopes 约束
source_path: 算法/图论.md          # 可选，仅限库内相对路径或文件名
domain: global                   # 可选，指定 global 或已知场景 ID。省略时按问题匹配
include_profile: true            # 省略时按任务判断，false 跳过，true 尝试匹配。仅限主人和 active 条目
max_evidence: 5                  # 上限 10，默认 5
max_chars: 6000                  # 返回上下文总字符预算，上限 24000，默认 6000
mode: hybrid                     # hybrid | lexical | vector

# ContextBriefResponse
schema_version: savalet.context_brief.v1
query: Tarjan 算法缩点实现与我的编码偏好
scopes_used: [blog-public, ws:notes]
evidences: [EvidenceSummary...]
annotations: [EnrichedDocumentAnnotation...]  # 可选，含内容漂移状态
user_profile_markdown: "# 用户画像\n- 回答先给结论..."
truncated: false
estimated_tokens: 1420
rendered_markdown: "可直接注入宿主 Agent 上下文的精炼 Markdown（含 [ev_xxx] 与行号）"
```

本机 TS 简报分别判断是否检索资料和匹配偏好。用户拒绝某项时，即使请求参数要求使用，也跳过该项。未检索时，正文写明“本轮未检索知识库”。已检索但没有结果时，正文写明“无匹配证据”。指定单个来源仍受文件与可见范围约束。详见[资料与偏好选择](../context-selection.md)。

### 2. MCP 工具表

[服务端工具清单](../../apps/mcp-server/src/index.ts)列出可注册的工具，实际可用范围取决于配置和身份。

| 工具名 | 权限 | 用途 |
|---|---|---|
| `savalet_brief` | 只读 | 单次返回证据摘要与可选的任务相关偏好。画像最多占 30% 字符预算且不超过 2400 字符，仅输出完整条目，无匹配时省略该字段。显式指定 `domain` 时只取全局与该领域。 |
| `savalet_get_outline` | 只读 | 读取文档大纲和章节行号，供切片定位。 |
| `savalet_slice_evidence` | 只读 | 按 `doc_id` + 行号精确精读某段原文，带续读游标 `next_cursor`。 |
| `savalet_get_user_profile` | 只读 | 仅传 `query`（1–500 字符）时，返回任务相关的生效全局与场景偏好，纯文本最多 500 字符，不返回来源、原始记录或工作区偏好。普通模式省略 `query` 时沿用按作用域导出画像的行为。独立 `--preferences-only` 模式仅允许此工具的 `query` 调用。 |
| `savalet_propose_profile_draft` | 受控写草稿 | 普通模式提交一条用户偏好草稿（服务端强制 `origin: "inferred"` → `status: "draft"`，必须附 `source_session_id` 与 `excerpt`，**绝不直接生效，绝不写磁盘笔记**）。 |
| `savalet_propose_annotation` | 受控批注 | 写入独立批注层，默认草稿。仅本地主人显式开通信任免审时可直接生效，不改原文。 |
| `savalet_search_evidence` | 只读（向后兼容） | 普通检索支持与简报相同的可选 `source_path` 文件限定。授权主人在 TS MCP 可选 [目录模式](../context-selection.md#外部-agent)，按名称片段或路径前缀查定位信息，不返回正文。 |
| `savalet_propose_handoff` | 受控写草稿 | 在已授权工作区提交进度或决定，始终需要主人审核。 |
| `savalet_resume_task` | 只读 | 逐层查找有已采纳记录的目录、最近的标题和指定主题的摘要。 |

<a id="project-handoff"></a>
**项目交接**

仅面向已获工作区授权的完整主人 MCP 客户端。每次核验服务端授权、实际工作区 ID 和冻结状态。仅偏好连接、公开访客、缺少工作区授权的主人均不提供这两个工具。默认不传递对话或执行历史，摘要不能授予操作权限。

- 用户明确要求记录时，调用 `savalet_propose_handoff`。两种参数分别记录当前进度和长期决定，示例如下。不要提交原文、密钥、命令或本机路径。

```json
{"workspace_id":"ws_notes","topic":"课程讲义","kind":"handoff","done":"已核对插图","next":"检查打印分页","blocker":"等待封底样张"}
```

```json
{"workspace_id":"ws_notes","topic":"课程讲义","kind":"decision","decision":"保留 A4","reason":"教室打印机仅支持该尺寸"}
```

- `topic` 为 2–64 字符，其余摘要字段各 1–240 字符，可省略的 `blocker` 最多 160 字符。同工作区、同类、同主题的修订沿用项目经验的替换流程。已有待审或受保护条目时不会覆盖。用户永久忽略的条目不会复活。外部 Agent 不得自行采纳，批注免审选项也不影响交接。
- `savalet_resume_task({})` 仅返回有已采纳交接或决定的 `workspace_ids`。可单传 `topic` 精确筛选。选定目录后传 `workspace_id` 取最近 12 条记录的标题、类型和时间，再带 `topic` 查对应的全部已采纳记录。查询未命中时返回空列表，无法读取工作区状态时返回错误。
- `savalet_brief` 显式指定工作区、查询含完整主题、允许画像且未显式指定领域时，可在原有 30% 画像预算内返回完整条目。普通偏好导出不含这些交接，指定 `include_drafts` 也不会带出。只传摘要，证据另按本轮权限查询。

这里借鉴了 [Semantic Context Handoff](https://arxiv.org/abs/2611.24357) 分开处理状态与证据的思路，以及 [Agents SDK](https://openai.github.io/openai-agents-js/guides/handoffs/) 通过结构化字段和过滤器限定交接信息的做法。依照 [HSC-Bench](https://arxiv.org/abs/2610.36523) 的评估思路，测试时应分别核对是否找到了正确记录、是否遵守先前决定并完成下一步。

**按任务读取的边界**

- 参考往年样本时，简报和证据搜索可在现有授权内，另经 `catalog.read` 核对已索引文件名。只在单一主题有多份资料佐证时尝试补充一次词法检索，按年份分散原文。年份、简称有歧义或目录不可用时沿用原排序。文件清单本身不作为正文。纯向量查询不触发这一步。
- 自动场景下，允许读取全局偏好的主人可以取到旧版归入闲聊场景、由本人明确指定的通用概念类比习惯。闲聊语气和限定某项目的指令不会随之带出。只有对话与知识库的生效观察相互印证，且讲解任务允许类比时，才可附带一个选材建议。建议不代表用户专业水平，不会写回画像。指定例子、要求简答或拒绝画像时优先按本轮要求处理。
- 仅偏好模式没有资料检索权限。客户端是否主动查询、是否正确采用建议，需分别核对工具记录和最终回答。DSH 的受管配置允许命令参数数组换行，额外字段、不同命令或标记冲突仍会停止写入。

本地主人可显式选用 stdio 参数 `--feedback-client=<client>`，[固定客户端标识](../../packages/contracts/src/agent-clients.ts)沿用向导 ID，DSH 桌面版使用 `dsh-desktop`。此模式只提供上述按任务查询和精简版草稿工具，和 `--preferences-only` 互斥。精简版 `savalet_propose_profile_draft` 仅接收 `{ statement: string }`（4–240 字符的单句用户原话）。服务端推断作用域及键，记录 `agent:<client>` 来源，拒绝额外字段和敏感输入。成功返回 `{ status: "pending_review" | "skipped" }`，不返回条目或原因。须经主人审核才可供后续任务读取。客户端来源用于展示，不参与授权。普通模式不得自报保留来源。

### 3. MCP 双传输与接入约定

- 两种传输都支持 [2026-07-28 发现协议](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)，`server/discover`、`tools/list`、`tools/call` 可独立执行。新版请求在 `params._meta` 中带 `io.modelcontextprotocol/protocolVersion` 和 `io.modelcontextprotocol/clientCapabilities`，成功返回 `resultType: "complete"`。元数据不完整返回 `-32602`，版本不支持返回 `-32022`。仅发现与工具列表可在同一授权上下文内缓存 60 秒（`cacheScope: "private"`）。保留旧版 `initialize`。
- **stdio** 使用逐行 JSON-RPC 2.0。首次获准执行工具时才加载执行模块，发现与工具列表不打开数据库、不读取模型配置和个人偏好。取消通知阻止排队的调用并停止返回结果，已完成的写入不会回滚。
- 客户端元数据不能增加权限。访客只列出公开简报、检索、大纲和切片，实际调用再次按 `blog-public` 与服务允许范围的交集校验，不开放画像和批注写入。若服务只允许 `blog-public`，即使客户端有主人凭据也只提供上述公开视图，偏好专用接入不提供工具。本地主人默认范围另含 `global`。
- [**Streamable HTTP**](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) 在 `app-server` 上用 `POST /mcp` 返回 JSON。新版单请求的 `MCP-Protocol-Version`、`Mcp-Method` 和工具调用的 `Mcp-Name` 须与正文一致，否则返回 HTTP 400（`-32020`）。未知方法返回 404，旧版仍可批处理。客户端断开后跳过尚未提交的批注，已写入的内容不会回滚。未提供 SSE 或订阅。
- HTTP 每请求鉴权。无效凭据返回 401，跨源 `Origin` 访问 `/mcp` 返回 403。使用主人 Bearer 令牌或同源主人会话。本地模式启用管理且未显式配置主人令牌时，无凭据、无转发头、回环 Host 的本机直连客户端可自动接入。其余匿名调用按访客限流与授权。仅限可信本机使用自动接入。
- **接入与通用 Skill** 可通过 `savalet integrate [target]` 生成 OpenCode、DSH 等客户端的配置片段，仓库根目录提供 [skills/savalet-context/SKILL.md](../../skills/savalet-context/SKILL.md)。

## 15. 本机知识发现

仅限本地主人直连，拒绝代理和跨站写请求。类型见 [DiscoveryAction、DiscoveryState](../../packages/contracts/src/types.ts)，行为见[发现说明](../discovery.md)。

| 请求 | 输入与返回 |
|---|---|
| `GET /api/admin/translation` | 本地模式直连主人。读取本机语言包状态，不扫描 Firefox、不下载 |
| `POST /api/admin/translation` | 同上。`check` 检查可复用附件，`import` 仅本机导入，`install` 按联网授权补齐，`cancel` 保留进度，`remove` 只清理 Savalet 的语言包及进度。`translate` 传 `texts`（1–2 段共最多 3200 字符），在本机返回 `{texts}` |
| `POST /api/admin/translation` 术语表 | 同上。`{action:"glossary"}` 返回 `{text,revision}`。`{action:"save_glossary",text,revision}` 以读到的版本保存，返回新内容和版本。最多 3000 字符、64 个区分大小写的英文词条，原词 1–80 字符，译名 1–100 字符。格式无效返回 400，版本冲突返回 409 `GLOSSARY_CHANGED`，存储不可用返回 503 `GLOSSARY_UNAVAILABLE` |
| `GET /api/admin/discovery` | 返回订阅状态、可选来源 `source_options` 和兴趣建议。匹配与已标记条目在 `papers`，其余已订阅条目在 `other`。有译文时附 `translation`，Hacker News 条目带 `blog.discussion_url`。`unavailable_sources` 记录未能更新的博客源 |
| `GET /api/admin/discovery?view=summary` | 返回 `{ daily, count }`，供侧栏显示，不触发网络同步 |
| `POST /api/admin/discovery` | `settings` 保存 `topics`、`daily`、`sources` 和 `show_suggestions`。来源只接受已知 ID。省略 `sources` 时兼容旧 `blogs` 开关。`refresh` 按来源限频。`mark` 提交条目 `id` 与 `mark`（saved、hidden、none）。成功返回更新后状态，标记时可用 `?view=mark` 仅返回 `{id,mark}` |
| `POST /api/admin/discovery` 摘要 | `{action:"abstract",id}` 只为已收录的 arXiv 编号补取摘要。通过联网策略后核对页面编号并缓存，返回 `{summary}`，不下载 PDF，不调用模型 |
| `POST /api/admin/discovery?view=translation_mode` 翻译方式 | `{action:"translation_mode",mode:"local"\|"llm"}` 单独保存，返回 `{translation_mode}`。旧配置默认 `local`，未知值返回 400。与兴趣、来源、同步和翻译请求独立 |
| `POST /api/admin/discovery` 翻译 | `{action:"translate",id}` 只翻译本机缓存中可见的标题和摘要。返回 `{title,summary}`，原文无摘要则译文摘要为空。相同内容复用已保存译文，条目不存在或已更新返回 404，并发翻译返回 409 |
| `POST /api/admin/discovery` 总结 | `{action:"summarize",id,en?:boolean}` 仅按缓存中的博客 ID 获取同站正文，拒绝 Hacker News 外链。成功返回 `{body:string,partial:boolean}`，不改订阅或写文件 |

发现入口无任意 URL 或写工作区接口。将题录或文章总结存为笔记复用本地主人的受控创建和审批流程。

## 16. 侧栏与知识批注

以下 HTTP 接口只接受已鉴权的主人，按当前可见范围统计和操作。类型见 [WebUI 类型](../../apps/web-console/src/client/lib/types.ts)。

| 请求 | 输入与返回 |
|---|---|
| `GET /api/admin/mission-control/counts` | 返回最近 7 天调用数 `calls_7d`，待审、生效和过时批注数，画像草稿数 `pending_profile_drafts` 与归纳状态 `profile_sync_pending`。加 `?profile_only=1` 仅返回后两项。不含正文、预览、分区清单或查询日志 |
| `GET /api/admin/catalog` | 按分区、工作区和索引状态收窄范围。参数 `q` 为相对路径字面子串，交给 [catalog.list](#ipc-v1) 在分页前过滤。`total` 为匹配文件总数，含尚未索引的文件。WebUI 每页 50 条。`index_state=deleted` 仅限本机直连主人 |
| `POST /api/admin/catalog/exclusion` | 本机直连主人，同源或主人令牌。提交 `workspace_id`、`file_id`、`doc_id`、`rel_path`、`excluded`。服务端按注册信息指定作用域，调用 `catalog.set_excluded` 并审计。失配返回 409 `DOCUMENT_UNAVAILABLE`，离线只读适配器不写入 |
| `GET /api/admin/workspace-pdf` | 本机直连主人会话或令牌。按 `workspace_id` 与 `doc_id` 或 `path` 定位。传入 `page`、`line`、`figure` 之一，可选 `ocr=1`。成功返回原页、坐标、图片及内容版本，禁止 HTTP 缓存。原页位置不可用返回 422，原件或权限变化可返回 404 或 409。 |
| `POST /api/admin/workspace-pdf` | 同上。显式提交定位符和预览的 `content_hash`，成功新建临时附件。每次发送前复核原件、权限、工作区与会话范围。附图授权仅对本轮所选模型有效，详见 [PDF 阅读](../pdf-reading.md)。 |
| `GET /api/admin/workspaces?include_paths=1` | 本机直连主人可为随手记获取可写私人目录的 `root_path`。默认列表不携带路径 |
| `GET /api/admin/background-tasks` | 本地版直连主人可读，拒绝代理与异源浏览器请求。返回 `observed_at`、`tasks[]` 和可选的 `unavailable[]`。每项仅含进程内标识、任务类型、状态、时间、可选计数 `progress` 与当前批次 `current_progress` 及问题枚举。任务计数含 `done`、`total` 和单位。没有可靠分母时省略计数。不可用与没有任务分开展示。读取不会触发扫描或调用模型 |
| 后台任务 `tool_catalog` | 本机工具用途索引，`progress.unit = items`，只计本次需准备的不同向量输入。索引取消或降级到词法时移除临时任务，不发布未完成的排名 |
| `GET /api/admin/knowledge` | 用一次 [catalog.summary](#ipc-v1) 汇总每个已挂载目录和分区的 `file_count` 与 `indexed_count`。旧版服务按目录分别计数。本机直连主人会收到各来源的 `resolved_path`，仅用于显示和复制 |
| `GET /api/admin/context-pack/preview` | 默认合并生效偏好与全部可见分区的地图。`profile_only=1` 排除知识库与工作区偏好，和 `partition_id` 互斥。可设 `domain` 仅带全局和指定场景，`include_drafts=1` 附带待审项。返回本次选择、`combined_markdown`、文件清单、统计及 `preview_hash`。文件示例按目录轮选，授权范围与全量指纹一致才复用摘要 |
| `POST /api/admin/context-pack/export` | 仅本机直连主人。JSON 提交相同选项（开关用布尔值）和 `target_dir`。设置页同时提交 `preview_hash`，内容变化返回 409 `CONTEXT_PACK_CHANGED`，旧调用方可省略。分区不可用返回 404，同名冲突或改过的旧包返回 409 `CONTEXT_PACK_CONFLICT`。两端均不触发模型生成 |
| `POST /api/admin/storage/transfer` | 本地直连主人，同源请求或主人令牌。按 `action` 调用 `list`、`inspect`、`backup`、`preview`、`schedule`、`cancel`。来源用绝对 `path`，类别用 `sections` 数组。预览仅返回统计、目录计划及 `token`，提交需携带同一来源、类别和 token。下一次独立启动应用，结果由 `list` 读取。失败返回 400 `TRANSFER_FAILED`。见[数据迁移](../windows-release.md#迁移备份与恢复) |
| `GET /api/admin/agent-learning` | 仅本地版直连主人。返回 `available`、`running`、`recent_default`（初始为 `false`）、归纳模型 `model?: {id,label,host,route?}`（`default` 默认、`simple` 简单问答、`config` 服务配置）、本月汇总 `usage?: {month,requests,input_tokens,output_tokens,analyzed,suggestions}` 及固定的 `clients[]`。每项含 `client`、`enabled`，可选 `mode`（`local`、`hybrid`、`deep`）、`model_changed`、`model_error`（`unavailable`、`invalid`、`rejected`、`limited`）、`pending_messages`、`since`、`checked`（毫秒时间戳）、`can_backfill`、`stats: {sessions,messages,limited,invalid?,deferred?,distinct_messages?}`（主会话、用户发言、部分读取、格式异常、超出本次读取上限的日志数、存在重复时去重后的发言数）、`candidates`、`created`（本轮新增待审数）、`unchanged`、`last_added: {at,count}`（进程内最近新增）、`error`（`missing` 或 `unavailable`）。默认不返回路径。自定义来源附带启动环境给出的记录目录 `directories`、指纹 `location_id`，可选 `location_changed` 或 `invalid_location`。不返回具体日志、对话或原始标识 |
| `POST /api/admin/agent-learning` | 同上，受自动归纳总开关限制。接受 `{action:"set_recent_default", recent:boolean}`、`{action:"configure", client:LearningClient, enabled:boolean, recent:boolean, location_id?:string}`、`{action:"set_mode",client:HistorySource,mode:"local"}`、`{action:"set_mode",client:HistorySource,mode:ReviewMode,model_id:string,since:number}`、`{action:"scan"}`、`{action:"backfill",client:HistorySource}` 或 `{action:"deep_read_codex"}`。`ReviewMode` 为 `hybrid` 或 `deep`。启用模型时，`backfill` 与 `deep_read_codex` 还须带同一 `mode` 和 `model_id`。自定义目录开启时必须提交本机当前 `location_id`，目录改变后暂停读取。不能提交路径。拒绝其他字段。`set_mode` 校验当前授权起点和模型指纹，过期返回 409。使用模型时 `scan` 异步执行，轮询 `running`。修改默认值不授权、不扫描，也不更改已有授权的 `since`。仅新授权时可选 `recent=true`。用户另行确认的 `backfill` 只把该已启用来源的读取起点提前到近七天。`deep_read_codex` 仅对已授权的 Codex 启动一次长对话检查，不扩大时间范围，忙时返回 409。`PROMPT_HOOKS` 始终传 `recent=false`，不参与历史扫描。关闭总开关或重置安全设置会取消授权并清除默认勾选。只生成待审草稿，与 MCP 授权独立。详见[共享来源表](../../packages/contracts/src/agent-clients.ts)与[读取范围](../agent-connections.md#从本机对话学习偏好) |
| `GET /api/admin/agents/detect` | 本地模式直连主人。返回固定客户端路径与本机配置状态，不检测运行时连接。已配置独立偏好服务时返回 `preferences_mode: "read" / "feedback"`。DSH 的 `deepseek-harness` 指桌面版，`dsh-headless` 指命令行版 |
| `POST /api/admin/agents/preview`、`/apply` | 同上。按[固定客户端](../agent-connections.md)选择 `agents`、`install_skill`、`install_mcp`，`disconnect: true` 仅撤下选中的工具和技能。或用 `preferences: "read" / "feedback" / "remove"` 独立管理 `prefs`，与 `disconnect` 互斥。仅显式选择 `feedback` 才允许 `prefs` 反馈，不授权读取历史。预览只展示 Savalet 片段，`action: "remove"` 和 `summary.remove_count` 表示撤回项。提交必传 `preview_hash`，计划变化返回 409 `AGENT_CONFIG_CHANGED`。逐文件备份，冲突跳过，`notice` 说明保留的配置 |
| `POST /api/admin/agents/skill` | 同上。请求体 `{}`。返回禁止缓存的 `application/zip`，仅包含生成的 `savalet-context/SKILL.md` 和其中的本机命令示例 |
| `GET /api/admin/annotations` | 可按 `status`、`doc_id`、`kind`、`drift` 过滤。先过滤，再按 `offset`（从 0 开始）、`limit`（1–300，默认 300）分页。返回当前页 `annotations`、匹配数 `total`、`offset`、`limit`，以及不随筛选和翻页变化的可见范围统计 `stats` |
| `POST /api/admin/annotations/:id/reverify` | WebUI 携带 `If-Match`，值为已查看切片的 `content_version`（带双引号）。原文版本已改变返回 412，无法确认当前版本返回 404。兼容旧客户端省略请求头 |

托管工作台通过父子进程私有管道协调本地对话监听。父进程为每代子进程传入 `SAVALET_HISTORY_HOST=1` 和一次性的 `SAVALET_HISTORY_NONCE`。子进程启动后清除该环境变量，用 `SAVALET_HISTORY_WATCH <nonce> <JSON数组>` 声明已授权的历史来源，用 `SAVALET_HISTORY_SLEEP <nonce>` 表示即将休眠。父进程只接受当前代和 [AgentHistorySource](../../crates/savalet-protocol/src/lib.rs) 的已知值，通过标准输入发送 `history <id>`。管道不传路径、消息或偏好，通知只触发重新鉴权。无此协议时，独立 Node 服务自行监听。

本机命令入口 `--prompt-hook=<id>` 仅接受 `PROMPT_HOOKS` 中的单一来源，独占启动参数，标准输入最多 32 KiB。它与 MCP 会话、管理 API 和历史监听相互独立。每次核对设备授权及写入策略，只提交待审建议。输出保持为空，Cursor 返回 `{"continue":true}`。缺项、未知事件和过期授权直接跳过。

聊天页根据归纳状态短暂复查画像草稿数，最多 3 次。只有打开画像页才为展示获取偏好正文，计数接口不触发新归纳。

## 17. Work 提案与回执

主人在 Chat 中点名修改文件时也可进入工具循环，权限与 Work 一致。明确要求「只读」或「不要写入」时，本轮收紧为只读，不改变设置。显式指定的分区不可用时返回 404 `PARTITION_NOT_FOUND`，不自动扩大范围。直接按文件名读取要求当前目录可用、允许工具且未启用严格证据模式。

本机主人在对话中收到 `local_notes.write`、`local_notes.patch`、`research.patch_note` 或 `verifier.run_script` 的人工确认提案时，使用返回的 `approval_id`。服务端内存最多保留 500 条，15 分钟有效，重启失效。编号不替代身份和每次执行前的路径、插件与权限检查。

| 请求 | 行为 |
|---|---|
| `POST /api/admin/notes/confirm` | 传入提案参数与编号。修订时使用申请时的文件哈希，原文有变动返回 409。发现页等直接由主人发起的另存操作仍可不传编号 |
| `POST /api/admin/verifier/confirm` | 仅桌面端，逐次确认。编号只用于 HTTP 提案核对，不传入验证器的脚本参数 |
| `POST /api/admin/approvals/cancel` | 仅传 `{ approval_id }`。已确认则返回实际回执，不撤销操作。已取消的提案再次确认返回 409 |

`verifier.run_script` 的 HTTP 和 SSE 提案在 `arguments` 外附带 `command_preview`、`script_preview`、`script_preview_complete` 和 `expected_sha256`。后者绑定申请时的完整脚本或 `Cargo.toml`。预览最多 40 行、2400 个 UTF-16 代码单元，保留 CRLF。只有最终预览的 UTF-8 字节与文件完全一致时，完整标志才为 `true`。该标志不涵盖项目的其他文件。客户端核对完整标志和摘要，缺失、截短、改写或脱敏时终端只允许拒绝，桌面端提示核对本地原件并要求勾选后才能确认本次运行。确认请求只携带原有参数和审批编号，服务端执行前重新检查绑定文件。

编号绑定主人、会话消息、工具、工作区根和参数。参数改变、执行中重试返回 409。过期或原会话已删除返回 410。已完成的同一请求返回缓存结果。带编号的操作完成后在响应中附加 `approval_receipt`，包含 `message_id?`、`call_id`、`tool_name`、`status`（`success`、`failed`、`cancelled`）、`summary` 与 `text`。执行失败时也检查回执。验证器返回 HTTP 200 时仍须核对退出状态。

主人在同一目录依次创建多个明确命名的文件时，确认成功的回执可附 `next_file?: { workspace_id, rel_path }`。会话消息可附 `file_receipt`，其中 `remaining?` 只保存尚未创建的候选相对路径，供恢复提示。二者均不授权。仅上轮同一主人、同一根目录的成功回执可触发“继续创建”，下一份仍需新的操作编号和确认。取消、失败、切换工作区或进入只读模式会阻止续写。要求核对内容时，按当前可见范围重新读取文件。

回执更新当前会话中原来的助手消息及对应步骤。后续对话可读到实际结果。回执不把提案内容、命令输出或编号追加到模型历史。此状态只涉及 TypeScript 对话、HTTP 和 WebUI，Rust IPC 无新增字段。

### 本机 TUI 外部 Agent

本机直连的主人在 `POST /api/chat/stream` 选择 `interaction_mode: "work"`、`permission_mode: "read_only"` 并明确传 `agent_bridge: true` 时，这一轮仅提供 `agent.delegate`。须携带同一 TUI 进程随机生成的 `X-Savalet-Tui`（32 字节，小写十六进制）。该值仅绑定终端，不参与授予主人身份。不得带附件、续做编号、模型覆盖或严格检索模式。未配置可用入口返回 503 `AGENT_NOT_CONFIGURED`。

SSE 中的提案带 `approval_id`、`call_id`、`tool_name`、`arguments: { agent, task }`、`provider_model` 和 `timeout_sec`。原终端逐次核对后携同样的请求头和身份凭据向 `POST /api/admin/agents/confirm` 提交 `{approval_id,session_id,agent,task}`，或向 `POST /api/admin/agents/cancel` 提交 `{approval_id,session_id}`。服务端单独维护 64 项以内的短时审批，3 分钟有效。重试返回已执行回执或 409，过期或终端不匹配返回 410。HTTP 200 时须检查顶层 `status` 和同状态的 `approval_receipt`。外部回复只供一次无工具的续答，回执正文仅向原终端返回。详见[审批与隔离边界](../agent-bridge.md)。无新增 Rust IPC 字段。

### 本机 Work 断点

直连主人使用本机 Work 时，`POST /api/chat` 和 `/api/chat/stream` 的完成事件可附带 `work_task`。工作台使用的字段见 [WorkTask](../../apps/web-console/src/client/lib/types.ts)。只通过本机 HTTP 公开任务元数据，模型工具、访客和 MCP 均不能恢复或回滚。Rust 沿用逐文件的 `checkPath` 校验。

| 操作 | 契约 |
|---|---|
| 查看 | `GET /api/admin/work-tasks?session_id=…` 返回当前主人该会话最近 20 项可见任务。会话编号可带服务端的 `owner:` 前缀 |
| 续做 | 使用原始聊天请求并附加 `work_task_id`。重新核对主人、会话、目标、附件、严格检索设置、工作区和权限。恢复已回滚的修改必须再次传入有效的 `auto_write` |
| 回滚 | `POST /api/admin/work-tasks/rollback` 传入 `{session_id,id}`，返回 `{task}`。需要同源主人或 Bearer。全量预检后逆序操作，每个目标在替换前再次核对 |
| 拒绝 | 会话和版本不匹配、任务运行中、路径冲突等返回 409 `WORK_TASK_CONFLICT`，无续做权限返回 403 `WORK_TASK_FORBIDDEN`。任务运行中删除会话返回 409 `WORK_TASK_BUSY` |
| 暂时无法核对 | 稳定断点在续做、回滚或确认前，若路径预检的 IPC 连接失败或超时，返回 503 `WORK_CHECK_UNAVAILABLE` 和 `cause_code`（`IPC_NETWORK_ERROR` 或 `IPC_TIMEOUT`）。本次操作尚未执行。确认时另附失败回执，原提案失效。恢复连接后在原会话刷新任务，按需手动续做或回滚，不重发旧审批 |

任务元数据还含 `resume_revision`（64 位小写十六进制字符串）。终端续做时将最近读取的值作为 `work_task_revision` 和 `work_task_id` 一起发送。该字段仅用于并发检查，不授予权限。格式错误或缺少任务编号返回 400 `INVALID_ARGUMENTS`。服务端在同一次任务加锁操作中核对版本，已变更或已取消的任务返回 409 `WORK_TASK_CONFLICT`。终端对「待确认」任务要求此版本且须明确指定任务编号。工作台不传该字段时，主人仍可在取消后手动发起新的逐项确认。

显式选用整个多目录分区时，断点在本机保存分区及其各个目录登记、写入作用域和根身份的摘要。续做与审批均需核对原范围。不同目录的历史回执按各自工作区重新核验，写入仍限本次审批的目标。旧版多目录断点缺少摘要时，返回 `can_resume: false` 和 `reason: "WORK_SCOPE_UNAVAILABLE"`，需重新核对后新建任务。单目录任务和手动回滚仍执行原有的逐文件权限、真实路径和版本检查。

`verification` 区分 `none`、`bytes`、`passed` 和 `failed`。文件每次变化使此前验证失效。提案绑定任务尝试编号，续做后旧提案不能触发新的写入。审批中断后需重新申请。状态与文件快照放在本机数据目录的 `.savalet/work` 下，按主人、会话和任务隔离，原始快照不进入对话、不作为授权依据。多文件操作按文件提交，无法保证整个目录同时切换。

### 公开问答预览

`POST /api/public/chat/stream` 与 `/api/chat/stream` 共用请求正文、SSE 和错误格式。前者强制只使用访客的 `blog-public` 范围，即便携带主人凭据也不读取私人附件、画像、历史和工作区，不允许 Work 或写操作。服务端再次检查公开问答插件、流量和预算。桌面版和未开放公开问答的部署返回 403。工作台仍走常规端点，由服务端独立鉴权。预览和私人会话使用不同的会话标识。

### 桌面更新

以下端点仅供桌面宿主中的本机主人同源调用，必须携带 Origin。服务端不接受自定义更新源、保存路径或安装参数。

- `POST /api/admin/desktop/update/{action}` 将固定动作传给原生宿主。查询使用 `status`、`auto`、`check`，偏好使用 `mode-manual`、`mode-check`、`mode-download`。Windows 的 `can_download` 表示可发起 `download` 下载并验签。`ready` 时只有安装版（`installable`）可执行 `install`。Windows 开发版使用 `save` 打开原生目录选择器，状态从 `saving` 变为 `saved`。取消或失败时恢复 `ready`，写入失败附带 `issue: "save"`。
- `POST /api/admin/desktop/downloads` 无参数，返回官网发布目录中的平台、版本及预发布标记。前端只按固定规则拼接主仓库的下载链接。没有原生更新器的宿主使用此目录判断是否有新版本。手动模式不自动查询目录。

### 桌面托盘和悬浮窗

[桌面窗口消息](../../packages/contracts/src/desktop-shell.ts) 只经过桌面桥，不进入检索 IPC 或模型工具。以下端点要求同源且有 Origin、本机直连主人、桌面宿主在线。桌面桥凭据由服务端持有。

- `POST /api/admin/desktop/shell` 接收明确的操作与枚举。主窗口用 `connect` 同步主题与语言，服务端联查插件状态。关闭策略为 `ask / tray / exit`，快捷键为 `off / space / j`。`preferences.notify_on_complete` 只接受布尔值，随桌面偏好持久化。状态返回 `null` 或旧版缺少字段时，沿用当前网页地址下保存的选择。未启用插件时仍支持连接、查询、关闭决定、关闭偏好和完成提醒。插件开关动作保留给服务端。宿主向受信窗口发送 `savalet:shell` 事件，`closing` 询问、`changed` 同步状态、`open` 定位工作台、`quick` 令浮窗回到快问。
- `preferences.font_scale` 仅接受 `sm / md / lg / xl`，依次为 90%、100%、110%、125%。桌面宿主保存后同步给主窗口与悬浮窗，缺少偏好时沿用当前网页地址的 `savalet.font`，默认 `md`。网页使用浏览器本地存储。代码字号独立设置。
- Windows 宿主返回 `notification_style`。通过 `preferences.notification_style` 在系统通知（`system`，默认）与原生浮窗（`popup`）中二选一，即时保存，切换不改变 `notify_on_complete`。其他平台与旧宿主返回空值或省略此字段，界面保留原有开关与测试入口。
- `POST /api/admin/desktop/window/{attention|companion-attention|test-attention}` 不接收通知文案或操作目标。自动提醒由宿主核实发起窗口状态，测试提醒可在前台发送。返回的 `delivery` 区分请求已提交给系统（`sent`，无法确认横幅是否出现）、原生浮窗已打开（`popup`）、系统暂不接受打扰（`quiet`）、前台免打扰（`foreground`）、已关闭（`disabled`）、系统拦截（`blocked`）、程序运行受限（`restricted`）和发送失败（`unavailable`）。
- `POST /api/admin/desktop/capture` 需要悬浮窗和本地文件写入插件。传 `file_name`、`content_base64` 和可选 `mime`。返回 `file_name`、`text`、`warnings`。仅在本机预览，单文件 16 MiB，提取正文 256 KiB。不存为附件、不接收本机绝对路径作为读取指令。不可识别格式返回 415 `CAPTURE_UNSUPPORTED`，正文超限返回 413 `CAPTURE_TEXT_TOO_LARGE`。
- 用户核对正文和位置后，`POST /api/admin/notes/confirm` 的 `source: "companion"` 只允许 `mode: "create"`。指定 `workspace_id`、无路径分隔符的 Markdown 文件名 `rel_path` 和 `content`。沿用工作区授权与写入校验，同名冲突不替换。写入成功后单独触发索引，索引失败只重试索引。

<a id="手机临时配对"></a>

### 手机配对与设备信任

仅本机直连的已认证主人可访问 `/api/admin/mobile-pairing`。GET 返回可选网卡、模型显示名、共享笔记收件箱、等待确认的设备和已授权列表。仅带 `?notes=1` 时返回最近 20 条笔记。邀请、二维码和状态不缓存。POST 接受 `start`（已分配的私网地址或测试回环地址）、`refresh`、`approve`、`deny`、`revoke`、`stop`、`forget`。已开启后前端附当前 `sessionId`，旧会话返回 `MOBILE_STALE`。审批按请求编号选择只读或追加，对话须显式批准并匹配当前接收方。收件箱权限与目录、模型、资料写入权限独立。

- 默认仅本次开启，服务关闭时清空。在支持本机存储的桌面上，用户可在 `start` 显式选择 `remember:true`。只持久化已确认的配对，授权最晚在本次电脑身份创建 90 天后失效。电脑私有数据目录保存 TLS 身份、设备凭据摘要、授权范围及共享收件箱。邀请和中继密钥不写入配对库。
- 记住后随电脑服务启动恢复连接，不自动生成新邀请。使用 `refresh` 添加另一台手机。`stop` 暂停并关闭自动恢复，保留已确认设备。暂停期间仍可 `revoke` 指定设备。`forget` 清除全部设备、电脑配对身份和共享收件箱。旧邀请、凭据、未完成的传输审批均失效。手机已下载副本无法由电脑远程删除。
- 状态含 `rememberAvailable`、`remembered`、`autoStart`、`starting`、`savedHost`、`savedRelay`。恢复失败可查看 `resumeError`（`MOBILE_STORAGE / MOBILE_HOST_UNAVAILABLE / MOBILE_RELAY_UNAVAILABLE / MOBILE_START_FAILED`）。监听失败保留授权，网络恢复后重试。
- 仅记住设备且自动选择网卡时，提供 `capabilities.origins` 和同子网 mDNS 服务 `_savalet._tcp.local`，实例名为 `sv-` 加证书指纹前 16 位。发现结果只作候选地址。手机仍须校验已配对的完整证书指纹和有效期，换 IP 可核验固定证书名 `peer.savalet.invalid`。中继内层 Host 兼容本次电脑身份最近 128 个已签发地址。

`start` 还接受 `host: "auto"` 和可选的 `relay: true`。中继凭据只能由本机配置提供。未配置或已过期返回 `MOBILE_RELAY_UNAVAILABLE`。状态公开 `relayAvailable`、可选的 `relayHost`、`relayState`（off / connecting / online / retrying / expired），设备附 `confirmed`、`lastSeenAt`（毫秒）与 `transport`（direct / relay）。已连上中继不代表手机已配对。

自动或中继邀请采用 `sv3|地址列表|SHA256指纹|一次性码|中继会话号`，最多四个逗号分隔的 HTTPS 地址。仅直连时最后一项为空。自建中继另加一项 `|域名`。保留手选直连的三段邀请。桌面配对响应可带 `confirmRequired: true`，手机持久化后用设备 Bearer 凭据 POST `/api/mobile/confirm` 和空对象，允许幂等重试。成功的同步或对话也能证明旧客户端已收到授权。5 分钟未确认自动撤销。

新版桌面在配对成功时可另发独立的 `revokeToken`，仅可作 Bearer 向 `/api/mobile/revoke` 发送 `{}` 撤销本机，不能读取资料或确认配对。手机离线删除常规凭据后可保留此单用途凭据，恢复连接再提交。电脑收到撤销前，原有凭据仍可能有效。

桌面状态含 `knowledgeWorkspaces`（不透明标识与名称），设备含 `knowledgeIds`。批准时可传 `knowledgeIds`，默认空。设备确认后主人可提交 `{action:"knowledge",sessionId,id,knowledgeIds}` 替换该设备授权的目录，最多 512 个，空数组关闭。拒绝失效的目录标识。授权替换会中断该设备旧范围的读取和资料问答。

批准和变更目录时还可分别指定布尔值 `upload`、`agent`、`profile`、`digest`，初次批准默认全关。`upload` 需要共享目录，写入时还要求目标可写。`agent` 需要已批准的对话和同一模型接收方。`digest` 只允许读取发现缓存，与画像、目录和对话独立，变更授权时省略该字段则沿用原值。配对和 `confirm` 的 `capabilities` 返回当前能力，缺少字段视为未开放。手机可重复确认来刷新权限。每次请求均由服务端按当前设备重新授权。记住设备时返回 `capabilities.remembered:true`。当前全部目录按批准时的清单授权，新增目录不自动加入，变更目录身份或模型接收方不会继承旧权限。

有对话权限且选中目录时，主人可在批准或修改权限时明确启用 `autoKnowledge:true`。只对返回 `capabilities.autoKnowledge:true` 的授权，手机可选择默认发送 `{knowledge:{},autoKnowledge:true}`。普通流式对话中若搜索成功但没有匹配证据，模型会收到明确区分一般知识、说明无匹配资料的指令。手选资料仍严格返回 `knowledge_empty`，权限、目录失效及服务异常均不能触发此回退。

[手机 HTTPS 协议](../mobile-transport.md)使用独立处理器。手机凭据只适用于当前配对，不能调用桌面管理、通用检索、完整工具集或桌面画像接口。下列端点均为带设备凭据的 POST，资料只经授权适配器访问已选目录，复用 Rust 数据面 IPC。

| 端点 | 请求和返回 | 权限及失败处理 |
|---|---|---|
| `/api/mobile/knowledge` | `op: "pdf"` 传 `workspaceId, docId, version`，另传从 1 开始的 `page` 或图号 `figure`，二选一。返回 `pdf`，含原页图、页码、总页数、图注与引用段落。 | 文件项 `pdf` 可为 `ready / disabled / too_large`。电脑按需渲染单页，返回前复核原文版本。位置无效、渲染失败和版本冲突分别为 `pdf_location`、`pdf_unavailable`、`document_changed`。不下发整份 PDF。 |
| `/api/mobile/transfer` | `op: "submit"` 传 `workspaceId, nonce, text`，正文最多 8192 个 UTF-16 码元。更新还须传 `docId, version`。`op: "status"` 返回本设备最近的提交回执。 | 同一设备、相同内容与 `nonce` 可重试，复用编号改内容返回 `id_conflict`。手机不能指定路径。只可新建 `Mobile-<UUID>.md` 或更新当前授权内由该设备新建并获批的笔记，重读时返回 `editable:true`，提交时校验版本。每条都需电脑主人确认。 |
| `/api/mobile/chat-stream` | 仅当请求带 `agent: true` 时启用本轮工具。可选 `knowledge` 为全部已授权目录 `{}`、单目录 `{workspaceId}` 或单篇 `{workspaceId,docId,version}`。NDJSON 的 `tool` 帧在 `text` 内携带 JSON `{index,name,state}`。最终 `done` 可含 `tools` 和 `sources`。 | 默认只提供数值和日期计算。指定资料后才开放限域搜索和分段阅读，单目录还可列文件。工具不接受路径、凭据或授权字段。模型可收到检索内容。拒绝未授权的请求 `agent_disabled`，不能完成工具任务返回 `agent_incomplete`。 |
| `/api/mobile/profile` | `op: "list"` 可传 `status: "active" / "draft"`、`q`、`offset`，每页 20 条。`propose` 传 `category, value` 和可选 `label`。修改或 `withdraw` 必须带 `id, version`。 | 只读全局生效偏好及本次配对提交的待审建议。只能修改或撤回自己的待审建议，不能采纳、改写生效项或读取证据。未授权返回 `profile_disabled`，旧版本返回 `profile_changed`。 |
| `/api/mobile/profile` | 仅传 `{op:"topics"}`，返回 `{topics:string[]}`。从主人当前生效的全局已确认兴趣提取，去重后最多 24 项，每项最多 64 个 UTF-16 码元。 | 需要 `profile` 授权。不返回草稿、行为观察、证据或工作区偏好。与其他画像请求合计每设备并发 2 次、每分钟 90 次，超限返回 429 `busy`。 |
| `/api/mobile/digest` | 仅传 `{}`，返回 `{enabled,items:[{title,excerpt,published,url}]}`。只读电脑发现缓存，按发布日期倒序取已启用来源中未隐藏的公开条目，最多 64 条。四个字段分别上限 180、280、10、768 个 UTF-16 码元，链接仅限 HTTPS。 | 未授权返回 403 `digest_disabled`，请求含参数返回 400 `invalid_request`。每设备请求间隔至少 2.5 秒，否则返回 429 `busy`。桌面发现关闭时返回 `{enabled:false,items:[]}`。不触发刷新或翻译，不附带订阅名、评分、反馈或阅读记录。 |

**知识库写入**与收件箱笔记 `sync` 分开。桌面状态的 `transferCount` 仅包含待审数量，`?notes=1` 才返回待审正文 `transfers`。主人向 `/api/admin/mobile-pairing` 提交 `{action:"resolve_upload", sessionId, id, allow}`，其中 `id` 为提案编号。提交回执为 `pending / saved / rejected / conflict`。写入前复核权限、路径及原文，版本冲突保留手机副本。关闭共享清空临时队列，已写入的文件和已提交的画像建议按各自存储规则保留。

**Android 系统分享**只接受用户主动发送的 `ACTION_SEND`、`text/plain`。原生桥通过 `share` 获取队首草稿、`share_ack` 确认同一编号，均为设备内操作。手机本地识别首个 HTTP(S) 链接的来源和手写话题，用户确认保存前不持久化。不会读取平台账号、抓取链接目标或自动提交到电脑。
