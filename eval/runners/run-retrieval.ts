// Isolated cold-start benchmark. No local user config, external provider or live daemon.
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SavaletdClient, SearchMode } from "@savalet/contracts";
import { withEvaluationIndex } from "./evaluation-index.ts";
import { normalizeAppConfig } from "../../apps/server/src/config.ts";
import { createEmbeddingBridgeServer } from "../../apps/server/src/embed-bridge.ts";
import { DEFAULT_RAG_RETRIEVAL } from "../../apps/server/src/rag-settings.ts";

interface Query {
  qid: string;
  text: string;
  qrels: Record<string, number>;
}

interface Dataset {
  id_to_rel: Record<string, string>;
  queries: Query[];
}

const root = resolve(import.meta.dirname, "../..");
const scope = { visible_scopes: ["owner-private"], workspace_id: "benchmark" };

export function scoreRanking(ids: string[], qrels: Record<string, number>, k = 10) {
  const ideal = Object.values(qrels).filter((r) => r > 0).sort((a, b) => b - a);
  if (!ideal.length) throw new Error("Missing positive qrels");
  const actual = [...new Set(ids)].slice(0, k).map((id) =>
    Object.hasOwn(qrels, id) ? Math.max(0, qrels[id]!) : 0);
  const dcg = (rels: number[]) => rels.slice(0, k).reduce((s, r, i) => s + r / Math.log2(i + 2), 0);
  const first = actual.findIndex((r) => r > 0);
  return {
    ndcg: dcg(actual) / dcg(ideal),
    recall: actual.filter((r) => r > 0).length / ideal.length,
    mrr: first < 0 ? 0 : 1 / (first + 1),
    empty: Number(ids.length === 0),
    noRelevant: Number(first < 0),
  };
}

export function validateDataset(data: Dataset, docs: string[]) {
  const paths = new Set(Object.values(data.id_to_rel));
  if (!paths.size || !data.queries.length) throw new Error("Empty benchmark");
  if (paths.size !== Object.keys(data.id_to_rel).length || paths.size !== docs.length || docs.some((p) => !paths.has(p))) {
    throw new Error("docs/ does not match id_to_rel (use a flat, dedicated workspace)");
  }
  const seen = new Set<string>();
  for (const { qid, text, qrels } of data.queries) {
    if (!qid || seen.has(qid) || !text.trim()) throw new Error("Invalid or duplicate query: " + qid);
    seen.add(qid);
    if (!Object.values(qrels).some((v) => v > 0) ||
        Object.entries(qrels).some(([id, score]) => !Number.isFinite(score) || !Object.hasOwn(data.id_to_rel, id))) {
      throw new Error("Invalid relevance labels: " + qid);
    }
  }
}

async function evaluate(client: SavaletdClient, data: Dataset, mode: SearchMode, dir: string, defaults = false) {
  const { top_k, max_chunks_per_doc, adjacent_chunks, vector_min_score, rrf_vector_weight } = defaults
    ? DEFAULT_RAG_RETRIEVAL
    : { top_k: 10, max_chunks_per_doc: 1, adjacent_chunks: 0, vector_min_score: 0, rrf_vector_weight: 1 };
  const paths = new Map(Object.entries(data.id_to_rel).map(([id, path]) => [path.replaceAll("\\", "/"), id]));
  const search = async (query: Query) => {
    const start = performance.now();
    const { hits, diagnostics } = await client.searchIndex({
      ...scope, mode, query: query.text, top_k, max_chunks_per_doc, adjacent_chunks,
      include_diagnostics: true, vector_min_score, rrf_vector_weight,
    });
    const ms = performance.now() - start;
    if (mode !== "lexical" && !diagnostics?.vector_available) {
      throw new Error("Vector search fell back to lexical");
    }
    const ranked = hits.map((hit) => {
      const id = paths.get((hit.locator.path ?? "").replaceAll("\\", "/"));
      if (!id) throw new Error("Unknown document in result");
      return id;
    });
    return { qid: query.qid, ms, ranked, ...scoreRanking(ranked, query.qrels, top_k) };
  };
  for (const query of data.queries.slice(0, 5)) await search(query);
  const rows: Awaited<ReturnType<typeof search>>[] = [];
  for (const query of data.queries) rows.push(await search(query));
  const latency = rows.map((r) => r.ms).sort((a, b) => a - b);
  const percentile = (p: number) => +latency[Math.ceil(p * rows.length) - 1]!.toFixed(2);
  const mean = (key: keyof ReturnType<typeof scoreRanking>) =>
    +(rows.reduce((sum, r) => sum + r[key], 0) / rows.length).toFixed(4);
  const label = defaults ? "hybrid-ipc-defaults" : mode;
  writeFileSync(join(dir, label + ".json"), JSON.stringify(rows));
  console.log(JSON.stringify({
    mode: label, top_k, queries: rows.length, ndcg: mean("ndcg"), recall: mean("recall"),
    mrr: mean("mrr"), empty: mean("empty"), noRelevant: mean("noRelevant"),
    p50: percentile(0.50), p95: percentile(0.95),
  }));
}

async function run() {
  const [, , input, profile = "lexical", executable] = process.argv.filter((arg) => arg !== "--defaults");
  if (!input || !["lexical", "hashing", "qwen3"].includes(profile)) {
    throw new Error("Usage: node eval/runners/run-retrieval.ts <prepared dataset> [lexical|hashing|qwen3] [savaletd] [--defaults]");
  }
  const data: Dataset = JSON.parse(readFileSync(join(input, "meta.json"), "utf8"));
  const expected = Object.keys(data.id_to_rel).length;
  const entries = readdirSync(join(input, "docs"), { withFileTypes: true });
  if (entries.some((entry) => !entry.isFile())) throw new Error("docs/ must contain only regular files");
  validateDataset(data, entries.map((e) => e.name));
  const target = join(root, "target");
  mkdirSync(target, { recursive: true });
  const dir = mkdtempSync(join(target, "retrieval-"));
  const configPath = join(dir, "bench.yaml");
  const embedding = {
    provider: profile === "qwen3" ? "loopback_http" : profile === "hashing" ? "hashing" : "disabled",
    dimensions: profile === "qwen3" ? 1024 : 256,
    model: "qwen3-embedding:0.6b", base_url: "http://127.0.0.1:11434/v1",
  };
  let requests = 0, inputs = 0, failures = 0;
  const bridge = createEmbeddingBridgeServer({
    config: normalizeAppConfig({ embedding }, {}), env: {},
    async fetch_impl(url, options) {
      if (String(url) !== embedding.base_url + "/embeddings") throw new Error("Unexpected benchmark upstream");
      const { input } = JSON.parse(String(options?.body));
      requests++;
      inputs += Array.isArray(input) ? input.length : 1;
      const res = await fetch(url, { ...options, redirect: "error" });
      if (!res.ok) failures++;
      return res;
    },
  });
  try {
    if (profile === "qwen3") {
      await bridge.listen(0, "127.0.0.1");
      const probe = await fetch(bridge.endpoint!, {
        method: "POST", body: JSON.stringify({ input: ["warmup"], purpose: "document" }),
      });
      if (!probe.ok) {
        throw new Error("Local Qwen3 warmup failed: " + probe.status);
      }
      await probe.json();
      requests = inputs = failures = 0;
    }
    writeFileSync(configPath, JSON.stringify({
      ipc: { transport: "loopback_http", endpoint: "http://127.0.0.1:0" },
      storage: { data_dir: dir, sqlite_path: join(dir, "bench.sqlite") },
      workspaces: [{ id: scope.workspace_id, name: "Benchmark", path: resolve(input, "docs"),
        visibility: "owner-private", default_depth: "deep-index", allow_owner_write: false }],
      embedding: { ...embedding, bridge_endpoint: bridge.endpoint ?? undefined },
      document_parser: { provider: "disabled" },
    }));
    console.log(JSON.stringify({ profile, expected, dir }));
    await withEvaluationIndex({
      executable, configPath, expected, dir, scope, upstreamFailures: () => failures,
    }, async (client, indexMs) => {
      console.log(JSON.stringify({ indexMs, requests, inputs, failures }));
      if (profile === "qwen3" && (inputs < expected || failures)) throw new Error("Check embedding coverage");
      await evaluate(client, data, "lexical", dir);
      if (profile !== "lexical") {
        await evaluate(client, data, "vector", dir);
        await evaluate(client, data, "hybrid", dir);
        if (process.argv.includes("--defaults")) await evaluate(client, data, "hybrid", dir, true);
      }
    });
  } finally {
    if (bridge.server.listening) await bridge.close();
  }
}

if (import.meta.main) await run();
