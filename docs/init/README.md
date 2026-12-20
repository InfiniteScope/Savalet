# 设计文档与早期研究

[按任务找文档](../README.md) · [参与开发](../../CONTRIBUTING.md)

## 现行设计

- [产品定位与术语](project-overview.md) · [架构与模块边界](architecture.md)
- [决策记录](decisions.md)按 D 编号检索，V 表示待验证，O 表示待决定。
- [接口契约](interface-contracts.md)按结构名或方法查找，跨语言接口见 [§10](interface-contracts.md#ipc-v1)。
- [验证与协作](../../CONTRIBUTING.md#按改动范围验证)按改动范围选择检查。

## 历史背景

[首版范围与验收](mvp-scope.md)记录最初的产品范围。下表保留早期研究和设计取舍。

| 研究 | 图示与生成方式 |
|---|---|
| [目录知识调研](harness-directory-research.md) · [可行性与证据](harness-feasibility-evidence.md) | [早期架构](harness-architecture.png) · [生成脚本](render_harness_architecture.py) |
| [Agent 工作流程评估](agent-workflow-evaluation.md) | [原始流程](agent-workflow-original.png) · [修订流程](agent-workflow-revised.png) · [生成脚本](render_agent_workflow.py) |

更新生成图时同步脚本并检查布局。
