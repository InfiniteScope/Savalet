# Savalet 初始文档

本目录保存项目启动阶段的设计文档、调研记录和图示。

## 当前开发应以哪些文档为准

| 文档 | 用途 |
|---|---|
| [项目定位与核心概念](project-overview.md) | 统一产品目标（InfBlog + 本地受控多工作区 + 局部画像）、用户和基本概念。 |
| [首版范围与验收](mvp-scope.md) | 明确首版做什么、不做什么，以及 KimiWork 验收标准。 |
| [设计决定与待决问题](decisions.md) | 记录已接受的架构与产品决定（含 Rust + TS 混合架构与三方协同模式）。 |
| [推荐架构](architecture.md) | 说明模块化仓库布局、单向依赖规则、双档模型、安全边界与三类画像机制。 |
| [模块接口约定](interface-contracts.md) | 为跨语言与多 Agent 并行开发提供冻结的数据结构、错误码和 Local IPC 协议。 |

如果文档之间出现冲突，优先顺序为：**已接受的设计决定 → 当前开发文档 → 历史调研记录**。修改已接受的决定时，需由指挥者同步更新相关文档。

## 历史调研记录

这些文件用于保留项目初期的调研脉络（部分技术栈选型已被后续 `decisions.md` 中的 Rust + TypeScript 独立混合架构修订），仅供了解设计演变，不应直接当作当前开发任务。

| 文件 | 内容 |
|---|---|
| [目录 Harness 前期调研](harness-directory-research.md) | 早期竞品、目录处理和整体架构调研。 |
| [可行性与证据评估](harness-feasibility-evidence.md) | Claude Code、Codex、DSH、GraphRAG、OpenViking 等参照，以及局部问答与整体画像的可行性。 |
| [Agent 工作流程评估](agent-workflow-evaluation.md) | 对原流程的逐项修改、快捷处理路径、权限检查和插件边界。 |

## 图示

- [早期推荐架构](harness-architecture.png)
- [用户提供的原始流程](agent-workflow-original.png)
- [修订后的工作流程](agent-workflow-revised.png)

`render_harness_architecture.py` 与 `render_agent_workflow.py` 是对应图示的生成脚本。修改图示时，应通过脚本重新生成并检查文字、箭头和布局，不要只留下无法维护的图片。
