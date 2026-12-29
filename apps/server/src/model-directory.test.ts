import assert from "node:assert/strict";
import test from "node:test";
import { fetchModelDirectory } from "./model-directory.ts";

const base = { base_url: "https://models.example", api_key: "demo-secret" };

test("OpenCode Go lists only its subscription catalog, without changing other providers or following links", async () => {
  for (const [base_url, list, go] of [
    ["https://opencode.ai/inference/go/openai/v1", "https://opencode.ai/inference/go/v1/models", true],
    ["https://opencode.ai/inference/go/openai/v1/chat/completions", "https://opencode.ai/inference/go/v1/models", true],
    ["https://api.moonshot.cn/v1", "https://api.moonshot.cn/v1/models", false],
    ["https://api.deepseek.com", "https://api.deepseek.com/models", false],
    ["https://proxy.invalid/inference/go/openai/v1", "https://proxy.invalid/inference/go/openai/v1/models", false],
  ] as const) {
    const result = await fetchModelDirectory(async (url, init) => {
      assert.equal(String(url), list);
      assert.equal(init?.method, "GET");
      assert.equal(init.redirect, "error");
      const headers = new Headers(init.headers);
      assert.equal(headers.get("authorization"), "Bearer " + base.api_key);
      assert.equal(headers.get("user-agent"), go ? "Savalet" : null);
      assert.equal(headers.get("x-opencode-session"), null);
      return Response.json({ data: [{ id: "new-text-model" }, { id: "vector-embed" }] });
    }, { ...base, base_url, protocol: "openai", kind: "llm" });
    assert.deepEqual(result, { models: ["new-text-model"], others: ["vector-embed"] });
  }
});

test("model discovery classifies and sorts IDs without limiting the directory to 24", async () => {
  const data = [
    { id: "new-text", created: 1932000123 }, { id: "custom-rank", type: "rerank" },
    { id: "things", task: "feature-extraction" }, { id: "BAAI/bge-m3" },
    { id: "BAAI/bge-reranker-new" }, { id: "new-text" }, { id: "gpt-image-1" },
    ...Array.from({ length: 70 }, (_, i) => ({ id: "my-private-" + i, created: i })),
  ];
  const fetchImpl: typeof fetch = async (url, init) => {
    assert.equal(url, "https://models.example/v1/models");
    assert.equal(init?.redirect, "error");
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer demo-secret");
    return Response.json({ data });
  };
  const opts = { ...base, protocol: "openai" as const, base_url: base.base_url + "/v1/embeddings" };
  const chat = await fetchModelDirectory(fetchImpl, { ...opts, kind: "llm" });
  assert.equal(chat.models.length, 71);
  assert.deepEqual(chat.models.slice(0, 2), ["new-text", "my-private-69"]);
  assert.equal(chat.others?.length, 5);
  const embed = await fetchModelDirectory(fetchImpl, { ...opts, kind: "embedding" });
  assert.deepEqual(embed.models, ["things", "BAAI/bge-m3"]);
  const rerank = await fetchModelDirectory(fetchImpl, { ...opts, kind: "rerank" });
  assert.deepEqual(rerank.models, ["custom-rank", "BAAI/bge-reranker-new"]);
});

test("Jina direct IDs use the API name while gateway names retain the provider prefix", async () => {
  const upstream = async () => Response.json({ data: [
    { id: "jina-ai/jina-clip-next", output_modalities: ["embeddings"] },
    { id: "jina-ai/jina-reranker-next", output_modalities: ["text"] },
  ] });
  const options = { ...base, protocol: "openai" as const, kind: "embedding" as const };
  const direct = { ...options, base_url: "https://api.jina.ai/v1" };
  assert.deepEqual((await fetchModelDirectory(upstream, direct)).models, ["jina-clip-next"]);
  assert.deepEqual((await fetchModelDirectory(upstream, { ...direct, kind: "rerank" })).models, ["jina-reranker-next"]);
  assert.deepEqual((await fetchModelDirectory(upstream, options)).models, ["jina-ai/jina-clip-next"]);
});

test("Google model methods and pagination override name heuristics", async () => {
  const pages: string[] = [];
  const result = await fetchModelDirectory(async (url, init) => {
    const u = new URL(String(url));
    assert.equal(u.pathname, "/v1beta/models");
    assert.equal(new Headers(init?.headers).get("x-goog-api-key"), base.api_key);
    assert.equal(u.searchParams.has("key"), false);
    pages.push(u.searchParams.get("pageToken") ?? "");
    return Response.json(pages.length === 1 ? {
      models: [{ name: "models/embed-old", supportedGenerationMethods: ["generateContent"] }],
      nextPageToken: "page+2",
    } : { models: [{ name: "models/gecko", supportedGenerationMethods: ["embedContent"] }] });
  }, { ...base, protocol: "gemini", kind: "embedding" });
  assert.deepEqual(pages, ["", "page+2"]);
  assert.deepEqual(result, { models: ["gecko"], others: ["embed-old"] });
});

test("Claude uses cursor values without following links, Cohere uses its rerank directory", async () => {
  let page = 0;
  const result = await fetchModelDirectory(async (url, init) => {
    const u = new URL(String(url));
    assert.equal(u.origin + u.pathname, base.base_url + "/v1/models");
    assert.equal(new Headers(init?.headers).get("x-api-key"), base.api_key);
    if (page++) assert.equal(u.searchParams.get("after_id"), "end");
    return Response.json({ data: [{ id: "claude-" + page }], has_more: true, last_id: "end",
      next: "https://other.example" });
  }, { ...base, protocol: "anthropic", kind: "llm" });
  assert.deepEqual(result.models, ["claude-1", "claude-2"]);
  assert.match(result.warning!, /部分/);
  const cohere = await fetchModelDirectory(async (url) => {
    assert.equal(url, "https://api.cohere.com/v1/models?endpoint=rerank");
    return Response.json({ models: [{ name: "newest" }] });
  }, { ...base, base_url: "https://api.cohere.com/v2", protocol: "openai", kind: "rerank" });
  assert.deepEqual(cohere.models, ["newest"]);
});

test("provider errors do not echo upstream credentials or internal diagnostics", async () => {
  const opts = { ...base, protocol: "openai" as const, kind: "llm" as const };
  for (const f of [
    async () => new Response(base.api_key, { status: 401 }),
    async () => new Response("invalid json"),
    async () => { throw new Error(base.api_key); },
  ]) {
    const response = await fetchModelDirectory(f, opts);
    assert.deepEqual(response.models, []);
    assert.ok(response.warning && !response.warning.includes(base.api_key));
  }
});
