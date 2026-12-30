# Savalet 文档索引

按任务选择一行。表中的 § 是文档内的章节号，D、V、O 是[决策记录](init/decisions.md)中的编号。

| 任务 | 先查这里 | 实现与核对点 |
|---|---|---|
| 首次接入、API 与本机推荐、使用量 | [配置助手](setup-assistant.md) · [后台模型](background-models.md) · [Ollama 管理](ollama-management.md) | [推荐与撤销](../apps/server/src/setup-assistant.ts) · [交互](../apps/web-console/src/client/components/SetupAssistant.tsx) |
| 知侍的语气、追问和检索选择 | [回答流程](init/architecture.md#dialogue) · [对话评测](../eval/runners/reports/dialogue-2026-12-15.md) | [角色和本轮指引](../packages/orchestrator/src/dialogue.ts) · [路由](../packages/router/src/index.ts) |
| 个人兴趣、每日论文、反馈 | [发现与记忆](discovery.md) · D031 | [匹配与更新](../apps/server/src/discovery.ts) · [测试](../apps/server/src/discovery.test.ts) |
| 何时查知识库、何时使用偏好 | [资料和偏好的选择](context-selection.md) · [按需读取](usage-and-deploy.md) | [判断逻辑](../packages/profile-user/src/task-context.ts) · [五组实测与局限](../eval/runners/reports/context-intervention-2026-12-30.md) · [配对评分](../eval/runners/score-paired-knowledge.md) |
| PDF 原页、图注与视觉阅读 | [阅读与授权](pdf-reading.md) | [解析和定位](../apps/server/src/pdf-reader.ts) · [实操验收](../apps/web-console/tests/pdf-reader.py) |
| 项目决定、经验与跨会话复用 | [使用示例与边界](discovery.md#experience) · [筛选与实测](../eval/runners/reports/transfer-2026-12-14.md) | [经验提炼](../packages/profile-user/src/lessons.ts) · [任务意图](../packages/profile-user/src/practice.ts) |
| 画像来源、任务偏好、接入效果 | [日常学习](discovery.md#对话里怎样学到偏好) · [画像与作用域](init/architecture.md) · [个性化评测](../eval/README.md#personalization) | [共享筛选规则](../packages/profile-user/src/task-profile.ts) · [对照结果](../eval/runners/reports/personalization-2026-12-13.md) |
| 从对话中学习、拒用与本轮偏好 | [草稿与证据](preference-learning.md) · [偏好匹配与冲突](preference-selection.md) | [学习回归](../packages/profile-user/src/preference-learning.test.ts) · [选择回归](../packages/profile-user/src/preference-selection.test.ts) |
| Work 长任务、逐项确认与断点 | [使用与恢复](usage-and-deploy.md#任务中断后怎样继续) · [执行预算与交付核验](work-reliability.md) | [任务日志](../apps/server/src/work-journal.ts) · [任务栏](../apps/web-console/src/client/components/WorkTaskBar.tsx) · [发布前验收记录](../eval/runners/reports/candidate-2026-12-26.md) |
| 知识库目录管理 | [冻结目录与手动更新](folder-activity.md) | [数据服务](../crates/savaletd/src/daemon.rs) · [目录操作](../apps/web-console/src/client/components/FolderActivity.tsx) |
| 跨客户端接续与盲评 | [交接摘要和权限](discovery.md) · [离线盲评方法](../eval/README.md#离线配对与人工盲评) | [实测结果与局限](../eval/runners/reports/continuity-2026-12-29.md) · [计分规则](../eval/runners/lib/paired-trials.ts) |
| 安装、端口、配置、公开部署 | [运行指南](usage-and-deploy.md) | [启动器](../scripts/start-local.mjs) · [配置解析](../apps/server/src/config.ts) |
| 同名模型换权重、恢复未完成的向量 | [向量索引恢复](embedding-recovery.md) | [模型设置](../apps/server/src/model-registry.ts) · [向量桥约定](init/interface-contracts.md#本机向量桥) |
| 轻量常驻、终端查询、工作台唤醒 | [独立核心](core.md) · [接口](init/interface-contracts.md#core-v1) | [Rust Core](../crates/savaletd/src/core.rs) · [Windows 实测](../eval/runners/reports/core-2026-12-18.md) |
| 0.3.1 / 0.3.2 开发验收 | [偏好、检索与发现对照](../eval/runners/reports/knowledge-2026-12-30.md) | [独立问题](../packages/contracts/src/evidence-goals.ts) · [跨会话累积](../packages/profile-user/src/behavior-ledger.ts) |
| Android 与浏览器 Alpha | [安装、知识库、对话与模拟器](mobile-android.md) · [跨网配对与自建中继](mobile-relay.md) · [浏览器试用](mobile-alpha.md) · [传输协议和独立工具](mobile-transport.md) | [手机界面](../apps/mobile/) · [桌面配对](../apps/server/src/mobile/) · [隔离模拟器](../scripts/android/emulator.ps1) |
| 跨会话偏好、检索和手机联调 | [证据筛选](evidence-density.md) · [新旧版本对照与局限](../eval/runners/reports/knowledge-mobile-2026-12-30.md) | [行为证据](../packages/profile-user/src/behavior-ledger.ts) · [检索覆盖](../packages/contracts/src/evidence-coverage.ts) |
| 桌面体验与公测 | [发布与验收记录](desktop-beta.md) · [后台任务](background-progress.md) · [桌面平台指南](desktop-platforms.md) · [官网与下载](../apps/site/README.md) | 托盘、浮窗、引导、主题页、macOS 与 Linux |
| 桌面壳、终端、验证器 | [桌面端](../apps/desktop/README.md) · D027、D030 | [宿主桥](../apps/desktop/src-tauri/src/bridge.rs) · [服务端](../apps/server/src/server.ts) |
| Windows 安装包与更新 | [安装、签名与发布](windows-release.md) | [打包脚本](../scripts/windows/package.ps1) · [更新校验](../apps/desktop/src-tauri/src/updates.rs) |
| 页面、交互、CSP | [WebUI 约定](../CONTRIBUTING.md#webui) · [交互验收表](ui-acceptance.md) | [前端](../apps/web-console/src/client/) · [构建检查](../apps/web-console/src/web-console.test.ts) |
| 模块归属、检索、路由、画像 | [架构与请求管线](init/architecture.md) · [术语](init/project-overview.md) | [Rust 数据面](../crates/) · [TS 控制面](../packages/) |
| 召回、对话与工具开销 | [复现命令](../eval/README.md#检索与-work-实测) | [检索实测](../eval/runners/reports/retrieval-2026-12-17.md) · [日常对话与跨端偏好](../eval/runners/reports/conversation-2026-12-18.md) · [Work 文件工具](../eval/runners/reports/work-2026-12-17.md) · [断点恢复与用量对照](../eval/runners/reports/work-recovery-2026-12-19.md) |
| IPC、路径与索引 | [接口 §10](init/interface-contracts.md#ipc-v1) | [Rust 分派](../crates/savaletd/src/daemon.rs) · [TS 客户端](../packages/contracts/src/http-client.ts) |
| 鉴权、插件、文件写入 | [接口 §8–9、§13](init/interface-contracts.md) · D012、D016、D028–D030 | [策略](../packages/policy-core/) · [路径](../crates/savalet-security/) · [写入测试](../apps/server/src/workspace-write-policy.test.ts) |
| 我的插件、技能、MCP 与官方扩展 | [个人插件入门](plugin-development.md) · [使用与开发指南](extensions.md) | [脚手架](../scripts/plugin.mjs) · [服务端](../apps/server/src/extensions/) · [SDK 示例](../packages/plugin-host/examples/sources.ts) |
| DSH 与 Pi 兼容 | [连接 DSH 知识库](../examples/dsh-bridge/README.md) · [社区插件实测](plugin-compatibility.md) | [主动检索对照实验](dsh-bridge-evaluation.md) |
| 工具发现与选择 | [Work 如何选择插件](extensions.md#work-怎么选工具) · [证据与完成度校验](tool-discovery-quality.md) | [多目标任务对照](multi-goal-evaluation.md) · [语义发现与交付实测](tool-discovery-evaluation.md) · [早期多插件对照](tool-selection-evaluation.md) |
| CLI、MCP、上下文简报 | [接入指南](agent-connections.md) · [历史格式](agent-history-formats.md) · [贡献适配器](agent-history-adapters.md) · [使用示例](../skills/savalet-context/SKILL.md) · [接口 §14](init/interface-contracts.md#agent-interop) | [CLI](../apps/cli/) · [MCP 工具](../apps/mcp-server/src/index.ts) |
| 终端运行 Work、外部 Agent 互调 | [交互终端与只读管道](cli.md) · [向 Pi 或 OpenCode 发起文本咨询](agent-bridge.md) | [CLI 与 TUI](../apps/cli/src/agent/) · [Pi 只读示例](../apps/cli/examples/pi-read-only.ts) · [外发审批](../apps/server/src/agent-bridge.ts) |
| 测试、跨模块协作 | [贡献与验证](../CONTRIBUTING.md) · [评测](../eval/README.md) | [根脚本](../package.json) · [Rust 工作区](../Cargo.toml) |
| 查项目进度或历史原因 | [发布与验收记录](desktop-beta.md) · [首版资料与图示](init/README.md) | 对照当前工作树和相关提交 |

**判断依据**　已接受且仍适用的决定优先于设计说明，后续明确修订覆盖原条款。协议以[接口约定](init/interface-contracts.md)和两端类型共同核对。实际行为查实现与测试，发现偏差时明确指出并同步受影响的规范。
