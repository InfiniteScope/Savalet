# Savalet（知侍）

> 高速、低 Token 消费、权限可控的目录知识与局部画像管家。

Savalet 是一个面向多工作区与内容站点的知识管理与局部画像 Agent Harness：它持续照看你指定的本地目录与博客站点，用确定性系统快速定位与取证，用分层路由控制模型成本，并在严格隔离作用域的前提下沉淀可迁移的局部用户画像。

> **当前状态：架构与契约已定型，准备进入工程骨架搭建与首轮多 Agent 协同开发。**

## 为什么做 Savalet

通用知识库往往只做平铺切片检索，既难以回答“整体结构与近期变化”，又容易在每轮对话里堆砌过多上下文导致慢响应和高 Token 消耗；而通用记忆工具又常把公开内容、项目事实与个人偏好混为一谈。

Savalet 围绕**高速、高性能、低 Token、快响应、强边界**构建五项核心能力：

| 能力 | 说明 |
|---|---|
| 极速本地数据面 | Rust 常驻守护进程（`savaletd`）负责目录扫描、OS 文件监听、内容哈希与 SQLite FTS5 / 轻量向量混合检索。 |
| 局部证据回查 | 所有具体事实回到带内容版本和精确行号切片的 `Evidence`，拒绝只靠摘要拍脑袋回答。 |
| 整体与双时态变化 | 维护 `corpus_profile`（目录画像）与区分“来源时间 / 系统感知时间”的 `change_profile`（变化画像）。 |
| 跨工作区局部用户画像 | 在本地问答中双轨沉淀按工作区隔离的 `user_profile`（显式生效 + 隐式草稿），支持 JSON / Markdown 导出与只读 MCP 暴露。 |
| 分层路径与双档模型 | 简单查询 0 模型调用毫秒直出；快模型负责摘要、草稿提炼与兜底分类；主模型仅处理复杂综合与多步任务。 |

## 首版 MVP 覆盖场景

首版同时支持 **InfBlog 公开博客** 与 **本机多个受控工作区**，交付 **HTTP SSE 接口、本地 CLI、只读 MCP Server、轻量 Web 控制台/聊天页** 四种入口：

- **InfBlog 公开访客（严格只读）**：总结单篇文章并附原文链接、按标签/算法检索（如 Tarjan、回溯、最近点对）、归纳全站主题与风格、查询近期更新、基于轻量安全抓取推荐类似博客；彻底隔离任何本地私人目录与 `user_profile`。
- **本地电脑主人模式（受控工作区）**：在多个已配置工作区内做代码/文档/笔记问答，支持逐次确认的受控笔记/备注写入（禁止删除与任意 Shell），并在对话中建立可审阅、可导出的局部 `user_profile`。

完整范围与验收标准见 [首版范围与验收](docs/init/mvp-scope.md)。

## 架构概览（Rust + TypeScript 模块化解耦）

```text
交付端 apps/       : server (HTTP SSE) | cli | mcp-server | web-console
业务插件 plugins/  : blog-public | local-notes
TS 控制面 packages/: orchestrator | router | llm-gateway | profile-corpus | profile-user | tool-runtime | web-tools | plugin-host | policy-core | contracts
                         ↕ Local IPC (UDS / Named Pipe / loopback)
Rust 数据面 crates/: savaletd (watcher | catalog | index [FTS5+Vector] | security | protocol)
```

详细模块职责与依赖规则见 [推荐架构](docs/init/architecture.md) 与 [模块接口约定](docs/init/interface-contracts.md)。

## 文档入口

建议按以下顺序阅读：

1. [项目定位与核心概念](docs/init/project-overview.md)
2. [首版范围与验收](docs/init/mvp-scope.md)
3. [设计决定与待决问题](docs/init/decisions.md)
4. [推荐架构](docs/init/architecture.md)
5. [模块接口约定](docs/init/interface-contracts.md)

早期竞品调研、可行性评估和图示生成脚本统一归档在 [docs/init](docs/init/README.md)。

## 名字含义

**Savalet** 由 **Savoir（知识）** 与 **Valet（贴身管家）** 组合而来。中文名“**知侍**”与“知识”读音相近，同时体现知识整理与长期贴身照料的含义。
