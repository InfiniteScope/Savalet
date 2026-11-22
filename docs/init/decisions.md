# 设计决定与待决问题

本文记录项目当前决定。状态分为：

- **已接受**：开发应按此执行，修改需要指挥者批准并同步更新相关文档；
- **待验证**：需要通过对照评测验证效果，不能预设结论；
- **待决定**：仍存在多种工程选择，由指挥者在对应阶段前明确。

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

只支持仓库内置插件（位于 `plugins/`），由管理员在配置或本地控制台中启用或停用，不开发第三方插件市场。增删插件代码可要求重启生效（原 `O004` 已定型）。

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

- **本地版（`local`）**：配合 Tauri 2 轻量桌面壳运行，由启动器/桌面壳自动生成随机本机会话密钥并注入内嵌前端与本机网关（严守 `127.0.0.1` 直连回环约束），主人无需每次手动输入 Token，开箱即用；
- **服务器版（`server`）**：公开访客继续免登录只读访问 `blog-public`；主人远程管理通过首次登录或一次性私有入口链接自动换取 `HttpOnly + SameSite=Lax`（HTTPS 下附 `Secure`）的 HMAC 签名持久会话 Cookie，后续访问自动鉴权免再手填 Token；外部脚本与远端 MCP 客户端继续使用 `Authorization: Bearer <token>` 自动鉴权。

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
- **读为主 + 受控草稿回流**：对外暴露 4 个高频极简 MCP 工具（`savalet_brief`、`savalet_slice_evidence`、`savalet_get_user_profile`、`savalet_propose_profile_draft`，并保留 `savalet_search_evidence` 向后兼容）；外部 Agent 提交的偏好只能以 `status: "draft"` 写入待审队列，绝不允许直接写本地文件或跳过人工确认激活画像；
- **双传输 + 零侵入一键接入**：同时支持 **MCP stdio**（本机客户端零配置拉起，复用同一常驻 `savaletd`）与 **MCP Streamable HTTP**（`POST /mcp` + Bearer Token，远程与多客户端共享同一常驻实例零冷启动），并配套通用 `skills/savalet-context/SKILL.md` 与 `savalet integrate` 一键配置生成命令。

### D020：富文档多格式解析与解析产物持久化架构（方案二）

为使论文（PDF）、办公文档（DOCX / PPTX / XLSX）、电子书（EPUB）、Notebook（IPYNB）与网页（HTML）完整纳入 Savalet 的分块检索、原文切片取证与知识归纳流程，同时守住“Rust 数据面零公网/零外部密钥、安全边界不可绕过、开箱即用”的底线，确定以下多格式解析方案：

- **双档体积上限与扩展名支持**：纯文本/代码类文件维持 `4 MiB` 默认上限；富文档（`.pdf` / `.docx` / `.pptx` / `.xlsx` / `.epub` / `.ipynb` / `.html`）默认上限放宽至 **`64 MiB`**，覆盖中大型学术论文与课件；
- **纯本机回环解析桥（复用 `127.0.0.1:8789`）**：Rust 数据面先完成规范化路径、工作区边界、软链接与 `blake3` 哈希校验，再仅向本机回环 `POST /parse` 投递字节流；解析进程严格隔离在 Node 控制面：
  - **PDF 默认内置零外部依赖引擎**：借鉴 `dsh-knowledge` 实践，使用 `pdfjs-dist`（附带 CJK `cmaps`）在独立 `worker_threads` 线程内执行，带坐标行重组、双栏学术论文阅读顺序还原、`## Page N` 页标与硬超时防卡死；无文字层的扫描版 PDF 优雅降级为 `skipped` 并记录清晰提示；
  - **Office / EPUB / Notebook / HTML**：`docx` 走 `mammoth`，`pptx` / `xlsx` / `epub` 走 `jszip`（带 `256 MiB` 解压体积上限防 Zip Bomb、严格数字序与共享字符串表拼接），`ipynb` 提取 Markdown + 代码单元（跳过内嵌大图），`html` 结构化转 Markdown；文本回退支持 UTF-8 与 `GB18030` 自动识别；
  - **可选高精度外挂接口**：配置 `document_parser.provider` 支持 `builtin`（默认）| `mineru-local` | `mineru-cloud`；仅在主人显式配置时调用 MinerU，失败时自动回退内置解析并记录告警日志，绝不默认向任何外部云端上传本地文档；
- **SQLite 解析产物缓存（`parsed_documents`）**：将解析后的结构化文本按 `(file_id, content_hash, parser_fingerprint)` 持久化到 SQLite，并在 `index.slice` 取证时复核磁盘 `blake3` 哈希与规范化路径后直接按行切片返回，既保证证据行号与 `## Page N` 稳定可溯，又避免增量扫描重复解析。

## 待验证

### V001：目录画像是否带来足够收益

需要与不带画像的平铺混合 RAG 对照比较局部召回、整体主题覆盖、引用正确率、模型 Token 成本与响应延迟。

### V002：增量画像更新方式

验证基于内容哈希与受影响祖先（dirty subtree）的增量编译是否足够低延迟、低成本，同时防止过期摘要冒充当前事实。

### V003：规则路由覆盖率与双档模型收益

记录确定性规则覆盖请求的比例，验证“0 调用直出 + 快模型兜底/提炼 + 主模型综合”在真实请求上的端到端延迟与成本收益。

## 待决定

### O005：开源许可证

在公开仓库前选定许可证（如 MIT / Apache-2.0），并检查引入的 Rust crate 与 Node 依赖许可证兼容性。

### O006：可选的公开服务部署

对外提供访客服务时，部署者应按需配置反向代理、请求限流和用量预算。
