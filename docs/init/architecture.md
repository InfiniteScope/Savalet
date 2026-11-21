# Savalet 推荐架构

## 架构目标

为实现**高速、高性能、低 Token 消费、快响应**并保证后期多 Agent 协同开发的可维护性与可拓展性，Savalet 采用**数据面与控制面分离的模块化混合架构**：

- **确定性高速工作沉入 Rust 常驻守护进程（`savaletd`）**：文件扫描、忽略过滤、内容哈希、OS 文件监听、SQLite 清单、FTS5 / 向量混合检索、行号切片取证与路径沙箱硬校验，全部本地原生高速执行。
- **智能编排与多端接入留在 TypeScript 控制面（`packages/*` + `apps/*`）**：身份策略门禁、五类路由、双档模型调度、提示词前缀缓存、三类画像编译与外部协议适配（HTTP SSE / CLI / MCP / Web）。
- **单向依赖、契约解耦**：Rust 与 TypeScript 通过版本化的本地 IPC（进程间通信，如 Unix Domain Socket / Windows Named Pipe / 回环端口）交互；各模块严禁跨层直连私有数据库或绕过安全核。

![Savalet 工作流程](agent-workflow-revised.png)

---

## 模块化仓库结构与依赖方向

```text
savalet/
├── config/                    # 运行时配置与默认策略模板
├── crates/                    # 【Rust 数据面】独立 Cargo Workspace
│   ├── savalet-protocol       # 共享 IPC 协议、错误码与数据结构（零业务逻辑）
│   ├── savalet-security       # 路径规范化、软链接逃逸阻断、敏感文件名拦截、默认拒绝
│   ├── savalet-catalog        # 文件扫描、忽略规则、内容哈希、SQLite 清单与双时态变更表
│   ├── savalet-index          # 分块、SQLite FTS5 / Tantivy 词法检索、轻量向量索引、RRF 与行段切片读
│   ├── savalet-watcher        # OS 文件监听、去抖、脏子树标记与定期对账任务
│   └── savaletd               # 常驻守护进程：装配上述 crates 并暴露 Local IPC
├── packages/                  # 【TypeScript 控制面】pnpm Workspace
│   ├── contracts              # 共享 TS 类型、Zod Schema 与 SavaletdClient（对齐 savalet-protocol）
│   ├── policy-core            # 不可关闭的核心安全网关：鉴权、作用域过滤、APPROVAL_REQUIRED、限流、审计
│   ├── llm-gateway            # OpenAI-compatible 双档模型调度（fast/main）、前缀缓存排序与预算熔断
│   ├── router                 # 确定性规则优先路由器 + 快模型兜底分类器
│   ├── profile-corpus         # corpus_profile、change_profile、LIBRARY.md 生成与一致性 Lint
│   ├── profile-user           # 局部 user_profile 双轨提炼（生效/草稿）、作用域合并、JSON/MD 导出
│   ├── tool-runtime           # 工具注册表、参数校验、调用 policy-core 核查、结果截断脱敏
│   ├── web-tools              # OpenCode 风格轻量 webfetch 与站外搜索（防 SSRF、不可信标记）
│   ├── plugin-host            # 内置插件注册、启停与 Hook 调度（严禁绕过 policy-core）
│   └── orchestrator           # 主请求管线：整合上下文、路由、快捷路径/多步循环与回答终审
├── plugins/                   # 【内置可启停插件】仅依赖 contracts 与 plugin-host 接口
│   ├── blog-public            # InfBlog 公开适配器（frontmatter/feed.xml 映射、公开 URL 定位）
│   └── local-notes            # 本地主人受控笔记/备注写入（强制经过 APPROVAL_REQUIRED 审批）
├── apps/                      # 【交付端入口】只负责协议转换与界面展示，不含核心逻辑
│   ├── server                 # 统一 HTTP SSE 网关（支持 local/server 双模式自动鉴权、Streamable HTTP MCP 与 Context API）
│   ├── cli                    # 本地 CLI（工作区管理、问答、画像草稿确认、导出、savalet integrate 一键配置生成）
│   ├── mcp-server             # 高性能跨 Harness 协作服务（stdio + Streamable HTTP 双传输、savalet_brief 上下文打包与受控草稿回流）
│   ├── web-console            # 现代数字书斋 WebUI（Vite + React + Tailwind 构建，供服务器版与桌面版共用）
│   └── desktop                # 【第三波次阶段二】Tauri 2 轻量桌面壳（托管本机 savaletd/网关、自动签发本机密钥、托盘与目录配置）
├── skills/                    # 【外部 Agent 零侵入适配】通用 SKILL.md（指导外部 Harness 优先单次调用 savalet_brief）
└── eval/                      # 【独立验收测试集】黑盒评测、平铺 RAG 基线对比与越权金丝雀
```

### 强制依赖规则（防止架构腐化）

1. **契约先行**：`savalet-protocol`（Rust）与 `contracts`（TS）是所有模块的唯一底层依赖，不得引入任何上层业务包。
2. **安全底座不可反转**：`savalet-security` 位于 Rust 最底层，`policy-core` 位于 TS 最底层；`tool-runtime` 与 `orchestrator` 必须依赖它们，而它们绝不依赖插件、路由或模型。
3. **跨面禁止直连存储**：TypeScript 层（除只读调试工具外）不得直接打开 `savaletd` 的内部 SQLite 文件写入或旁路查询，所有数据读写必须走 `contracts` 封装的 Local IPC。
4. **插件与交付端瘦身**：`plugins/*` 只能通过 `plugin-host` 暴露的工具与 Hook 接口注册能力；`apps/*` 只能调用 `orchestrator`、`profile-user` 与 `contracts` 客户端，不得自行拼装提示词或直接调模型。

---

## 一次请求的处理管线

### 1. 接收与身份/位置分离

入口（`server` / `cli` / `mcp-server`）构造 `RequestContext`：

- `location`：网页端携带去除多余查询参数的 `page_url`；本地端携带规范化待检的 `workspace_id` / `workspace_path`。`location` 仅帮助理解上下文，**不是权限凭证**。
- `viewer`：由服务端会话、API Token 或本地主人环境确定身份与 `visible_scopes`（如公开访客仅 `["blog-public"]`，本地主人可访问指定工作区与对应 `user_profile`）。用户输入中自称“我是管理员”无效。

### 2. 确定性优先路由（`router`）

先走纯程序规则（耗时 < 1ms），仅在规则置信度不足时调用快模型兜底：

| 路由 | 适用问题 | 模型调用与核心动作 |
|---|---|---|
| `DIRECT_QUERY` | 最近更新、文章数、标签统计、文件清单 | **0 次模型调用**，直接经 IPC 查 Rust 结构化清单/双时态变更表，返回卡片。 |
| `LOCAL_RAG` | 单篇总结、特定概念/代码查找 | Rust 混合检索（FTS5 + 向量）+ 必要时行号切片续读 → **单次**模型依据 `Evidence` 生成。 |
| `CORPUS_PROFILE` | 博客/项目整体风格、目录职责、主要主题 | 读取作用域对应 `corpus_profile` + 抽样代表原文核对 → 主模型归纳回答。 |
| `WEB_SEARCH` | 类似博客推荐、站外资料对照 | 先提取本地主题特征，再经 `web-tools` 安全抓取/检索，站内与站外来源严格分栏展示。 |
| `AGENT_LOOP` | 跨时段对比、多文件深挖、受控记笔记 | 在 `ExecutionBudget`（最大步数、超时、Token 上限）内驱动工具循环；写操作触发人工确认。 |

### 3. 前缀缓存友好的上下文拼装（`llm-gateway`）

为降低延迟与 Token 账单，Prompt 按“**静态在前、动态在后**”严格分段：

1. **稳定前缀（可命中服务商 Prompt Cache）**：系统核心规则、引用约束、固定工具声明、版本锁定的当前作用域 `corpus_profile` 摘要与已生效 `user_profile` 摘要；
2. **动态后缀**：当前时间、精简后的近期会话窗口（`session_window`）、当前位置（`location`）、本次检索命中的 `Evidence` 与用户问题。

同时采用 **双档模型路由**：
- `fast` 档（轻量低价模型）：文档卡片摘要、隐式 `user_profile` 草稿提炼、兜底路由分类；
- `main` 档（高能力模型）：复杂综合归纳、`CORPUS_PROFILE` 复核、`AGENT_LOOP` 多步决策。

### 4. 工具执行与五道安全闸门

| 闸门位置 | 负责模块 | 检查内容 |
|---|---|---|
| 入口鉴权与限流 | `apps/server` + `policy-core` | 确认 `viewer`、会话归属、公开访客 IP/Token 限流；未通过直接拒绝。 |
| 检索范围过滤 | `savaletd` (`savalet-catalog` / `index`) | 仅在 `visible_scopes` 内检索，私密文件与未授权工作区绝不进入候选列表。 |
| 每次工具调用前 | `tool-runtime` → `policy-core` | 校验 `viewer + action + resource + arguments`；受控写操作（`local-notes`）返回 `APPROVAL_REQUIRED` 等待主人显式确认；禁止删除与 Shell。 |
| 底层路径与敏感文件硬拦截 | `savaletd` (`savalet-security`) | 路径规范化、解析真实软链接目标防逃逸、拦截 `.env` / 私钥 / 证书，异常时默认拒绝（`POLICY_ERROR` / `PATH_FORBIDDEN`）。 |
| 工具输出与回答终审 | `tool-runtime` + `orchestrator` | 截断超大输出并保留续读游标；核验回答引用 `evidence_id` 全部真实存在且未混入越权作用域或未标注的站外内容。 |

---

## 数据面维护与三类画像机制

### 1. Rust 增量编目与双时态记录

```text
目录扫描 / OS Watcher 事件
        ↓
savalet-security（路径边界、软链接检查、忽略与敏感文件过滤）
        ↓
计算内容哈希（识别新增 / 修改 / 重命名 / 删除）
        ↓
原子更新 SQLite 文件清单 & 写入双时态 ChangeRecord（source_time vs detected_at）
        ↓
savalet-index（增量分块、FTS5 + 轻量向量更新，staging 切换防止半成品污染）
        ↓
标记受影响目录及祖先为 dirty subtree → 通知 TS 控制面按需编译画像
```

- **双时态设计**（借鉴 Graphiti）：`ChangeRecord` 同时记录 **文件/文章自身的时间（`source_time`，如 frontmatter 的发布/更新时间或文件 mtime）** 与 **系统发现变更的时间（`detected_at`）**，避免全量重扫把旧文章误当“今日新发布”。
- **结构化切分与 `#docid` 切片**（借鉴 QMD）：每个已索引文档拥有稳定短标识与行号偏移，模型和外部 MCP 可通过 `start_line` / `end_line` 精准续读，无需一次拉取整篇万字长文。

### 2. 三类画像的独立编译与消费

- **`corpus_profile`（`profile-corpus`）**：仅对标为 `dirty` 的目录及祖先按需重算；派生生成根/目录级 `LIBRARY.md`（人机可读 L0 导航视图），并保留独立的用户手工备注区块（`override`）不被覆盖；内置定期 **Lint** 任务检查死链、已删除残留与过期版本指纹。
- **`change_profile`（`profile-corpus`）**：按时间窗口聚合双时态 `ChangeRecord`，标注尚未完成索引的待处理项，支撑 `DIRECT_QUERY` 零模型回答。
- **`user_profile`（`profile-user`）**：
  - **作用域隔离**：支持 `global`（本人跨工作区通用偏好）与 `workspace:<id>`（特定工作区局部偏好），查询时按“工作区覆盖全局”合并，**公开访客永远读取空集**。
  - **双轨沉淀**：主人显式陈述（“以后回答用简洁条目”）直接记为 `active`；会话结束后由快模型异步/空闲时提炼的隐式习惯先记为 `draft` 并绑定 `source_session_id` 与证据原话，待主人经 CLI 或 Web 控制台一键确认或驳回。
  - **双轨导出**：支持导出为标准 JSON 与结构化 Markdown（可直接拼入其他 Agent 的 `AGENTS.md` / `CLAUDE.md`），并通过 `apps/mcp-server` 提供只读工具供外部 Agent 实时查询。

---

## 内置插件与扩展边界

首版插件全部位于 `plugins/`，通过 `plugin-host` 声明 `PluginManifest`（提供哪些路由、工具与 Hook），由管理员在配置文件中启停：

- **`blog-public`**：InfBlog 文章/`/feed.xml` 解析增强、URL 到文章 ID 映射、公开访客问答工具（`blog.search`、`blog.read`、`blog.recent`）。
- **`local-notes`**：面向本地工作区主人的受控笔记/备注创建与追加工具（必须命中 `policy-core` 的 `APPROVAL_REQUIRED` 审批流）。

停用插件时，`plugin-host` 同步注销其注册的工具与监听 Hook；任何插件无法禁用 `policy-core`、`savalet-security`、审计日志或预算熔断。

---

## 双版本部署与外部 Harness 互联（第三波次）

### 1. 本地版（`local`）与服务器版（`server`）运行拓扑

- **本地桌面版（`deployment.mode: "local"`）**：由 Tauri 2 桌面壳或 `pnpm start` 在启动时自动生成随机本机会话密钥（仅存内存，不写盘、不入 Git），前端通过本机直连鉴权自动进入主人工作台，免去每次手填 Token；
- **服务器部署版（`deployment.mode: "server"`）**：`app-server` 监听 `127.0.0.1:8787`，对外由 Nginx/Caddy 终止 HTTPS。公开访客零配置访问 `blog-public`；主人远程管理通过 `POST /api/auth/login` 或私有入口换取带签名的 `HttpOnly + SameSite=Lax` 持久会话 Cookie，实现后续自动鉴权；同时在 `server` 模式下默认仍拒绝任何未携带有效 Cookie 或 Bearer Token 的管理请求。

### 2. 面向外部 Agent Harness 的高性能协作层

外部编码/对话 Agent（OpenCode、Claude Code、Codex、DeepSeekHarness、Hermes、Antigravity、ZCode 等）可通过三种零侵入方式接入同一个常驻 `savaletd`：

1. **MCP stdio**（本机单机直连）：通过 `savalet-mcp` 启动轻量 JSON-RPC 适配进程；
2. **MCP Streamable HTTP**（`POST /mcp`，Bearer Token 鉴权）：多客户端与远端环境共享同一个常驻 `app-server` + `savaletd`，零冷启动；
3. **轻量 Context API（`POST /api/context/brief`）+ 通用 `skills/savalet-context/SKILL.md`**：适合希望进一步减少 MCP 工具 Schema Token 占用的客户端，单次调用即可拿回带出处与画像的精炼 Markdown 上下文包。
