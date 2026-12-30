# 知识问答五组配对评分

同一道题固定模型版本、权限和评分规则，分别记录 A 原始 Agent、B 用户直接给原文、C 传统 RAG、D Agent 自主查找、E 自适应方案。每套题中每个题号都要跑齐五组。把知道文件位置的任务和需要跨库找资料的任务分到不同的 `suite`，便于区分直接阅读和查找成本。

## 离线评分

从仓库根目录运行。评分器只读取结果行，既不启动服务也不调用模型。

```powershell
node scripts/run-check.mjs node --test eval/runners/score-paired-knowledge.test.mjs
node eval/runners/score-paired-knowledge.mjs artifacts/tests/lab38/results.jsonl
node eval/runners/score-paired-knowledge.mjs artifacts/tests/lab38/results.jsonl artifacts/tests/lab38/summary.json
```

输入文件由实验执行方提供。输入路径写 `-` 时读标准输入，省略输出路径时写标准输出。指定输出文件时使用新文件名，避免覆盖先前结果。

每行一个 UTF-8 JSON 对象。以下为某题 E 组的示例，实际评分还需要同套同题的 A 至 D 组。

```json
{"id":"demo-1","arm":"E","suite":"lookup","kind":"multi","correct":true,"expected":2,"hits":2,"cited":3,"supported":2,"profile":false,"useProfile":false,"input":480,"output":36,"ms":945.5,"error":false}
```

| 字段 | 约定 |
|---|---|
| `suite`、`id`、`arm` | 题集、题号、组别。使用没有个人信息的代号。组别仅支持大写 A 至 E |
| `kind` | 题型。图表阅读统一写 `figure`，其他题型使用非空字符串 |
| `correct` | 答案经判分后的布尔结果。资料不足时，正确说明缺失也可以得分 |
| `expected`、`hits` | 必要证据条数及其中命中的条数。重复命中同一证据只计一次 |
| `cited`、`supported` | 给出的引用总数及其中实际支持对应陈述的条数 |
| `profile`、`useProfile` | 前者记录本组实际是否注入个人信息，后者标记本题是否需要个人信息，均为布尔值 |
| `input`、`output`、`ms` | 本题本组实测输入与输出 token 数、耗时毫秒。各组采用相同边界，包含重试 |
| `error` | 可选布尔值，默认 `false`。调用或处理失败时填 `true`，仍要保留其余字段和实际成本 |

配对键是 `(suite,id)`。同一配对的 `kind`、`expected`、`useProfile` 必须一致。缺组、重复组、空输入、字段类型错误和超出总数的命中均会终止评分。计数为非负整数，耗时为非负有限数。若整道题的五条记录都缺失，评分器无法从输入中发现，需另对照题单核实任务总数。

## 指标

输出中的 `overall` 和 `suites[题集]` 均含题数 `tasks` 和 `arms` 下各组指标。比率字段保留分子 `numerator`、分母 `denominator` 及比例 `rate`。分母为零时比例为 `null`。总体按原始计数汇总，避免小题集占过高权重。

| 字段 | 计算方法 |
|---|---|
| `accuracy` | 答对题数 / 全部题数 |
| `citationPrecision` | 有效引用数 / 总引用数 |
| `recall` | 命中的必要证据数 / 全部必要证据数 |
| `regression` | A 答对而本组答错的题数 / A 答对的题数 |
| `gain` | A 答错而本组答对的题数 / A 答错的题数 |
| `netCorrect` | 相比 A 多答对的题数，等于 `gain` 分子减去 `regression` 分子 |
| `figureAccuracy` | 答对的图表题数 / 全部图表题数 |
| `irrelevantProfile` | 无需个人信息却被注入的题数 / 无需个人信息的题数 |
| `errors` | 执行失败的题数 |
| `input`、`output`、`tokens`、`ms` | 输入、输出、二者合计的 token 数及逐题耗时之和 |

失败记录按答错处理，保留证据及引用分母、注入情况和实际开销，必要证据命中与受支持引用均记零。A 组失败也按答错计。未给出引用时，引用精确率无法体现遗漏，应一并查看召回率。耗时求和描述逐题累计用时，并行执行时可能大于实际经过的时间。一次性建库、存储及费用需单独记录。

## 复现合成样本

[生成脚本](fixtures/knowledge-blind-v1.py)包含 20 组知识题和 10 组图表题，所有人物、文档、个人偏好和观测数据均为虚构。首次盲测后仅用作公开回归集。运行环境为 Windows、Python 3.13、PyMuPDF 1.28.2、ReportLab 5.0.1、Pillow 12.3.0 和系统自带的微软雅黑常规与粗体字体。

```powershell
python -B eval/runners/fixtures/knowledge-blind-v1.py
```

脚本生成 `artifacts/tests/lab38/blind.json`、两份各五页的 PDF 和十张整页 PNG，逐个核验已有文件，遇到不同内容停止。题集 SHA-256 为 `933021d36de84b71793f79d72fcc3ec7b7e5a3b4a1383229af31cc325d86620d`。不同字体版本可能产生不同图像。PDF 原生文字含正文和图注，图中数值需从页面图像读取。生成物留在本地。

题集是 JSON 数组，供实验执行方读取。每题包含问题、虚构文档、用户指定范围、偏好背景和判分依据。执行时把 `gold`、`patterns`、`useProfile` 留给评分端，按组别约定提供资料。正则命中只说明必要字段出现，需复核方向颠倒、额外错误陈述和否定表达。实验结束后将答案、证据、引用及用量判定汇总成上述 JSONL 再评分。
