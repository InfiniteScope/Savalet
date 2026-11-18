# Savalet 验收与对照评测集（工作包 C）

本目录用于独立评测与对照验证（见 `docs/init/mvp-scope.md` 与 `decisions.md` 中的 `V001`–`V003`）：

- `datasets/`：存放 InfBlog 公开 `/feed.xml` 快照、本地示例工作区语料，以及带标准预期输出的评测题集（含越权与提示注入金丝雀测试）。
- `runners/`：存放平铺 RAG 基线对照脚本、双时态新鲜度评测脚本及黑盒安全回归测试。
