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
<p align="center"><strong>本地优先的个人知识库，支持在多个 AI Agent 之间共享资料和工作偏好。</strong><br>
Savalet 取自法语 <em>savoir</em>（知识）和 <em>valet</em>（贴身管家），中文名「知侍」谐音「知识」。</p>
<p align="center">
  <a href="LICENSE"><img alt="Apache-2.0 许可证" src="assets/brand/badges/license.svg"></a>
  <a href="docs/core.md"><img alt="核心 Rust" src="assets/brand/badges/core.svg"></a>
  <a href="apps/desktop/README.md"><img alt="桌面 Tauri 2" src="assets/brand/badges/desktop.svg"></a>
  <a href="skills/savalet-context/SKILL.md"><img alt="Agent 接入 MCP 和 CLI" src="assets/brand/badges/agents.svg"></a>
</p>
<p align="center">
  <a href="https://savalet.infinitescope.site/">官网</a> ·
  <a href="https://savalet.infinitescope.site/#beta">下载</a> ·
  <a href="https://savalet.infinitescope.site/#guide">使用教程</a> ·
  <a href="https://savalet.infinitescope.site/#faq">常见问题</a> ·
  <a href="docs/README.md">开发文档</a>
</p>

## 核心功能

- **文档检索与问答**　索引指定目录中的 Markdown、PDF 和 Office 文档，点击引用核对原文。可以暂停某个目录的自动更新，或将它冻结，暂时从检索中排除。
- **偏好管理**　手动记录工作习惯，或审核从对话中提取的偏好建议。读取外部 Agent 的本机记录需逐个授权。
- **[跨端接入](docs/agent-connections.md)**　通过 MCP 或 CLI 让 Codex、OpenCode 等客户端查询偏好或检索资料，也可导出 Markdown 简报。
- **[发现与翻译](docs/discovery.md)**　浏览中英文论文、技术社区和博客，用本机语言包或大模型翻译标题和摘要，保存带出处的笔记。
- **桌面工作台**　在 Chat 中查询资料，在 Work 中预览文件变更。悬浮窗和终端等官方插件可单独安装、停用或卸载。
- **个人插件**　在「设置 → 插件 → 我的插件」导入技能与提示模板，或扫描本机 DSH 和 Pi 扩展，逐个授权[受支持的单文件工具](docs/extensions.md#复用-dsh-和-pi-工具)。可以从[会议纪要示例](examples/vendor/meeting-notes)开始，按[开发指南](docs/plugin-development.md)在独立目录中制作和分享插件。
- **DSH 知识库**　安装[只读桥接插件](examples/dsh-bridge/README.md)并授权后，Work 可以按问题检索 DSH 的资料。无需再导入文档或重建索引。可查阅[社区插件兼容实测](docs/plugin-compatibility.md)。
- **[独立运行](docs/core.md)**　只需检索、偏好查询和简报时，可单独运行 Rust 核心服务 `savaletd`。工作台支持按需启动，空闲时自动退出。

**数据与权限**　索引、画像和对话历史保存在本机。偏好建议经确认后生效。云端模型和远程解析服务会收到处理所需的内容，外部 Agent 按自身配置处理查询结果。写入文件需要目录授权，默认逐次确认。

[![Savalet Windows 工作台实机截图，右侧证据面板显示示例回答引用的原文](apps/site/public/media/workbench.webp)](https://savalet.infinitescope.site/#ask)

## 安装与上手

从 [GitHub Releases](https://github.com/InfiniteScope/Savalet/releases) 下载对应平台的安装包，使用同一版本的 `SHA256SUMS` 核对文件。可在「设置 → 外观与语言」切换简体中文和英文。

| 平台 | 架构 | 安装方式 |
| --- | --- | --- |
| [Windows](https://savalet.infinitescope.site/#windows) | x64 | 运行 EXE，支持[应用内更新](docs/windows-release.md) |
| [macOS](https://savalet.infinitescope.site/#macos) | Apple Silicon、Intel | 打开 DMG，拖入「应用程序」。[首次启动与公测签名说明](docs/desktop-platforms.md#构建与分发) |
| [Ubuntu 24.04](https://savalet.infinitescope.site/#linux) | x64、ARM64 | 用系统软件安装器打开 DEB |

<details>
<summary>也可以让已有的 Agent 安装并接入 Savalet（展开复制提示词）</summary>

```text
请从 https://github.com/InfiniteScope/Savalet 安装或复用本机 Savalet，保留已有配置，接入你当前的客户端并验证连接。涉及私人资料或密钥时先征求我的同意。
```

接入前请备份客户端配置，只合并 Savalet 的条目。重启客户端后，可通过 MCP 工具列表验证连接，无需读取私人笔记。手动接入说明见「设置 → 跨端接入」。

</details>

1. 在「设置 → [配置助手](docs/setup-assistant.md)」选择「使用 API」或「在本机运行」。已有密钥时，测试并启用一个对话模型即可开始。向量与重排模型可稍后添加。
2. 在右侧「知识库」选择「添加目录」，等待索引完成。移除目录时，磁盘上的原文件会保留。
3. 在目录旁选择「用于对话」，针对文件内容提问，点击引用核对原文。也可以[接入常用的 Agent](skills/savalet-context/SKILL.md)。

## 使用示例 · 准备一场技术分享

假设你要在技术交流会上做一次 15 分钟的分享，题目是「Agent 的记忆越多，就越懂我们吗？」

1. **查找资料**　在「发现」里查阅关于 Agent 记忆的论文，把有用的内容存入知识库。也可以直接复制[示例阅读笔记](https://savalet.infinitescope.site/#library)，保存为 Markdown 文件，放进已添加的目录。
2. **核对数据**　问 Savalet「在 LongMemEval 实验中，GPT-4o 读取完整记录和只看相关对话时，准确率分别是多少？」点击引用找到笔记，再与[论文图 3(b)](https://arxiv.org/html/2410.10813v2#S3.F3) 对照。
3. **撰写发言稿**　在「设置 → 跨端接入」连接 Codex，授权它查阅笔记和已确认的偏好。让它沿用你从实际问题讲起的习惯，围绕这两组数据起草发言稿。
4. **制作幻灯片**　把定稿存入知识库，换用接入同一知识库的办公 Agent。它可以根据讲稿和「每页只讲一个观点」的偏好制作幻灯片。

试讲后，你发现把对比图放在开头更容易讲清楚。把「做技术分享时，先展示实验结果，再解释原理」记入「用户画像」，下次换个已授权的 Agent 也能沿用这个习惯。

[在官网查看从资料检索到试讲的完整示例](https://savalet.infinitescope.site/#scenes)

| [审核画像与偏好](https://savalet.infinitescope.site/#memory) | [预览交给 Agent 的简报](https://savalet.infinitescope.site/#agents) |
| --- | --- |
| ![深色外观下的用户画像](apps/site/public/media/profile-dark.webp) | ![仅导出已生效的协作偏好](apps/site/public/media/agent.webp) |

## 从源码运行

使用 Node.js 24、pnpm 和 Rust 1.89+。在仓库根目录执行以下命令，按启动日志中的地址打开工作台。

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

运行[桌面端](docs/desktop-platforms.md)时，将最后一条命令换成 `pnpm --filter @savalet/app-desktop dev`。常用外部 Agent 的用户可参考[独立核心与按需启动](docs/core.md)。

在源码版工作台运行时，通过[终端 Work](docs/cli.md) 用 `savalet tui` 逐项确认并续做，或用 `savalet run` 让可信程序发起只读任务。[外部咨询](docs/agent-bridge.md)需本人在原终端逐次审批。

[本地配置与独立部署](docs/usage-and-deploy.md) · [检索评测](eval/README.md) · [参与开发](CONTRIBUTING.md)

---

[Apache-2.0](LICENSE) · [第三方声明](THIRD_PARTY_NOTICES.md) · 作者 [InfiniteScope](https://github.com/InfiniteScope) · [博客](https://infinitescope.site/) · [Kzxia001@gmail.com](mailto:Kzxia001@gmail.com)
