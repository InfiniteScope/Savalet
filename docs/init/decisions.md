# 设计决定与待决问题

本页按编号保留决策演变。D012 的写入范围与审批例外见 D028–D030，D019 的大纲与批注扩展见 D023、D024。编号不代表实现或验证完成。

- **已接受**：适用条款指导开发，修改需明确审定并同步相关文档；
- **待验证**：需要通过对照评测验证效果，不能预设结论；
- **待决定**：仍有多个选项，确定方案后再更新状态。

## 已接受

### D001：项目名称

项目使用 **Savalet**，中文名 **知侍**。名字由 Savoir（知识）与 Valet（贴身管家）组合而来。

### D002：首版双场景（修订）

首版 MVP 同时面向两个受控场景：**InfBlog 公开博客** 与 **本机多个受控工作区目录**（如博客副本、代码仓库、个人笔记库）。首版**不**接管整个用户家目录，也**不**包含服务器运维能力。

### D003：独立高性能混合架构（修订）

为突出“高速、高性能、低 Token 消费、快响应”并严格守住安全核心边界（`D011`），项目**不直接运行在 DeepSeek Harness（DSH）插件容器内**，也不强绑定 `dsh-knowledge` 插件包，而是采用 **Rust 数据面 + TypeScript 控制面** 的独立混合架构：

- Rust 常驻守护进程（`savaletd`）负责文件扫描、OS 级监听、SQLite FTS5 / 轻量向量混合检索、行号切片原文读取与路径边界硬校验；
- TypeScript 编排层通过本地 IPC 调用 Rust 服务，并借鉴 `dsh-knowledge`、QMD 的检索切片经验，确保全栈可控、低开销与清晰解耦。

### D004：画像与原文分工

目录画像与用户画像负责导航、归纳与偏好约束，具体知识事实仍需回到原文 `Evidence`。画像必须带有作用域、来源引用、生成时间和内容版本。

### D005：三类画像严格分开且首版纳入局部用户画像（修订）

目录画像（`corpus_profile`）、变化记录（`change_profile`）和用户局部画像（`user_profile`）必须在存储、生成与权限上彻底分开。

首版 **三类全部落地**，其中重点打通**按工作区/全局作用域隔离、可跨工作区导出的局部 `user_profile`**：

- 显式偏好与纠正直接生效，隐式推断偏好先写入待确认草稿（附来源会话）；
- 同时提供**静态 JSON / Markdown 导出**与**只读 MCP Server 接口**供其他 Agent 拉取；
- 对公开访客（`blog-public`）完全不可见。

### D006：`LIBRARY.md` 是生成视图

`LIBRARY.md` 用于人和 Agent 快速导航，从结构化清单和目录画像编译生成，不是唯一事实来源。人工补充说明需单独保存，避免重新生成时被覆盖。

### D007：不使用模型授予权限

身份和权限完全由普通程序检查，不在请求前增加“让模型判断是否越权”的环节；每次工具调用前都必须对具体目标和参数执行策略判定。

### D008：URL 和本地路径表示当前位置

网页端携带当前 `page_url`，本地端携带当前 `workspace_path` / `workspace_id`，仅用于理解用户正在查看的位置，不是身份凭证，也不能扩大 `visible_scopes`。

### D009：确定性快捷路径与双档模型调度

简单问题（时间、标签、统计、清单）走 `DIRECT_QUERY`，**0 次模型调用**毫秒直出；局部问题走 `LOCAL_RAG` 单次检索+切片续读；复杂问题才进入带预算上限的 `AGENT_LOOP`。

模型网关采用 **OpenAI-compatible 双档路由**：轻量快模型负责文档卡片摘要、隐式 `user_profile` 草稿提炼与规则兜底路由；主模型仅负责复杂归纳与多步推理，并结合前缀缓存排序压缩 Token。

### D010：首版插件来源与开关

只支持官方内置插件（含 `plugins/` 与宿主提供的能力），由管理员在配置或本地控制台中启用或停用，不开发第三方插件市场。增删插件代码可要求重启生效（原 `O004` 已定型）。

### D011：安全能力不可被插件关闭

身份确认、会话隔离、路径规范化与逃逸检查（Rust `savalet-security`）、权限判定（TS `policy-core`）、默认拒绝、审计日志、请求取消与预算熔断保留在核心，任何插件不能绕过或关闭。

### D012：双轨读写权限边界（修订）

- **公开访客端**：严格只读，仅能访问 `blog-public` 范围；
- **本地主人端**：支持在特定笔记/备注文件上执行**逐次人工确认（`APPROVAL_REQUIRED`）后的受控写入**；首版仍**禁止删除文件与执行任意 Shell 命令**。

### D013：面向可维护性的模块化仓库结构

项目采用高内聚、低耦合的严格分层结构：Rust 数据面（`crates/*`）、TypeScript 控制面（`packages/*`）、内置插件（`plugins/*`）与多端入口（`apps/*`）各自持有明确边界与单向依赖，禁止跨层私自访问内部数据库或绕过 `orchestrator` / `policy-core`。

### D014：轻量化联网实现

`WEB_SEARCH` 参考 OpenCode `webfetch` 等轻量实现，不强制依赖单独付费搜索 API（同时保留可选配置接口），必须内置防 SSRF（屏蔽内网/环回地址）、超时与正文体积截断、HTML 转 Markdown 清洗，并将结果显式标记为不可信站外来源。

### D016：双版本交付形态与自动鉴权边界（第三波次）

为兼顾个人电脑开箱即用与服务器长期在线托管，Savalet 区分两种运行模式（`deployment.mode: "local" | "server"`）并共享同一套核心服务与现代 WebUI：

- **本地版（`local`）**：启动器在缺少主人令牌时生成临时令牌，保留在服务进程环境中。前端通过直连回环请求由服务端签发会话 Cookie，详见[接口 §13](interface-contracts.md)。
- **服务器版（`server`）**：公开访客继续免登录只读访问 `blog-public`；主人远程管理通过主人令牌登录换取 `HttpOnly + SameSite=Lax`（HTTPS 下附 `Secure`）的 HMAC 签名持久会话 Cookie，后续访问自动鉴权免再手填 Token；外部脚本与远端 MCP 客户端继续使用 `Authorization: Bearer <token>` 自动鉴权。

### D017：Tauri 2 桌面壳与“现代数字书斋”WebUI（第三波次）

- 前端采用 **Vite + React + Tailwind CSS** 构建“现代数字书斋”风格（暖白 / 深墨双主题、Markdown 与代码高亮、引用角标 `[ev_xxx]` 悬停预览与证据抽屉、克制流畅的微动效），构建产物仍由 `@savalet/app-server` 按静态文件白名单同源托管，维持严格 CSP（禁止 `eval` 与内联脚本）与防目录穿越；
- 本地桌面版采用 **Tauri 2**（Rust 原生窗口与系统托盘），自动托管 `savaletd`、回环 Embedding 桥与内嵌 `app-server`，与服务器版共用同一套前端，不维护两套 UI 代码。

### D018：Savalet 双语境系统提示词与人文表达风格（第三波次）

系统提示词在保持前缀缓存友好（`PromptEnvelope` 静态前缀在前）与零幻觉硬约束（不得编造 `evidence_id` 或路径）的前提下，明确塑造 Savalet（知侍）的专属风格：

- **融合“双语境分寸感 + 技术同好高密度锐度 + 研究员结构化脉络 + 克制的人文温度”**；
- 面向 **公开访客（`guest`）**：温润克制、像博主的书房导览，帮助快速抓住文章主旨与上下文脉络；
- 面向 **本地主人（`owner`）**：干练直给、先结论后依据、善于点出不同笔记/代码间的关联与潜在盲区，文字自然有温度而非僵硬模板。

### D019：高性能、非侵入跨 Agent Harness 协作协议（第三波次）

为使 OpenCode、Claude Code、Codex、DeepSeekHarness、Hermes、Antigravity、ZCode 等外部 Agent Harness 以**极低 Token 占用、极少交互轮次、零源码侵入**的方式复用 Savalet 的知识库与用户画像：

- **压缩工具表与交互轮次**：提供单次复合上下文打包接口 **`savalet_brief`**（以及对应轻量 HTTP 接口 `POST /api/context/brief`），一次调用完成混合检索、按 Token 预算裁剪证据、可选拼接生效的 `user_profile` 摘要，替代多轮 `list -> search -> slice -> profile` 往返；
- **读为主 + 受控草稿回流**：首批提供简报、切片、画像读取和画像草稿提交，保留检索兼容入口。现行工具见[接口 §14](interface-contracts.md#agent-interop)；外部 Agent 提交的偏好只能以 `status: "draft"` 写入待审队列，绝不允许直接写本地文件或跳过人工确认激活画像；
- **双传输 + 零侵入一键接入**：同时支持 **MCP stdio**（本机客户端零配置拉起，复用同一常驻 `savaletd`）与 **MCP Streamable HTTP**（`POST /mcp` + Bearer Token，远程与多客户端共享同一常驻实例零冷启动），并配套通用 `skills/savalet-context/SKILL.md` 与 `savalet integrate` 一键配置生成命令。

### D020：富文档多格式解析与解析产物持久化架构（方案二）

为使论文（PDF）、办公文档（DOCX / PPTX / XLSX）、电子书（EPUB）、Notebook（IPYNB）与网页（HTML）完整纳入 Savalet 的分块检索、原文切片取证与知识归纳流程，同时守住“Rust 数据面零公网/零外部密钥、安全边界不可绕过、开箱即用”的底线，确定以下多格式解析方案：

- **双档体积上限与扩展名支持**：纯文本/代码类文件维持 `4 MiB` 默认上限；富文档（`.pdf` / `.docx` / `.pptx` / `.xlsx` / `.epub` / `.ipynb` / `.html`）默认上限放宽至 **`64 MiB`**，覆盖中大型学术论文与课件；
- **纯本机回环解析桥（复用 `127.0.0.1:8789`）**：Rust 数据面先完成规范化路径、工作区边界、软链接与 `blake3` 哈希校验，再仅向本机回环 `POST /parse` 投递字节流；解析进程严格隔离在 Node 控制面：
  - **PDF 默认内置零外部依赖引擎**：借鉴 `dsh-knowledge` 实践，使用 `pdfjs-dist`（附带 CJK `cmaps`）在独立 `worker_threads` 线程内执行，带坐标行重组、双栏学术论文阅读顺序还原、`## Page N` 页标与硬超时防卡死；无文字层的扫描版 PDF 优雅降级为 `skipped` 并记录清晰提示；
  - **Office / EPUB / Notebook / HTML**：`docx` 走 `mammoth`，`pptx` / `xlsx` / `epub` 走 `jszip`（带 `256 MiB` 解压体积上限防 Zip Bomb、严格数字序与共享字符串表拼接），`ipynb` 提取 Markdown + 代码单元（跳过内嵌大图），`html` 结构化转 Markdown；文本回退支持 UTF-8 与 `GB18030` 自动识别；
  - **可选高精度外挂接口**：配置 `document_parser.provider` 支持 `builtin`（默认）| `mineru-local` | `mineru-cloud`；仅在主人显式配置时调用 MinerU，失败时自动回退内置解析并记录告警日志，绝不默认向任何外部云端上传本地文档；
- **SQLite 解析产物缓存（`parsed_documents`）**：将解析后的结构化文本按 `(file_id, content_hash, parser_fingerprint)` 持久化到 SQLite，并在 `index.slice` 取证时复核磁盘 `blake3` 哈希与规范化路径后直接按行切片返回，既保证证据行号与 `## Page N` 稳定可溯，又避免增量扫描重复解析。

### D021：会话持久化与三层非破坏式上下文压缩架构

为支持长程多轮问答、刷新无损恢复、高比例 Prompt Cache 复用与可控 Token 开销，确定以下会话与上下文管理架构：

- **非破坏式全量落盘（仅主人私密隔离）**：`owner` 会话完整保存原始消息、思考过程、工具轨迹、证据摘要与压缩检查点至本机 `.savalet/data/sessions/`（原子写盘、严格 ID 白名单校验）；公开访客（`guest`）绝不落盘、绝不读取任何主人历史会话；
- **第 1 层：观测遮蔽（Observation Masking，0 模型成本）**：过往历史轮次进入模型上下文时只携带干净的「用户问题 + 助手最终回答 + 紧凑引用指针（`[ev_xxx] doc_id / 路径 / 行号`）」，剥离历史轮次中的大段原文切片与冗余工具 JSON，本轮新检索证据照常完整提供；
- **第 2 层：锯齿形检查点压缩（Checkpoint Summary + 最近原文尾窗）**：
  - 默认自动触发阈值为 **`64k` tokens**，并允许用户在配置或前端界面中按需调节（`16k`–`128k`，预置 `32k / 48k / 64k / 96k / 128k`）；
  - 未达阈值前历史消息只追加不改写前缀，持续复用模型服务商的前缀缓存（Prompt Cache）；触达阈值或用户手动触发时，原文保留最近 `4–6` 轮尾窗（至多 `16k` tokens），将更早历史交由 `fast` 档模型压缩为固定 4 段结构化检查点摘要（讨论主题与目标 / 已确认结论与文档指针 / 用户偏好与约束 / 待跟进问题），回落至约 `12k–16k` tokens 后继续追加；
- **第 3 层：确定性降级与证据诚实**：摘要模型不可用或超时时自动降级为确定性尾窗与文档指针摘要；压缩摘要显式标注为历史对话记忆，不得替代本轮真实取证证据，终审仍仅认可真实 `evidence_id`。

### D022：径向层次知识地图「图谱（Knowledge Atlas）」与公开只读 `/atlas` 视图

为让用户以高辨识度、直观可控的方式总览本地知识库主题全貌，并在服务器部署时向访客提供只读知识导览，确立以下「图谱」模块架构：

- **径向同心圆层次结构（非三元组实体图谱）**：由内向外按层级展开为 **L0 视野中心 → L1 一级领域/分区 → L2 核心专题/目录 → L3 具体文档 → L4 交叉概念标签 `#tag`**；采用确定性径向扇区树布局（12 点钟预留纵轴刻度走廊防标签叠压）保证每次打开方位稳定；支持跨全部分区聚合、单分区聚合与任意 L1/L2 节点下钻为中心；
- **多视图模式与优雅降级**：支持 **语义主题（默认）/ 分区结构（0 LLM 成本）/ 分区+语义混合** 三种视图自由切换；未配置模型、网络异常或额度熔断时自动无缝降级为确定性启发式聚类，绝不白屏；
- **双级自动增量维护与人工策展保留**：目录扫描/增删根目录后异步去抖增量同步（仅将新增/变更文档的轻量卡片交由 `fast` 档归类，存量未改动文档 0 重复消耗），并支持手动「增量更新」与「重新归纳」；主人手动重命名与钉选节点独立落盘至 `overrides`，全量重归纳时按核心文档集合 Jaccard 相似度（≥ 0.5）无损迁回；
- **公开只读 URL（`/atlas`）物理强隔离与防刷护栏**：服务器开放 `/atlas` 独立只读页面及 `/api/atlas`、`/api/atlas/document` 限流只读接口，硬编码 `visible_scopes = ["blog-public"]`，读取独立编译的 `public-blog.semantic.json` 与 `overrides.public.json`（绝不对主人全局图谱做前端过滤）；访客访问绝不触发在线 LLM 编译，仅消费已缓存公开图谱或零成本确定性图谱；前端全链路维持零内联 `style` 严格 CSP。

### D023：分层文档导航（L0 概览 → L1 章节树 → L2 行号切片）

为解决长论文（PDF）、结构化笔记（Markdown）与大型源码文件在传统平铺 RAG 下难以全局定位与逐章精读的问题，引入分层文档导航体系：

- **默认 0-LLM 确定性结构解析**：在 `@savalet/contracts` 中实现统一确定性解析器（Markdown ATX 标题层级 / 学术 PDF 章节编号、`Abstract`–`References`、`第X章` 及 `## Page N` 页标 / 源码顶层函数、类、结构体与 trait 符号），每个 L1 节点携带精确 1-based `start_line..end_line`、字符数与首句预览；同时支持常驻 `savaletd` 与无守护进程离线只读 SQLite 直读；
- **用户可选快模型章节摘要增强**：在全局 RAG 设置中提供 `outline_llm_summary_enabled`（默认关闭，0 额外 Token 消耗）与单篇按需「AI 补全摘要」触发；调用 `fast` 档模型生成 L0 概览与 L1 章节一句话摘要，按 `(doc_id, content_hash)` 持久化缓存，源文件哈希变更时自动失效；
- **全端统一暴露**：同步提供 CLI `savalet outline <doc_id>`、只读 MCP 工具 `savalet_get_outline`、内部 `AGENT_LOOP` 工具 `document.outline` 及 WebUI 文档阅读器内可点击跳转的章节大纲树。

### D024：跨 Agent 独立知识批注层与内容漂移检测

为让在 Antigravity、Claude Code、OpenCode、Codex 等不同外部 Agent 中沉淀的论文笔记、踩坑经验与架构理解跨端复利，引入独立于原文件的知识批注层（`@savalet/annotations`）：

- **绝不修改原文件**：所有批注独立存储在 `<data_dir>/annotations.sqlite`（Node 24 原生 `node:sqlite`，与 `savalet.sqlite` 物理分离，支持在线与离线 CLI/MCP 读写），绝不向用户的 PDF、源码或笔记原文件写入任何字节；
- **受控审阅与信任开关**：
  - 主人在 WebUI 手动创建的批注直接 `active` 生效；
  - 外部 Agent 通过 `savalet_propose_annotation` 或 `savalet annotate` 提交的批注**默认**进入 `draft` 待审队列（`origin: "agent_draft"`），需主人在 WebUI 审阅批准后生效；
  - 仅在本地主人模式下，主人在设置中心「安全与权限」显式开启 `auto_approve_local_agent_annotations`（默认关闭）后，允许受信任的本机外部 Agent 批注免审直接 `active`（标 `origin: "agent_auto"`，可随时在 WebUI 一键退回、编辑或归档）；公开访客永远禁止写入批注；
- **可见性隔离**：批注默认 `visibility: "owner-private"` 仅主人可见；仅当源文档位于 `blog-public` 且主人显式将已生效批注设为公开时，访客方可只读看到该条勘误/注脚；
- **自动漂移检测与检索浮现**：每条批注绑定源文档 `source_content_hash`，检索（`savalet_brief`、`savalet_get_outline`、`savalet_slice_evidence` 与 WebUI `LOCAL_RAG`）命中对应文档时自动浮现生效批注；若源文档当前 `content_hash` 发生变化自动标记 `drift_status: "stale"`（标黄提示「原文已更新·可能过时」），主人复核后可一键「核实仍有效」同步最新哈希。

### D025：一键本机 Agent 无损接入向导（仅本地版）

为消除用户手改 JSON/TOML 配置文件的门槛，同时保证零误伤用户已有配置：

- **本地模式硬门禁与白名单路径**：仅 `deployment.mode === "local"` 且已鉴权主人可用（服务器版固定返回 `403 LOCAL_ONLY`）；后端仅允许探测与写入硬编码白名单内的本机主流 Agent 配置路径（Antigravity、Claude Code、OpenCode、Codex、Kimi Code、DeepSeek Harness），绝不接受前端传入任意目标路径；
- **先预览、自动备份、无损合并**：支持 `CLI + Skill（零后台）` 与 `MCP stdio（离线直读兜底）` 双选；写入前必先返回逐文件 diff 预览，修改任何既有文件前自动生成时间戳备份 `<file>.savalet-bak.<timestamp>`，仅增改 `savalet` 条目而不覆盖用户其他 MCP 服务或配置。

### D026：时间与目录骨架感知、证据校准与对话指正

本地证据按修订哈希补齐源时间和索引时间，存在多版本或勘误批注时提示优先核对当前版本。多步研读按有效可见范围提供有界的目录骨架，配合分层大纲定位原文。程序依据召回分数与主题重合度判断证据强弱，WebUI 显示弱参考提示。主人可在对话中提交结构化指正，理解或时效性错误形成勘误批注，风格和术语指正进入画像草稿，漏召回问题进入召回错题本。

### D027：官方内置插件控制面与跨 Agent 驾驶舱

管理员可在设置中心热启停官方内置插件，工具与 Hook 随开关即时注册或撤销，管理员设置持久化并优先于配置文件。跨 Agent 驾驶舱汇总近期调用、待审回流和分区信息，提供有明确作用域的启动上下文供复制到原生终端。终端坞 `harness-dock` 仅为阶段二 Tauri 桌面端规划能力，Web 与服务器版本禁止启用。核心工具继续遵循零 Shell、零文件删除边界。

### D028：Pi 启发的研读插件与经过 Diff 确认的笔记修订

官方插件 `@savalet/plugin-research-agent` 默认关闭。研读工具按可见范围定位大纲并切片取证，公开访客仅能访问 `blog-public`。知识批注由主人发起，进入独立批注库的待审草稿队列。笔记修订只在本地部署向主人提出，由 WebUI 展示精确文本差异并逐次确认。确认后再次检查权限与 Rust 路径校验，确认文本仍唯一匹配，自动保存 `.savalet-bak.<timestamp>` 备份后原子替换原文件。工具调用阶段只读取受控笔记并生成差异。

### D029：双层工作区写策略与本地主人可选自动写入（Auto/Bypass）模式

本地部署采用「默认笔记产出区（`ws_local_notes`，可自定义安全路径）+ 原位挂载目录默认只读、按需开启受控可写」的双层模型；每个对话支持在输入框外部独立绑定工作区并由服务端 `SessionSettings.default_partition_id` 记忆新建对话默认值。权限模式在默认 `controlled_write`（逐次确认）与 `read_only` 之外，仅面向直连回环的本地主人提供显式选用的 `auto_write`（自动写入 · Auto / Bypass）模式：免去每次弹窗确认，但 `policy-core` 与 Rust 路径校验保持不变，仍严格限定已授权可写目录内的 `.md/.markdown/.txt` 笔记、修订强制保留 `.savalet-bak.<timestamp>` 备份并完整记入审计日志，绝不允许公开访客、服务器部署或代理请求触发，且零 Shell、零文件删除红线不变。

### D030：Chat/Work 双模式、自由工作目录按需入库、受控源码写入与桌面端 Scheme A 执行闭环

为兼顾日常轻快问答与接近 PiAgent 的受控工作台能力，同时不破坏公网 Web 版的零 Shell 安全红线，确立以下升级决定：

- **Chat / Work 双交互模式与自动升档**：本地/在线主人可在 `Chat`（轻快问答、默认）与 `Work`（直通受控工具循环）间一键切换；`Chat` 模式下附带轻量 `switch_to_work` 探针，模型判断需要查目录、读未召回文件或写文件时当轮无缝临时升档至 `Work` 执行（公开访客锁定 `Chat`，`strict_grounding` 严格拦截无证据文本）。
- **「知识库挂载」与「聊天自由工作目录」分离**：
  - 右侧「知识库」入口挂载的目录仍默认「入库建索引（`deep-index`）+ 默认只读」，保护长期资料库；
  - 聊天输入框旁「工作区浮层」快速挂载的本机目录（`POST /api/admin/workspaces/quick-attach`）面向即时干活：**默认可读可写（`allow_owner_write: true`）且默认仅作为工作目录不入长期索引（`default_depth: "catalog-only"`，零向量消耗、不污染全部知识库检索）**，由用户通过显式选项决定是否「同时加入长期知识库并建立索引（`index_into_kb: true`）」。路径红线（禁磁盘根、家目录及其祖先、系统与敏感目录、符号链接逃逸、`blog-public` 重叠）保持不变。
- **受控写入与修订扩展至安全纯文本源码/数据文件**：
  - Rust `savalet-security`、`@savalet/plugin-local-notes` 与 `@savalet/plugin-research-agent` 统一同步扩展受控纯文本白名单，在 `.md/.markdown/.txt` 之外允许常见源码与结构化纯文本（`.py/.ts/.tsx/.js/.jsx/.mjs/.cjs/.rs/.go/.c/.h/.cpp/.hpp/.java/.json/.yaml/.yml/.toml/.csv/.tsv/.sql/.html/.css/.scss/.xml/.svg/.tex/.ini/.cfg/.sh/.ps1/.bat`）；
  - 硬拦截 `.env` / 密钥 / 二进制 / 敏感目录与任何文件删除；修订强制保留 `.savalet-bak.<timestamp>` 备份并记入审计日志。
- **直读/列目录工具补齐（Pi 风格轻量能力）**：为已鉴权主人在 `Work` 模式提供受 `savalet-security` 校验的 `workspace.list_files` 与 `workspace.read_file`，让未入库工作目录（`catalog-only`）也能被即时浏览与按行精读。
- **阶段二 Tauri 2 桌面端专属能力（方案 A，仅本地桌面宿主进程启用，Web/公网版物理禁用）**：
  - `apps/desktop`（Tauri 2）托管本地 `savaletd` + `server` 进程并通过启动期随机桌面桥接令牌向 `server` 证明桌面宿主身份；
  - 内置官方插件 `harness-dock`：基于 Rust `portable-pty` 的多标签轻量终端坞，支持在当前工作区直接启动外部 CLI Agent（Claude Code / Codex / OpenCode / Kimi Code / DeepSeek Harness）；
  - 内置官方插件 `desktop-verifier`（默认关闭、仅桌面宿主可用）：白名单只允许受限脚本验证器（`python -I -B`、`node`、`node --test`、`cargo test`），无任意 Shell 字符串执行、剥离密钥环境变量、强超时（≤ 30s）与输出上限，且**每次执行强制人工确认（不可被 `auto_write` 绕过）**。

### D031：以用户为中心的外部知识、记忆与主动发现

Savalet 为用户及其选择的 Agent 持续提供个人知识、历史偏好与经验。优先本地处理、低常驻开销、少量按需上下文和可迁移的记忆。用户可以检查、纠正与控制回流。内置 Agent、桌面终端属于可选能力，不应成为外部接入前提。TUI 是候选入口。

主动发现根据确认的兴趣筛选公开资料。推荐池与正式知识库分离，默认不联网订阅，不自动写入画像或工作区。优先程序化匹配，保留来源与推荐理由。首版行为和后续验证见[个人知识与发现](../discovery.md)。

## 待验证

### V001：目录画像是否带来足够收益

需要与不带画像的平铺混合 RAG 对照比较局部召回、整体主题覆盖、引用正确率、模型 Token 成本与响应延迟。

### V002：增量画像更新方式

验证基于内容哈希与受影响祖先（dirty subtree）的增量编译是否足够低延迟、低成本，同时防止过期摘要冒充当前事实。

### V003：规则路由覆盖率与双档模型收益

记录确定性规则覆盖请求的比例，验证“0 调用直出 + 快模型兜底/提炼 + 主模型综合”在真实请求上的端到端延迟与成本收益。

## 待决定

### O005：开源许可证（已决定）

自 0.2.0 Beta 起，Savalet 自研代码统一采用 [Apache-2.0](../../LICENSE)，便于不同 Agent、插件和商业客户端集成。已有授权继续有效。第三方组件与转载资料保留各自的许可，分发清单见[第三方声明](../../THIRD_PARTY_NOTICES.md)。

### O006：可选的公开服务部署

对外提供访客服务时，部署者应按需配置反向代理、请求限流和用量预算。参见[部署说明](../usage-and-deploy.md)。
