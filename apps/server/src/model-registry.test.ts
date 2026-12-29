import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SavaletdClient } from "@savalet/contracts";
import {
  createEmbeddingBridgeServer,
  createLlmGateway,
  createModelRegistryStore,
  createSavaletServer,
  embeddingRuntime,
  normalizeAppConfig,
} from "./index.ts";

function fakeIpc(): SavaletdClient {
  return {
    async health() {
      return { ok: true, version: "0.1.0", workspaces_ready: 1, index_queue_depth: 0 };
    },
    async listCatalog() {
      return { items: [], total: 0, truncated: false, next_cursor: null };
    },
    async searchIndex() {
      return { evidences: [], total_hits: 0, truncated: false };
    },
    async readSlice() {
      return {
        doc_id: "doc_1",
        path: "a.md",
        start_line: 1,
        end_line: 1,
        total_lines: 1,
        text: "ok",
        truncated: false,
        content_version: "v1",
      };
    },
    async listChanges() {
      return { changes: [], truncated: false };
    },
    async triggerScan() {
      return { scanned_files: 0, indexed_files: 0, skipped_files: 0, failed_files: 0 };
    },
    async checkPath() {
      return { allowed: true, normalized_path: "a.md", reason_code: "ALLOWED" };
    },
  };
}

function createFakeMultiUpstreamFetch(seenUrls: string[]): typeof fetch {
  return async (input, init) => {
    const url = String(input);
    seenUrls.push(url);
    const headers = Object.fromEntries(new Headers(init?.headers).entries());

    // Simulate invalid credentials failing connectivity test
    if (
      headers.authorization === "Bearer bad-key" ||
      headers["x-api-key"] === "bad-key" ||
      headers["x-goog-api-key"] === "bad-key"
    ) {
      return new Response(
        JSON.stringify({ error: { message: "Invalid API key sk-badsecret123456" } }),
        { status: 401, headers: { "content-type": "application/json" } },
      );
    }

    // Model discovery endpoints
    if ((init?.method ?? "GET").toUpperCase() === "GET" && url.endsWith("/models")) {
      return new Response(
        JSON.stringify({ data: [{ id: "deepseek-flash" }, { id: "deepseek-v4-pro" }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // Anthropic Messages API
    if (url.includes("/v1/messages")) {
      return new Response(
        JSON.stringify({
          content: [{ type: "text", text: "OK from Claude" }],
          usage: { input_tokens: 12, output_tokens: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // Gemini generateContent
    if (url.includes(":generateContent") || url.includes(":streamGenerateContent")) {
      return new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: "OK from Gemini" }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 4 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // Gemini Embeddings (single & batch)
    if (url.includes(":embedContent")) {
      return new Response(
        JSON.stringify({ embedding: { values: [0.1, 0.2, 0.3, 0.4] } }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes(":batchEmbedContents")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { requests?: unknown[] };
      const count = Array.isArray(body.requests) ? body.requests.length : 1;
      return new Response(
        JSON.stringify({
          embeddings: Array.from({ length: count }, () => ({ values: [0.1, 0.2, 0.3, 0.4] })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // OpenAI Embeddings
    if (url.includes("/embeddings")) {
      const body = JSON.parse(String(init?.body ?? "{}")) as { input?: string | string[] };
      const count = Array.isArray(body.input) ? body.input.length : 1;
      return new Response(
        JSON.stringify({
          data: Array.from({ length: count }, (_, index) => ({
            index,
            embedding: [0.5, 0.6, 0.7],
          })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    // OpenAI Chat Completions
    if (url.includes("/chat/completions")) {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "OK from OpenAI" } }],
          usage: { prompt_tokens: 10, completion_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }

    return new Response(JSON.stringify({ error: { message: "Not found" } }), { status: 404 });
  };
}

test("failed model writes preserve routing, credentials and every saved model", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-model-write-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file_path = join(dir, "models.json");
  const registry = createModelRegistryStore({
    config: normalizeAppConfig({}, {}), env: {}, file_path,
    fetch_impl: async (url, init) => String(url).endsWith("rerank")
      ? Response.json({ results: [{ index: 0, score: 1 }, { index: 1, score: 0 }] })
      : createFakeMultiUpstreamFetch([])(url, init),
  });
  const target = { base_url: "https://fixture.example/v1", model_id: "demo", api_key: "fixture-key" };
  const model = await registry.saveLlmModel({ ...target, protocol: "openai" });
  await registry.saveRerank(target);
  const before = registry.getSnapshot();
  renameSync(file_path, join(dir, "before.json"));
  mkdirSync(file_path);
  assert.throws(() => registry.patchLlmModel(model.id, { display_name: "other" }));
  assert.throws(() => registry.updateRouting({ smart_routing_enabled: false }));
  assert.throws(() => registry.deleteLlmModel(model.id));
  await assert.rejects(registry.saveEmbedding({ protocol: "disabled", model_id: "disabled" }));
  await assert.rejects(registry.saveRerank({ enabled: false }));
  await assert.rejects(registry.saveRerank({ ...target, model_id: "other", api_key: "replacement" }));
  assert.throws(() => registry.clearRerank());
  assert.deepEqual(registry.getSnapshot(), before);
  assert.equal(registry.getActiveRerankTarget()?.api_key, target.api_key);
  assert.deepEqual(readdirSync(dir).sort(), ["before.json", "models.json"]);
});

test("retrieval credentials stay with their confirmed service and protocol", async () => {
  const base_url = "https://models.example/v1";
  const old = { model_id: "example", base_url, api_key: "fixture-key" };
  const embedding = { ...old, protocol: "openai" as const };
  const seen: (string | null)[] = [];
  const registry = createModelRegistryStore({
    config: normalizeAppConfig({}, {}), env: {},
    fetch_impl: async (url, init) => {
      assert.equal(init?.redirect, "error");
      seen.push(new Headers(init?.headers).get("authorization"));
      return String(url).endsWith("rerank")
        ? Response.json({ results: [{ index: 0, score: 1 }, { index: 1, score: 0 }] })
        : Response.json({ data: [{ embedding: [0, 1] }] });
    },
  });
  await registry.saveEmbedding(embedding);
  await registry.saveRerank(old);
  seen.length = 0;
  const rejected = { code: "API_KEY_REQUIRED_ON_ORIGIN_CHANGE" };
  for (const base_url of ["https://other.example/v1", "https://models.example:9000/v1",
    "http://models.example", "https://localhost.example", "http://127.0.0.1.example"]) {
    const next = { model_id: "new", base_url };
    const remote = { protocol: "openai" as const, ...next };
    await assert.rejects(registry.testEmbedding(remote), rejected);
    await assert.rejects(registry.saveEmbedding(remote), rejected);
    await assert.rejects(registry.testRerank(next), rejected);
    await assert.rejects(registry.saveRerank(next), rejected);
    await assert.rejects(registry.discoverModels({ kind: "rerank", protocol: "openai", base_url }), rejected);
    await assert.rejects(registry.discoverModels({ kind: "embedding", protocol: "openai", base_url }), rejected);
  }
  await assert.rejects(registry.testEmbedding({ protocol: "gemini", model_id: "g", base_url }), rejected);
  await assert.rejects(registry.testRerank({ model_id: "r", base_url: "https://user:pass@models.example" }),
    { code: "INVALID_URL" });
  assert.deepEqual(seen, []);
  await registry.testEmbedding({ protocol: "openai", model_id: "b", base_url: base_url + "/embeddings" });
  await registry.testRerank({ model_id: "b", base_url });
  await registry.testEmbedding({ protocol: "openai", model_id: "c", base_url: "http://127.0.0.1:1234" });
  await registry.testRerank({ model_id: "c", base_url: "http://[::1]:1234" });
  await registry.testRerank({ model_id: "d", base_url: "https://other.example", api_key: "replacement" });
  assert.deepEqual(seen, ["Bearer fixture-key", "Bearer fixture-key", null, null, "Bearer replacement"]);
});

test("switching services in the model picker leaves other saved models on their original endpoint", async () => {
  const registry = createModelRegistryStore({
    config: normalizeAppConfig({}, {}), env: {}, fetch_impl: createFakeMultiUpstreamFetch([]),
  });
  const shared = { provider_name: "Original", protocol: "openai" as const, base_url: "https://first.example/v1",
    model_id: "first", api_key: "test-key-a" };
  const one = await registry.saveLlmModel(shared);
  const two = await registry.saveLlmModel({ ...shared, model_id: "second" });
  assert.equal(one.provider_id, two.provider_id);
  const changed = await registry.saveLlmModel({ ...shared, provider_name: "Another", id: two.id,
    api_key: "test-key-b", base_url: "https://second.example/v1" });
  assert.notEqual(changed.provider_id, one.provider_id);
  assert.equal(registry.getVerifiedLlmModels().find(m => m.id === one.id)?.base_url, shared.base_url);
  await assert.rejects(registry.discoverModels({ provider_id: one.provider_id,
    protocol: "openai", base_url: changed.base_url }), { code: "API_KEY_REQUIRED_ON_ORIGIN_CHANGE" });
});

test("model discovery and chat probes never follow a service redirect", async () => {
  const fake = createFakeMultiUpstreamFetch([]);
  const redirects: (RequestRedirect | undefined)[] = [];
  const registry = createModelRegistryStore({
    config: normalizeAppConfig({}, {}), env: {},
    fetch_impl: async (url, init) => {
      redirects.push(init?.redirect);
      return fake(url, init);
    },
  });
  for (const protocol of ["openai", "anthropic", "gemini"] as const) {
    const target = { protocol, model_id: "demo", base_url: "https://models.example", api_key: "test" };
    await registry.testLlm(target);
  }
  await registry.discoverModels({ protocol: "openai", base_url: "https://models.example", api_key: "test" });
  assert.deepEqual(redirects, Array(4).fill("error"));
});

test("keys alone and partial settings do not pick a service, verify a model or create a gateway", () => {
  const env = { SAVALET_LLM_API_KEY: "test-key", SAVALET_EMBED_API_KEY: "test-key" };
  for (const llm of [{}, { base_url: "https://models.example/v1" }, { main_model: "custom" },
    { base_url: "https://models.example/v1", main_model: "custom", api_key_env: "OTHER_KEY" }]) {
    const config = normalizeAppConfig({ llm, embedding: { provider: "remote_openai_compat" } }, env);
    const registry = createModelRegistryStore({ config, env });
    assert.equal(createLlmGateway(config, env), undefined);
    assert.equal(registry.getRoutingSummary().configured, false);
    assert.equal(registry.resolveLlmTarget("main"), null);
    assert.deepEqual(registry.getSnapshot().providers, []);
    assert.deepEqual(registry.getVerifiedLlmModels(), []);
    assert.equal(registry.getActiveEmbeddingTarget().protocol, "disabled");
    assert.equal(registry.getActiveRerankTarget(), null);
  }
});

test("one explicit model serves both tiers and existing two-model YAML stays usable", () => {
  const env = { SAVALET_LLM_API_KEY: "test-key", SAVALET_LLM_BASE_URL: "https://models.example/v1",
    SAVALET_LLM_MODEL: "reader" };
  const config = normalizeAppConfig({}, env);
  const registry = createModelRegistryStore({ config, env });
  assert.ok(createLlmGateway(config, env));
  assert.equal(registry.getVerifiedLlmModels().length, 1);
  assert.equal(registry.resolveLlmTarget("main")?.model, "reader");
  assert.equal(registry.resolveLlmTarget("fast")?.model, "reader");
  assert.equal(registry.resolveLlmTarget("fast")?.baseUrl, env.SAVALET_LLM_BASE_URL);
  const legacy = { llm: { base_url: "https://api.deepseek.com", fast_model: "deepseek-flash",
    main_model: "deepseek-v4-pro", api_key_env: "PROVIDER_KEY" } };
  const local = { PROVIDER_KEY: "provider-key" };
  const old = createModelRegistryStore({ config: normalizeAppConfig(legacy, local), env: local });
  assert.equal(old.resolveLlmTarget("main")?.apiKey, "provider-key");
  assert.equal(old.resolveLlmTarget("main")?.model, "deepseek-v4-pro");
  assert.equal(old.resolveLlmTarget("fast")?.model, "deepseek-flash");
  const overrides = { ...local, SAVALET_LLM_FAST_MODEL: "model-a", SAVALET_LLM_MAIN_MODEL: "model.a" };
  const replaced = createModelRegistryStore({ config: normalizeAppConfig(legacy, overrides), env: overrides });
  assert.equal(replaced.resolveLlmTarget("fast")?.model, "model-a");
  assert.equal(replaced.resolveLlmTarget("main")?.model, "model.a");
});

test("reloading uses current environment models and retains tested user settings", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-env-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file_path = join(dir, "models.json");
  const create = (env: Record<string, string>) => createModelRegistryStore({
    file_path, config: normalizeAppConfig({}, env), env, fetch_impl: createFakeMultiUpstreamFetch([]),
  });
  const env = { SAVALET_LLM_BASE_URL: "https://example.org/v1", SAVALET_LLM_MODEL: "reader",
    SAVALET_LLM_API_KEY: "old-env-key", SAVALET_EMBED_PROVIDER: "remote_openai_compat",
    SAVALET_EMBED_BASE_URL: "https://example.org/v1/embeddings", SAVALET_EMBED_MODEL: "vectors",
    SAVALET_EMBED_API_KEY: "env-vector-key" };
  const initial = create(env);
  const model = initial.getVerifiedLlmModels()[0]!;
  initial.patchLlmModel(model.id, { favorite: true });
  const manual = await initial.saveLlmModel({ protocol: "openai", model_id: "manual",
    base_url: "https://manual.example/v1", api_key: "manual-key" });
  assert.doesNotMatch(readFileSync(file_path, "utf8"), /old-env-key|env-vector-key/);
  const rotated = create({ ...env, SAVALET_LLM_API_KEY: "rotated" });
  assert.equal(rotated.getVerifiedLlmModels().find(m => m.id === model.id)?.favorite, true);
  assert.equal(rotated.resolvePinnedLlmTarget(model.id)?.apiKey, "rotated");
  const stale = JSON.parse(readFileSync(file_path, "utf8"));
  stale.providers.find((p: { source: string }) => p.source === "env_default").api_key = "stale";
  writeFileSync(file_path, JSON.stringify(stale));
  const cleared = create({ SAVALET_LLM_API_KEY: "incomplete" });
  assert.equal(cleared.resolvePinnedLlmTarget(model.id), null);
  assert.equal(cleared.resolveLlmTarget("fast")?.apiKey, "manual-key");
  assert.equal(cleared.resolvePinnedLlmTarget(manual.id)?.model, "manual");
  assert.equal(cleared.getSnapshot().providers.length, 1);
});

test("disabled and hashing providers use no external URL, credentials or upstream requests", async (t) => {
  for (const provider of ["hashing", "disabled"]) {
    const env = { SAVALET_EMBED_API_KEY: "unused-key" };
    const config = normalizeAppConfig({ embedding: { provider, dimensions: 32 } }, env);
    const registry = createModelRegistryStore({ config, env });
    assert.deepEqual(registry.getActiveEmbeddingTarget(), provider === "disabled"
      ? { protocol: "disabled", model_id: "disabled", dimensions: 0, base_url: "", api_key: "" }
      : { protocol: "local_hash", model_id: "local_hash", dimensions: 32, base_url: "", api_key: "" });
    let requests = 0;
    const bridge = createEmbeddingBridgeServer({
      config, env,
      fetch_impl: async () => { requests++; return Response.json({}); },
    });
    await bridge.listen(0, "127.0.0.1");
    t.after(() => bridge.close());
    const res = await fetch(bridge.endpoint!, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ input: "local fixture" }),
    });
    assert.equal(res.status, 503);
    assert.equal((await res.json()).error, provider === "disabled" ? "EMBED_DISABLED" : "EMBED_LOCAL_HASH_ONLY");
    assert.equal(requests, 0);
  }
});

test("saved embedding models survive restart, but changing deployment to offline suppresses a stale remote", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-embedding-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file_path = join(dir, "models.json");
  const create = (provider = "remote_openai_compat") => createModelRegistryStore({
    file_path, config: normalizeAppConfig({ embedding: { provider } }, {}), env: {},
    fetch_impl: async () => Response.json({ data: [{ embedding: [1, 0] }] }),
  });
  const remote = { protocol: "openai" as const, base_url: "https://models.example/v1",
    api_key: "first", model_id: "alpha", dimensions: 2 };
  const store = create();
  await store.saveEmbedding(remote);
  const restarted = create();
  assert.equal(restarted.getActiveEmbeddingTarget().model_id, "alpha");
  assert.equal((await restarted.testEmbedding({ ...remote, api_key: "second" })).changes_index, false);
  assert.equal((await restarted.testEmbedding({ ...remote, model_id: "bravo" })).changes_index, true);
  assert.equal(embeddingRuntime(create("hashing").getActiveEmbeddingTarget()).mode, "hashing");
  const offline = create("disabled");
  assert.deepEqual(embeddingRuntime(offline.getActiveEmbeddingTarget()), { mode: "disabled" });
  assert.equal(offline.getActiveEmbeddingTarget().api_key, "");
  await offline.saveEmbedding(remote);
  assert.equal(create("disabled").getActiveEmbeddingTarget().model_id, "alpha");
  const persisted = JSON.parse(readFileSync(file_path, "utf8"));
  for (const base_url of ["invalid", "file:///tmp", "http://user:password@localhost/"]) {
    persisted.embedding.base_url = base_url;
    writeFileSync(file_path, JSON.stringify(persisted));
    assert.equal(create("disabled").getActiveEmbeddingTarget().protocol, "disabled");
  }
  await assert.rejects(offline.saveEmbedding({ protocol: "disabled" }), { code: "SETUP_STORAGE_CHANGED" });
  await create("disabled").saveEmbedding({ protocol: "disabled" });
  assert.deepEqual(embeddingRuntime(create().getActiveEmbeddingTarget()), { mode: "disabled" });
  assert.equal(create().getActiveEmbeddingTarget().api_key, "");
});

test("weight changes bind one server-issued revision and invalidate parallel and in-flight tickets", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "savalet-embedding-weights-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file_path = join(cwd, "models.json");
  const request = { protocol: "openai" as const, base_url: "http://localhost:11434/v1", model_id: "same", dimensions: 2 };
  const mark = { ...request, mark_weights_changed: true, expected_weights_revision: null };
  const stale = { code: "EMBEDDING_TEST_STALE" };
  const wait = Promise.withResolvers<void>();
  const probes: Record<string, unknown>[] = [];
  let hold = false;
  let time = Date.now();
  const create = () => createModelRegistryStore({
    file_path, config: normalizeAppConfig({}, {}), env: {}, now: () => time,
    fetch_impl: async (_, init) => {
      probes.push(JSON.parse(String(init?.body)));
      if (hold) await wait.promise;
      return Response.json({ data: [{ embedding: [1, 0] }] });
    },
  });
  const reg = create();
  await assert.rejects(reg.testEmbedding(mark), stale);
  const old = await reg.saveEmbedding(request);
  const staleStore = create();
  const oldSpace = embeddingRuntime(old);
  const normal = await reg.testEmbedding(request);
  const a = await reg.testEmbedding(mark);
  const b = await reg.testEmbedding(mark);
  assert.match(a.weights_revision!, /^[a-f0-9]{32}$/);
  assert.notEqual(a.weights_revision, b.weights_revision);
  assert.equal(a.changes_index, true);
  assert.equal(reg.getActiveEmbeddingTarget().weights_revision, undefined);
  const save = { ...mark, weights_revision: a.weights_revision, test_token: a.test_token };
  await assert.rejects(reg.saveEmbedding({ ...save, weights_revision: b.weights_revision }), stale);
  await assert.rejects(reg.saveEmbedding({ ...save, test_token: normal.test_token }), stale);
  await assert.rejects(reg.saveEmbedding({ ...request, weights_revision: a.weights_revision }), stale);
  await assert.rejects(reg.testEmbedding({ ...mark, model_id: "other" }), stale);
  hold = true;
  const slow = reg.testEmbedding(request);
  const slowSave = reg.saveEmbedding(request);
  const changed = await reg.saveEmbedding(save);
  hold = false;
  wait.resolve();
  await Promise.all([assert.rejects(slow, stale), assert.rejects(slowSave, stale)]);
  assert.notDeepEqual(embeddingRuntime(changed), oldSpace);
  assert.equal(changed.weights_revision, a.weights_revision);
  const count = probes.length;
  await assert.rejects(reg.saveEmbedding({ ...request, test_token: normal.test_token }), stale);
  await assert.rejects(reg.saveEmbedding({ ...mark, weights_revision: b.weights_revision, test_token: b.test_token }), stale);
  await assert.rejects(reg.saveEmbedding(save), stale);
  assert.equal(probes.length, count);
  assert.throws(() => staleStore.updateRouting({ smart_routing_enabled: false }), stale);
  const reopened = create();
  assert.equal(reopened.getActiveEmbeddingTarget().weights_revision, changed.weights_revision);
  assert.equal((await reopened.testEmbedding(request)).changes_index, false);
  await reopened.saveEmbedding({ protocol: "disabled" });
  await reopened.saveEmbedding({ ...request, model_id: "other" });
  const restored = await create().saveEmbedding({ ...request, base_url: request.base_url + "/embeddings" });
  assert.equal(restored.weights_revision, changed.weights_revision);
  const test = create();
  const next = { ...mark, base_url: restored.base_url, expected_weights_revision: restored.weights_revision };
  const second = await test.testEmbedding(next);
  time += 11 * 60_000;
  await assert.rejects(test.saveEmbedding({ ...next, weights_revision: second.weights_revision, test_token: second.test_token }), stale);
  assert.ok(probes.every(body => Object.keys(body).sort().join() === "dimensions,input,model"));
  assert.ok(probes.every(body => body.model === "same" || body.model === "other"));
});

test("Gemini rotation is local metadata, survives key changes and does not reuse conflicting state", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "savalet-embedding-gemini-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file_path = join(cwd, "models.json");
  const request = { protocol: "gemini" as const, base_url: "https://fixture.invalid/v1beta",
    model_id: "models/fixture", api_key: "fixture-key", dimensions: 2 };
  const calls: string[] = [];
  const open = () => createModelRegistryStore({
    file_path, config: normalizeAppConfig({}, {}), env: {},
    fetch_impl: async (url, init) => {
      calls.push(String(url));
      assert.deepEqual(Object.keys(JSON.parse(String(init?.body))).sort(), ["content", "outputDimensionality"]);
      return Response.json({ embedding: { values: [1, 0] } });
    },
  });
  const store = open();
  const before = await store.saveEmbedding(request);
  const mark = { ...request, expected_weights_revision: null, mark_weights_changed: true };
  const tested = await store.testEmbedding(mark);
  const accept = { ...mark, weights_revision: tested.weights_revision, test_token: tested.test_token };
  await assert.rejects(store.saveEmbedding({ ...accept, api_key: "new-key" }), { code: "EMBEDDING_TEST_STALE" });
  const after = await store.saveEmbedding(accept);
  assert.notDeepEqual(embeddingRuntime(before), embeddingRuntime(after));
  const keyOnly = await store.saveEmbedding({ ...request, api_key: "new-key" });
  assert.deepEqual(embeddingRuntime(keyOnly), embeddingRuntime(after));
  assert.deepEqual(calls, Array(3).fill("https://fixture.invalid/v1beta/models/fixture:embedContent"));
  const damaged = JSON.parse(readFileSync(file_path, "utf8"));
  damaged.embedding.weights_revision = "0".repeat(32);
  writeFileSync(file_path, JSON.stringify(damaged));
  assert.equal(open().getActiveEmbeddingTarget().protocol, "disabled");
});

test("marking new weights on the same endpoint needs a direct owner, matching receipt and explicit save", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "savalet-weights-api-"));
  const env = { SAVALET_OWNER_TOKEN: "local-owner-test" };
  const config = normalizeAppConfig({ deployment: { mode: "local" }, local_admin: { enabled: true } }, env);
  const ipc = fakeIpc();
  const applied: unknown[] = [];
  ipc.configureIndex = async ({ embedding }) => {
    if (embedding) applied.push(embedding);
    return { ok: true, embedding, applied_workspaces: 0 };
  };
  let probes = 0;
  const server = await createSavaletServer({
    config, ipc, env, cwd, agent_home_dir: cwd, model_fetch_impl: async () => {
      probes++;
      return Response.json({ data: [{ embedding: [1, 0] }] });
    },
  });
  await server.listen(0, "127.0.0.1");
  t.after(async () => { await server.close(); rmSync(cwd, { recursive: true, force: true }); });
  const send = (body: object, test = false, headers = {}) => fetch(
    server.url + "/api/admin/models/embedding" + (test ? "/test" : ""), {
      method: test ? "POST" : "PUT", body: JSON.stringify(body),
      headers: { "content-type": "application/json", authorization: "Bearer " + env.SAVALET_OWNER_TOKEN, ...headers },
    });
  const opts = { protocol: "openai", base_url: "http://localhost:11434/v1", model_id: "same" };
  assert.equal((await send(opts)).status, 200);
  const mark = { ...opts, mark_weights_changed: true, expected_weights_revision: null };
  for (const denied of [{ authorization: "Bearer other" }, { "x-forwarded-for": "127.0.0.1" },
    { via: "loopback" }, { origin: "https://other.invalid" }]) {
    assert.equal((await send(mark, true, denied)).status, 403);
  }
  assert.equal((await send(mark)).status, 409);
  assert.equal(probes, 1);
  const tested = await (await send(mark, true)).json();
  assert.equal(tested.changes_index, true);
  assert.equal(applied.length, 1);
  const save = { ...mark, weights_revision: tested.weights_revision, test_token: tested.test_token };
  assert.equal((await send(save, false, { forwarded: "for=localhost" })).status, 403);
  const response = await (await send(save)).json();
  assert.deepEqual([response.changed, response.applied], [true, true]);
  assert.equal(response.registry.embedding.weights_revision, tested.weights_revision);
  assert.equal(response.embedding.weights_revision, tested.weights_revision);
  assert.notDeepEqual(applied[0], applied[1]);
  assert.equal((await send(save)).status, 409);
  assert.equal(probes, 2);
});

test("only the owner sees scoped embedding counts and only an exact daemon acknowledgement confirms the change", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "savalet-embedding-status-"));
  const env = { SAVALET_OWNER_TOKEN: "fixture-owner-token" };
  const config = normalizeAppConfig({ local_admin: { enabled: true }, workspaces: [
    { id: "notes", name: "Notes", path: "./notes", visibility: "ws:notes" },
  ] }, env);
  const ipc = fakeIpc();
  let runtime = embeddingRuntime({ protocol: "disabled", dimensions: 0, model_id: "", base_url: "" });
  let exact = false;
  ipc.configureIndex = async params => {
    if (params.embedding && exact) runtime = params.embedding;
    return { ok: true, embedding: runtime, applied_workspaces: 0 };
  };
  const count = { workspace_id: "notes", visibility: "ws:notes", compatible: 1, different: 2, unmarked: 3 };
  let queries = 0;
  ipc.embeddingStatus = async params => {
    queries++;
    assert.ok(params.visible_scopes.includes("ws:notes"));
    return { runtime, workspaces: [count, { ...count, visibility: "unknown" }, { ...count, workspace_id: "hidden" }] };
  };
  const server = await createSavaletServer({ config, ipc, env, cwd });
  await server.listen(0, "127.0.0.1");
  t.after(async () => {
    await server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const headers = { "content-type": "application/json", authorization: "Bearer fixture-owner-token" };
  const url = server.url + "/api/admin/models/embedding";
  const status = async () => (await fetch(url + "/status", { headers })).json();
  assert.equal((await fetch(url + "/status")).status, 403);
  assert.equal(queries, 0);
  const options = { method: "PUT", headers, body: JSON.stringify({ protocol: "local_hash", dimensions: 16 }) };
  const save = async () => (await fetch(url, options)).json();
  assert.equal((await save()).applied, false);
  assert.equal((await status()).applied, false);
  exact = true;
  const second = await save();
  assert.equal(second.applied, true);
  assert.equal(second.changed, false);
  assert.deepEqual(await status(), { updated_at: second.embedding.updated_at, mode: "hashing", applied: true,
    workspaces: [{ id: "notes", name: "Notes", compatible: 1, different: 2, unmarked: 3 }] });
});

test("model registry enforces mandatory connectivity tests, masks local secrets, and supports OpenAI/Anthropic/Gemini", async () => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-models-"));
  const modelsPath = join(dir, "models.json");
  const seenUrls: string[] = [];
  const fakeFetch = createFakeMultiUpstreamFetch(seenUrls);

  const config = normalizeAppConfig(
    {
      deployment: { mode: "local" },
      server: { host: "127.0.0.1", port: 0 },
      local_admin: { enabled: true },
      workspaces: [],
    },
    { SAVALET_OWNER_TOKEN: "owner-secret-token" },
  );

  const server = await createSavaletServer({
    config,
    ipc: fakeIpc(),
    env: { SAVALET_OWNER_TOKEN: "owner-secret-token" },
    models_path: modelsPath,
    cwd: dir, agent_home_dir: dir,
    model_fetch_impl: fakeFetch,
  });
  await server.listen(0, "127.0.0.1");

  const authHeaders = {
    "content-type": "application/json",
    authorization: "Bearer owner-secret-token",
  };

  try {
    // Guest cannot read or mutate model configs
    const guestGet = await fetch(`${server.url}/api/admin/models`);
    assert.equal(guestGet.status, 403);

    // 1. Failing connectivity test blocks saving LLM
    const failedTest = await fetch(`${server.url}/api/admin/models/llm/test`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        protocol: "anthropic",
        base_url: "https://api.anthropic.com",
        api_key: "bad-key",
        model_id: "claude-sonnet-4-5",
      }),
    });
    assert.equal(failedTest.status, 200);
    const failedBody = (await failedTest.json()) as {
      ok: boolean;
      error_message?: string;
      test_token?: string;
    };
    assert.equal(failedBody.ok, false);
    assert.equal(failedBody.test_token, undefined);
    assert.ok(!failedBody.error_message?.includes("sk-badsecret123456"));

    const blockedSave = await fetch(`${server.url}/api/admin/models/llm`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        provider_name: "Anthropic",
        protocol: "anthropic",
        base_url: "https://api.anthropic.com",
        api_key: "bad-key",
        model_id: "claude-sonnet-4-5",
      }),
    });
    assert.equal(blockedSave.status, 400);
    assert.equal(((await blockedSave.json()) as { error: string }).error, "MODEL_TEST_FAILED");

    // 2. Discover models for OpenAI-compatible provider
    const discRes = await fetch(`${server.url}/api/admin/models/llm/discover`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        protocol: "openai",
        base_url: "https://api.deepseek.com",
        api_key: "sk-deepseek-real-12345",
      }),
    });
    assert.equal(discRes.status, 200);
    const discBody = (await discRes.json()) as { models: string[] };
    assert.deepEqual(discBody.models, ["deepseek-flash", "deepseek-v4-pro"]);

    // 3. Test & save OpenAI (Fast), Anthropic (Main), and Gemini models
    const addVerified = async (payload: {
      provider_name: string;
      protocol: "openai" | "anthropic" | "gemini";
      base_url: string;
      api_key: string;
      model_id: string;
      display_name: string;
    }) => {
      const tRes = await fetch(`${server.url}/api/admin/models/llm/test`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify(payload),
      });
      assert.equal(tRes.status, 200);
      const tBody = (await tRes.json()) as { ok: boolean; test_token?: string };
      assert.equal(tBody.ok, true);
      assert.ok(tBody.test_token);

      const sRes = await fetch(`${server.url}/api/admin/models/llm`, {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({ ...payload, test_token: tBody.test_token }),
      });
      assert.equal(sRes.status, 201);
      return ((await sRes.json()) as { model: { id: string } }).model;
    };

    const fastOpenAi = await addVerified({
      provider_name: "DeepSeek",
      protocol: "openai",
      base_url: "https://api.deepseek.com",
      api_key: "sk-deepseek-real-12345",
      model_id: "deepseek-flash",
      display_name: "DeepSeek V4.1 Flash",
    });
    const mainClaude = await addVerified({
      provider_name: "Anthropic",
      protocol: "anthropic",
      base_url: "https://api.anthropic.com",
      api_key: "sk-ant-real-secret-9999",
      model_id: "claude-sonnet-4-5",
      display_name: "Claude Sonnet 4.5",
    });
    const geminiModel = await addVerified({
      provider_name: "Google Gemini",
      protocol: "gemini",
      base_url: "https://generativelanguage.googleapis.com",
      api_key: "AIzaSyRealGeminiSecret9999",
      model_id: "gemini-2.5-pro",
      display_name: "Gemini 2.5 Pro",
    });

    // 4. Configure cross-protocol Smart Routing (Fast = DeepSeek, Main = Claude) & favorite Gemini
    const routeRes = await fetch(`${server.url}/api/admin/models/routing`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({
        smart_routing_enabled: true,
        fast_model_id: fastOpenAi.id,
        main_model_id: mainClaude.id,
      }),
    });
    assert.equal(routeRes.status, 200);
    const historyTarget = async () => {
      const response = await fetch(server.url + "/api/admin/agent-learning", { headers: authHeaders });
      assert.equal(response.status, 200);
      return (await response.json()).model;
    };
    const route = async (value: object) => {
      const response = await fetch(server.url + "/api/admin/models/routing", {
        method: "PATCH", headers: authHeaders, body: JSON.stringify(value),
      });
      assert.equal(response.status, 200);
      return historyTarget();
    };
    const first = await historyTarget();
    assert.equal(first.label, "deepseek-flash");
    assert.equal(first.route, "simple");
    const next = await route({ smart_routing_enabled: false, default_model_id: mainClaude.id });
    assert.equal(next.label, "claude-sonnet-4-5");
    assert.equal(next.host, "api.anthropic.com");
    assert.equal(next.route, "default");
    assert.notEqual(first.id, next.id);
    const restored = await route({ smart_routing_enabled: true });
    assert.notEqual(restored.id, first.id, "a prior approval cannot silently resume after switching back");
    const review = await route({ preference_model_id: mainClaude.id, summary_model_id: geminiModel.id });
    assert.equal(review.route, "preference");
    assert.equal(review.host, "api.anthropic.com");
    assert.notEqual(review.id, next.id);
    assert.equal((await route({ translation_model_id: fastOpenAi.id })).id, review.id);
    for (const [patch, forwarded, status] of [
      [{ preference_model_id: null }, true, 403],
      [{ preference_model_id: null, expected_background_revision: "obsolete" }, false, 409],
      [{ summary_model_id: "missing", preference_model_id: null }, false, 404],
      [{ preference_model_id: 3 }, false, 400],
    ] as const) {
      const res = await fetch(server.url + "/api/admin/models/routing", {
        method: "PATCH", headers: { ...authHeaders, ...(forwarded && { "x-forwarded-for": "127.0.0.1" }) },
        body: JSON.stringify(patch),
      });
      assert.equal(res.status, status);
      assert.equal((await historyTarget()).id, review.id);
    }
    const resumed = await route({ preference_model_id: null, summary_model_id: null, translation_model_id: null });
    assert.equal(resumed.route, "simple");
    assert.notEqual(resumed.id, restored.id);

    const favRes = await fetch(`${server.url}/api/admin/models/llm/${geminiModel.id}`, {
      method: "PATCH",
      headers: authHeaders,
      body: JSON.stringify({ favorite: true }),
    });
    assert.equal(favRes.status, 200);

    // 5. Verify GET /api/admin/models NEVER leaks plaintext keys, while disk file persists them locally
    const listRes = await fetch(`${server.url}/api/admin/models`, { headers: authHeaders });
    assert.equal(listRes.status, 200);
    const listText = await listRes.text();
    assert.ok(!listText.includes("sk-deepseek-real-12345"));
    assert.ok(!listText.includes("sk-ant-real-secret-9999"));
    assert.ok(!listText.includes("AIzaSyRealGeminiSecret9999"));

    const persistedRaw = readFileSync(modelsPath, "utf8");
    assert.ok(persistedRaw.includes("sk-ant-real-secret-9999"));

    // 6. Verify Embedding test gate rejects bad key and accepts verified Gemini Embedding
    const badEmbedSave = await fetch(`${server.url}/api/admin/models/embedding`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        protocol: "gemini",
        base_url: "https://generativelanguage.googleapis.com",
        api_key: "bad-key",
        model_id: "gemini-embedding-001",
      }),
    });
    assert.equal(badEmbedSave.status, 400);
    assert.equal(((await badEmbedSave.json()) as { error: string }).error, "EMBEDDING_TEST_FAILED");

    const okEmbedTest = await fetch(`${server.url}/api/admin/models/embedding/test`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        protocol: "gemini",
        base_url: "https://generativelanguage.googleapis.com",
        api_key: "AIzaSyEmbedKey8888",
        model_id: "gemini-embedding-001",
      }),
    });
    assert.equal(okEmbedTest.status, 200);
    const embedTestBody = (await okEmbedTest.json()) as {
      ok: boolean;
      dimensions: number;
      test_token?: string;
    };
    assert.equal(embedTestBody.ok, true);
    assert.equal(embedTestBody.dimensions, 4);
    assert.ok(embedTestBody.test_token);

    const saveEmbed = await fetch(`${server.url}/api/admin/models/embedding`, {
      method: "PUT",
      headers: authHeaders,
      body: JSON.stringify({
        protocol: "gemini",
        provider_name: "Google Gemini",
        base_url: "https://generativelanguage.googleapis.com",
        api_key: "AIzaSyEmbedKey8888",
        model_id: "gemini-embedding-001",
        dimensions: 4,
        test_token: embedTestBody.test_token,
      }),
    });
    assert.equal(saveEmbed.status, 200);
    const savedModel = await saveEmbed.json();
    assert.equal(savedModel.applied, false);
    assert.equal(savedModel.changed, true);

    // Reload from disk into a fresh store and test live embed-bridge hot-reload with Gemini protocol!
    const reloaded = createModelRegistryStore({
      config,
      file_path: modelsPath,
      fetch_impl: fakeFetch,
    });
    assert.equal(reloaded.getVerifiedLlmModels().length, 3);
    assert.equal(reloaded.getActiveEmbeddingTarget().protocol, "gemini");
    assert.equal(reloaded.getActiveEmbeddingTarget().dimensions, 4);

    const bridge = createEmbeddingBridgeServer({
      config,
      fetch_impl: fakeFetch,
      resolve_embedding: () => reloaded.getActiveEmbeddingTarget(),
    });
    await bridge.listen(0, "127.0.0.1");
    try {
      const embedReq = await fetch(bridge.endpoint!, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: ["hello", "world"] }),
      });
      assert.equal(embedReq.status, 200);
      const embedData = (await embedReq.json()) as {
        dimensions: number;
        data: Array<{ embedding: number[] }>;
      };
      assert.equal(embedData.dimensions, 4);
      assert.equal(embedData.data.length, 2);

      // Hot-switch to OpenAI Embedding without restarting bridge!
      const oaiTest = await reloaded.testEmbedding({
        protocol: "openai",
        base_url: "https://api.openai.com/v1",
        api_key: "sk-oai-embed-7777",
        model_id: "text-embedding-3-small",
      });
      assert.equal(oaiTest.ok, true);
      assert.equal(oaiTest.dimensions, 3);
      await reloaded.saveEmbedding({
        protocol: "openai",
        base_url: "https://api.openai.com/v1",
        api_key: "sk-oai-embed-7777",
        model_id: "text-embedding-3-small",
        dimensions: 3,
        test_token: oaiTest.test_token,
      });

      const oaiReq = await fetch(bridge.endpoint!, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: "single hot-reloaded text" }),
      });
      assert.equal(oaiReq.status, 200);
      const oaiData = (await oaiReq.json()) as { dimensions: number; model: string };
      assert.equal(oaiData.dimensions, 3);
      assert.equal(oaiData.model, "text-embedding-3-small");
    } finally {
      await bridge.close();
    }
  } finally {
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("loopback Ollama embedding skips API key and retries cleanly without dimensions on HTTP 400", async () => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-ollama-"));
  const modelsPath = join(dir, "models.json");
  const seenPayloads: Array<Record<string, unknown>> = [];
  let sawAuthHeader = false;

  const fakeOllamaFetch: typeof fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const headers = (init?.headers ?? {}) as Record<string, string>;
    if (headers.Authorization || headers.authorization) sawAuthHeader = true;
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    seenPayloads.push(body);
    if (url.endsWith("/embeddings")) {
      if ("dimensions" in body) {
        return new Response(JSON.stringify({ error: { message: "unknown field dimensions" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      }
      const items = Array.isArray(body.input) ? body.input : [body.input];
      return new Response(
        JSON.stringify({
          data: items.map((_t, index) => ({ index, embedding: [0.1, 0.2, 0.3, 0.4] })),
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  };

  try {
    const config = normalizeAppConfig(
      {
        deployment: { mode: "local" },
        server: { host: "127.0.0.1", port: 0 },
        embedding: {
          provider: "remote_openai_compat",
          model: "qwen3-embedding:0.6b",
          base_url: "http://127.0.0.1:11434/v1",
          dimensions: 4,
        },
        workspaces: [],
      },
      {},
    );
    const registry = createModelRegistryStore({
      config,
      file_path: modelsPath,
      fetch_impl: fakeOllamaFetch,
    });
    const probe = await registry.testEmbedding({
      protocol: "openai",
      base_url: "http://127.0.0.1:11434/v1",
      model_id: "qwen3-embedding:0.6b",
      dimensions: 4,
    });
    assert.equal(probe.ok, true);
    assert.equal(probe.dimensions, 4);
    assert.equal(sawAuthHeader, false);
    assert.equal(seenPayloads.length, 2);
    assert.equal("dimensions" in seenPayloads[0]!, true);
    assert.equal("dimensions" in seenPayloads[1]!, false);

    await registry.saveEmbedding({
      protocol: "openai",
      base_url: "http://127.0.0.1:11434/v1",
      model_id: "qwen3-embedding:0.6b",
      dimensions: 4,
      test_token: probe.test_token,
    });
    const bridge = createEmbeddingBridgeServer({
      config,
      fetch_impl: fakeOllamaFetch,
      resolve_embedding: () => registry.getActiveEmbeddingTarget(),
    });
    await bridge.listen(0, "127.0.0.1");
    try {
      const res = await fetch(bridge.endpoint!, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ input: ["向量一", "向量二"], dimensions: 4 }),
      });
      assert.equal(res.status, 200);
      const data = (await res.json()) as { dimensions: number; data: Array<{ embedding: number[] }> };
      assert.equal(data.dimensions, 4);
      assert.equal(data.data.length, 2);
    } finally {
      await bridge.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
