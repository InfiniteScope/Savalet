// First retrieval only. The comparison of outlines is a candidate-coverage
// probe, not a separate search mode in Savalet. No chat model or private data.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { needsCoverage, orderEvidence, searchForCoverage, selectCoverage, buildDocumentOutline, type Evidence, type SearchMode } from "@savalet/contracts";
import { buildSearchQuery } from "@savalet/orchestrator";
import { normalizeAppConfig } from "../../apps/server/src/config.ts";
import { createEmbeddingBridgeServer } from "../../apps/server/src/embed-bridge.ts";
import { DEFAULT_RAG_RETRIEVAL } from "../../apps/server/src/rag-settings.ts";
import { withEvaluationIndex } from "./evaluation-index.ts";

// Each label is one reference document and a verbatim anchor within the
// answer. Alternate valid sources do not count. Keep labels out of the index.
const cases: [string, string, string, string][] = [
  ["section", "切换向量模型与升级旧库时怎么处理旧向量？", "usage-and-deploy", "旧向量不会混用"],
  ["section", "迁移、备份与恢复在哪个设置页面？", "usage-and-deploy", "确认后在下次启动时应用"],
  ["section", "独立核心的数据与兼容性有什么限制？", "core", "同一数据目录只允许一个独立 Core"],
  ["section", "导入技能时要选哪些文件？", "extensions", "再选 `references/`"],
  ["section", "连接本机 MCP 服务能选择多少工具？", "extensions", "每个服务最多 12 个"],
  ["section", "发现里的翻译与阅读有哪些翻译方式？", "discovery", "切换「本机翻译」与「LLM 翻译」"],
  ["section", "外部 Agent 撤回与恢复会删除技能吗？", "agent-connections", "技能文件会改名为备份"],
  ["section", "Windows 手动下载或升级应该选哪个文件？", "windows-release", "结尾的安装包"],
  ["section", "移动端方向中手机怎么配对？", "desktop-platforms", "手机扫描一次性配对码"],
  ["section", "分层文档导航的章节摘要默认开启吗？", "init/decisions", "outline_llm_summary_enabled"],
  ["detail", "Firefox 翻译附件要占用多少空间？", "discovery", "约 41 MB"],
  ["detail", "离线术语表区分大小写吗，最多多少项？", "discovery", "最多 64 项"],
  ["detail", "Qoder 自定义位置需要重新授权吗？", "agent-history-formats", "路径变更后旧授权暂停"],
  ["detail", "Codex 会从 response_item 恢复用户发言吗？", "agent-history-formats", "不会从 `response_item` 恢复"],
  ["detail", "每个来源最多保存多少个已处理指纹？", "agent-history-formats", "4,096 个已处理指纹"],
  ["detail", "D020 中 PDF 和纯文本的默认体积上限分别是多少？", "init/decisions", "64 MiB"],
  ["detail", "Windows 更新清单 latest.json 是做什么的？", "windows-release", "是更新清单"],
  ["detail", "ChangeRecord 里 detected_at 与 source_time 的区别？", "init/architecture", "系统发现变更的时间"],
  ["detail", "切到仅词法后已有向量还会参与查询吗？", "usage-and-deploy", "已有向量也不参与查询"],
  ["detail", "开启智能路由以后哪个模型负责归纳偏好？", "agent-connections", "使用「简单问答」模型"],
  ["paraphrase", "换了一个推理服务，以前同意给它的聊天内容还会继续传过去吗？", "agent-connections", "更换模型或服务地址后暂停发送"],
  ["paraphrase", "写邮件时也会套用我写周报的习惯么？", "agent-connections", "不会套用写周报的习惯"],
  ["paraphrase", "我只换了一下翻译选项，没点文章，会被收费吗？", "discovery", "切换不会触发翻译"],
  ["paraphrase", "电脑断网后还能翻译吗，用完多久释放内存？", "discovery", "空闲 12 秒后释放"],
  ["paraphrase", "关闭桌面窗口会把单独启动的检索进程一起停掉吗？", "core", "关窗不影响独立 Core"],
  ["paraphrase", "能不能让插件自己批准访问我的资料？", "init/decisions", "身份和权限完全由普通程序检查"],
  ["paraphrase", "切回原来的模型需要从头生成所有向量吗？", "usage-and-deploy", "切回原模型可复用"],
  ["paraphrase", "启动后看不到之前开发时的聊天了，该去哪里确认数据存放位置？", "windows-release", "核对目录"],
  ["paraphrase", "把软件挪到另一块硬盘之前，外部客户端的连接需要怎样处理？", "agent-connections", "建议先断开，移动后再接入"],
  ["paraphrase", "助手引用的目录概况能直接用来证明某个事实吗？", "init/decisions", "具体知识事实仍需回到原文"],
];

const root = resolve(import.meta.dirname, "../..");
const scope = { visible_scopes: ["owner-private"], workspace_id: "structure" };
const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
// Freeze the inputs before the report and queries themselves were published.
const base = process.env.SAVALET_EVAL_DOCS_REV || "0a0fe03b2d21455048db8a1772605c4db286ff17";
if (!/^(HEAD|[0-9a-f]{7,40})$/.test(base)) throw Error("Expected a commit ID");
const revision = git("rev-parse", "--verify", base + "^{commit}").trim();
const paths = git("ls-tree", "-r", "--name-only", "-z", revision).split("\0").filter(path =>
  /^(?:docs\/(?:init\/)?[\w-]+|apps\/(?:site|desktop)\/README|eval\/runners\/reports\/[\w-]+)\.md$/.test(path));
const files = new Map(paths.map(path => [path, git("show", revision + ":" + path)]));
const queries = cases.map(([group, q, file, anchor]) => {
  const path = "docs/" + file + ".md";
  if (files.get(path)?.split(anchor).length !== 2) throw Error("Label missing or ambiguous: " + path + " " + anchor);
  return { group, q, path, anchor, query: buildSearchQuery(q) };
});
const scratch = join(root, "artifacts", "tests");
mkdirSync(scratch, { recursive: true });
const dir = mkdtempSync(join(scratch, "structure-"));
const docs = join(dir, "corpus");
const outlines = Array.from(files, ([path, text]) => {
  const filename = join(docs, path);
  mkdirSync(dirname(filename), { recursive: true });
  writeFileSync(filename, text);
  const { nodes } = buildDocumentOutline({
    doc_id: path, file_id: path, workspace_id: scope.workspace_id, visibility: "owner-private",
    content_hash: revision, rel_path: path, mime: "text/markdown", text,
  });
  return { path, nodes };
});

// Rank documents by the best matching outline branch. Use the same
// weighting formula for headings alone and headings with previews.
function terms(text: string) {
  return new Set((text.toLowerCase().match(/[a-z0-9_]+|\p{Script=Han}+/gu) ?? []).flatMap(token =>
    /^[a-z0-9_]/.test(token) ? [token] : Array.from({ length: token.length - 1 }, (_, i) => token.slice(i, i + 2))));
}
function outlineRanker(previews: boolean) {
  const counts = new Map<string, number>();
  const branches = outlines.map(({ path, nodes }) => {
    const groups = nodes.map(node => terms(node.heading_path + (previews ? " " + (node.preview ?? "") : "")));
    for (const term of new Set(groups.flatMap(group => [...group]))) counts.set(term, (counts.get(term) ?? 0) + 1);
    return { path, groups };
  });
  return (query: string) => {
    const keys = Array.from(terms(query), key => ({ key, weight: Math.log((1 + files.size) / (1 + (counts.get(key) ?? 0))) }));
    const score = (group: Set<string>) => keys.reduce((sum, { key, weight }) => sum + (group.has(key) ? weight : 0), 0);
    return branches.map(({ path, groups }) => ({ path, score: Math.max(0, ...groups.map(score)) }))
      .filter(row => row.score > 0).sort((a, b) => b.score - a.score).map(row => row.path);
  };
}
const titles = outlineRanker(false), previews = outlineRanker(true);
const candidates = queries.map(({ query, path }) => {
  const ranked = previews(query);
  return { titleRank: titles(query).indexOf(path) + 1, previewRank: ranked.indexOf(path) + 1, ranked };
});
const portFlag = process.argv.indexOf("--ollama-port");
const port = portFlag === -1 ? 0 : Number(process.argv[portFlag + 1]);
if (portFlag !== -1 && (!Number.isInteger(port) || port < 1 || port > 65535)) throw Error("Invalid Ollama port");
const embedding = { provider: port ? "loopback_http" : "disabled", model: "qwen3-embedding:0.6b",
  dimensions: 1024, base_url: "http://127.0.0.1:" + (port || 11434) + "/v1" };
let failures = 0;
const bridge = createEmbeddingBridgeServer({
  config: normalizeAppConfig({ embedding }, {}), env: {},
  async fetch_impl(url, options) {
    if (!port || String(url) !== embedding.base_url + "/embeddings") throw Error("Unexpected upstream");
    const result = await fetch(url, { ...options, redirect: "error" });
    if (!result.ok) failures++;
    return result;
  },
});
const configPath = join(dir, "config.yaml");
const modes: SearchMode[] = port ? ["lexical", "hybrid"] : ["lexical"];
const { top_k, adjacent_chunks, max_chunks_per_doc, vector_min_score, rrf_vector_weight } = DEFAULT_RAG_RETRIEVAL;
const params = { ...scope, top_k, adjacent_chunks, max_chunks_per_doc, vector_min_score, rrf_vector_weight, include_diagnostics: true };
const poolSize = Math.min(50, Math.max(18, top_k * 3));
function fileOf(hit: Evidence) { return hit.locator.path?.replaceAll("\\", "/") ?? ""; }
function measure(hits: Evidence[], path: string, anchor: string) {
  const selected = hits.slice(0, top_k);
  const target = (hit: Evidence) => fileOf(hit) === path;
  return {
    doc: selected.findIndex(target) + 1,
    body: selected.findIndex(hit => target(hit) && hit.text.includes(anchor)) + 1,
    context: selected.findIndex(hit => target(hit) &&
      [hit.context_before, hit.text, hit.context_after].some(text => text?.includes(anchor))) + 1,
  };
}
// Counterfactuals over one fixed pool. Keep the candidate order inside each
// document. The optional outline vote goes only to its first passage, so
// several chunks from the same document cannot multiply one outline vote.
function comparePool(hits: Evidence[], ranked: string[], path: string, anchor: string) {
  const docs = ranked.slice(0, top_k);
  const gated = hits.filter(hit => docs.includes(fileOf(hit)));
  const seen = new Set<string>();
  const voted = hits.map((hit, i) => {
    const key = fileOf(hit);
    const rank = docs.indexOf(key);
    const extra = !seen.has(key) && rank >= 0 ? 1 / (60 + rank + 1) : 0;
    seen.add(key);
    return { hit, score: 1 / (60 + i + 1) + extra };
  }).sort((a, b) => b.score - a.score).map(row => row.hit);
  return { original: measure(hits, path, anchor), gated: measure(gated, path, anchor),
    voted: measure(voted, path, anchor), gatedSlots: Math.min(gated.length, top_k) };
}
const paired: { mode: SearchMode; group: string; q: string; variant: string; ms: number; calls: number; chars: number; doc: number; body: number; context: number }[] = [];
const poolRows: Array<{ q: string; mode: SearchMode } & ReturnType<typeof comparePool>> = [];
const rows: Array<{
  group: string; q: string; mode: SearchMode; parent: boolean; ms: number;
  titleRank: number; previewRank: number; doc: number; body: number; context: number;
}> = [];
try {
  if (port) await bridge.listen(0, "127.0.0.1");
  writeFileSync(configPath, JSON.stringify({
    ipc: { transport: "loopback_http", endpoint: "http://127.0.0.1:0" },
    storage: { data_dir: dir, sqlite_path: join(dir, "bench.sqlite") },
    workspaces: [{ id: scope.workspace_id, name: "Docs", path: docs, visibility: "owner-private",
      default_depth: "deep-index", allow_owner_write: false }],
    embedding: { ...embedding, bridge_endpoint: bridge.endpoint ?? undefined },
    document_parser: { provider: "disabled" },
  }));
  console.log({ revision, dir, documents: files.size, queries: queries.length });
  await withEvaluationIndex({ dir, configPath, expected: files.size, scope, upstreamFailures: () => failures }, async client => {
    for (const mode of modes) {
      await client.searchIndex({ ...params, mode, query: "检索预热" });
      for (const [i, { group, q, path, anchor, query }] of queries.entries()) {
        const { titleRank, previewRank } = candidates[i]!;
        // Interleave cold/warm order. Use the same visible scopes, index, neighbor
        // settings, parent flag and final number of passages in both arms.
        for (const adaptive of [i % 2 === 0, i % 2 !== 0]) {
          const started = performance.now();
          const k = adaptive && needsCoverage(query) ? Math.min(50, top_k * 2) : top_k;
          let calls = 0;
          const found = await searchForCoverage({
            searchIndex(p) { calls++; return client.searchIndex(p); },
          }, { ...params, mode, query, top_k: k, parent_child_enabled: false }, undefined, top_k, () => adaptive);
          if (mode === "hybrid" && !found.diagnostics?.vector_available) throw Error("Unexpected lexical fallback");
          const ordered = orderEvidence(q, found.hits);
          const hits = adaptive ? selectCoverage(q, ordered, top_k) : ordered.slice(0, top_k);
          paired.push({ mode, group, q, variant: adaptive ? "adaptive" : "fixed", ms: performance.now() - started,
            calls, chars: hits.reduce((sum, h) => sum + h.text.length, 0), ...measure(hits, path, anchor) });
        }
        for (const parent of [i % 2 === 0, i % 2 !== 0]) {
          const start = performance.now();
          const { hits, diagnostics } = await client.searchIndex({ ...params, mode, query, parent_child_enabled: parent });
          const ms = performance.now() - start;
          if (mode === "hybrid" && !diagnostics?.vector_available) throw Error("Unexpected lexical fallback");
          rows.push({ group, q, mode, parent, ms, titleRank, previewRank, ...measure(hits, path, anchor) });
        }
      }
      for (const [i, { q, path, anchor, query }] of queries.entries()) {
        const { hits, diagnostics } = await client.searchIndex({ ...params, mode, query, top_k: poolSize });
        if (mode === "hybrid" && !diagnostics?.vector_available) throw Error("Unexpected lexical fallback");
        poolRows.push({ q, mode, ...comparePool(hits, candidates[i]!.ranked, path, anchor) });
      }
    }
  });
} finally {
  if (bridge.server.listening) await bridge.close();
}
writeFileSync(join(dir, "results.json"), JSON.stringify({ revision, params, paths, rows, poolSize, poolRows, paired }, null, 2));
for (const mode of modes) for (const parent of [false, true]) {
  const subset = rows.filter(row => row.mode === mode && row.parent === parent);
  const times = subset.map(row => row.ms).sort((a,b) => a-b);
  const hit = (key: "titleRank" | "previewRank" | "doc" | "body" | "context") =>
    [1, top_k].map(k => subset.filter(row => row[key] > 0 && row[key] <= k).length);
  console.log({ mode, parent, titles: hit("titleRank"), previews: hit("previewRank"),
    docs: hit("doc"), body: hit("body"), context: hit("context"),
    p50: times[Math.ceil(times.length * .5)-1], p95: times[Math.ceil(times.length * .95)-1] });
}
for (const mode of modes) for (const strategy of ["original", "gated", "voted"] as const) {
  const subset = poolRows.filter(row => row.mode === mode);
  const hit = (key: keyof ReturnType<typeof measure>) =>
    [1, top_k].map(k => subset.filter(row => row[strategy][key] > 0 && row[strategy][key] <= k).length);
  console.log({ mode, poolSize, strategy, docs: hit("doc"), body: hit("body"), context: hit("context") });
}

for (const mode of modes) for (const variant of ["fixed", "adaptive"]) {
  const group = paired.filter(row => row.mode === mode && row.variant === variant);
  const times = group.map(row => row.ms).sort((a, b) => a - b);
  console.log({ mode, variant, count: group.length, calls: group.reduce((n, r) => n + r.calls, 0),
    top1: group.filter(r => r.context === 1).length, topK: group.filter(r => r.context > 0).length,
    chars: group.reduce((n, r) => n + r.chars, 0),
    p50: times[Math.ceil(times.length * .5) - 1], p95: times[Math.ceil(times.length * .95) - 1] });
}
