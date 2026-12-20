<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/savalet-mark-dark.svg">
    <img src="assets/brand/savalet-mark-light.svg" alt="" width="76">
  </picture>
</p>
<h1 align="center">Savalet 知侍</h1>
<p align="center"><strong>本地优先的个人知识管家，让不同的 Agent 用得上同一份笔记和偏好。</strong></p>
<p align="center">
  <a href="docs/core.md"><img alt="核心 Rust" src="assets/brand/badges/core.svg"></a>
  <a href="apps/desktop/README.md"><img alt="桌面 Tauri 2" src="assets/brand/badges/desktop.svg"></a>
  <a href="skills/savalet-context/SKILL.md"><img alt="Agent 接入 MCP 和 CLI" src="assets/brand/badges/agents.svg"></a>
</p>
<p align="center">
  <a href="https://savalet.infinitescope.site/">官网</a> ·
  <a href="https://savalet.infinitescope.site/#beta">下载桌面版</a> ·
  <a href="https://savalet.infinitescope.site/#guide">使用教程</a> ·
  <a href="https://savalet.infinitescope.site/#faq">常见问题</a> ·
  <a href="docs/README.md">开发文档</a>
</p>

**“周五的分享会改到哪里了？我要上台演示，帮我列份清单。”**

知侍可以从本机的通知里找到新会场，再从会务邮件里查到投影比例和试设备的时间。点开回答中的引用，就能核对文件名、行号和原文。你习惯把随身物品单独列出来？确认这条偏好后，接入的其他 Agent 也可以按需读取它。

[![Windows 桌面工作台，左侧为历史对话，右侧为回答所引用的通知与邮件](apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

*Windows 桌面实机截图，使用隔离的示例文件、演示对话和偏好。可以在[交互示例](https://savalet.infinitescope.site/#scenes)里试着核对通知。*

## 一份资料，多种用法

- **只运行需要的部分。** 只查笔记和偏好时，单个 Rust 进程就能提供检索和简报。需要对话时再唤起工作台，空闲后自动释放。
- **沿用现有文件夹。** 给指定目录建立索引，按工作区限定检索范围。支持 Markdown、PDF、Office 文档等格式。移出知识库时保留磁盘原件。
- **让偏好有依据。** 从日常对话和反复纠正中整理建议，按场景审核、修改或删除。外部 Agent 提出的偏好先进入草稿。
- **让 Agent 按需取用。** 在「设置 → 跨端接入」连接 OpenCode、Codex CLI 等客户端。可以只共享偏好，也可以允许查询知识库。偶尔协作时，预览并导出一份 Markdown 简报就够了。
- **给知识库添新资料。** 在[发现](docs/discovery.md)追踪 arXiv、Hacker News 和技术博客，用本地语言包读英文标题与摘要，将选中的文章整理成带来源的笔记。
- **按需打开工具。** 在 Chat 里问，在 Work 里核对写入变更。桌面悬浮窗、终端等官方插件可以单独安装、停用或卸载。

| [审核画像与偏好](https://savalet.infinitescope.site/#memory) | [预览交给 Agent 的简报](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![深色外观下的用户画像](apps/site/public/media/profile-dark.webp) | ![仅导出已生效的协作偏好](apps/site/public/media/agent.webp) |

**数据边界**　索引、画像和对话历史保存在本机。使用云端模型或远程解析服务时，相关内容会发给相应服务商。外部 Agent 也会按自身配置处理查询结果。写入需要目标目录授权，默认逐次确认。

## 安装与上手

[主仓库 Releases](https://github.com/InfiniteScope/Savalet/releases) 统一分发安装包。选择对应系统查看已发布的架构和版本，标记为「待发布」的可以先从源码运行。

| 平台 | 架构 | 安装方式 |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | 运行 EXE，支持[正式版应用内更新](docs/windows-release.md) |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon、Intel | 打开 DMG，拖入「应用程序」 |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64、ARM64 | 用系统软件安装器打开 DEB |

1. 在「设置 → 模型与 RAG」选择本地或云端对话模型，测试并启用。向量与重排模型可稍后配置。
2. 在右侧「知识库」添加一个文件夹，等索引完成。手边没材料可以[复制示例通知](https://savalet.infinitescope.site/#library)。
3. 选择「用于对话」，问一个能从文件中核实的问题。点引用查看原文，或[把资料接给常用的 Agent](skills/savalet-context/SKILL.md)。

## 从源码运行

使用 Node.js 24、pnpm 和 Rust 1.89+。在仓库根目录执行以下命令，按启动日志中的地址打开工作台。

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

运行[桌面端](docs/desktop-platforms.md)时，将最后一条命令换成 `pnpm --filter @savalet/app-desktop dev`。常用外部 Agent 的用户可参考[独立核心与按需启动](docs/core.md)。

[本地配置与独立部署](docs/usage-and-deploy.md) · [检索评测](eval/README.md) · [接口约定](docs/init/interface-contracts.md)

---

Savalet 取自 *Savoir*（知识）和 *Valet*（贴身管家）。作者 [InfiniteScope](https://github.com/InfiniteScope) · [博客](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
