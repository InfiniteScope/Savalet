import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMockSavaletdClient, type IndexConfigureParams, type IndexSearchParams } from "@savalet/contracts";
import { readRetrievalPreferences } from "@savalet/contracts/embedding";
import { normalizeAppConfig, readMinerUApiKey } from "./config.ts";
import { createRagSettingsStore } from "./rag-settings.ts";
import { createSavaletServer } from "./server.ts";

function makeTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("unreadable retrieval preferences cannot re-enable profile embeddings in either reader", t => {
  const dir = makeTempDir("savalet-rag-profile-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file_path = join(dir, "rag-settings.json");
  const config = normalizeAppConfig({}, {});
  function verify(enabled: boolean) {
    const live = createRagSettingsStore({ config, file_path, env: {} }).resolveRetrieval();
    assert.equal(live.preference_embedding_enabled, enabled);
    assert.equal(readRetrievalPreferences(dir).preference_embedding_enabled, enabled);
  }
  verify(true);
  writeFileSync(file_path, JSON.stringify({ retrieval: { top_k: 4 } }));
  verify(true);
  for (const invalid of ["{", "null", "{}", '{"retrieval":[]}', '{"retrieval":{"preference_embedding_enabled":"false"}}']) {
    writeFileSync(file_path, invalid);
    verify(false);
  }
  renameSync(file_path, join(dir, "before.json"));
  mkdirSync(file_path);
  verify(false);
});

test("RAG update and reset only publish successfully persisted settings", t => {
  const dir = makeTempDir("savalet-rag-write-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file_path = join(dir, "rag.json");
  const store = createRagSettingsStore({ config: normalizeAppConfig({}, {}), file_path, env: {} });
  const before = store.update({ retrieval: { top_k: 4 } });
  renameSync(file_path, join(dir, "before.json"));
  mkdirSync(file_path);
  assert.throws(() => store.update({
    retrieval: { top_k: 9 }, chunking: { chunk_size_chars: 800 },
    document_parser: { provider: "mineru-cloud", mineru_api_key: "fixture-key" },
  }));
  assert.deepEqual(store.getPublicSnapshot(), before);
  assert.throws(() => store.reset());
  assert.deepEqual(store.getPublicSnapshot(), before);
  assert.deepEqual(readdirSync(dir).sort(), ["before.json", "rag.json"]);
});

test("MinerU credentials stay with the saved or configured origin, including reload and reset", t => {
  const dir = makeTempDir("savalet-rag-host-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { SAVALET_MINERU_API_KEY: "fixture-env", CUSTOM_KEY: "custom-env" };
  const config = normalizeAppConfig({ document_parser: { mineru_api_key_env: "CUSTOM_KEY" } }, env);
  const load = () => createRagSettingsStore({ config, file_path: join(dir, "rag.json"), env });
  let store = load();
  function key() {
    const active = store.getEffectiveDocumentParserConfig();
    return readMinerUApiKey(active.config, active.env);
  }
  assert.equal(key(), "custom-env");
  store.update({ document_parser: { provider: "mineru-cloud", mineru_api_key: "fixture" } });
  store.update({ document_parser: { mineru_api_host: "https://mineru.net/v2" } });
  assert.equal(key(), "fixture");
  store.update({ document_parser: { mineru_api_host: "https://other.example" } });
  assert.equal(key(), null);
  store = load();
  assert.equal(store.getPublicSnapshot().document_parser.has_mineru_api_key, false);
  assert.equal(key(), null);
  store.update({ document_parser: { mineru_api_key: "replacement" } });
  assert.equal(key(), "replacement");
  store.reset();
  assert.equal(key(), "custom-env");
  const malformed = { mineru_api_host: "https://user@broken.example", mineru_api_key: "invalid-host-key" };
  assert.throws(() => store.update({ document_parser: malformed }), TypeError);
  assert.equal(key(), "custom-env");
  writeFileSync(join(dir, "rag.json"), JSON.stringify({ document_parser: malformed }));
  store = load();
  assert.equal(key(), "custom-env");
});

test("RAG settings, Rerank mandatory test gate, partition overrides, and Recall Test API work end-to-end", async () => {
  const dir = makeTempDir("savalet-rag-settings-");
  try {
    const config = normalizeAppConfig({
      deployment: { mode: "local" },
      server: { host: "127.0.0.1", port: 0 },
      storage: { data_dir: dir, sqlite_path: join(dir, "savalet.sqlite") },
      workspaces: [
        {
          id: "ws_notes",
          name: "个人笔记",
          path: dir,
          visibility: "ws:notes",
          default_depth: "deep-index",
          allow_owner_write: false,
        },
        {
          id: "ws_archive",
          name: "归档项目",
          path: dir,
          visibility: "ws:archive",
          default_depth: "deep-index",
          allow_owner_write: false,
        },
      ],
      local_admin: {
        enabled: true,
        owner_token_env: "SAVALET_OWNER_TOKEN",
        require_loopback: true,
      },
    });

    const recordedConfigure: IndexConfigureParams[] = [];
    const recordedSearches: IndexSearchParams[] = [];
    const baseMock = createMockSavaletdClient({
      evidences: [
        {
          evidence_id: "ev_note_1",
          doc_id: "d_note_1",
          source_type: "note",
          source_id: "rag/design.md",
          title: "RAG 设计备忘",
          heading: "混合检索 > 上下文拼接",
          locator: { workspace_id: "ws_notes", path: "rag/design.md", start_line: 12, end_line: 24 },
          text: "混合检索结合 FTS5 与本地向量，并支持相邻分块上下文拼接。",
          context_before: "前导段落：定义分块大小与重叠行数。",
          context_after: "后续段落：说明重排模型降级机制。",
          context_start_line: 5,
          context_end_line: 32,
          content_version: "blake3:111",
          visibility: "ws:notes",
          score: 0.42,
          score_breakdown: {
            fused_score: 0.42,
            lexical_rank: 1,
            vector_score: 0.81,
            quality_weight: 1.0,
          },
        },
        {
          evidence_id: "ev_note_2",
          doc_id: "d_note_2",
          source_type: "note",
          source_id: "rag/rerank.md",
          title: "重排模型笔记",
          heading: "重排接口",
          locator: { workspace_id: "ws_notes", path: "rag/rerank.md", start_line: 1, end_line: 10 },
          text: "重排模型对候选片段二次打分，提升混合检索相关性。",
          content_version: "blake3:222",
          visibility: "ws:notes",
          score: 0.35,
          score_breakdown: {
            fused_score: 0.35,
            lexical_rank: 2,
            vector_score: 0.72,
            quality_weight: 1.0,
          },
        },
        {
          evidence_id: "ev_arch_1",
          doc_id: "d_arch_1",
          source_type: "note",
          source_id: "old/archive.md",
          title: "历史归档",
          locator: { workspace_id: "ws_archive", path: "old/archive.md", start_line: 1, end_line: 6 },
          text: "历史归档中的混合检索记录。",
          content_version: "blake3:333",
          visibility: "ws:archive",
          score: 0.5,
        },
      ],
    });

    const ipc = {
      ...baseMock,
      async searchIndex(params: IndexSearchParams) {
        recordedSearches.push(structuredClone(params));
        return baseMock.searchIndex(params);
      },
      async configureIndex(params: IndexConfigureParams) {
        recordedConfigure.push(structuredClone(params));
        return { ok: true, applied_workspaces: params.workspace_overrides?.length ?? 0 };
      },
    };

    let rerankShouldFail = false;
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      assert.ok(url.endsWith("/rerank"), `unexpected rerank URL: ${url}`);
      if (rerankShouldFail) {
        return new Response(JSON.stringify({ message: "upstream busy" }), {
          status: 503,
          headers: { "Content-Type": "application/json" },
        });
      }
      const body = JSON.parse(String(init?.body ?? "{}")) as { documents?: string[]; top_n?: number };
      const docs = Array.isArray(body.documents) ? body.documents : [];
      // 故意把第二条排在第一条前面，验证重排结果确实改写了顺序与分数。
      const results = docs.map((_, idx) => ({
        index: idx,
        relevance_score: idx === 1 ? 0.96 : 0.64,
      }));
      results.sort((a, b) => b.relevance_score - a.relevance_score);
      return new Response(
        JSON.stringify({ results: results.slice(0, body.top_n ?? results.length) }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const ownerToken = "test_owner_secret_rag_12345";
    const server = await createSavaletServer({
      config,
      ipc,
      env: { SAVALET_OWNER_TOKEN: ownerToken },
      cwd: dir,
      config_path: join(dir, "savalet.local.yaml"),
      knowledge_org_path: join(dir, "knowledge-org.json"),
      models_path: join(dir, "models.json"),
      rag_settings_path: join(dir, "rag-settings.json"),
      model_fetch_impl: fakeFetch,
    });

    const addr = await server.listen(0, "127.0.0.1");
    const base = `http://127.0.0.1:${addr.port}`;
    const authHeaders = {
      "Content-Type": "application/json",
      Authorization: `Bearer ${ownerToken}`,
    };

    try {
      // 1) 未鉴权访客不能访问 RAG 设置或召回测试
      const guestRag = await fetch(`${base}/api/admin/rag-settings`);
      assert.equal(guestRag.status, 403);
      const guestRecall = await fetch(`${base}/api/admin/rag/recall-test`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query: "混合检索" }),
      });
      assert.equal(guestRecall.status, 403);

      // 2) 读取与保存全局 RAG 设置并验证边界钳位及 index.configure 热同步
      const initialRes = await fetch(`${base}/api/admin/rag-settings`, { headers: authHeaders });
      assert.equal(initialRes.status, 200);
      const initialJson = (await initialRes.json()) as {
        retrieval: { top_k: number; adjacent_chunks: number; parent_child_enabled: boolean; preference_embedding_enabled: boolean };
        chunking: { chunk_size_chars: number; smart_chunk: boolean };
      };
      assert.equal(initialJson.retrieval.top_k, 6);
      assert.equal(initialJson.retrieval.adjacent_chunks, 1);
      assert.equal(initialJson.retrieval.parent_child_enabled, false);
      assert.equal(initialJson.retrieval.preference_embedding_enabled, true);
      assert.equal(initialJson.chunking.chunk_size_chars, 1200);

      const invalid = await fetch(`${base}/api/admin/rag-settings`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({ document_parser: { mineru_api_host: "broken", mineru_api_key: "private-fixture" } }),
      });
      assert.equal(invalid.status, 400);
      assert.ok(!(await invalid.text()).includes("private-fixture"));

      const updateRes = await fetch(`${base}/api/admin/rag-settings`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          retrieval: {
            top_k: 12,
            adjacent_chunks: 2,
            parent_child_enabled: true,
            preference_embedding_enabled: false,
            rrf_vector_weight: 2.2,
            vector_min_score: 0.45,
            max_chunks_per_doc: 2,
          },
          chunking: {
            smart_chunk: true,
            chunk_size_chars: 1400,
            chunk_overlap_chars: 200,
            chunk_separator: "---",
          },
          document_parser: {
            provider: "mineru-local",
            timeout_ms: 180_000,
            max_file_mb: 96,
            mineru_local_url: "http://127.0.0.1:8000",
          },
        }),
      });
      assert.equal(updateRes.status, 200);
      const updatedJson = (await updateRes.json()) as {
        settings: {
          retrieval: { top_k: number; adjacent_chunks: number; rrf_vector_weight: number };
          chunking: { chunk_size_chars: number; chunk_overlap_chars: number };
          document_parser: { provider: string; max_file_mb: number };
        };
        index_synced: boolean;
      };
      assert.equal(updatedJson.index_synced, true);
      assert.equal(updatedJson.settings.retrieval.top_k, 12);
      assert.equal(updatedJson.settings.retrieval.adjacent_chunks, 2);
      assert.deepEqual(readRetrievalPreferences(dir), {
        parent_child_enabled: true, preference_embedding_enabled: false, adjacent_chunks: 2,
      });
      assert.equal(updatedJson.settings.chunking.chunk_size_chars, 1400);
      assert.equal(updatedJson.settings.document_parser.provider, "mineru-local");
      assert.ok(recordedConfigure.length >= 2);
      assert.equal(recordedConfigure.at(-1)?.chunking?.chunk_size_chars, 1400);

      // 3) Rerank 强制连通测试门禁：测试失败拒保存，测试通过凭 test_token 保存且密钥脱敏
      rerankShouldFail = true;
      const failSave = await fetch(`${base}/api/admin/models/rerank`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          provider_name: "SiliconFlow",
          base_url: "https://api.siliconflow.cn/v1",
          api_key: "sk-rerank-secret-abcdef1234",
          model_id: "BAAI/bge-reranker-v2-m3",
        }),
      });
      assert.equal(failSave.status, 400);

      rerankShouldFail = false;
      const testRes = await fetch(`${base}/api/admin/models/rerank/test`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          base_url: "https://api.siliconflow.cn/v1",
          api_key: "sk-rerank-secret-abcdef1234",
          model_id: "BAAI/bge-reranker-v2-m3",
        }),
      });
      assert.equal(testRes.status, 200);
      const testJson = (await testRes.json()) as { ok: boolean; test_token?: string };
      assert.equal(testJson.ok, true);
      assert.ok(testJson.test_token);

      const saveRerankRes = await fetch(`${base}/api/admin/models/rerank`, {
        method: "PUT",
        headers: authHeaders,
        body: JSON.stringify({
          enabled: true,
          provider_name: "SiliconFlow",
          base_url: "https://api.siliconflow.cn/v1",
          api_key: "sk-rerank-secret-abcdef1234",
          model_id: "BAAI/bge-reranker-v2-m3",
          test_token: testJson.test_token,
        }),
      });
      assert.equal(saveRerankRes.status, 200);
      const savedRerankJson = (await saveRerankRes.json()) as {
        rerank: { verified: boolean; has_api_key: boolean; api_key_masked: string };
      };
      assert.equal(savedRerankJson.rerank.verified, true);
      assert.equal(savedRerankJson.rerank.has_api_key, true);
      assert.ok(!savedRerankJson.rerank.api_key_masked.includes("abcdef1234"));

      // 4) 分区级独立覆盖：排除归档分区参与默认检索 + 关闭归档分区向量化
      const orgRes = await fetch(`${base}/api/admin/knowledge`, { headers: authHeaders });
      const orgJson = (await orgRes.json()) as {
        partitions: Array<{ id: string; scope: string }>;
      };
      const archivePt = orgJson.partitions.find((p) => p.scope === "ws:archive");
      assert.ok(archivePt);

      const patchPtRes = await fetch(`${base}/api/admin/partitions/${encodeURIComponent(archivePt.id)}`, {
        method: "PATCH",
        headers: authHeaders,
        body: JSON.stringify({
          rag_overrides: {
            include_in_default_search: false,
            embed_enabled: false,
            top_k: 4,
          },
        }),
      });
      assert.equal(patchPtRes.status, 200);
      assert.equal(
        recordedConfigure
          .at(-1)
          ?.workspace_overrides?.find((w) => w.workspace_id === "ws_archive")?.embed_enabled,
        false,
      );

      // 5) 召回测试：默认范围应排除 ws:archive，命中 ws:notes 且被 Rerank 改写顺序（ev_note_2 排第一）
      const recallRes = await fetch(`${base}/api/admin/rag/recall-test`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          query: "混合检索",
          overrides: { top_k: 5, adjacent_chunks: 1 },
        }),
      });
      assert.equal(recallRes.status, 200);
      const recallJson = (await recallRes.json()) as {
        hits: Array<{
          evidence_id: string;
          context_before?: string;
          context_after?: string;
          score_breakdown?: { rerank_score?: number; vector_score?: number };
        }>;
        rerank: { status: string; model: string };
        diagnostics: { lexical_hits: number };
      };
      assert.equal(recallJson.rerank.status, "applied");
      assert.equal(recallJson.hits.length, 2);
      assert.ok(!recallJson.hits.some((h) => h.evidence_id === "ev_arch_1"));
      assert.equal(recallJson.hits[0]?.evidence_id, "ev_note_2");
      assert.equal(recallJson.hits[0]?.score_breakdown?.rerank_score, 0.96);
      assert.ok(recallJson.hits[1]?.context_before?.includes("前导段落"));
      assert.ok(recordedSearches.at(-1)?.include_diagnostics === true);
      assert.equal(recordedSearches.at(-1)?.adjacent_chunks, 1);
      assert.equal(recordedSearches.at(-1)?.parent_child_enabled, true);

      // 6) 显式选中归档分区时仍可召回该分区，且 Rerank 上游 503 时平滑降级
      rerankShouldFail = true;
      const archRecallRes = await fetch(`${base}/api/admin/rag/recall-test`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          query: "混合检索",
          partition_id: archivePt.id,
          overrides: { search_mode: "vector" },
        }),
      });
      assert.equal(archRecallRes.status, 200);
      const archRecallJson = (await archRecallRes.json()) as {
        hits: Array<{ evidence_id: string }>;
        effective_params: { top_k: number; search_mode: string };
      };
      assert.equal(archRecallJson.hits.length, 1);
      assert.equal(archRecallJson.hits[0]?.evidence_id, "ev_arch_1");
      assert.equal(archRecallJson.effective_params.top_k, 4);
      assert.equal(archRecallJson.effective_params.search_mode, "lexical");
      assert.equal(recordedSearches.at(-1)?.mode, "lexical");
      const searchCount = recordedSearches.length;
      const wrongRoot = await fetch(`${base}/api/admin/rag/recall-test`, {
        method: "POST", headers: authHeaders,
        body: JSON.stringify({ query: "混合检索", partition_id: archivePt.id, workspace_id: "ws_notes" }),
      });
      assert.equal(wrongRoot.status, 404);
      assert.equal(recordedSearches.length, searchCount);

      // 7) 2 条候选下 Rerank 上游 503 时平滑降级并保留原始顺序
      const degradedRecallRes = await fetch(`${base}/api/admin/rag/recall-test`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ query: "混合检索" }),
      });
      assert.equal(degradedRecallRes.status, 200);
      const degradedJson = (await degradedRecallRes.json()) as {
        hits: Array<{ evidence_id: string }>;
        rerank: { status: string; error_code?: string };
      };
      assert.equal(degradedJson.rerank.status, "degraded");
      assert.equal(degradedJson.rerank.error_code, "HTTP_503");
      assert.equal(degradedJson.hits[0]?.evidence_id, "ev_note_1");
    } finally {
      await server.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("literal hits stay local, active versions outrank old matches and omitted candidates survive", async () => {
  const { rerankEvidences } = await import("./rerank.ts");
  const target = { provider_name: "fixture", model_id: "test", enabled: true, api_key: "", base_url: "http://127.0.0.1:8888/v1" };
  const base = { source_type: "note" as const, visibility: "ws:notes", source_id: "docs",
    locator: { workspace_id: "ws_notes" }, content_version: "1" };
  const hits = [
    { ...base, doc_id: "old", evidence_id: "old", title: "P-1", text: "# 出行规范旧案\n已废止" },
    { ...base, doc_id: "new", evidence_id: "new", title: "P-2", text: "# 出行规范修订\n现行版本" },
    { ...base, doc_id: "else", evidence_id: "else", title: "P-3", text: "补充资料" },
  ];
  let calls = 0;
  const fetch_impl: typeof fetch = async () => {
    calls++;
    return Response.json({ results: [{ index: 1, relevance_score: 0.99 }] });
  };
  const exact = await rerankEvidences({ query: "P-2", top_k: 1, hits, target, fetch_impl });
  assert.equal(calls, 0);
  assert.equal(exact.hits[0]?.doc_id, "new");
  assert.equal(exact.status.status, "not_needed");
  const natural = await rerankEvidences({ query: "本次出行规范", top_k: 3, hits, target, fetch_impl });
  assert.equal(calls, 1);
  assert.equal(natural.status.status, "applied");
  assert.deepEqual(natural.hits.map(item => item.doc_id), ["new", "old", "else"]);
});
