import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildContextBrief } from "@savalet/app-mcp-server";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { invalidateSessionProfileCache, loadOwnerProfileContext } from "@savalet/orchestrator";
import { createUserProfileService } from "@savalet/profile-user";
import { normalizeAppConfig } from "./config.ts";
import { createModelRegistryStore } from "./model-registry.ts";
import { createRagSettingsStore } from "./rag-settings.ts";
import { createSavaletServer } from "./server.ts";

test("chat, HTTP brief and MCP use the live registry after a model or preference switch", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "savalet-live-profile-"));
  const env = { SAVALET_OWNER_TOKEN: "fixture-owner-local-1234" };
  const config = normalizeAppConfig({
    server: { host: "127.0.0.1", port: 0 }, local_admin: { enabled: true },
    embedding: { provider: "loopback_http", base_url: "http://127.0.0.1:1/api/embed", model: "initial", dimensions: 2 },
  }, env);
  const registry = createModelRegistryStore({ config, env, file_path: join(cwd, "custom.json"),
    fetch_impl: async () => Response.json({ data: [{ embedding: [1, 0] }] }) });
  const settings = createRagSettingsStore({ config, env });
  const service = createUserProfileService({ storage_path: join(cwd, "profile.json") });
  const seen: unknown[] = [];
  const server = await createSavaletServer({
    config, env, cwd, ipc: createMockSavaletdClient(), model_registry: registry, rag_settings: settings,
    services: { profile_user: { ...service, async exportProfile(ctx, options) {
      seen.push(options?.scenario_query?.embedding ?? null);
      return service.exportProfile(ctx, options);
    } } },
    handler: async (ctx, deps) => {
      seen.push(deps.profile_embedding);
      return { text: "ok", route: "LOCAL_RAG", evidence_ids: [], content_version: "test", warnings: [],
        usage: { model_calls: 0, model_tier: "none", input_tokens: 0, output_tokens: 0, cached_tokens: 0, latency_ms: 1 } };
    },
  });
  t.after(async () => {
    await server.close();
    await rm(cwd, { recursive: true, force: true });
  });
  await server.listen(0, "127.0.0.1");
  const query = "周末计划要准备哪些东西？";
  async function post(path: string, body: unknown) {
    const result = await fetch(server.url + path, { method: "POST", body: JSON.stringify(body),
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + env.SAVALET_OWNER_TOKEN } });
    const text = await result.text();
    assert.equal(result.status, 200, text);
    assert.doesNotMatch(text, /fixture-key/);
  }
  async function verify(model?: string, url?: string) {
    await post("/api/chat", { message: query });
    await post("/api/context/brief", { query, mode: "lexical" });
    await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "savalet_get_user_profile", arguments: { query } } });
    const expected = model ? { model, url, dimensions: 2, timeout_ms: 1500 } : null;
    assert.deepEqual(seen.splice(0), [expected, expected, expected]);
  }
  await verify("initial", "http://127.0.0.1:1/api/embed");
  await registry.saveEmbedding({ protocol: "openai", base_url: "http://localhost:1/v1", model_id: "new", api_key: "fixture-key" });
  await verify("new", "http://localhost:1/v1/embeddings");
  settings.update({ retrieval: { preference_embedding_enabled: false } });
  await verify();
  settings.update({ retrieval: { preference_embedding_enabled: true } });
  await registry.saveEmbedding({ protocol: "openai", base_url: "https://remote.invalid/v1", model_id: "remote", api_key: "fixture-key" });
  await verify();
});

test("custom scenarios reach the owner prompt and MCP brief with reviewed preferences and current labels only", async t => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-scenario-context-"));
  const storage_path = join(dir, "profile.json");
  const editor = createUserProfileService({ storage_path });
  const ipc = createMockSavaletdClient();
  const owner: RequestContext = {
    request_id: "scenario-req", session_id: "scenario-session", message: "设置",
    received_at: new Date().toISOString(), location: { kind: "local" },
    viewer: { role: "owner", user_id: "scenario-owner", visible_scopes: ["global", "ws:notes"] },
  };
  t.after(async () => {
    invalidateSessionProfileCache(owner.viewer.user_id, owner.session_id);
    await rm(dir, { recursive: true, force: true });
  });

  // Separate readers model an already running chat and an external client.
  const userProfile = createUserProfileService({ storage_path });
  const mcp = {
    ipc, profile_user: createUserProfileService({ storage_path }),
    allowed_scopes: owner.viewer.visible_scopes, user_id: owner.viewer.user_id,
  };
  const brief = (query: string, domain?: string) => buildContextBrief(mcp, { query, domain });
  async function load(query: string) {
    const warnings: string[] = [];
    const result = await loadOwnerProfileContext({ ...owner, message: query }, { ipc, userProfile }, warnings);
    assert.deepEqual(warnings, []);
    return result;
  }
  const alias = "香草盆栽";
  const query = "这周我的香草盆栽要怎么浇水？";
  const privateKeyword = "私人露台小本本";
  const prefs = "先列光照和土壤要求，再写养护步骤。";
  const general = "按日期标出提醒。";
  const pending = "只推荐红陶花盆。";
  const keywords = [alias, privateKeyword];
  const created = await editor.manageScenario!(owner, { action: "create", label: "阳台园艺", keywords });
  const scope = created[0]!.scope;
  assert.match(scope, /^domain:s_[0-9a-f]{32}$/);
  const entry = {
    user_id: owner.viewer.user_id, scope, category: "communication" as const,
    source_session_id: "settings", excerpt: "不应出现在回答中的原始摘录",
  };
  await editor.upsertEntry(owner, { ...entry, scope: "global", origin: "explicit", key: "calendar", value: general });
  const draft = await editor.upsertEntry(owner, { ...entry, origin: "inferred", key: "pot", value: pending });
  assert.equal(draft.status, "draft");

  async function verify(query: string, expected?: string) {
    const context = await load(query);
    const response = await brief(query);
    const prompt = [...context.core_prefix, ...context.domain_suffix].join("\n");
    const markdown = response.user_profile_markdown ?? "";
    assert.equal(context.active_domain === scope, Boolean(expected));
    for (const text of [prompt, markdown]) {
      assert.ok(text.includes(general), text);
      assert.equal(text.includes(prefs), Boolean(expected), text);
      if (expected) assert.ok(text.includes(expected), text);
      else assert.doesNotMatch(text, /阳台园艺|窗台小花园/);
      assert.ok(!text.includes(scope), text);
      assert.ok(!text.includes(alias), text);
    }
    for (const output of [context, response]) {
      const raw = JSON.stringify(output);
      for (const hidden of [privateKeyword, pending, entry.excerpt]) assert.ok(!raw.includes(hidden), hidden);
    }
    return { prompt, markdown };
  }
  await verify(query);
  const live = await editor.upsertEntry(owner, { ...entry, origin: "explicit", key: "care", value: prefs });
  assert.equal(live.status, "active");
  await verify(query, "阳台园艺");
  await verify("帮我规划下周的游泳安排。");
  await verify("不涉及香草盆栽，帮我安排游泳。");
  const global = await brief(query, "global");
  assert.ok(global.user_profile_markdown?.includes(general));
  assert.doesNotMatch(global.rendered_markdown, /阳台园艺|养护步骤|红陶花盆/);
  const guest = await buildContextBrief({ ...mcp, allowed_scopes: ["blog-public"] }, { query });
  assert.equal(guest.user_profile_markdown, undefined);
  const another = await buildContextBrief({ ...mcp, user_id: "another-owner" }, { query });
  assert.equal(another.user_profile_markdown, undefined);

  // Keep the same chat session, scope and entries. Both readers must refresh
  // the display name, including the orchestrator's cached prompt snapshot.
  await editor.manageScenario!(owner, { action: "update", scope, label: "窗台小花园" });
  const renamed = await verify(query, "窗台小花园");
  assert.doesNotMatch(renamed.prompt + renamed.markdown, /阳台园艺/);
  const explicit = await brief("快到周末了，给我一个清单。", scope);
  assert.ok(explicit.user_profile_markdown?.includes(prefs));
  assert.ok(explicit.user_profile_markdown?.includes("窗台小花园"));
  assert.ok(!JSON.stringify(explicit).includes(privateKeyword));
  await verify("阳台园艺有哪些常见问题？");
  await verify("窗台小花园有哪些常见问题？", "窗台小花园");

  await editor.manageScenario!(owner, { action: "update", scope, label: "窗台小花园", keywords: ["薄荷换盆", privateKeyword] });
  await verify(query);
  await verify("薄荷换盆应该注意什么？", "窗台小花园");
});

test("reviewed habits from recurring conversations can follow a paraphrase in both chat and MCP", async t => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-learned-scenario-"));
  const userProfile = createUserProfileService({ storage_path: join(dir, "profile.json") });
  const owner: RequestContext = {
    request_id: "routine", session_id: "chat-test", message: "兰花多久浇一次水？",
    received_at: new Date().toISOString(), location: { kind: "local" },
    viewer: { role: "owner", user_id: "routine-owner", visible_scopes: ["global"] },
  };
  const ipc = createMockSavaletdClient();
  const sent: string[] = [];
  const model = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const input: string[] = JSON.parse(body).input;
    sent.push(...input);
    res.end(JSON.stringify({ embeddings: input.map(x => /园艺|浇一次水/.test(x) ? [1, 0] : [0, 1]) }));
  });
  t.after(async () => {
    model.close();
    invalidateSessionProfileCache(owner.viewer.user_id, owner.session_id);
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise<void>(resolve => model.listen(0, "127.0.0.1", resolve));
  const address = model.address();
  assert.ok(address && typeof address !== "string");
  const profile_embedding = { url: `http://127.0.0.1:${address.port}/api/embed`, model: "test", dimensions: 2 };
  const mcp = { ipc, profile_user: userProfile, profile_embedding,
    allowed_scopes: owner.viewer.visible_scopes, user_id: owner.viewer.user_id };
  async function verify(enabled: boolean, hit: boolean) {
    const retrieval = { preference_embedding_enabled: enabled };
    const chat = await loadOwnerProfileContext(owner, { ipc, userProfile, profile_embedding,
      ragConfig: { ...retrieval, top_k: 3, adjacent_chunks: 0, search_mode: "hybrid", rrf_vector_weight: 1,
        vector_min_score: 0, max_chunks_per_doc: 2, rerank_enabled: false } }, []);
    const brief = await buildContextBrief({ ...mcp, retrieval }, { query: owner.message });
    for (const text of [chat.domain_suffix.join("\n"), brief.user_profile_markdown ?? ""]) {
      assert.equal(text.includes("先列工具"), hit, text);
    }
  }
  const conversations = ["我家庭园艺时习惯先列工具。", "介绍一下家庭园艺"].map((text, i) => ({
    session_id: "garden-" + i, title: "", turns: [{ role: "user" as const, text }],
  }));
  await userProfile.synthesizeFromKnowledge!(owner, [], { conversations });
  const [candidate] = await userProfile.listScenarios!(owner);
  assert.deepEqual(candidate?.suggestion, { conversations: 2, documents: 0, drafts: 1 });
  await verify(true, false);
  await userProfile.manageScenario!(owner, { action: "accept", scope: candidate!.scope });
  await verify(true, false);
  const habit = (await userProfile.listEntries(owner)).find(e => e.scope === candidate!.scope)!;
  await userProfile.reviewDraft(owner, habit.entry_id, "active");
  await verify(false, false);
  await buildContextBrief({ ...mcp, allowed_scopes: ["blog-public"] }, { query: owner.message });
  await buildContextBrief(mcp, { query: owner.message, domain: "global" });
  assert.equal(sent.length, 0);
  await verify(true, true);
  assert.ok(sent.includes("家庭园艺"));
  assert.ok(!sent.some(s => s.includes("先列工具")));
  const before = sent.length;
  await verify(false, false);
  assert.equal(sent.length, before);
});
