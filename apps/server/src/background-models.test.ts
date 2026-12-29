import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createMockSavaletdClient } from "@savalet/contracts";
import { createSavaletServer, normalizeAppConfig } from "./index.ts";
import { createModelRegistryStore } from "./model-registry.ts";
import { parseArxiv } from "./discovery.ts";

const local = { protocol: "openai" as const, base_url: "http://127.0.0.1:11434/v1", provider_name: "Ollama" };
const chat = { ...local, model_id: "qwen3:0.6b" };
const embedding = { ...local, model_id: "local-embed" };
const other = { protocol: "openai" as const, model_id: "chat", base_url: "https://fixture.invalid/v1",
  provider_name: "Fixture", api_key: "synthetic-test-token" };

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "savalet-background-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { SAVALET_OWNER_TOKEN: "synthetic-owner-test-only", SAVALET_HOME: dir };
  const config = normalizeAppConfig({
    server: { host: "127.0.0.1", port: 0 }, ipc: { endpoint: "http://127.0.0.1:8788" },
    workspaces: [], storage: { data_dir: dir, sqlite_path: join(dir, "db.sqlite") },
    local_admin: { enabled: true, allow_loopback_without_token: false }, web_tools: { enabled: false },
  }, env);
  const calls: string[] = [];
  const credentials: (string | null)[] = [];
  const file_path = join(dir, "models.json");
  const fetch_impl: typeof fetch = async (url, init) => {
    const { model } = JSON.parse(String(init?.body));
    credentials.push(new Headers(init?.headers).get("authorization"));
    calls.push(model);
    if (String(url).endsWith("/embeddings")) return Response.json({ data: [{ embedding: [.3, .1, .6] }] });
    const content = JSON.stringify({ title: "示例标题", summary: "译文", l0_summary: "文档总览", node_summaries: {} });
    return Response.json({ choices: [model === chat.model_id
      ? { message: { reasoning_content: "thinking", content: "" }, finish_reason: "length" }
      : { message: { content } }] });
  };
  const reload = () => createModelRegistryStore({ env, config, file_path, fetch_impl });
  const store = reload();
  const tests = async () => {
    const a = await store.testLlm(chat);
    const b = await store.testEmbedding(embedding);
    assert.ok(a.ok && a.test_token, JSON.stringify(a));
    assert.ok(b.ok && b.test_token, JSON.stringify(b));
    return [{ ...chat, test_token: a.test_token }, { ...embedding, test_token: b.test_token }] as const;
  };
  return { dir, env, config, calls, credentials, file_path, store, reload, tests };
}

test("only explicit, verified background targets survive reload and endpoint changes pause rather than fall through", async t => {
  const { store, reload, calls } = fixture(t);
  const first = await store.saveLlmModel(other);
  const second = await store.saveLlmModel(chat);
  assert.equal(store.resolveBackgroundTarget("summary_model_id"), undefined);
  store.updateRouting({ preference_model_id: second.id, summary_model_id: first.id, translation_model_id: second.id });
  const epoch = store.preferenceEpoch();
  store.patchLlmModel(second.id, { favorite: true });
  store.updateRouting({ fast_model_id: first.id });
  assert.equal(store.preferenceEpoch(), epoch);
  assert.equal(store.resolveLlmTarget("fast")?.model, first.model_id);
  const old = reload();
  assert.equal(old.preferenceEpoch(), epoch);
  assert.equal(old.resolveBackgroundTarget("preference_model_id")?.model, chat.model_id);
  assert.equal(old.resolveBackgroundTarget("summary_model_id")?.model, first.model_id);
  assert.throws(() => store.updateRouting({ preference_model_id: chat.model_id }), { code: "MODEL_NOT_FOUND" });
  await store.saveLlmModel({ ...other, id: second.id, provider_name: "Redirect", base_url: "https://changed.invalid/v1" });
  assert.notEqual(store.preferenceEpoch(), epoch);
  const restored = reload();
  assert.deepEqual(restored.getSnapshot().unavailable_background, ["preference_model_id", "translation_model_id"]);
  assert.equal(restored.resolveBackgroundTarget("preference_model_id"), null);
  assert.equal(restored.resolveBackgroundTarget("translation_model_id"), null);
  assert.equal(restored.resolveLlmTarget("fast")?.model, "chat");
  restored.deleteLlmModel(first.id);
  assert.equal(reload().resolveBackgroundTarget("summary_model_id"), null);
  restored.updateRouting({ preference_model_id: null });
  assert.equal(restored.resolveBackgroundTarget("preference_model_id"), undefined);
  assert.equal(restored.resolveBackgroundTarget("summary_model_id"), null);
  assert.equal(calls.length, 3, "only model probes, no automatic generation");
});

test("editing the same provider back to its former credentials cannot revive paused background bindings", async t => {
  const { store, reload } = fixture(t);
  const { id } = await store.saveLlmModel(other);
  store.updateRouting({ preference_model_id: id, summary_model_id: id, translation_model_id: id });
  const epoch = store.preferenceEpoch();
  await store.saveLlmModel({ ...other, id, api_key: "another-test-token" });
  assert.equal(store.resolveBackgroundTarget("summary_model_id"), null);
  await reload().saveLlmModel({ ...other, id });
  const restored = reload();
  assert.notEqual(restored.preferenceEpoch(), epoch);
  assert.equal(restored.resolveLlmTarget("fast")?.model, other.model_id);
  assert.deepEqual(restored.getSnapshot().unavailable_background,
    ["preference_model_id", "summary_model_id", "translation_model_id"]);
  restored.updateRouting({ summary_model_id: id });
  assert.equal(restored.resolveBackgroundTarget("summary_model_id")?.model, other.model_id);
  assert.equal(restored.resolveBackgroundTarget("translation_model_id"), null);
});

test("local setup consumes fresh test tickets in one commit, preserves cloud models and refuses stale rollback", async t => {
  const { store, reload, tests, file_path, calls } = fixture(t);
  const first = await store.saveLlmModel(other);
  const before = store.getSnapshot();
  const beforeDisk = readFileSync(file_path, "utf8");
  const [a, b] = await tests();
  const route = { summary_model_id: "$chat", preference_model_id: "$chat", translation_model_id: "$chat" };
  assert.throws(() => store.applyLocalSetup(a, { ...b, dimensions: 2 }, route), { code: "EMBEDDING_TEST_STALE" });
  assert.deepEqual(store.getSnapshot(), before);
  assert.equal(readFileSync(file_path, "utf8"), beforeDisk);
  const [chatInput, embedInput] = await tests();
  const requests = calls.length;
  const applied = store.applyLocalSetup(chatInput, embedInput, route);
  assert.equal(calls.length, requests);
  assert.notEqual(applied.chat_id, first.id);
  assert.equal(applied.snapshot.llm_models.length, 2);
  assert.equal(applied.snapshot.routing.summary_model_id, applied.chat_id);
  assert.equal(reload().resolveBackgroundTarget("translation_model_id")?.model, chat.model_id);
  assert.equal(reload().resolveLlmTarget("fast")?.model, other.model_id);
  assert.equal(reload().getActiveEmbeddingTarget().model_id, embedding.model_id);
  assert.equal(reload().getActiveEmbeddingTarget().dimensions, 3);
  assert.throws(() => store.applyLocalSetup(chatInput, undefined, route), { code: "MODEL_TEST_STALE" });
  applied.rollback();
  assert.deepEqual(store.getSnapshot(), before);
  const retry = store.applyLocalSetup(...await tests(), route);
  const again = store.applyLocalSetup(...await tests(), route);
  assert.equal(again.chat_id, retry.chat_id);
  assert.equal(again.snapshot.llm_models.length, 2);
  store.updateRouting({ main_model_id: first.id });
  assert.throws(() => again.rollback(), { code: "LOCAL_SETUP_STALE" });
  assert.equal(store.getSnapshot().routing.main_model_id, first.id);
});

test("keyless setup cannot borrow a saved chat or embedding key at the same local URL", async t => {
  const { store, credentials, reload } = fixture(t);
  const original = await store.saveLlmModel({ ...chat, api_key: "old-chat" });
  await store.saveEmbedding({ ...embedding, api_key: "old-embed" });
  credentials.length = 0;
  const mode = { local_keyless: true } as const;
  await assert.rejects(store.testLlm({ ...chat, model_id: "qwen3.5:cloud" }, mode));
  await assert.rejects(store.testEmbedding({ ...embedding, base_url: "https://fixture.invalid/v1" }, mode));
  const a = await store.testLlm({ ...chat, provider_id: original.provider_id }, mode);
  const b = await store.testEmbedding(embedding, mode);
  assert.ok(a.test_token && b.test_token);
  const applied = store.applyLocalSetup({ ...chat, test_token: a.test_token },
    { ...embedding, test_token: b.test_token }, { summary_model_id: "$chat" });
  assert.deepEqual(credentials, [null, null]);
  assert.notEqual(applied.chat_id, original.id);
  assert.equal(reload().resolveLlmTarget("fast")?.apiKey, "old-chat");
  assert.equal(reload().resolveBackgroundTarget("summary_model_id")?.apiKey, undefined);
  assert.equal(reload().getActiveEmbeddingTarget().api_key, "");
  applied.rollback();
  assert.equal(reload().getActiveEmbeddingTarget().api_key, "old-embed");
});

test("local setup rejects paid tags, arbitrary origins, mismatched probes and stale disk rollback", async t => {
  const { store, reload, tests } = fixture(t);
  const [a] = await tests();
  for (const invalid of [{ ...a, base_url: "https://provider.invalid" }, { ...a, model_id: "qwen3:8b-cloud" },
    { ...a, model_id: "cloud/model" }, { ...a, api_key: "fixture" }, { ...a, model_id: "untested" }]) {
    assert.throws(() => store.applyLocalSetup(invalid, undefined, {}));
  }
  assert.equal(store.getSnapshot().llm_models.length, 0);
  const applied = store.applyLocalSetup(a, undefined, {});
  reload().updateRouting({ smart_routing_enabled: false });
  assert.throws(() => applied.rollback(), { code: "LOCAL_SETUP_STALE" });
  assert.throws(() => store.applyLocalSetup(undefined, undefined, { smart_routing_enabled: true }),
    { code: "LOCAL_SETUP_STALE" });
  assert.equal(reload().getSnapshot().routing.smart_routing_enabled, false);
});

test("Discover translations and document summaries reach their own targets and retain deterministic fallback", async t => {
  const { dir, store, env, config, calls } = fixture(t);
  await store.saveLlmModel(other);
  const translation = await store.saveLlmModel({ ...local, model_id: "local-translation" });
  const summary = await store.saveLlmModel({ ...local, model_id: "local-summary" });
  const items = parseArxiv('<feed xmlns="http://www.w3.org/2005/Atom">' +
    ["2612.12341", "2612.12342"].map(id => `<entry><id>http://arxiv.org/abs/${id}v1</id><title>Agents</title>
      <summary>A short paper.</summary><author><name>Example</name></author></entry>`).join("") + "</feed>");
  writeFileSync(join(dir, "discovery.json"), JSON.stringify({ items, daily: false, topics: [], sources: ["arxiv"], marks: {} }));
  const ipc = createMockSavaletdClient({
    files: [{ file_id: "fl_paper", doc_id: "doc_paper", workspace_id: "ws_book", rel_path: "paper.md",
      mime: "text/markdown", size_bytes: 128, content_hash: "blake3:paper", processing_depth: "deep-index",
      visibility: "blog-public", index_state: "indexed", source_updated_at: "2026-12-01T00:00:00Z",
      indexed_at: "2026-12-01T00:00:00Z", error_message: null }],
    evidences: [{ evidence_id: "ev_book", doc_id: "doc_paper", source_type: "note", source_id: "paper.md",
      title: "Paper", locator: { workspace_id: "ws_book", path: "paper.md", start_line: 1, end_line: 4 },
      text: "# Introduction\nAn introduction.\n## Examples\nMore content.", content_version: "blake3:paper", visibility: "blog-public" }],
    changes: [],
  });
  const server = await createSavaletServer({ cwd: dir, config, env, ipc, config_path: null, agent_home_dir: dir, model_registry: store });
  await server.listen(0, "127.0.0.1");
  t.after(async () => { await server.close(); });
  const post = (path: string, body: object) => fetch(server.url + "/api/admin/" + path, {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + env.SAVALET_OWNER_TOKEN },
    body: JSON.stringify(body),
  });
  calls.length = 0;
  store.updateRouting({ summary_model_id: summary.id, translation_model_id: translation.id });
  assert.equal(calls.length, 0);
  assert.equal((await post("discovery", { action: "translation_mode", mode: "llm" })).status, 200);
  const translated = await post("discovery", { action: "translate", id: items[0]!.id });
  assert.equal(translated.status, 200, await translated.text());
  const outlined = await post("documents/doc_paper/outline/summarize", {});
  assert.equal(outlined.status, 200, await outlined.text());
  assert.deepEqual(calls, ["local-translation", "local-summary"]);
  store.deleteLlmModel(translation.id);
  store.deleteLlmModel(summary.id);
  assert.equal((await post("discovery", { action: "translate", id: items[1]!.id })).status, 503);
  await post("documents/doc_paper/outline/summarize", {});
  assert.equal(calls.length, 2);
});
