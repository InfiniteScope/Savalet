import assert from "node:assert/strict";
import childProcess, { execFile } from "node:child_process";
import { once } from "node:events";
import fs, { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createMockSavaletdClient } from "@savalet/contracts";
import { createHarnessSettingsStore, type HarnessSettingsPatch } from "./harness-settings.ts";
import { createSavaletServer, normalizeAppConfig } from "./index.ts";
import { createModelRegistryStore } from "./model-registry.ts";
import { OllamaManager } from "./ollama-manager.ts";
import { createRagSettingsStore } from "./rag-settings.ts";
import { createSetupAssistant, recommendChat, SetupError } from "./setup-assistant.ts";

const chat = "qwen3.5:4b";
const embedding = "qwen3-embedding:0.6b";
const allow = () => true;
const rejects = (message: string) => (error: unknown) => error instanceof SetupError && error.message === message;

test("setup recommendations distinguish RAM, discrete VRAM, and unified memory at the boundaries", () => {
  const pick = (memory_mib: number, vram_mib: number | null, unified = false) =>
    recommendChat({ memory_mib, vram_mib, unified });
  assert.equal(pick(14 * 1024, 6000), chat);
  assert.equal(pick(14 * 1024, 5999), "qwen3.5:2b");
  assert.equal(pick(14 * 1024, null, true), chat);
  assert.equal(pick(11 * 1024, null), "qwen3.5:2b");
  assert.equal(pick(7500, 3900), "qwen3.5:2b");
  assert.equal(pick(7500, null, true), "qwen3.5:2b");
  assert.equal(pick(7499, 8192), "qwen3.5:0.8b");
  assert.equal(pick(8192, null), "qwen3.5:0.8b");
});

async function setup(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), "savalet-setup-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  // No physical GPU or OS service should be required for a settings test.
  const mock = t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
    const done = args.at(-1) as (error: Error | null, text: string) => void;
    if (String(args[0]).includes("nvidia-smi")) done(null, "4096\n8192\n");
    else done(new Error("unexpected process"), "");
  });
  syncBuiltinESMExports();
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(execFile, mock);

  const catalog = new Set([chat, embedding]);
  let reads = 0;
  const server = createServer((req, res) => {
    reads++;
    const models = Array.from(catalog, name => ({ name }));
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/version") res.end(JSON.stringify({ version: "0.20.1" }));
    else if (req.url === "/api/ps") res.end(JSON.stringify({ models: [] }));
    else if (req.url === "/api/tags") res.end(JSON.stringify({ models }));
    else res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const ollama = new OllamaManager({ testPort: address.port });
  t.after(async () => {
    ollama.close();
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  });

  const clock = { time: Date.UTC(2026, 0, 1) };
  const now = () => clock.time;
  const env = { SAVALET_OWNER_TOKEN: "synthetic-setup-owner-token" };
  const config = normalizeAppConfig({
    server: { host: "127.0.0.1", port: 0 },
    ipc: { endpoint: "http://127.0.0.1:8788" },
    local_admin: { enabled: true, allow_loopback_without_token: true },
    workspaces: [], plugins: {},
  }, env);
  const probes = {
    chatOk: true, vectorOk: true, width: 1024, requests: [] as { stage: string; hasKey: boolean }[],
    onChat: async () => {}, onVector: async () => {},
  };
  const baseUrl = ollama.baseUrl + "/v1";
  const fetch_impl: typeof fetch = async (url, init) => {
    const headers = new Headers(init?.headers);
    const vector = String(url) === baseUrl + "/embeddings";
    assert(vector || String(url) === baseUrl + "/chat/completions" || String(url) === "https://example.invalid/v1/chat/completions");
    probes.requests.push({ stage: vector ? "vector" : "chat", hasKey: headers.has("authorization") });
    if (vector) await probes.onVector();
    else await probes.onChat();
    if (!(vector ? probes.vectorOk : probes.chatOk)) {
      return Response.json({ error: { message: "private fixture diagnostic" } }, { status: 503 });
    }
    if (vector) return Response.json({ data: [{ index: 0, embedding: Array(probes.width).fill(0.125) }] });
    return Response.json({
      model: chat, usage: { prompt_tokens: 1, completion_tokens: 1 },
      choices: [{ message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
    });
  };
  function open() {
    const registry = createModelRegistryStore({ config, env, now, fetch_impl, file_path: join(cwd, "models.json") });
    const rag = createRagSettingsStore({ config, env, now, file_path: join(cwd, "rag.json") });
    const harness = createHarnessSettingsStore({ now: () => new Date(now()), file_path: join(cwd, "harness.json") });
    const assistant = createSetupAssistant({
      ollama, registry, rag, harness, now, usage: () => ({ input_tokens: 100, output_tokens: 20, requests: 3 }),
    });
    const state = () => ({
      registry: registry.getSnapshot(), retrieval: rag.getPublicSnapshot().retrieval,
      orchestration: harness.getSnapshot().orchestration,
    });
    return { registry, rag, harness, assistant, state };
  }
  const stores = open();
  stores.harness.update({ orchestration: { max_agent_steps: 4, step_timeout_sec: 45, temperature: 0.55 } });
  stores.rag.update({ retrieval: { search_mode: "lexical", preference_embedding_enabled: false } });
  const request = async () => ({
    action: "apply", revision: (await stores.assistant.inspect()).revision, mode: "local", chat,
  });
  return {
    ...stores, request, open, probes, env, config, cwd, ollama, clock, catalog, baseUrl, reads: () => reads,
  };
}

test("text-only core rejects a model switch for search but allows verified local chat", async t => {
  const f = await setup(t);
  const standalone = createSetupAssistant({ ...f, now: Date.now, usage: () => undefined, textOnlyCore: true });
  assert.equal((await standalone.inspect()).text_only_core, true);
  const input = await f.request();
  const start = f.state();
  await assert.rejects(standalone.apply(input, allow), rejects("CORE_REQUIRES_BRIDGE"));
  await assert.rejects(standalone.apply({ ...input, include_embedding: "false" }, allow), rejects("INVALID_PARAMS"));
  assert.equal(f.probes.requests.length, 0);
  f.catalog.delete(embedding);
  const saved = await standalone.apply({ ...input, include_embedding: false }, allow);
  assert.deepEqual(f.probes.requests.map(p => p.stage), ["chat"]);
  assert.deepEqual(saved.registry.embedding, start.registry.embedding);
  assert.deepEqual(saved.rag.retrieval, start.retrieval);
  assert.ok(saved.registry.routing.fast_model_id);
  await standalone.apply({ action: "undo", revision: (await standalone.inspect()).revision }, allow);
  assert.deepEqual(f.state().registry.routing, start.registry.routing);
});

test("setup never saves missing models, a failed chat or vector probe, or a mismatched vector width", async t => {
  const f = await setup(t);
  const start = f.state();
  const input = await f.request();
  await assert.rejects(f.assistant.apply({ ...input, chat: "unknown:cloud" }, allow), rejects("INVALID_PARAMS"));
  await assert.rejects(f.assistant.apply({ ...input, mode: "balanced", main_id: "unknown" }, allow), rejects("SETUP_CHANGED"));
  f.catalog.delete(embedding);
  await assert.rejects(f.assistant.apply(input, allow), rejects("SETUP_NOT_READY"));
  assert.equal(f.probes.requests.length, 0);
  f.catalog.add(embedding);
  f.probes.chatOk = false;
  await assert.rejects(f.assistant.apply(input, allow), rejects("SETUP_CHAT_FAILED"));
  assert.deepEqual(f.probes.requests.map(p => p.stage), ["chat"]);
  f.probes.chatOk = true;
  f.probes.vectorOk = false;
  await assert.rejects(f.assistant.apply(input, allow), rejects("SETUP_EMBEDDING_FAILED"));
  f.probes.vectorOk = true;
  f.probes.width = 512;
  await assert.rejects(f.assistant.apply(input, allow), rejects("SETUP_EMBEDDING_FAILED"));
  assert.deepEqual(f.state(), start);
  assert.deepEqual(f.open().state(), start);
  assert.equal((await f.assistant.inspect()).can_undo, false);
});

test("local setup persists all stores on restart and revokes the in-memory undo window", async t => {
  const f = await setup(t);
  const inspected = await f.assistant.inspect();
  assert.deepEqual(inspected.review_usage, { tokens: 120, requests: 3 });
  const saved = await f.assistant.apply(await f.request(), allow);
  const target = saved.registry.llm_models.find(row => row.model_id === chat);
  assert(target?.verified);
  assert.equal(saved.registry.routing.main_model_id, target.id);
  assert.equal(saved.registry.routing.preference_model_id, target.id);
  assert.equal(saved.registry.routing.summary_model_id, target.id);
  assert.equal(saved.registry.routing.translation_model_id, target.id);
  assert.equal(saved.registry.embedding.model_id, embedding);
  assert.equal(saved.registry.embedding.dimensions, 1024);
  assert.equal(saved.harness.orchestration.max_agent_steps, 0);
  assert.equal(saved.harness.orchestration.step_timeout_sec, 120);
  assert.equal(saved.harness.orchestration.temperature, 0.55);
  assert.equal(saved.rag.retrieval.search_mode, "hybrid");
  assert(saved.rag.retrieval.preference_embedding_enabled);
  assert.deepEqual(f.probes.requests.map(p => p.stage), ["chat", "vector"]);
  const restarted = f.open();
  assert.deepEqual(restarted.state(), f.state());
  const after = await restarted.assistant.inspect();
  assert.equal(after.can_undo, false);
  await assert.rejects(restarted.assistant.apply({ action: "undo", revision: after.revision }, allow), rejects("SETUP_EXPIRED"));
});

test("balanced mode keeps the verified main model; undo preserves subsequent permission and chunking edits", async t => {
  const f = await setup(t);
  const main = await f.registry.saveLlmModel({
    provider_name: "Prior", protocol: "openai", base_url: f.baseUrl, model_id: "prior-model", favorite: true,
  });
  const before = f.state();
  const input = { ...await f.request(), mode: "balanced", main_id: main.id };
  await assert.rejects(f.assistant.apply({ ...input, main_id: "stale" }, allow), rejects("SETUP_CHANGED"));
  const saved = await f.assistant.apply(input, allow);
  assert.equal(saved.registry.routing.main_model_id, main.id);
  assert.notEqual(saved.registry.routing.fast_model_id, main.id);
  f.harness.update({ safety: { default_permission_mode: "read_only", allow_web_search: false } });
  f.rag.update({ chunking: { chunk_size_chars: 1800 } });
  const active = await f.assistant.inspect();
  assert(active.can_undo);
  await f.assistant.apply({ action: "undo", revision: active.revision }, allow);
  const reopened = f.open();
  assert.deepEqual(reopened.state(), before);
  assert.equal(reopened.harness.getSnapshot().safety.default_permission_mode, "read_only");
  assert.equal(reopened.harness.getSnapshot().safety.allow_web_search, false);
  assert.equal(reopened.rag.getPublicSnapshot().chunking.chunk_size_chars, 1800);
  assert.equal((await f.assistant.inspect()).can_undo, false);
});

test("setup does not reuse the previous chat or embedding key, including on the same endpoint", async t => {
  const f = await setup(t);
  const key = "synthetic-previous-key-for-testing";
  const prior = await f.registry.saveLlmModel({
    protocol: "openai", provider_name: "Old", base_url: f.baseUrl, api_key: key, model_id: chat,
  });
  await f.registry.saveEmbedding({
    protocol: "openai", provider_name: "Old", base_url: f.baseUrl,
    api_key: key, model_id: "old-embedding", dimensions: 1024,
  });
  assert.deepEqual(f.probes.requests.map(p => p.hasKey), [true, true]);
  f.probes.requests.length = 0;
  const input = await f.request();
  const saved = await f.assistant.apply(input, allow);
  assert.equal(f.probes.requests.some(p => p.hasKey), false);
  assert.equal(saved.registry.embedding.has_api_key, false);
  assert.notEqual(saved.registry.routing.main_model_id, prior.id);
  assert.equal(f.registry.resolveLlmTarget("main")?.apiKey, undefined);
  assert.equal(f.registry.resolvePinnedLlmTarget(prior.id)?.apiKey, key);
  const snapshot = await f.assistant.inspect();
  assert(!JSON.stringify(snapshot).includes(key));
  await f.assistant.apply({ action: "undo", revision: snapshot.revision }, allow);
  const restored = f.open();
  assert.equal(restored.registry.getActiveEmbeddingTarget().api_key, key);
  assert.equal(restored.registry.resolveLlmTarget("main")?.apiKey, key);
});

for (const stage of ["harness", "rag"] as const) {
  test("a failed " + stage + " write rolls back other stores and permits an explicit retry", async t => {
    const f = await setup(t);
    const before = f.state();
    const input = await f.request();
    const fail = () => { throw new Error("synthetic write failure"); };
    const stub = stage === "rag" ? t.mock.method(f.rag, "update", fail) : t.mock.method(f.harness, "update", fail);
    await assert.rejects(f.assistant.apply(input, allow), rejects("SETUP_SAVE_FAILED"));
    stub.mock.restore();
    assert.deepEqual(f.state(), before);
    assert.deepEqual(f.open().state(), before);
    assert.equal((await f.assistant.inspect()).can_undo, false);
    const saved = await f.assistant.apply(await f.request(), allow);
    assert.equal(saved.registry.embedding.model_id, embedding);
  });
}

test("setup reports a failed rollback distinctly and does not offer a misleading undo", async t => {
  const f = await setup(t);
  const update = f.harness.update.bind(f.harness);
  t.mock.method(f.harness, "update", (patch: HarnessSettingsPatch) => {
    if (patch.orchestration?.max_agent_steps === 4) throw new Error("synthetic rollback failure");
    return update(patch);
  });
  t.mock.method(f.rag, "update", () => { throw new Error("synthetic save failure"); });
  await assert.rejects(f.assistant.apply(await f.request(), allow), rejects("SETUP_ROLLBACK_FAILED"));
  assert.equal((await f.assistant.inspect()).can_undo, false);
});

test("setup undo expires at ten minutes and rejects stale or unauthorized undo requests", async t => {
  const f = await setup(t);
  const input = await f.request();
  await f.assistant.apply(input, allow);
  const saved = f.state();
  const undo = { action: "undo", revision: (await f.assistant.inspect()).revision };
  await assert.rejects(f.assistant.apply(undo, () => false), rejects("SETUP_CHANGED"));
  await assert.rejects(f.assistant.apply(input, allow), rejects("SETUP_CHANGED"));
  f.clock.time += 599_999;
  assert((await f.assistant.inspect()).can_undo);
  f.clock.time++;
  await assert.rejects(f.assistant.apply(undo, allow), rejects("SETUP_EXPIRED"));
  assert.equal((await f.assistant.inspect()).can_undo, false);
  assert.deepEqual(f.state(), saved);
});

test("revocation or a settings change during chat probing prevents the subsequent vector request", async t => {
  const f = await setup(t);
  const initial = f.state();
  let authorized = true;
  f.probes.onChat = async () => { authorized = false; };
  const input = await f.request();
  await assert.rejects(f.assistant.apply(input, () => authorized), rejects("SETUP_CHANGED"));
  assert.deepEqual(f.probes.requests.map(p => p.stage), ["chat"]);
  assert.deepEqual(f.state(), initial);
  f.probes.onChat = async () => { f.rag.update({ retrieval: { search_mode: "vector" } }); };
  await assert.rejects(f.assistant.apply(input, allow), rejects("SETUP_CHANGED"));
  assert.deepEqual(f.probes.requests.map(p => p.stage), ["chat", "chat"]);
  assert.equal(f.open().state().retrieval.search_mode, "vector");
});

test("a successful vector probe cannot save after a local session is revoked", async t => {
  const f = await setup(t);
  const initial = f.state();
  let authorized = true;
  f.probes.onVector = async () => { authorized = false; };
  await assert.rejects(f.assistant.apply(await f.request(), () => authorized), rejects("SETUP_CHANGED"));
  assert.deepEqual(f.probes.requests.map(p => p.stage), ["chat", "vector"]);
  assert.deepEqual(f.state(), initial);
  assert.deepEqual(f.open().state(), initial);
  assert.equal((await f.assistant.inspect()).can_undo, false);
});

test("a delayed vector response cannot overwrite a more recent orchestration edit", async t => {
  const f = await setup(t);
  const initial = f.state();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  f.probes.onVector = () => { started.resolve(); return finish.promise; };
  const saving = f.assistant.apply(await f.request(), allow);
  await Promise.race([started.promise, saving.then(() => assert.fail("missing vector probe"))]);
  f.harness.update({ orchestration: { max_agent_steps: 21 } });
  finish.resolve();
  await assert.rejects(saving, rejects("SETUP_CHANGED"));
  const after = f.open().state();
  assert.equal(after.orchestration.max_agent_steps, 21);
  assert.deepEqual(after.registry, initial.registry);
  assert.deepEqual(after.retrieval, initial.retrieval);
});

test("a model edited after applying prevents undo from erasing that edit", async t => {
  const f = await setup(t);
  const saved = await f.assistant.apply(await f.request(), allow);
  const undo = { action: "undo", revision: (await f.assistant.inspect()).revision };
  const model = saved.registry.llm_models.find(m => m.model_id === chat)!;
  f.registry.patchLlmModel(model.id, { display_name: "New label" });
  await assert.rejects(f.assistant.apply(undo, allow), rejects("SETUP_CHANGED"));
  assert.equal((await f.assistant.inspect()).can_undo, false);
  assert.equal(f.open().state().registry.llm_models.find(m => m.id === model.id)?.display_name, "New label");
});

test("setup HTTP requires a signed local owner, blocks cross-origin and duplicate saves, and distinguishes IPC availability", { timeout: 15_000 }, async t => {
  const f = await setup(t);
  const ipc = createMockSavaletdClient();
  ipc.embeddingStatus = async () => ({ workspaces: [] });
  const server = await createSavaletServer({
    embedding_health: () => "quota",
    config: f.config, env: f.env, cwd: f.cwd, config_path: null, agent_home_dir: f.cwd,
    model_registry: f.registry, rag_settings: f.rag, harness_settings: f.harness, ollama_manager: f.ollama, ipc,
  });
  t.after(async () => { await server.close(); });
  await server.listen(0, "127.0.0.1");
  // The server also configures the index at startup. Isolate the two setup calls.
  let acknowledgments = 0;
  ipc.configureIndex = async ({ embedding }) => {
    if (++acknowledgments === 1) throw new Error("synthetic offline");
    return { ok: true, applied_workspaces: 0, embedding };
  };
  const origin = new URL(server.url!).origin;
  const url = origin + "/api/admin/setup";
  const owner = { Authorization: "Bearer " + f.env.SAVALET_OWNER_TOKEN };
  const headers = { ...owner, Origin: origin };
  const post = (body: object, extra: Record<string, string> = headers) => fetch(url, {
    method: "POST", headers: { "Content-Type": "application/json", ...extra }, body: JSON.stringify(body),
  });
  assert.equal((await fetch(url)).status, 403);
  assert.equal((await post({}, { Origin: origin })).status, 403);
  assert.equal((await post({}, owner)).status, 403);
  const blocked: Record<string, string>[] = [
    { Origin: "https://other.invalid" }, { Via: "proxy" }, { "X-Forwarded-For": "127.0.0.1" },
  ];
  for (const extra of blocked) {
    const bad = { ...headers, ...extra };
    assert.equal((await fetch(url, { headers: bad })).status, 403);
    assert.equal((await post({}, bad)).status, 403);
  }
  assert.equal((await post({}, { ...headers, "Content-Type": "text/plain" })).status, 415);
  assert.equal((await fetch(url, { method: "DELETE", headers })).status, 405);
  assert.equal(f.reads(), 0);
  const get = async () => {
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return await response.json() as { revision: string; can_undo: boolean };
  };
  const { revision } = await get();
  const input = { revision, action: "apply", mode: "local", chat };
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();
  f.probes.onVector = () => { started.resolve(); return finish.promise; };
  const primary = post(input);
  await Promise.race([started.promise, primary.then(res => assert.fail("missing vector probe, HTTP " + res.status))]);
  try {
    const second = await post(input);
    assert.equal(second.status, 409);
    assert.deepEqual(await second.json(), { error: "EMBEDDING_SAVE_BUSY" });
  } finally {
    finish.resolve();
  }
  const saved = await primary;
  assert.equal(saved.status, 200);
  assert.equal((await saved.json() as { applied: boolean }).applied, false);
  assert.equal(f.open().state().registry.embedding.model_id, embedding);
  const health = async () => {
    const response = await fetch(origin + "/api/admin/models/embedding/status", { headers });
    assert.equal(response.status, 200);
    return (await response.json() as { recent_health?: string }).recent_health;
  };
  assert.equal(await health(), "quota");
  const stale = await post(input);
  assert.equal(stale.status, 409);
  assert.deepEqual(await stale.json(), { error: "SETUP_CHANGED" });
  const current = await get();
  assert(current.can_undo);
  const undo = await post({ action: "undo", revision: current.revision });
  assert.equal(undo.status, 200);
  assert.equal((await undo.json() as { applied: boolean }).applied, true);
  assert.equal(await health(), undefined);
  assert.equal(acknowledgments, 2);
  assert.equal(f.open().state().orchestration.max_agent_steps, 4);
  f.open().harness.update({ safety: { default_permission_mode: "read_only" } });
  const conflict = await post({ ...input, revision: (await get()).revision });
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: "SETUP_STORAGE_CHANGED" });
  const other = f.open();
  other.rag.update({ chunking: { chunk_size_chars: 1900 } });
  other.registry.updateRouting({ smart_routing_enabled: false });
  for (const [path, method, body] of [
    ["harness-settings", "PUT", { shortcuts: {} }],
    ["rag-settings", "PUT", { retrieval: { top_k: 6 } }],
    ["models/routing", "PATCH", { smart_routing_enabled: true }],
  ] as const) {
    const response = await fetch(origin + "/api/admin/" + path, {
      method, headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    assert.equal(response.status, 409, path);
    assert.equal((await response.json() as { error: string }).error, "SETUP_STORAGE_CHANGED", path);
  }
  assert.deepEqual(f.open().state(), other.state());
  assert.equal(acknowledgments, 2);
});

test("API setup works without an Ollama probe, uses verified IDs and leaves retrieval and permissions alone", async t => {
  const f = await setup(t);
  const ids = [];
  for (const model_id of ["large", "quick"]) {
    const target = { protocol: "openai" as const, provider_name: "Demo", base_url: "https://example.invalid/v1",
      model_id, api_key: "synthetic-provider-key" };
    const probe = await f.registry.testLlm(target);
    assert.ok(probe.test_token);
    ids.push((await f.registry.saveLlmModel({ ...target, test_token: probe.test_token })).id);
  }
  const preview = await f.assistant.inspect(false);
  assert.deepEqual(preview.remote_ids, ids);
  assert.equal(preview.runtime, undefined);
  const input = { action: "apply", mode: "api", revision: preview.revision, fast_id: ids[1], main_id: ids[0], background: false };
  await assert.rejects(f.assistant.apply({ ...input, fast_id: "forged" }, allow), rejects("INVALID_PARAMS"));
  await assert.rejects(f.assistant.apply(input, () => false), rejects("SETUP_CHANGED"));
  const saved = await f.assistant.apply(input, allow);
  assert.equal(saved.registry.routing.main_model_id, ids[0]);
  assert.equal(saved.registry.routing.fast_model_id, ids[1]);
  assert.equal(saved.registry.routing.summary_model_id, preview.registry.routing.summary_model_id);
  assert.deepEqual(saved.harness.safety, preview.harness.safety);
  assert.deepEqual(saved.rag, preview.rag);
  assert.equal(saved.harness.orchestration.max_agent_steps, 0);
  const next = await f.assistant.inspect(false);
  const applied = await f.assistant.apply({ ...input, revision: next.revision, background: true }, allow);
  assert.equal(applied.registry.routing.preference_model_id, ids[1]);
  const restored = await f.assistant.apply({ action: "undo", revision: (await f.assistant.inspect(false)).revision }, allow);
  assert.deepEqual(restored.registry.routing, saved.registry.routing);
  assert.equal(f.reads(), 0);
  assert.equal(f.probes.requests.length, 2);
});

test("a second instance changing permissions blocks API setup and stale ordinary saves until restart", async t => {
  const f = await setup(t);
  const model = await f.registry.saveLlmModel({
    provider_name: "Demo", protocol: "openai", base_url: "https://example.invalid/v1", model_id: "tiny",
  });
  const preview = await f.assistant.inspect(false);
  const input = { action: "apply", mode: "api", fast_id: model.id, main_id: model.id,
    background: true, revision: preview.revision };
  // Freeze time for both stores. This edit cannot be detected by updated_at.
  const safety = { default_permission_mode: "read_only" as const, auto_extract_profile_drafts: false };
  const current = f.open().harness.update({ safety });
  assert.equal(current.updated_at, preview.harness.updated_at);
  await assert.rejects(f.assistant.apply(input, allow), rejects("SETUP_STORAGE_CHANGED"));
  assert.throws(() => f.harness.reset("instructions"), /SETUP_STORAGE_CHANGED/);
  assert.deepEqual(f.open().state(), f.state());
  const resumed = f.open();
  assert.deepEqual(resumed.harness.getSnapshot().safety, current.safety);
  const applied = await resumed.assistant.apply({ ...input, revision: (await resumed.assistant.inspect(false)).revision }, allow);
  assert.deepEqual(applied.harness.safety, current.safety);
  assert.equal(applied.harness.orchestration.max_agent_steps, 0);
  assert.equal(f.reads(), 0);
});

for (const stage of ["chat", "vector"] as const) {
  test("an external edit during the " + stage + " probe stops later requests and writes", async t => {
    const f = await setup(t);
    const initial = f.state();
    const other = f.open();
    f.probes[stage === "chat" ? "onChat" : "onVector"] = async () => {
      other.rag.update({ chunking: { chunk_size_chars: 2100 } });
    };
    await assert.rejects(f.assistant.apply(await f.request(), allow), rejects("SETUP_STORAGE_CHANGED"));
    assert.deepEqual(f.probes.requests.map(p => p.stage), stage === "chat" ? ["chat"] : ["chat", "vector"]);
    assert.throws(() => f.rag.reset(), /SETUP_STORAGE_CHANGED/);
    assert.equal(f.open().rag.getPublicSnapshot().chunking.chunk_size_chars, 2100);
    assert.deepEqual(f.open().state(), initial);
  });
}

for (const file of ["harness", "rag", "models"] as const) {
  test("an external " + file + " edit prevents undo before any store is rolled back", async t => {
    const f = await setup(t);
    await f.assistant.apply(await f.request(), allow);
    const undo = { action: "undo", revision: (await f.assistant.inspect()).revision };
    const other = f.open();
    if (file === "harness") other.harness.update({ safety: { default_permission_mode: "read_only" } });
    if (file === "rag") other.rag.update({ chunking: { chunk_size_chars: 1950 } });
    if (file === "models") other.registry.updateRouting({ smart_routing_enabled: false });
    const disk = () => ["models", "harness", "rag"].map(name => readFileSync(join(f.cwd, name + ".json"), "utf8"));
    const expected = disk();
    await assert.rejects(f.assistant.apply(undo, allow), rejects("SETUP_STORAGE_CHANGED"));
    if (file === "models") {
      assert.throws(() => f.registry.updateRouting({ smart_routing_enabled: true }), { code: "SETUP_STORAGE_CHANGED" });
    }
    assert.deepEqual(disk(), expected);
    assert.deepEqual(f.open().state(), other.state());
  });
}

test("configuration deletion and an unreadable replacement are not mistaken for a fresh installation", async t => {
  const f = await setup(t);
  const input = await f.request();
  const path = join(f.cwd, "harness.json");
  renameSync(path, join(f.cwd, "other.json"));
  await assert.rejects(f.assistant.apply(input, allow), rejects("SETUP_STORAGE_CHANGED"));
  mkdirSync(path);
  await assert.rejects(f.assistant.apply(input, allow), rejects("SETUP_STORAGE_CHANGED"));
  assert.equal(f.probes.requests.length, 0);
});

test("a late conflict at the final write preserves the external edit and compensates prior writes", async t => {
  const f = await setup(t);
  const initial = f.state();
  const other = f.open();
  const write = f.rag.update.bind(f.rag);
  t.mock.method(f.rag, "update", (patch: Parameters<typeof write>[0]) => {
    other.rag.update({ chunking: { chunk_size_chars: 2300 } });
    return write(patch);
  });
  await assert.rejects(f.assistant.apply(await f.request(), allow), rejects("SETUP_STORAGE_CHANGED"));
  assert.deepEqual(f.open().state(), initial);
  assert.equal(f.open().rag.getPublicSnapshot().chunking.chunk_size_chars, 2300);
});

test("a separate instance saving during staging wins over the stale replacement", async t => {
  const f = await setup(t);
  const other = f.open();
  const original = fs.writeFileSync;
  let edited = false;
  const mock = t.mock.method(fs, "writeFileSync", (...args: Parameters<typeof original>) => {
    original(...args);
    const file = args[0];
    if (!edited && typeof file === "string" && file.startsWith(f.cwd) && file.endsWith(".part")) {
      edited = true;
      other.harness.update({ safety: { default_permission_mode: "read_only" } });
    }
  });
  syncBuiltinESMExports();
  try {
    assert.throws(() => f.harness.update({ orchestration: { max_agent_steps: 12 } }), /SETUP_STORAGE_CHANGED/);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  assert(edited);
  const current = f.open().harness.getSnapshot();
  assert.equal(current.safety.default_permission_mode, "read_only");
  assert.equal(current.orchestration.max_agent_steps, 4);
  assert(!fs.readdirSync(f.cwd).some(name => name.endsWith(".part")));
});
