<p align="center">
  <strong>简体中文</strong> ·
  <a href="docs/readme/en.md">English</a> ·
  <a href="docs/readme/zh-Hant.md">繁體中文</a> ·
  <a href="docs/readme/ja.md">日本語</a> ·
  <a href="docs/readme/ko.md">한국어</a> ·
  <a href="docs/readme/es.md">Español</a> ·
  <a href="docs/readme/fr.md">Français</a> ·
  <a href="docs/readme/pt-BR.md">Português (Brasil)</a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/savalet-mark-dark.svg">
    <img src="assets/brand/savalet-mark-light.svg" alt="" width="76">
  </picture>
</p>
<h1 align="center">Savalet 知侍</h1>
<p align="center"><strong>Savoir（知识）与 Valet（贴身管家），合在一起就是 Savalet。</strong><br>
「知侍」谐音「知识」。它在本机整理你的资料和偏好，让你换个 Agent 也能接着工作。</p>
<p align="center">
  <a href="LICENSE"><img alt="Apache-2.0 许可证" src="assets/brand/badges/license.svg"></a>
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

## 下个月，我要做一次技术分享

下个月有一场关于大模型的技术交流会，我受邀做一次十五分钟的分享。最近我一直在研究 Agent 的记忆，正好借这个机会，聊聊自己的发现。

**《Agent 的记忆越多，就越懂我们吗？》**

我和 Codex 一起定下了这个题目。接入知侍后，它能翻阅我以前存的论文和研究笔记，也知道我习惯从实际问题讲起，多讲实验和自己的理解。

我在「发现」里查资料，用本地翻译读英文摘要，把值得细看的论文和技术博客存进知识库。[LongMemEval 的一组实验](https://arxiv.org/html/2410.10813v2#S3.F3)让我有点意外。只看相关的几段对话，模型的准确率竟然比读完整段聊天记录更高。

我和 Codex 写好发言稿，点开引用核对数字，再换到常用的办公 Agent 做幻灯片。它也接入了知侍，能读到我授权的定稿和笔记，还知道我偏爱大图、少字，每页只讲一个观点。

试讲时，同事说：“看到这张图，我才明白你开头为什么这么问。”我索性把图挪到了前面。讲完之后，我在知侍里确认了一条新偏好。

> 做技术分享时，先展示实验现象，再解释背后的原理。

下次准备分享时，换个 Agent 也能沿用这个习惯。

[![Windows 工作台中对照阅读笔记，核实发言稿里的实验数据](apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

*Windows 实机界面，使用独立的示例对话和资料。[到官网体验这次分享的准备过程](https://savalet.infinitescope.site/#scenes)*

## 一份资料，多种用法

- **只运行需要的部分。** 只查笔记和偏好时，单个 Rust 进程就能提供检索和简报。启用按需启动后，需要对话时再唤起工作台，空闲后自动释放。
- **沿用现有文件夹。** 给指定目录建立索引，按工作区限定检索范围。支持 Markdown、PDF、Office 文档等格式。移出知识库时保留磁盘原件。
- **让偏好有依据。** 从日常对话和反复纠正中整理建议，按场景审核、修改或删除。外部 Agent 提出的偏好先进入草稿。
- **让 Agent 按需取用。** 在「设置 → 跨端接入」连接 OpenCode、Codex CLI 等客户端。可以只共享偏好，也可以允许查询知识库。偶尔协作时，预览并导出一份 Markdown 简报就够了。
- **给知识库添新资料。** 在[发现](docs/discovery.md)追踪 arXiv、Hacker News 和技术博客。用本地语言包把英文标题与摘要译成简体中文，再把选中的文章整理成带来源的笔记。
- **按需打开工具。** 在 Chat 里问，在 Work 里核对写入变更。桌面悬浮窗、终端等官方插件可以单独安装、停用或卸载。

| [审核画像与偏好](https://savalet.infinitescope.site/#memory) | [预览交给 Agent 的简报](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![深色外观下的用户画像](apps/site/public/media/profile-dark.webp) | ![仅导出已生效的协作偏好](apps/site/public/media/agent.webp) |

**数据边界**　索引、画像和对话历史保存在本机。使用云端模型或远程解析服务时，相关内容会发给相应服务商。外部 Agent 也会按自身配置处理查询结果。写入需要目标目录授权，默认逐次确认。

## 安装与上手

已经在用 Codex、OpenCode 或其他能操作本机的 Agent？复制下面这段话发给它即可。

```text
请从 https://github.com/InfiniteScope/Savalet 安装或复用本机 Savalet，保留已有配置，接入你当前的客户端并验证连接。涉及私人资料或密钥时先征求我的同意。
```

安装时请使用本仓库发布的对应平台安装包并核对 `SHA256SUMS`。接入前检查已有配置并备份，只合并 Savalet 的条目。重启客户端后可先核对 MCP 工具列表，无需读取私人笔记。需要手动导入技能的客户端可在「设置 → 跨端接入」查看说明。

从 [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases) 下载适合你电脑的安装包。界面支持简体中文和英文，可在「设置 → 外观与语言」中切换。

| 平台 | 架构 | 安装方式 |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | 运行 EXE，支持[应用内更新](docs/windows-release.md) |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon、Intel | 打开 DMG，拖入「应用程序」。[首次启动与公测签名说明](docs/desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64、ARM64 | 用系统软件安装器打开 DEB |

1. 在「设置 → 模型与 RAG」选择本地或云端对话模型，测试并启用。向量与重排模型可稍后配置。
2. 在右侧「知识库」选择「添加目录」，等索引完成。手边没材料可以[复制示例阅读笔记](https://savalet.infinitescope.site/#library)，保存成 Markdown 文件后添加所在目录。
3. 在目录旁选「用于对话」。如果用了示例笔记，可以问「在 LongMemEval 实验里，GPT-4o 读完整聊天记录和只看相关对话时，哪种情况下答得更准？请给出出处。」点引用核对原文，或[把资料接给常用的 Agent](skills/savalet-context/SKILL.md)。

## 从源码运行

使用 Node.js 24、pnpm 和 Rust 1.89+。在仓库根目录执行以下命令，按启动日志中的地址打开工作台。

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

运行[桌面端](docs/desktop-platforms.md)时，将最后一条命令换成 `pnpm --filter @savalet/app-desktop dev`。常用外部 Agent 的用户可参考[独立核心与按需启动](docs/core.md)。

[本地配置与独立部署](docs/usage-and-deploy.md) · [检索评测](eval/README.md) · [参与开发](CONTRIBUTING.md)

---

[Apache-2.0](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md) · 作者 [InfiniteScope](https://github.com/InfiniteScope) · [博客](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
