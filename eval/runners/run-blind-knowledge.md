# 公开知识问答五组实验

运行器只使用公开合成题。默认[原题集](fixtures/knowledge-blind-v1.py)共 30 题，包括 20 道文字题和 10 道图表题。另有 48 道[干扰题](fixtures/knowledge-interference-v1.json)和 36 道[中英文留出题](fixtures/knowledge-transfer-v1.json)。题集公开后的重复实验属于回归测试。不能据此估算私人资料上的收益或独立盲测表现。

## 运行

在 Windows 仓库根目录执行。需要已安装的仓库依赖、Node.js 24、Git 和本地提交 `167a1eb50f80f3a35505c28b382e821347909587`。合成题使用 Python 3.13、PyMuPDF 1.28.2、ReportLab 5.0.1、Pillow 12.3.0 及系统微软雅黑常规与粗体。字体版本会影响页面图像。所需组件和模型均需预先具备，运行器不联网下载。

先用固定模拟回复走完全流程，不启动或请求模型。

```powershell
node scripts/run-check.mjs node eval/runners/run-blind-knowledge.mjs --mock
```

如需本机实测，明确指定已运行的本机 Ollama 服务。只接受 `http://127.0.0.1:端口`，使用原生 `/api/chat`。必须能在本机提供 `qwen3.5:4b` 并支持图像。样例端口按实际服务替换。

```powershell
node scripts/run-check.mjs node eval/runners/run-blind-knowledge.mjs --ollama http://127.0.0.1:11434
```

只运行干扰题集时增加 `--interference`。它读取固定的合成 JSON，不需要 Python、字体或 PDF 渲染。两套题各从 ABCDE 开始轮换，各自汇总。以下两条命令分别用于模拟执行和正式本机执行。

```powershell
node scripts/run-check.mjs node eval/runners/run-blind-knowledge.mjs --interference --mock
node scripts/run-check.mjs node eval/runners/run-blind-knowledge.mjs --interference --ollama http://127.0.0.1:11434
```

用 `--transfer` 替代 `--interference` 可运行独立的 36 道留出题，包括 24 道常识或给定条件题与 12 道需查本地材料的题。它只使用仓库内的合成文本，输出在 `artifacts/tests/knowledge-transfer-随机后缀/`。每次成功运行产生 180 行结果，含预热共 217 次请求。这些题公开后只能用作回归。详见[实测与人工复核口径](reports/context-intervention-2026-12-30.md)。

每次在 `artifacts/tests/` 创建新的 `knowledge-blind-随机后缀/` 或 `knowledge-interference-随机后缀/`，控制台打印本次路径。程序在新目录内重建每题独立的 SQLite 词法索引。默认题集另生成两份五页论文，题集 SHA-256 必须等于 `933021d36de84b71793f79d72fcc3ec7b7e5a3b4a1383229af31cc325d86620d`。只读适配器的可见范围为 `ws:heldout`，不接入现有知识库、画像、配置、向量服务或先前运行结果。没有续跑或自选输入、输出路径。失败后再次运行会保留旧目录。

## 方法

各组使用相同回答提示词。采样温度为 0，种子为 42，上下文 4096，最多生成 192 个 token，关闭思考与流式输出。模型预热一次，按题号依次轮换 ABCDE、BCDEA、CDEAB、DEABC、EABCD。正常完成原题时共 181 个请求，包括预热、150 次回答和 30 次 D 组动作选择。干扰题共 289 个请求，包括预热、240 次回答和 48 次动作选择。预热单列，D 组规划请求计入本题成本。固定种子仍不能保证跨模型权重、运行时和硬件逐字一致。

| 组别 | 本轮提供的材料 |
| --- | --- |
| A 原始 Agent | 问题本身 |
| B 直接给原文 | 用户指定的原文，未指定时直接给必要证据。需要个人偏好时给合成偏好。图表题给指定原页。作为理想化参照，该组假定用户已找好资料。 |
| C 传统检索 | 在固定旧提交上调用 `savalet_search_evidence`，词法检索最多五条 |
| D Agent 选择 | 同一模型先看文件编号和名称，选择 PASS、PROFILE、OPEN 或 SEARCH 一次。OPEN 按编号打开，SEARCH 复用 C 的检索。它只衡量单次动作选择。 |
| E 自适应 | 当前工作树的 `decideTaskContext` 分别判断偏好和资料。按判断直接打开选定原件、跳过检索或调用当前 `savalet_brief`，最多五条、6000 字符，关闭简报内自动画像。 |

每道题的合成文档路径为 `records/编号.md`，每份文档一个文本块。C、D 从指定 Git 提交直接加载旧版工具和契约，不切换工作树。B 使用给定页码，D、E 打开图表时按问题定位原页，提供本机渲染的整页图与原生文字。检索仅得图注文字时不计作命中图表证据。

## 输出与检查

| 文件 | 内容 |
| --- | --- |
| `answers.jsonl` | 逐题逐组评分、证据命中、引用、偏好、图像、token、用时和失败状态 |
| `human.jsonl` | 题号、组别及原始回复，供人工复核 |
| `summary.json` | [配对评分器](score-paired-knowledge.md)生成的总表和本次题集汇总 |
| `metadata.json` | 模拟标志、模型参数、旧提交、题集校验值、生成与建库用时、SQLite 文件大小、预热、取页用时及失败数 |

分数按必要字段正则计算。引用以去重后的编号映射到标准证据，符合编号不能证明文本确实支持陈述。建议复核单位、方向、否定语义和额外错误。组内耗时包含取证与模型请求，建库成本单列。模拟结果目录含 `-mock-`，只用于检查执行路径。前两题出错会提前停止。其他题的失败保留在记录中，命令最终返回非零。

以下测试使用独立的回环 HTTP 替身，核对请求、图像和五组评分，不请求真实模型。省略环境开关时只检查参数边界。

```powershell
$env:SAVALET_BLIND_FIXTURE_TEST = "1"
node scripts/run-check.mjs node --test eval/runners/run-blind-knowledge.test.mjs
```
