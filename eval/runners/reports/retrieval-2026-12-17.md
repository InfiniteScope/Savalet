# 本机检索对照 · 2026-12-17

在 Windows 笔记本上用 13,816 篇公开文档、1,572 条查询，分别跑旧版与新版 `savaletd`。**Qwen3 的查询指令在三组数据上都改善了纯向量排序。合并请求降低了请求数，真实建库耗时有升有降。** 不能把单项的相对提升套到整个知识库体验。

## 相关性

同一组文档和标注，左右分别为旧版和新版。按文档 ID 去重，每文档最多一个分块，取前 10，关闭相邻扩展，向量阈值为 0，RRF 向量权重为 1。nDCG 使用线性相关性收益，Recall 计算每条查询找回的正例比例后取平均。

| 数据集 | 文档 / 查询 | 词法 nDCG@10 | 向量 nDCG@10 | 混合 nDCG@10 | 混合 Recall@10 |
|---|---:|---:|---:|---:|---:|
| NFCorpus | 3,633 / 323 | .2882 → .2965 | .2338 → .3627 | .3103 → .3547 | .1528 → .1735 |
| SciFact | 5,183 / 300 | .5858 → .6169 | .5999 → .6843 | .6792 → .6843 | .8181 → .8227 |
| CovidRetrieval 5k | 5,000 / 949 | .7155 → .7155 | .8223 → .8512 | .8410 → .8530 | .9547 → .9694 |

- NFCorpus 纯向量 nDCG@10 相对上升 55.1%，混合检索相对上升 14.3%。其他两组混合增幅较小。中文使用抽样文档池，不能对比完整语料排行榜。
- 新版按[模型卡](https://huggingface.co/Qwen/Qwen3-Embedding-0.6B)区分 Qwen3-Embedding 的查询与正文。只改查询输入，已有正文向量可继续使用。英文词法保留优先精确匹配，多词放宽时先检查覆盖再按 BM25 排序。
- 另一组对照按[默认检索参数](../../../apps/server/src/rag-settings.ts)直接调用 IPC。每次 6 个分块，每篇至多 3 个，扩展相邻 1 个，向量阈值 .38。未经过上层重排、聊天路由或答案生成。

| 默认 IPC 混合检索 | nDCG@6 | Recall@6 | 前 6 未命中正例的查询占比 |
|---|---:|---:|---:|
| NFCorpus | .3258 → .3532 | .1295 → .1355 | 31.27% → 32.20% |
| SciFact | .6674 → .6748 | .7596 → .7774 | 22.67% → 20.67% |
| CovidRetrieval 5k | .8340 → .8483 | .9268 → .9442 | 7.27% → 5.58% |

NFCorpus 平均排序变好，但未命中正例的查询净增 3 条。新版返回空列表的 11 条短查询，在旧版前 6 和新版零阈值前 10 中也都没找到标注正例。保留全局默认阈值，后续应单测短查询与专名。

## 时间和资源

Windows、Node 24、Rust release、本地 Ollama `qwen3-embedding:0.6b`、1024 维。每个语料库单独启动服务、从空库构建。已预热模型，每个检索模式先预热 5 次，查询串行执行。延迟包含本机 IPC 与真实向量推理。

| 数据集 | 分块 | 建库模型请求 | 首次建库秒数 | 混合 p50 毫秒 | 混合 p95 毫秒 |
|---|---:|---:|---:|---:|---:|
| NFCorpus | 6,495 | 3,633 → 407 | 145.6 → 158.0 | 48.65 → 29.86 | 57.41 → 34.89 |
| SciFact | 8,684 | 5,183 → 544 | 321.4 → 297.2 | 80.49 → 79.85 | 98.95 → 88.48 |
| CovidRetrieval 5k | 5,000 | 5,000 → 338 | 147.5 → 131.1 | 110.37 → 33.53 | 143.76 → 40.48 |

- 对照使用本机留存的旧版数据服务和本轮修改版，非固定负载下的两次发布构建。旧版没有用途字段，桥接层保持原输入。新检索实现见 `1611ce4`。表中耗时取第一次完整对照。补充英文词形边界后重跑三组词法，并完整重跑 NFCorpus。NFCorpus 词法从初测 .2970 修订为 .2965，向量及混合分数不变，再次建库为 219.7 秒，混合 p50 为 40.05 毫秒。
- 不能承诺固定倍数提速。SciFact 词法初测 p50 为 11.67 → 24.72 毫秒，在同一数据库副本顺序复测 300 条查询为 11.66 → 12.03 毫秒。耗时受前后台负载、GPU 和文件缓存影响。
- 单独用固定 1024 维测试向量排除模型推理，预热 5 次后测 60 次，三组各自返回的有序前 10 个证据 ID 与旧版完全一致。三组 p50 分别从 73.69、54.54、38.11 降至 21.18、30.85、21.38 毫秒。代价是活跃期工作集从约 14 MiB 增到 41–54 MiB。NFCorpus 复测中空闲 30 秒后回到 14 MiB，重新查询恢复映射。这里只测数据服务，不含模型与 UI。仍是精确线性扫描。

## 复现

把各快照放入同一目录，按下表命名。脚本不下载数据或模型。

| 参数 | 语料与问题 | 标注 |
|---|---|---|
| `nfcorpus` | [BeIR/nfcorpus](https://huggingface.co/datasets/BeIR/nfcorpus) 的 `nfcorpus_corpus.parquet`、`nfcorpus_queries.parquet` | [test](https://huggingface.co/datasets/BeIR/nfcorpus-qrels) 存为 `nfcorpus_test.tsv` |
| `scifact` | [BeIR/scifact](https://huggingface.co/datasets/BeIR/scifact) 的 `scifact_corpus.parquet`、`scifact_queries.parquet` | [test](https://huggingface.co/datasets/BeIR/scifact-qrels) 存为 `scifact_test.tsv` |
| `covid` | [C-MTEB/CovidRetrieval](https://huggingface.co/datasets/C-MTEB/CovidRetrieval) 的 `covid_corpus.parquet`、`covid_queries.parquet` | [dev](https://huggingface.co/datasets/C-MTEB/CovidRetrieval-qrels) 存为 `covid_qrels.parquet` |

中文 959 条正例标注对应 **830 篇不同文档**。保留这些文档，按输入行序从其余文档中用 Python `Random(42)` 抽 4,170 篇。文档 ID 按字符串排序、以换行连接的 SHA-256 为 `587e8e4f05ef0ee165dbf6e6ac63b70847393ef59fb119b9c3f9703022d8ba32`。

在仓库根目录准备新的输出目录名，示例使用 NFCorpus。替换数据集名称即可运行其他两组。

```sh
cargo build --release -p savaletd
uv run eval/runners/prepare-retrieval.py nfcorpus target/snapshots target/nfcorpus
node eval/runners/run-retrieval.ts target/nfcorpus qwen3 --defaults
```

[转换器](../prepare-retrieval.py)需要 Python 3.10+ 和 PyArrow。[运行器](../run-retrieval.ts)使用本机 `127.0.0.1:11434/v1`，`qwen3` 后可加要比较的可执行文件路径。检查首行 `dir` 下的各模式 JSON 可复核单题排名。空标注、快照不匹配、索引未完成和向量不可用时会报错。固定向量的隔离测量是额外实验，不包含在默认命令中。
