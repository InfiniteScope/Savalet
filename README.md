# Savalet（知侍）

Savalet 是本机上的个人知识管家。它把资料、批注和偏好整理成可追溯的上下文，供你和外部 Agent 按需使用。可以按目录查看近期变化，按文档和行号核对出处，也可以限定简报的长度。

如需对外提供问答，请参阅[服务器部署说明](docs/usage-and-deploy.md)，在独立实例启用「公开问答」插件。桌面版只提供个人工作台。

## 本地试用

Windows x64 安装版自带 Node.js 和检索服务。安装、终端标签与应用内更新见 [Windows 桌面指南](docs/windows-release.md)。macOS 和 Linux 已通过双架构开发版验证，环境准备与安装计划见[桌面平台指南](docs/desktop-platforms.md)。以下步骤适用于从源码运行。

在仓库根目录使用 Node.js 24、pnpm 和支持 Rust 2024 的工具链。先按[运行指南](docs/usage-and-deploy.md)选择工作区和模型配置。

```sh
pnpm install
cargo build -p savaletd
pnpm build:web
pnpm start
```

按启动日志中的地址打开 Web 工作台。使用 [Tauri 桌面端](apps/desktop/README.md)时，将最后一条命令换成 `pnpm --filter @savalet/app-desktop dev`，桌面壳会托管本地服务。

## 选择入口

只需要查笔记、读偏好或给外部 Agent 接入 MCP 时，可以[单独运行 Rust 核心](docs/core.md)，按需唤起工作台。默认启动方式保持不变。

本地主人可在[发现](docs/discovery.md)订阅研究方向、阅读论文和技术博客，按需用模型总结文章，确认后将笔记存入指定知识库。

- **查询知识库**　使用 Web 或桌面工作台。需要脚本、CLI 或 MCP 接入时，查看[外部 Agent 使用指南](skills/savalet-context/SKILL.md)。
- **开发与验收**　按[文档索引](docs/README.md)查找模块、协议、决策和测试。
- **复现检索对照实验**　查看[评测集和指标口径](eval/README.md)。

Savalet 由 Savoir（知识）与 Valet（贴身管家）组合而来，中文名「知侍」与「知识」谐音。
