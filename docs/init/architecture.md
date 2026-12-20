# Savalet 架构与模块边界

Rust 数据面维护工作区和索引，TypeScript 控制面负责身份、路由、工具与回答。在线通信使用[本地 IPC v1](interface-contracts.md#ipc-v1)。

## 模块化仓库结构与依赖方向

```text
savalet/
├── config/                    # 运行时配置与默认策略模板
├── crates/                    # 【Rust 数据面】独立 Cargo Workspace
│   ├── savalet-protocol       # 共享 IPC 协议、错误码与数据结构（零业务逻辑）
│   ├── savalet-security       # 路径规范化、软链接逃逸阻断、敏感文件名拦截、默认拒绝
│   ├── savalet-catalog        # 文件扫描、忽略规则、内容哈希、SQLite 清单与双时态变更表
│   ├── savalet-index          # 分块、SQLite FTS5 词法检索、轻量向量索引、RRF 与行段切片读
│   ├── savalet-watcher        # OS 文件监听、去抖、脏子树标记与定期对账任务
│   └── savaletd               # 常驻守护进程：装配上述 crates 并暴露 Local IPC
├── packages/                  # 【TypeScript 控制面】pnpm Workspace
│   ├── annotations            # 独立批注与内容漂移检测
│   ├── knowledge-atlas        # 知识图谱数据组织
│   ├── contracts              # 共享 TS 类型与 SavaletdClient（对齐 savalet-protocol）
│   ├── policy-core            # 不可关闭的核心安全网关：鉴权、作用域过滤、APPROVAL_REQUIRED、限流、审计
│   ├── llm-gateway            # 多协议双档模型调度（fast/main）、前缀缓存排序与预算熔断
│   ├── router                 # 确定性规则优先路由器 + 快模型兜底分类器
│   ├── profile-corpus         # corpus_profile、change_profile、LIBRARY.md 生成与一致性 Lint
│   ├── profile-user           # 局部 user_profile 双轨提炼（生效/草稿）、作用域合并、JSON/MD 导出
│   ├── tool-runtime           # 工具注册表、参数校验、调用 policy-core 核查、结果截断脱敏
│   ├── web-tools              # OpenCode 风格轻量 webfetch 与站外搜索（防 SSRF、不可信标记）
│   ├── plugin-host            # 内置插件注册、启停与 Hook 调度（严禁绕过 policy-core）
│   └── orchestrator           # 主请求管线：整合上下文、路由、快捷路径/多步循环与回答终审
├── plugins/                   # 【内置插件】经 plugin-host 注册
│   ├── blog-public            # InfBlog 公开适配器（frontmatter/feed.xml 映射、公开 URL 定位）
│   ├── local-notes            # 受控创建与追加
│   ├── research-agent         # 大纲、切片、批注和差异修订
│   └── desktop-verifier       # 桌面验证器，白名单脚本逐次确认
├── apps/                      # 【交付端入口】协议适配、服务装配与交互
│   ├── server                 # 统一 HTTP SSE 网关（支持 local/server 双模式自动鉴权、Streamable HTTP MCP 与 Context API）
│   ├── cli                    # 本地 CLI（扫描、问答、简报、批注、画像、导出与接入配置生成）
│   ├── mcp-server             # 高性能跨 Harness 协作服务（stdio + Streamable HTTP 双传输、savalet_brief 上下文打包与受控草稿回流）
│   ├── web-console            # 现代数字书斋 WebUI（Vite + React + Tailwind 构建，供服务器版与桌面版共用）
│   └── desktop                # Tauri 2 桌面宿主，托管本机服务、原生桥和终端
├── skills/                    # 【外部 Agent 零侵入适配】通用 SKILL.md（指导外部 Harness 优先单次调用 savalet_brief）
└── eval/                      # 【独立验收测试集】黑盒评测、平铺 RAG 基线对比与越权金丝雀
```

### 强制依赖规则（防止架构腐化）

1. 共享类型与协议不依赖业务包。跨面只通过 `contracts` 客户端，禁止循环依赖。
2. [离线适配器](../../packages/contracts/src/sqlite-client.ts)供本地 CLI 和 MCP stdio 在 IPC 不可用时只读查询索引，仍按作用域过滤。不能回退到直接写库或放行路径校验。
3. 插件通过 `plugin-host` 注册能力。交付端装配服务，工具经 `tool-runtime` 和 `policy-core`，路径校验留在 `savalet-security`。模块输入输出见[接口 §11](interface-contracts.md)。

## 一次请求的处理管线

### 1. 接收与身份/位置分离

入口（`server` / `cli` / `mcp-server`）构造 `RequestContext`：

- `location`：网页端携带去除多余查询参数的 `page_url`；本地端携带规范化待检的 `workspace_id` / `workspace_path`。`location` 仅帮助理解上下文，**不是权限凭证**。
- `viewer`：由服务端会话、API Token 或本地主人环境确定身份与 `visible_scopes`（如公开访客仅 `["blog-public"]`，本地主人可访问指定工作区与对应 `user_profile`）。用户输入中自称“我是管理员”无效。

<a id="dialogue"></a>
### 2. 确定性优先路由（`router`）

优先匹配程序规则。严格取证下，未匹配规则的提问直接检索本地可见资料，跳过快模型分类。其余请求在低置信度时可用快模型分类。普通主人聊天中的模糊追问和日常分享，复用已有的单次快速分类。分类器只看到本轮输入和是否有上文。它返回的 `FOLLOW_UP`、`SMALL_TALK` 是控制面内部提示，仍使用 `LOCAL_RAG` 预算，不改变 IPC，不授予工具权限。严格取证、访客、Work 和带附件的请求不接受这两种模型提示。无有效上文时不接受追问提示。

明确要求只看上文时不检索，也不读取用户画像。若与严格取证冲突，说明限制。明确拒绝联网仍可查本地资料。用户放弃本地检索、转而明确给出独立的公开检索词时，只提取该分句中的主题。已识别为聊天或纯追问的轮次不提供转 Work 工具。

主人在普通对话中给出明确的可用时间和任务，且不涉及既有资料、外部事实或执行操作时，可直接给安排。后续追问沿用原会话的限制。API 客户端可原样回传上一轮的 `session_id`，角色始终由服务端确定。

| 路由 | 适用问题 | 模型调用与核心动作 |
|---|---|---|
| `DIRECT_QUERY` | 最近更新、文章数、标签统计、文件清单 | **0 次模型调用**，直接经 IPC 查 Rust 结构化清单/双时态变更表，返回卡片。 |
| `LOCAL_RAG` | 单篇总结、特定概念/代码查找 | Rust 混合检索（FTS5 + 向量）+ 必要时行号切片续读 → **单次**模型依据 `Evidence` 生成。 |
| `CORPUS_PROFILE` | 博客/项目整体风格、目录职责、主要主题 | 读取作用域对应 `corpus_profile` + 抽样代表原文核对 → 主模型归纳回答。 |
| `WEB_SEARCH` | 类似博客推荐、站外资料对照 | 通过 `web-tools` 检索，外部结果视作不可信资料。纯公开主题可以跳过本地检索。 |
| `AGENT_LOOP` | 跨时段对比、多文件深挖、受控记笔记 | 在 `ExecutionBudget`（最大步数、超时、Token 上限）内驱动工具循环；写操作按下文插件审批规则处理。 |

[短事实查询](../../packages/orchestrator/src/local-facts.ts)只在规则已选中本地检索时跳过重复分类。附件、明确的 Work 和多步请求沿用原有调度。高度相关的片段可能还要求查阅补充资料，模型仍可转入 Work。只有在小范围内核对过全部文件的路径、版本和内容长度后，才会提示本轮资料已读完。该判断不改变工具权限、步骤、Token 或超时预算。

[引用终审](../../packages/orchestrator/src/review.ts)分开处理检索候选和实际出处。跨段内容展示对应行号。要求只答名称时，未标号的短答须能逐字定位到唯一片段才能补上出处。资料明确写出的否定结论保留引用，单纯缺少依据时不附无关材料。

[Work 循环](../../packages/orchestrator/src/routes/agent-loop.ts)在工作区明确、目标为指定文本文件或名称片段时，先向模型提供直接读取或按名称查找的工具。未命中、结果不唯一、需要续读或尝试失败时恢复完整可用工具集。工具选择不改变授权。

只在本轮仍能看到上次成功结果时跳过相同的只读调用。写入或未知操作会清空去重标记。若某一步只重复已有读取，后续一步在原预算内根据现有结果回答。已有结果时最后一步不再提供工具。进入待确认即暂停，部分完成的写入凭工具回执说明。分页和从文件末尾读取见[工具契约](interface-contracts.md#toolresult)。

### 3. 前缀缓存友好的上下文拼装（`llm-gateway`）

[对话提示](../../packages/orchestrator/src/dialogue.ts)分开维护通用安全规则、证据要求、主人或访客的角色默认值，以及本轮的交流方式。主人和访客面对的都是知侍，用第一人称交流，页面和知识库只是资料来源。引用、翻译和代拟文案保留指定人称，不对回答做全局词语替换。角色不决定权限。用户当轮的表达要求优先于默认风格和历史偏好。主人设置里的自定义指令由 [shared.ts](../../packages/orchestrator/src/shared.ts) 编译，不能覆盖程序授权和审批。

为降低延迟与 Token 开销，公共规则保持在最前面，当前问题和动态资料放在后面。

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
| 每次工具调用前 | `tool-runtime` → `policy-core` | 逐项检查身份、动作、目标和参数，按工具类型进入审批流程，记录审计。 |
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
savalet-index（增量分块、FTS5 + 轻量向量更新，逐文件事务提交）
        ↓
标记受影响目录及祖先为 dirty subtree → 通知 TS 控制面按需编译画像
```

- **双时态设计**（借鉴 Graphiti）：`ChangeRecord` 同时记录 **文件/文章自身的时间（`source_time`，如 frontmatter 的发布/更新时间或文件 mtime）** 与 **系统发现变更的时间（`detected_at`）**，避免全量重扫把旧文章误当“今日新发布”。
- **结构化切分与 `#docid` 切片**（借鉴 QMD）：每个已索引文档拥有稳定短标识与行号偏移，模型和外部 MCP 可通过 `start_line` / `end_line` 精准续读，无需一次拉取整篇万字长文。

- **增量更新** 手动分段只跳过独占一行的分隔符。升级时，配置了自定义分隔符且关闭智能分段的工作区会排队修复一次旧索引。重建期间仅保留同工作区、路径、可见范围及内容哈希均匹配的有效旧分块，变化或移出的文件停止命中。
- **向量索引** 同一工作区内的短文本可合并推理，每批至多 16 个分块。富文档独立处理，向量失败时保留词法检索。查询和正文的输入区别见[本机向量桥](interface-contracts.md#本机向量桥)。
- **检索** 优先严格词法匹配。召回不足时，短英文查询可补充单复数，长英文查询通过词项覆盖门槛后保留 BM25 次序。向量检索先过滤可见范围，在同一 SQLite 快照内只读取入围分块的正文。只读连接在向量查询时尝试启用最多 64 MiB 文件映射，空闲后释放。

#### 富文档如何进入答案

编目、提取文字、检索、读取原文是四个独立步骤。检索返回的段落需与问题对应。Work 按本轮筛选条件跟踪已找到但未取证的文件组，优先在上下文保留正文和定位信息。多对象问题可分别查证，清单类问题可以直接使用目录。相同读取去重，换页或写入后允许重读。用户显式设置的步数上限仍然生效。

- 内置解析器对私有 PNG、JPEG 和含图片且文字层稀疏的 PDF 页尝试本机文字识别。保留原有文字并标明识别来源或缺页情况。Windows 使用系统语言对应的 WinRT OCR。macOS 和 Linux 可选用标准安装路径下的 Tesseract 和 `chi_sim+eng`。数字、公式、图表需回看原件。识别在本机完成，后续摘要、问答及向量化仍遵循用户选择的模型服务配置。
- 旧版二进制 Office 文档由独立进程限量接收字节，读取 [Word 正文分段](https://learn.microsoft.com/en-us/openspecs/office_file_formats/ms-doc/1caae71f-35c4-49d7-adf0-af5fc766331c)与 [PowerPoint 当前幻灯片引用](https://learn.microsoft.com/en-us/openspecs/office_file_formats/ms-ppt/307e6d12-7304-47a8-acbd-3e7b8041ad3c)。仅提取可定位的文字，不执行宏。加密、损坏及部分旧版本可能跳过，复杂排版、修订和对象不保证还原。
- 增量扫描会重新识别新增支持的文件类型。使用内置解析器的私有工作区还会一次性复查大小限制内的旧 PDF。仅编目目录不自动提取正文。公开范围不自动识别图片、旧版二进制 Office 或 PDF 图片层。跨越公开边界时，相关旧正文随权限切换失效，旧任务不能写回到新范围。
- 临时图片附件在选用纯文字模型时可尝试本机识别 PNG、JPEG，仅把提取的文字纳入本轮参考资料。视觉模型仍可使用原图。具体的分页与授权规则见[文件工具契约](interface-contracts.md#work-文件工具)。

### 2. 三类画像的独立编译与消费

- **`corpus_profile`（`profile-corpus`）**：仅对标为 `dirty` 的目录及祖先按需重算；派生生成根/目录级 `LIBRARY.md`（人机可读 L0 导航视图），并保留独立的用户手工备注区块（`override`）不被覆盖；内置定期 **Lint** 任务检查死链、已删除残留与过期版本指纹。
- **`change_profile`（`profile-corpus`）**：按时间窗口聚合双时态 `ChangeRecord`，标注尚未完成索引的待处理项，支撑 `DIRECT_QUERY` 零模型回答。
- **`user_profile`（`profile-user`）**：
  - 主人画像分为 `global`、`ws:<id>` 和 `domain:<slug>`。访客不能读取或写入。寒暄时只加载相关范围内的沟通习惯、约束和钉选项，优先使用闲聊场景，画像预算为 640 字符。
  - 可写模式下，主人用“记住：”明确要求保存的偏好可直接生效。开启自动提炼后，普通对话的偏好先进入 `draft`，保留会话和原话。明确的兴趣、称呼和闲聊口吻由本地规则提取，其余有线索的消息可调用快模型。确认后状态为 `active`，保留原始来源。纠偏草稿经确认后替换同作用域的旧偏好。
  - [项目决定与排障经验](../discovery.md#experience)复用 `workflow` 记录。决定按项目和主题区分，已有做法的变更须审核后替换。多目录分区使用服务端已校验的 `selectedProfileScope`，仅作用于画像读写，不改变检索或工具的目标。项目决定需显式选择对应工作区。任务按主题读取结论，主人主动追问可在原项目查看依据。
  - 同一范围内的互斥偏好按实际发言时间处理。明确改口后从最近连续一致的观察重新计算，规则和模型对同一句话只计一次。临时指定语言、回答顺序等只影响本次选择，不改写长期偏好。
  - [任务筛选评测](../../eval/README.md#personalization)分别检查需要、误用、漏用的偏好。意图识别优先判断本轮要执行的动作，场景词作为补充，不参与授权。
  - “你记得我什么？”和“我最近在关注什么？”按类别归纳已确认的偏好，最多列出六条。主人问“这些偏好是怎么来的？”可核对保存方式、来源片段和记录时间。近期兴趣的有效期与[发现建议](../discovery.md)一致。完整画像仍可查阅历史条目。
  - 聊天与 `savalet_brief` 共用[任务筛选](../../packages/profile-user/src/task-profile.ts)。优先钉选、约束、命中术语和任务相关习惯，按主题选兴趣。多个可见工作区且未指定目标时，不混入各工作区的局部条目。每次先重新验证范围、归属、状态和有效期，再复用会话内相同条目的渲染结果。来源片段不随简报传递。
  - **双轨导出**：支持导出为标准 JSON 与结构化 Markdown（可直接拼入其他 Agent 的 `AGENTS.md` / `CLAUDE.md`），并通过 `apps/mcp-server` 提供只读工具供外部 Agent 实时查询。

---

## 内置插件与扩展边界

停用插件时撤销工具与 Hook。插件、模型与外部内容均无权更改身份或关闭安全核。写入演进见[决策 D028–D030](decisions.md)，验收用[工作区测试](../../apps/server/src/workspace-write-policy.test.ts)。

- `local-notes` 创建或追加，`research-agent` 修订时校验原文并保留备份。目标必须在允许写入的工作区和受控文件类型内。默认走 `APPROVAL_REQUIRED`。仅本地直连主人显式选择 `auto_write` 时可自动批准文件写入或修订，仍执行策略和路径检查。
- WebUI 的自动写入选择仅在当前会话、分区和可写目录集合内有效。切换范围或目录变更时恢复默认写入策略，返回原会话也不恢复免确认。快捷挂载的新目录可单独选择是否允许写入和是否建索引，已挂载目录保留原有设置。
- 知识库普通挂载默认只读。聊天快速挂载的工作目录默认可写、仅编目，可显式选择入库。两种入口都禁止越过工作区边界。
- `harness-dock` 由[桌面宿主](../../apps/desktop/README.md)提供交互式终端，仅供主人操作。`desktop-verifier` 仅执行受限验证且逐次确认，不能用自动写入放行。浏览器独立部署和服务器部署没有宿主能力。

## 部署与外部接入

默认工作台按需读会话正文，按文件状态复用列表摘要，最多缓存 12 份正文或 8 MiB 原文件。画像学习按需取最近 30 个未归档会话。Node 启动器启用编译缓存，目录预览异步读取。

[独立核心](../core.md)是可选的本机进程模型。Rust 提供检索、场景偏好选择、只读 MCP 与简报，按需维护会话摘要和个人数据版本。TS 工作台通过[私有 IPC](interface-contracts.md#core-v1)读写会话与画像，仍负责分组和设置编辑、对话压缩、学习与审批。Core 启动时读取本地索引配置及分区覆盖，外部查询不能直接访问私人存储。工作台既可由 Core 唤醒，也可由桌面端启动后连接同一 Core。

本地直连与服务器会话使用[接口 §13](interface-contracts.md)的鉴权规则。部署参数见[运行指南](../usage-and-deploy.md)。CLI、MCP stdio、Streamable HTTP 与 Context API 的调用方式见[接入指南](../../skills/savalet-context/SKILL.md)和[接口 §14](interface-contracts.md#agent-interop)。
