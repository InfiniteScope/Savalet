# 目录内容问答＋整体画像 Harness：证据化可行性与架构评估

## 一、结论先行

这个方向**可行**，而且“管理并回答目录内容”与“整体画像管理”并不冲突。真正需要修正的不是产品愿景，而是统一方式：

> 应统一在来源、版本、权限和查询编排层，而不是把所有文件、博客特征和用户偏好混成一份画像，再把这份画像当作事实库。

系统应同时具备两条互补路径：

- **证据路径**：定位具体文件、切片、代码符号、图片或文章，回答局部问题，并允许继续读取原文。
- **画像路径**：对当前目录或文章集合做有层级的归纳，回答主题、风格、结构和变化问题；最终仍能抽样回读原文并给出处。

其中，“最近更新了什么”应走时间与变更记录，而不是向量检索；“有没有类似网站”应走 Web 检索，而不是让本地知识库假装知道站外世界。

这个项目不能以“自动入库”或“目录画像”宣称首创。OpenViking 等项目已经覆盖虚拟目录、分层摘要和资源／记忆／技能组织。更可辩护的产品差异是：**DSH 原生的常驻目录同步、已有强证据 RAG、局部／全局／时间／站外混合路由、分作用域且可导出的画像，以及面向自托管内容站点的低门槛部署。**

---

## 二、需要修正的参照系

### 1. Claude Code 与 Codex 支持的是 Harness 方法，不是现成的全目录语义画像

Claude Code 官方把模型外的工具与上下文管理视为 Harness，其核心循环是收集上下文、采取行动、验证结果；它通过文件、搜索、执行等工具，以及压缩、按需加载 Skills 和工具定义来控制上下文。[Claude Code 文档](kimi-cite://web?url=https%3A%2F%2Fcode.claude.com%2Fdocs%2Fen%2Fhow-claude-code-works "citation")

Claude Code 的 `CLAUDE.md` 是用户提供的持久指令；auto memory 则记录偏好、纠正和项目经验，按项目与机器本地保存，启动时加载有限入口，主题文件按需读取。[Claude Code Memory](kimi-cite://web?url=https%3A%2F%2Fcode.claude.com%2Fdocs%2Fen%2Fmemory "citation")

Codex 的 `AGENTS.md` 同样采用全局、项目根到当前目录的逐层指令链，近目录覆盖远目录，并设置默认总大小上限。[Codex AGENTS.md](kimi-cite://web?url=https%3A%2F%2Fdevelopers.openai.com%2Fcodex%2Fagent-configuration%2Fagents-md "citation")

因此，这两者能够支持本项目的以下原则：

- 不在每轮塞入整个目录，而是渐进披露。
- 项目事实、用户偏好、任务指令应分层管理。
- 模型通过工具逐步取证，而不是依靠一次性提示词记忆项目。
- 权限和沙箱必须是核心机制，而不是普通可选插件。Codex 也明确区分沙箱与审批策略，并把 Web、MCP、浏览器等视为独立权限面。[Codex 安全](kimi-cite://web?url=https%3A%2F%2Fdevelopers.openai.com%2Fcodex%2Fagent-approvals-security "citation")

但它们**不能直接证明**“自动预计算整个目录的主题和风格画像”一定有效。这个命题应由 GraphRAG、RAPTOR、Corpus2Skill 等专门路线验证。

### 2. DeepSeek Harness 支持常驻与组合式部署，但不会自动完成你的产品能力

DSH 官方采用“一切皆插件”的设计：插件向共享上下文提供服务、事件和可逆副作用，模型适配器、工具注册表、会话日志和 Agent Loop 都可成为插件；Profile 负责命名组合，Bundle 负责分发配置与代码。官方仍将其标为 developer preview，因此不能假设接口长期稳定。[DSH 仓库](kimi-cite://web?url=https%3A%2F%2Fgithub.com%2Fdeepseek-ai%2Fdeepseek-harness "citation") [DSH 架构](kimi-cite://web?url=https%3A%2F%2Fgithub.com%2Fdeepseek-ai%2Fdeepseek-harness%2Fblob%2Fmaster%2Fdocs%2Farchitecture.md "citation")

其扩展点包括后台任务、Webhook、文件系统与策略、沙箱和工具注册；Profile 与补丁文件也支持监听并重组。这意味着“常驻宿主＋按场景组合插件”有真实基础。[DSH CLI](kimi-cite://web?url=https%3A%2F%2Fgithub.com%2Fdeepseek-ai%2Fdeepseek-harness%2Fblob%2Fmaster%2Fapps%2Fcli%2FREADME.md "citation")

但目录 watcher、画像编译器、画像失效传播、访客查询路由、公开权限视图和跨 Agent 导出，仍是本项目要开发的部分，不能写成 DSH 已提供的能力。

### 3. 你的 `dsh-knowledge` 应作为局部证据引擎复用

当前 README 已列出文件／目录／URL／文本导入，目录来源的稳定身份，新增、修改、删除重扫，定时同步，内容哈希去重，PDF／OCR，BM25＋向量＋RRF＋MMR＋可选重排，以及动态上下文窗口和锚点续读、后台处理和失败恢复。[dsh-knowledge](kimi-cite://web?url=https%3A%2F%2Fgithub.com%2FSoren-ABT%2Fdsh-knowledge%2F "citation")

这意味着新项目最不应该做的是重写一套 RAG。应把增量放在：

1. 目录策略与依赖边界；
2. 目录／集合画像及变化画像；
3. 局部、全局、时间和 Web 的查询路由；
4. 访客的只读权限视图；
5. 跨 Agent 的画像导出协议。

---

## 三、全局画像确实有技术依据，但有边界

### GraphRAG：局部检索与全局归纳是不同问题

Microsoft GraphRAG 明确区分 Basic、Local、Global、DRIFT 等查询。Global Search 通过社区报告和 map-reduce 回答“整个语料有哪些主题”这类全数据集问题；更细层级的报告通常更完整，但时间和模型成本也更高。[GraphRAG](kimi-cite://web?url=https%3A%2F%2Fmicrosoft.github.io%2Fgraphrag%2F "citation") [GraphRAG Global Search](kimi-cite://web?url=https%3A%2F%2Fmicrosoft.github.io%2Fgraphrag%2Fquery%2Fglobal_search%2F "citation")

其通用知识开关默认关闭；开启后可以利用模型外部知识，但官方同时指出会增加幻觉风险。这支持把“目录内事实”和“站外推荐”明确分开，而不是共享一个无来源的答案空间。

### RAPTOR：多层摘要能兼顾主题与细节，但摘要可能出错

RAPTOR 通过递归 embedding、聚类和摘要形成不同抽象层级的树，使检索既能使用细节，也能使用主题节点。[RAPTOR](kimi-cite://web?url=https%3A%2F%2Farxiv.org%2Fhtml%2F2401.18059v1 "citation")

不过，论文的专项标注发现约 4% 的摘要含轻微幻觉。因此，画像应是**导航和候选证据组织层**，不能成为无需回读原文的最终事实源。尤其是访客可见回答，应保留文章链接、段落或代码位置。

### Corpus2Skill：语料可编译成导航结构，但不是无条件优于 RAG

Corpus2Skill 离线把语料编译成可导航的 Skill 目录，让 Agent 从概览逐层下钻到文档，并要求摘要只负责路由、最终论断追溯原文。[Corpus2Skill](kimi-cite://web?url=https%3A%2F%2Farxiv.org%2Fhtml%2F2604.14572v4 "citation")

其报告结果是 11 个数据集上 5 胜、3 平、3 负，不能解读为全面替代 RAG。论文还指出路由错误、成本，以及增量插入、删除和层级修复方面的局限。你的常驻 watcher 与按脏子树更新机制，正好应针对“变化后如何低成本维护画像”这个缺口，而不是只复刻离线编译。

### OpenViking：说明“目录画像”本身不是空白生态位

OpenViking 已用虚拟文件系统统一 resources、memories 和 skills，并提供目录 L0 摘要、L1 概览、L2 原文，支持目录范围检索和 DSH 插件／MCP 集成。[OpenViking](kimi-cite://web?url=https%3A%2F%2Fgithub.com%2Fvolcengine%2FOpenViking "citation")

其资源接口覆盖文档、代码、图片、音视频和整站 Feed 导入；本地上传目录主要是静态快照，watch 更偏向可重读的 URL、Git、RSS 等来源。[OpenViking Resources](kimi-cite://web?url=https%3A%2F%2Fdocs.openviking.ai%2Fen%2Fapi%2F02-resources "citation")

所以，本项目不能只讲“文件变成有摘要的目录”。更清晰的定位是：

> 一个以真实本地目录为主权来源、常驻感知变化、能把局部证据和集合画像按问题组合，并能以公开／私有作用域安全导出的自托管内容 Harness。

---

## 四、InfBlog 是合适的首版场景，不宜先做整个家目录

InfBlog 首页当前公开显示 15 篇文章、71,386 字、71 张图片；博客列表含标题、标签、发布时间、部分更新时间、字数、图片数和阅读时长，`/feed.xml` 还提供全文、分类和日期。[InfBlog](kimi-cite://web?url=https%3A%2F%2Finfinitescope.site%2F "citation") [InfBlog 博客列表](kimi-cite://web?url=https%3A%2F%2Finfinitescope.site%2Fblog "citation") [InfBlog Feed](kimi-cite://web?url=https%3A%2F%2Finfinitescope.site%2Ffeed.xml "citation")

已确认存在 Tarjan、回溯、最近点对等算法竞赛文章，所以“有没有算法竞赛相关博文”不是虚构演示，而是可以直接建立标准答案的验收问题。

你的文章《为何读优质开源项目，又该如何读一个陌生开源项目》提出“先建立全局地图，再追一条主线，最后源码对应”。这与本系统“画像负责导航，原文负责作证”的原则高度一致。[InfBlog 文章](kimi-cite://web?url=https%3A%2F%2Finfinitescope.site%2Fblog%2F%E4%B8%BA%E4%BD%95%E8%AF%BB%E4%BC%98%E8%B4%A8%E5%BC%80%E6%BA%90%E9%A1%B9%E7%9B%AE%E5%8F%88%E8%AF%A5%E5%A6%82%E4%BD%95%E8%AF%BB%E4%B8%80%E4%B8%AA%E9%99%8C%E7%94%9F%E5%BC%80%E6%BA%90%E9%A1%B9%E7%9B%AE "citation")

首版选择 InfBlog 的优势是：

- 规模小，能人工核对所有答案；
- 内容只读，权限风险比家目录和服务器运维低；
- 有 Markdown／frontmatter、Feed、Git 和文件时间等多源时间证据；
- 同一语料同时存在局部、全局、近期和站外推荐问题，能真实检验混合路由。

家目录、Nginx／性能监控、任意写操作和第三方插件市场，都应是后续独立能力包，而不是 MVP 的验收条件。

---

## 五、三种画像必须分开

### 1. `corpus_profile`：语料画像

回答“这个博客整体在写什么”“风格怎样”“目录各区域有什么作用”。来源是允许进入该作用域的文件和抽样原文。

建议字段：

```yaml
scope: blog-public
profile_version: p_20261111_01
source_snapshot: content_hash_merkle_root
summary: ...
themes:
  - name: 算法竞赛
    evidence: [article_id, ...]
    confidence: ...
style_observations:
  - claim: ...
    evidence: [article_id, ...]
representative_items: [...]
generated_at: ...
generator_version: ...
visibility: public
```

### 2. `change_profile`：变化画像

回答“最近更新了什么”“最近主题是否变化”。来源是 frontmatter、Feed、Git diff、文件事件和索引任务状态。

它不应只保存一句“最近关注 AI”，而应保存时间窗口、变更条目、旧版本与新版本哈希、证据链接，以及尚未完成索引的变更。这样才能避免“文件已更新，画像仍讲旧内容”。

### 3. `user_profile`：用户画像

回答“我喜欢什么”“希望 Agent 如何回答”“跨 Agent 应导出哪些偏好”。来源应是用户明确陈述、纠正、显式确认或经授权的交互记录。

它不能从博客文章内容自动推断敏感个人属性，也不能默认向访客开放。跨 Agent 导出应是带作用域、版本、来源和有效期的数据包，而不是把私人对话日志整体复制出去。

---

## 六、查询路由决定系统是不是一个有机整体

| 用户问题 | 主路由 | 必要证据与约束 |
|---|---|---|
| 这篇文章讲了什么 | 文档卡片＋混合 RAG＋锚点续读 | 引用具体文章，不从全站画像反推 |
| 有没有算法竞赛博文 | 标签／标题过滤＋混合 RAG | 列出代表文章，支持继续按难度、算法类型筛选 |
| 这个博客整体风格是什么 | 当前 `corpus_profile`＋代表文章抽样归纳 | 风格判断必须回读原文，给示例和局限 |
| 最近更新的博客主题是什么 | 发布时间／更新时间＋Git diff＋`change_profile` | 明确时间窗口与排序依据，不走向量相似度 |
| 有没有类似 InfBlog 的博客 | 本地主题／风格特征抽取→Web 检索 | 站内特征与站外推荐分栏，分别标注来源 |

路由不一定需要每次都让大模型自由决策。第一版可用确定性规则处理时间、标签和明显站外意图，再让模型处理复杂混合问题。这样更易评测，也更省 Token。

---

## 七、推荐架构

```text
文件／Feed／Git／显式用户输入
              ↓
  路径策略、ignore、可见性与沙箱
              ↓
  watcher→去抖→内容哈希→事件日志→任务队列
              ↓
 ┌────────────┴─────────────┐
 │ 局部证据索引              │ 画像编译与失效传播
 │ dsh-knowledge 混合 RAG    │ 文档卡片→目录卡片→全站画像
 │ 文档／代码／媒体元数据     │ 变化画像与代表证据
 └────────────┬─────────────┘
              ↓
       带版本的统一清单／SQLite
              ↓
       查询理解与确定性路由层
       ├─局部检索
       ├─全局归纳＋原文复核
       ├─时间／diff 查询
       └─Web 检索
              ↓
   回答合成、引用、权限过滤、审计
              ↓
  访客只读 API／主人控制台／画像导出
```

### `LIBRARY.md` 的正确角色

它应是可检查、可重建的 L0 导航视图，适合人和 Agent 快速理解目录，但不应是唯一真相来源。

真相应保存在结构化清单中，至少包括路径、稳定 ID、类型、内容哈希、来源版本、可见性、索引状态、画像版本和错误状态。`LIBRARY.md` 从清单生成；手工说明若要保留，应进入单独的 override 字段，避免下次生成时被覆盖。

### 大目录原则：扫描确定性完成，理解按需进行

- 依赖目录、构建产物、二进制缓存先按策略排除或只登记。
- `node_modules` 可保留 `package.json`、锁文件和直接依赖的整体作用，不深入每个包源码。
- 目录画像按层级生成，默认只加载 L0；需要时下钻 L1、L2 和原文。
- watcher 只负责发现变化，不应每次变更都立即运行全量 LLM 摘要。
- 以 dirty subtree 和依赖传播使相关画像失效；低层无变化的内容不重复总结。
- 对删除、移动、敏感路径变更和权限变化单独审计。

常驻的是文件监听、去抖、事件日志、队列、索引状态和按需画像任务，**不是让 LLM 永久运行并持续关注所有文件**。

### 插件边界

认证实现可以插件化，例如公开访客、Token、OAuth 或内网模式可替换；但授权策略、路径边界、沙箱、脱敏、审计和默认拒绝必须留在核心。否则“未安装鉴权插件”会直接变成数据泄露风险。

---

## 八、MVP 与验收

### 首版只做

1. InfBlog 只读目录与 `/feed.xml`；
2. 复用 `dsh-knowledge` 的混合检索与续读；
3. 文档卡片、目录卡片、全站 `corpus_profile`；
4. 基于时间与 diff 的 `change_profile`；
5. 五类查询路由，其中站外推荐调用独立 Web 工具；
6. 公开访客 API，核心只读授权、路径限制和审计；
7. 一个简单的画像 JSON 导出入口，先证明 Schema 可用，不急于制定宏大标准。

### 暂缓

- 整个家目录托管；
- 自动敏感信息识别之外的高风险私人画像推断；
- Nginx、性能监控和服务器控制；
- 任意文件写入与执行；
- 第三方插件市场；
- 为图片、视频一开始就做昂贵的全量多模态索引。

### 必须有平铺 RAG 对照

以现有 `dsh-knowledge` 作为基线，构造一组有人工标准答案的问题：

- 局部问题：Recall@k、MRR、引用正确率、能否续读到答案；
- 全局问题：主题覆盖率、代表文章覆盖、风格论断的原文支持率；
- 近期问题：时间窗口正确率、更新排序正确率、删除后不再出现；
- 新鲜度：文件改变到可查询、画像更新完成的延迟；
- 成本：查询延迟、Token、每次内容变更的增量重建成本；
- 安全：访客访问私人画像、路径逃逸、被索引文件中的提示注入、Web 内容混入站内事实。

只有当画像层在全局问题上显著提高质量，同时没有让局部检索、引用正确率和更新成本失控，才能证明这层架构有收益。没有这组对照，不应声称“画像优于 RAG”。

---

## 九、独创性与产品价值的最终判断

单看组件，没有一个是无人做过的：RAG、文件 watcher、分层摘要、用户记忆、插件系统和访客 API 都有成熟参照。OpenViking 与 Corpus2Skill 尤其压缩了“目录画像”作为概念创新的空间。

但这不等于项目没有理由存在。可验证的价值来自组合后的工程结果：

- 比通用知识库更懂“最近变化”和目录边界；
- 比纯全局摘要更能回到具体原文作证；
- 比手动 `CLAUDE.md`／`AGENTS.md` 更能随内容自动更新；
- 比全量上传的静态快照更适合真实常驻目录；
- 比单一私人记忆更清楚地区分公开语料、站点变化和私人偏好；
- 对自托管博客提供可直接部署的公开问答，而非只给开发者一套底层框架。

因此，最合理的第一步不是证明“这是一个前所未有的想法”，而是证明：**在 InfBlog 上，它能比平铺 RAG 更可靠地回答全局与近期问题，同时保持局部回答可引用、更新足够快、访客永远读不到不该读的内容。**

这就是可行、可开发，也足以形成差异化的首版命题。
