# 桌面体验与公测记录

## 0.3.0 Beta

[下载与完整更新日志](https://github.com/InfiniteScope/Savalet/releases/tag/v0.3.0) · [升级准备](windows-release.md#手动下载或升级) · [macOS 首次启动](desktop-platforms.md#构建与分发)

- 第一次打开[配置助手](setup-assistant.md)，可直接用一个 API 模型，或选择在本机运行。已有对话模型、向量检索和[后台用途](background-models.md)可分开配置。
- 知识库目录支持[冻结与关闭自动更新](folder-activity.md)。冻结时暂停检索和自动更新，关闭自动更新时仍能检索已有索引。主窗口和悬浮窗的圆环展示[后台任务](background-progress.md)。
- 在「设置 → 插件 → 我的插件」管理技能、提示模板及[兼容工具](plugin-compatibility.md)。通过 [DSH 只读桥接](../examples/dsh-bridge/README.md)可按授权查询已有资料。Work 改进大工具目录下的检索、纠错和多项任务核对。
- [偏好学习](preference-learning.md)可结合跨会话选择和审核反馈生成待审建议。外部记录需逐个客户端授权。「发现」增加中文论文和技术社区来源。
- 修复部分简报截断、取消和重连问题。升级后请重新启动已连接的客户端，详见 [MCP 故障排查](mcp-reliability.md)。

### 0.3.0 发布验收

- 五个安装包使用同一份源码 `19dabe4`。[Intel Mac](https://github.com/InfiniteScope/Savalet/actions/runs/52500122875/job/162419613588)、[Apple Silicon](https://github.com/InfiniteScope/Savalet/actions/runs/52501691358/job/162425019878)、[Ubuntu x64](https://github.com/InfiniteScope/Savalet/actions/runs/52500122875/job/162419613663) 和 [Ubuntu ARM64](https://github.com/InfiniteScope/Savalet/actions/runs/52500122875/job/162419613625) 在原生环境验证了安装包、WebView、IPC、偏好、SQLite、正常退出和独立 CLI、MCP 启动。首个 Apple Silicon 任务因没有可用运行器被取消，改用 macOS 26 通过。另核对两个 DMG 和两个 DEB 的实际版本与二进制架构。
- Windows x64 用隔离的 0.2.5 打包程序创建会话、画像、索引、模型路由、只读目录及插件状态。在 0.3.0 打开副本并重启，原 ID 与设置保留，未恢复已禁用或卸载的插件。原件哈希不变。分别从两个安装包提取的 377 和 389 个运行时文件与测试文件逐项一致。模型上游使用模拟响应，未在日常账户覆盖安装。
- 在含中文与空格的目录验证 CLI、TUI 和 MCP。覆盖运行、退出、重启、冻结和解冻，验证 28 次读取，包括用已知文档 ID 读取冻结资料时被拒绝。Edge 验证发现翻译取消、错误重试与重启后读取缓存。
- 类型检查、工作台生产构建通过。TypeScript 测试 2,175 项通过，1 项因 Windows 文件符号链接权限跳过。Rust 数据面 140 项、桌面宿主 35 项通过，未触发 4 项系统桌面提醒。修正测试清理顺序后，同组压力复验 33 次均正常退出。
- [Issue #1](https://github.com/InfiniteScope/Savalet/issues/1) 用合成对话复验分条撤回，区分未处理建议、已确认和手动修改的偏好。仅适用于测试覆盖的语义与场景，不能据此推算其他模型和语料的准确率。
- Windows 更新器源码和公钥与 0.2.5 一致。用打包模式测试宿主模拟 0.2.5，从线上 Beta 通道下载并验证完整的 43,258,194 字节安装包，确认能拒绝截断文件和错误版本。模拟 0.3.0 正确显示已是最新版。主地址、备用地址和公开清单与发布附件的 JSON 一致，提交时仅将 10 处 CRLF 转为 LF。未实际安装或重启用户程序。
- 官网在 Chrome 与 Edge 覆盖 320 至 2560 像素、系统深色、键盘、触屏、减少动效与禁用脚本。上线后用 Edge 在 1440 和 402 像素核验五个实际下载链接、版本说明和 Windows 校验提示。HTTPS 页面和存放在服务器上的主题样式、入口脚本及主图均与验收文件一致。
- 核对 GitHub 预发布状态、更新说明及全部 12 个附件的长度和 SHA-256。未登录访问，五个安装包的范围请求均返回 206，五个完整安装包、签名和校验清单全部下载并比对通过。Ubuntu x64 首次下载超过测试脚本的 240 秒时限，第二次完整下载成功。

## 0.2.5 Beta

[下载 Savalet 0.2.5 Beta 并查看完整更新日志](https://github.com/InfiniteScope/Savalet/releases/tag/v0.2.5)。升级前请在「设置 → 存储与数据」创建备份，另行保留资料原件。Windows 0.2.1 至 0.2.4 Beta 可在「设置 → 关于」检查更新，也可[手动下载](windows-release.md#手动下载或升级)。macOS 使用[临时签名](desktop-platforms.md#构建与分发)，尚未公证。

- [终端版 Work](cli.md)支持交互式 TUI、发起任务和断点续做。可选的[外部 Agent 咨询](agent-bridge.md)需单独配置和逐次确认。
- [长任务](work-reliability.md)区分参考资料、待修改项与新文件，保留逐项核验结果。自动模式可在连续取得进展时追加步骤，可能增加模型费用。
- [偏好学习](preference-learning.md)改进对多次选择、间接表达和改口的识别。用户审核后，[偏好匹配](preference-selection.md)可用本机向量模型辅助处理同义表达和简短追问。
- 在「设置 → 跨端接入」或终端运行 [MCP 自检](agent-connections.md#检查本机-mcp)。修复部分简报请求失败、Windows 模型设置保存遇到短暂占用及 macOS 窗口拖动问题。

### 0.2.5 发布验收

- 发行标签指向 `5fc6110`。[Apple Silicon](https://github.com/InfiniteScope/Savalet/actions/runs/52060616133)、[Intel Mac](https://github.com/InfiniteScope/Savalet/actions/runs/52060610196) 和 [Ubuntu 两种架构](https://github.com/InfiniteScope/Savalet/actions/runs/52060620343)均在原生环境中完成构建、提取、启动与退出。另查验两个 DEB 的版本、架构和可执行权限。
- Windows x64 安装包通过更新签名验证。用打包运行时在隔离目录及含中文、空格的独立路径下运行 CLI、TUI 和 MCP。工作台运行中和退出后均能查到临时笔记，8 次自检通过。未覆盖安装或重启用户程序。
- 类型检查通过，TypeScript 测试通过 1,760 项，Windows 文件符号链接权限不足跳过 1 项。Rust 工作区通过 127 项，桌面宿主通过 35 项，未触发 4 项真实桌面通知。Edge 中英文、明暗主题的重启、操作确认、断点续做和 MCP 自检界面通过。界面故障场景使用模拟响应。
- 核对 GitHub 12 个附件的长度与 SHA-256。匿名请求五个安装包开头 4 KiB，与本地逐一比对，另七个附件比对全文。官网 1440 和 402 像素宽度下的五个下载入口、发布页链接及校验指引通过检查。
- Windows 更新器源码、依赖版本及公钥与 0.2.4 一致。测试宿主模拟 0.2.4，从真实 Beta 通道完整下载 42,869,283 字节并验签，拒绝截断文件和版本不符的更新。模拟 0.2.5 时正确报告已是最新版。主地址和备用地址与发布附件的 JSON 字段完全相同，仓库把 10 处 CRLF 换行转换为 LF。

## 0.2.4 Beta

[Savalet 0.2.4 Beta 与完整更新日志](https://github.com/InfiniteScope/Savalet/releases/tag/v0.2.4)提供 Windows x64、macOS Apple Silicon 和 Intel、Ubuntu 24.04 x64 和 ARM64 安装包。升级前建议到「设置 → 存储与数据」创建备份，另行保留原文件。Windows 0.2.1 至 0.2.3 Beta 可在「设置 → 关于」检查更新，遇到连接或校验问题请按[手动升级说明](windows-release.md#手动下载或升级)核对安装包。macOS 仍使用[临时签名](desktop-platforms.md#构建与分发)。

- [图谱](usage-and-deploy.md#从图谱浏览知识库)增加层级树、分布视图和文档大纲。首次整理目录和归类可能使用配置的模型，切换布局、筛选和从大纲跳到章节无需另行调用模型。
- 问答改进跨来源检索和缺失资料补查。Work 写入后回读文件，区分待修改目标与只读参考，保留原有步数与时间上限。
- [外部 Agent 偏好学习](agent-connections.md#从本机对话学习偏好)加强对一次性要求和引用内容的过滤。建议仍需本人审核。三款客户端的实测结果有升有降，详见[配对实验](../eval/runners/reports/p0-2026-12-24.md)与[首轮检索对照](../eval/runners/reports/structure-2026-12-23.md)。

### 发布验收

- 本版五个安装包均由 `7515272` 构建。[Apple Silicon](https://github.com/InfiniteScope/Savalet/actions/runs/51750329753) 使用 macOS 15，[Intel](https://github.com/InfiniteScope/Savalet/actions/runs/51750954446) 使用 macOS 26。Intel 首次创建 DMG 时系统报告资源忙，同一提交重跑成功。两份 DMG 均通过签名、挂载和原生窗口启动与退出检查。[两个 Ubuntu 安装包](https://github.com/InfiniteScope/Savalet/actions/runs/51748889898)均已解包并在各自架构上启动和退出。
- Windows 使用打包时的 Node、Rust 和 WebUI，在独立数据目录导入两篇 Markdown，核对筛选、章节跳转与切换视图。目录画像和图谱归类使用模拟模型，未访问个人资料。另用测试目录在 Edge 验证中文亮色、英文暗色与访客范围，覆盖大目录、错误重试及键盘操作。
- 类型检查通过。Node 测试 1,169 项、Rust 工作区 119 项、打包模式桌面宿主 35 项通过。Windows 文件符号链接测试因权限跳过，未触发四项真实桌面通知测试。公网更新另行验证。
- 核对 [GitHub 发布页](https://github.com/InfiniteScope/Savalet/releases/tag/v0.2.4)全部 12 个附件的大小与 SHA-256。匿名获取五个安装包开头 4 KiB，与本地文件逐一比对，另七个附件核对全文。Edge 在 1440 和 402 像素宽度下检查[官网下载区](https://savalet.infinitescope.site/#beta)的五个安装包链接、版本号和校验指引。
- 用 `v0.2.3` 的更新器、依赖和公钥在隔离测试宿主中访问真实 Beta 通道。发布前提示已是最新版，发布后完整下载 43,333,520 字节的 0.2.4 安装包并验签，拒绝截断文件及版本不匹配。主地址与 GitHub Contents 备用地址都与发布附件 `latest.json` 一致。0.2.4 自检显示已是最新版。未运行覆盖安装或重启用户应用。

## 0.2.3 Beta

[Savalet 0.2.3 Beta 与完整更新日志](https://github.com/InfiniteScope/Savalet/releases/tag/v0.2.3)提供 Windows x64、macOS Apple Silicon 和 Intel、Ubuntu 24.04 x64 和 ARM64 安装包。macOS 使用临时签名，首次启动请参阅[说明](desktop-platforms.md#构建与分发)。

在「发现」选择[本机或 LLM 翻译](discovery.md#翻译与阅读)，再点文章按钮或按 `T` 翻译。默认本机，选择自动保存。LLM 翻译会将本篇的标题和已有摘要发送给配置的模型，可能产生费用。右键选区翻译仍在本机完成。在「设置 → 外观与语言」可以调整字号、查看离线包和管理术语。

### 更新与兼容

0.2.1 和 0.2.2 没有桌面端手动下载直链。升级遇到问题时可直接下载 [0.2.3 Windows x64 安装包](https://github.com/InfiniteScope/Savalet/releases/download/v0.2.3/Savalet_0.2.3_x64-setup.exe)，按[手动升级说明](windows-release.md#手动下载或升级)校验文件。

- 0.2.1 的更新器在收到旧清单时会报告已是最新版本，下载断流和验签失败共用一条提示。用该版打包配置和锁定依赖从公网检查并完整下载 0.2.2，签名与版本校验通过。回放旧清单、网关错误、截断响应和返回 HTML 的代理错误页时复现了上述表现。
- 新代码将测试版清单与 GitHub Contents API 交叉核对，支持同一下载任务内断点重试，并区分网络、清单、下载、签名、安装错误。新版原生测试使用 0.2.1 作为本机版本，完整下载并验证 0.2.2，拒绝损坏内容与版本不符的样本。未执行安装和重启。
- 桌面端「设置 → 关于 → 手动下载」提供对应安装包的可点击文件名、复制直链、校验文件与独立刷新入口。官网也已标明附件位置和手动升级步骤。
- Windows 开发版恢复版本检查和更新方式，验签后可保存安装包。桌面开发命令直接使用本次构建生成的内核。macOS 和 Linux 可手动或自动检查对应架构的官网版本，安装包仍由用户手动下载。
- 「设置 → 跨端接入 → 本机记录」会自动保存「近 7 天」选项。只在之后手动开启客户端时使用。[了解读取范围和如何撤销](agent-connections.md#从本机对话学习偏好)。

### 发布验收

- `v0.2.3` 指向 `81376ea`。Windows x64 基于 `8231615` 打包。[两种 Linux 架构](https://github.com/InfiniteScope/Savalet/actions/runs/51302439753)基于 `2f8bfd0`，解包后在独立配置中启动并退出。[两种 macOS 架构](https://github.com/InfiniteScope/Savalet/actions/runs/51303801451)使用 macOS 26 原生运行器验证 DMG 和系统 WebView。三次提交间仅补充 macOS 通知组件的许可文件和运行器选项。
- 隔离测试用真实离线语言包和模拟的 OpenAI 兼容服务核对切换、费用提示、保存失败回滚、取消、重试、缓存和重启。另用 Windows 打包时的 Node、Rust 与 WebUI 运行上述模型请求流程，未使用个人配置或付费服务。测试不衡量真实模型的翻译质量。
- 核对 12 个发布附件的大小与 SHA-256。匿名获取五个安装包开头 4 KiB，其余附件全文比对。Edge 在桌面和窄屏下验收[官网下载区](https://savalet.infinitescope.site/#beta)的五个链接和校验指引。
- 使用 0.2.2 标签的依赖、公钥和更新通道，在隔离的 Tauri 测试宿主中检查更新。发布前报告已是最新版，发布后下载并验签 0.2.3，与本地安装包的 43,319,840 字节完全一致。0.2.3 更新器也通过升级和已是最新版两种检查。没有覆盖安装或重启用户应用。
- TypeScript 类型检查通过。Node 测试 1,146 项通过，文件符号链接测试因 Windows 权限跳过。Rust 工作区 119 项、打包模式桌面宿主 35 项通过，公网更新测试单独执行。未触发四项需要向真实桌面发送通知的测试。

## 0.2.2 Beta

2026-12-21 已发布 [Savalet 0.2.2 Beta 与完整更新日志](https://github.com/InfiniteScope/Savalet/releases/tag/v0.2.2)。标签 `v0.2.2` 指向 `fa28c37`。本版加入[个人场景建议](discovery.md)、[按客户端授权的对话学习](agent-connections.md)、[可选的父子块检索](usage-and-deploy.md)和 [Work 技能与只读 MCP 工具](extensions.md)。外部对话读取默认关闭，归纳的偏好经本人确认后才生效。

Windows 0.2.1 Beta 可在「设置 → 关于」检查更新。Windows 0.2.0 Beta、macOS 和 Ubuntu 用户请从[官网下载区](https://savalet.infinitescope.site/#beta)手动下载。升级前建议备份。Windows 安装包有应用内更新签名，未签署 Authenticode。macOS 包使用临时签名，未做 Apple 公证。

- [四项原生构建](https://github.com/InfiniteScope/Savalet/actions/runs/50785167696)通过 macOS 和 Ubuntu 各两种架构的打包及隔离启动测试。Windows 安装包解到含中文和空格的目录后，在空白配置下验证了 Rust 服务、工作台、空画像、CLI、MCP、后台学习进程和退出清理。
- 核对 GitHub 的 12 个附件与本地 SHA-256。Edge 实测官网五个下载入口均指向 0.2.2 预发布版。匿名下载比对安装包开头 4 KiB 及签名、更新清单和校验文件全文。
- 核对线上 Windows Beta 清单和安装包清单的全部字段。用本版 Tauri 更新组件和打包配置模拟 0.2.1，发现、下载并验签 0.2.2，完整下载的 43,185,259 字节与本地 EXE 一致。模拟 0.2.2 时未重复下载。模拟时钟验证了启动检查、24 小时间隔与停用行为。未执行覆盖安装和重启。
- TypeScript 类型检查通过。Node 测试 1,043 项通过，1 项因 Windows 文件符号链接权限跳过。Rust 工作区 119 项和桌面宿主 21 项通过。离线评测基线 9 项、个性化对照 7 项通过。

## 0.2.1 Beta

[Savalet 0.2.1 Beta](https://github.com/InfiniteScope/Savalet/releases/tag/v0.2.1) 的标签指向 `b24e71d`。本版修复 Windows 安装路径、文档读取、跨年份检索和 DSH 配置识别问题，补充本机 OCR。**Windows 0.2.0 Beta 需要先手动升级一次**，后续检查方式见[桌面更新指南](windows-release.md)。macOS 和 Linux 仍需手动安装。

- [原生构建](https://github.com/InfiniteScope/Savalet/actions/runs/50648874041)完成 macOS 与 Ubuntu 各两种架构的打包和隔离启动。Windows 安装包通过更新验签，在包含空格和中文的目录解包后，内置 CLI 帮助和 MCP 初始化均正常。
- 公开 Release 的 12 个附件已核对 SHA-256。通过 Edge 检查官网五个系统与架构入口，匿名读取各安装包开头 4 KiB 并比对，另核对完整清单、签名和校验文件。
- 用浏览器模拟时钟和更新接口，验证工作台启用时自动发送检查请求、24 小时后再次检查、停用时停止。另用与安装包相同的 Tauri 更新组件和配置读取线上清单。当前版本无需下载，模拟旧版本号能发现 0.2.1，完整下载的 42,971,321 字节通过验签并与构建包一致。此模拟使用新通道，旧安装包仍只检查正式版。未执行覆盖安装及重启。
- TypeScript 类型检查通过，Node 测试 896 项通过，1 项因 Windows 文件符号链接权限跳过。Rust 工作区 110 项和桌面宿主 21 项通过，离线评测基线 9 项通过。

## 0.2.0 Beta

2026-12-20 已在主仓库发布 [Savalet 0.2.0 Beta](https://github.com/InfiniteScope/Savalet/releases/tag/v0.2.0)。标签 `v0.2.0` 指向 `1e43b43`，安装包版本号为 `0.2.0`。这是预发布版，请从[官网下载区](https://savalet.infinitescope.site/#beta)按系统和处理器手动下载。Windows 正式版自动更新通道保持不变。

> 公开仓库已清理历史记录，文中的提交号指向清理后对应的源码。GitHub 自动生成的源码压缩包已随标签更新。已发布的安装包、签名和校验文件均保持原样。
>
> 如果你在清理前克隆过仓库，建议保留旧目录，重新克隆到新目录后再移入自己的改动。请勿直接合并旧分支，以免重新引入已移除的文件。

## 目标与验收

| 方向 | 交付标准 | 进度 |
|---|---|---|
| 关闭与后台 | 标题栏和系统关闭走同一流程。首次能选择保留后台、退出或取消，设置可改。可从托盘恢复原对话、进入常用功能和彻底退出。托盘不可用时不能让窗口消失后无法找回 | Windows 已验，见下方记录 |
| 桌面浮窗 | 用户主动开启，关闭后释放窗口和快捷键。空闲时不轮询、不监听剪贴板。支持键盘唤起、快速提问、文件拖入与确认入库。保留原件，清晰反馈目标、错误与下一步 | Windows 已验，见下方记录 |
| 操作和视觉 | 两侧栏、历史列表、设置搜索和密集选项优先。交互支持键盘、窄窗口和减少动态效果，保留浅色与深色，检查真实界面与控制台 | 工作台、设置、两侧栏、紧凑窗口和动效已验证 |
| 引导与帮助 | 可以跳过、重看和直接抵达相应操作。覆盖首次对话、知识库、个人偏好、跨端接入、发现、插件和桌面设置。帮助提供操作步骤与排障 | 桌面 8 章及 17 个帮助主题已联调，含窄屏导航和返回帮助 |
| 官网 | 面向 `savalet.infinitescope.site`，原创视觉和具体可体验的产品场景。核对移动端、可访问性、资源体积、链接及域名条件。未开放下载前不展示假下载 | [官网](https://savalet.infinitescope.site/) 已由自有服务器提供，HTTPS 与证书续期演练通过。见[部署记录](../apps/site/README.md#当前正式站) |
| 跨平台 | 桌面端共用核心，macOS 和 Linux 可从干净环境安装依赖、运行与退出，检查路径、终端、资源和原生平台差异。列出验证平台及缺口，另记 Android / iOS 接入方案 | macOS 和 Ubuntu 各两种架构已从安装包提取后启动通过，签名与干净环境安装见[发布前检查](desktop-platforms.md#维护与验证) |

## 整体验收入口

按[各平台启动说明](desktop-platforms.md#在本机体验)进入开发版。已安装依赖且构建过数据服务时，在仓库根目录运行 `pnpm --filter @savalet/app-desktop dev`。建议先用测试资料体验写入和检索。

1. 在新对话中写一段话，切换到另一条历史对话再返回。试着缩窄窗口，用 Ctrl 或 ⌘ 加 K 搜索，检查草稿、知识库范围和面板位置。
2. 关闭主窗，选择记住并收起到托盘。从托盘进入「发现」，在「设置 → 常规 → 桌面与后台」改回每次询问。若系统没有托盘，关闭窗口会退出应用。需保留会话时使用最小化。
3. 在「设置 → 官方插件」开启「桌面悬浮窗」。用快捷键提问，收起后观察完成提示。把回答转为笔记，拖入一份测试文件，逐项核对目标和内容后保存。回到主窗口检索新笔记，检查源文件未改动。
4. 用设置内的搜索查找「扫描 Agent」或「归档」。在「使用帮助」重看引导，试着从指引直接打开功能，再回到刚才的帮助主题。
5. 打开[主题页](https://savalet.infinitescope.site/)，从选题开始准备一次技术分享。确认偏好，更换开场白，保存资料并核对发言稿和幻灯片里的数据。按教程复制阅读笔记。核对 [Windows、macOS 和 Ubuntu 下载入口](https://savalet.infinitescope.site/#beta)与主仓库实际公开的附件一致。

### 0.2.0 Beta 构建与验收

- Windows x64 的 EXE 来自 `5f650ae`。验证了内置公钥对应的更新签名、版本与下载地址，核对了 ZIP 里的同名文件。解包后，在隔离目录启动 Rust 服务、Node 工作台、CLI 和 MCP。Edge 通过隔离工作台生成演示截图。前端构建、全仓类型检查通过。Node 测试通过 857 项，因 Windows 符号链接权限跳过 1 项。Rust 工作区通过 102 项，桌面宿主通过 19 项。
- [macOS 15 和 Ubuntu 24.04 原生验收](https://github.com/InfiniteScope/Savalet/actions/runs/50606625490)使用 `e7b5ab8`，与 Windows 构建之间只调整了 Unix 打包和验收脚本。两种系统各覆盖 x64、ARM64。挂载 DMG 或解开 DEB，校验 macOS 临时签名，在提取副本中运行 WebView、终端、悬浮窗入库、设置保存、退出清理和独立 CLI、MCP。Ubuntu 在 Xvfb 下另测键盘唤起。
- 成品在本机 `release/`，`SHA256SUMS` 汇总五个安装包、Windows 的更新签名和 `latest.json`。四个 Unix 包各有独立的 `.sha256`。安装包内随附 [Apache-2.0](../LICENSE) 和[第三方声明](../THIRD_PARTY_NOTICES.md)。发布前须区分应用更新签名与系统信任。Windows 未签 Authenticode，macOS 尚无 Developer ID 和公证。干净账户安装、旧版升级、卸载重装与公网更新仍待验收。
- 官网 `a51c8e6` 已部署。Chrome、Edge、Firefox 和 WebKit 通过本地交互检查。已核对线上 HTTPS、首页、静态资源、索引和博客分流。
- 发布后刷新了[官网索引](https://savalet.infinitescope.site/releases.json)。使用未登录的浏览器从官网下载 Windows x64、macOS 双架构与 Ubuntu 双架构的安装包，五份文件的大小及 SHA-256 均与本地成品一致。另核对移动端布局下的五个链接。匿名下载的更新清单、签名和五份校验文件也与本地逐字节一致。

### 开发版验证记录

- Windows 开发机通过 WebUI 构建、全仓类型检查和 853 项测试（含 WebUI 84 项）。创建文件符号链接需要额外权限，跳过的 1 项在下述四台运行器上均通过。Rust 工作区 101 项和桌面宿主 19 项通过。Edge 模拟 macOS 键盘，检查浅色及深色下的设置、发送与右键菜单提示会随平台和自定义快捷键变化。
- 顶栏会用实际可用空间排布目录名和对话标题，避免「全部知识库」在宽屏被截短。Edge、Firefox 和 WebKit 用中英文短标题和超长组合检查 320–1440 px 的 15 档宽度，浅色和深色下按钮都能点击。WebKit 的 Playwright 截图会在空白对照页也插入 `body {}` 并触发内联样式警告，关闭截图后整套交互无 JS 或 CSP 报错。页面安全策略保持不变。
- [四台原生运行器全部通过](https://github.com/InfiniteScope/Savalet/actions/runs/50529954854)（`6d6059e`）。macOS 15 与 Ubuntu 24.04 各覆盖 x64 和 ARM64。每台通过 19 项 Rust 宿主和 41 项桌面相关 Node 测试，跳过 1 项 Windows 进程测试。系统 WebView 启动后实测终端、浮窗、文件预览确认写入、设置持久化、进程退出及独立 CLI、MCP。Linux 还在 Xvfb 下通过 X11 快捷键唤起、无托盘回退。
- Windows 用 WebView2 调试接口投递真实磁盘文件，其余平台在 WebView 中构造测试文件和拖放事件。快问使用本机模拟回复。文件管理器手动拖放、不同 Linux 桌面与 Wayland、签名和实际安装仍列入[发布前检查](desktop-platforms.md#维护与验证)。
