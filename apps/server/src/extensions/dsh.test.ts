import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createMockSavaletdClient, type RequestContext } from "@savalet/contracts";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { AuditTrail, evaluatePolicy, redactText } from "@savalet/policy-core";
import { ToolRuntime } from "@savalet/tool-runtime";
import { openRequest, sealResponse } from "../../../../examples/dsh-bridge/protocol.mjs";
import { createSavaletServer, normalizeAppConfig } from "../index.ts";
import { ExtensionStore } from "./store.ts";
import { withExtensions } from "./tools.ts";

const info = { provider: "dsh-knowledge", version: "0.5.2", tool: "knowledge_search", fingerprint: "9".repeat(64) };
const hit = { title: "海洋摄影展", excerpt: "筹备组开会时间为 9 点" };
const grant = { action: "grant", confirm: true, tools: ["knowledge_search"] };

async function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "savalet-dsh-"));
  const key = randomBytes(32).toString("base64url");
  const log: string[] = [];
  const scope = { scope: "selected", base_count: 3 };
  const pending = Promise.withResolvers<void>();
  const host = createServer(async (req, res) => {
    assert.equal(req.url, "/savalet/v1");
    assert.equal(req.method, "POST");
    let text = "";
    for await (const data of req) text += data;
    assert.ok(!text.includes(key) && !text.includes("摄影展"));
    const request = openRequest(text, key);
    const reply = (body: object, id = request.id) => {
      res.writeHead(200, { "Content-Type": "application/json" }).end(sealResponse(body, key, id));
    };
    if (request.action === "info") return reply({ ok: true, ...info, ...scope, names: ["hidden name"] });
    log.push(request.query);
    assert.equal(request.fingerprint, info.fingerprint);
    switch (request.query) {
      case "pause": return pending.resolve();
      case "空结果": return reply({ ok: true, hits: [] });
      case "stale": return reply({ ok: false, error: "DSH_CHANGED" });
      case "wrong": return reply({ ok: true, hits: [] }, "0".repeat(32));
      case "oversize": return reply({ ok: true, hits: [{ ...hit, excerpt: "x".repeat(66000) }] });
      case "partial": return reply({ ok: true, hits: [{ ...hit, truncated: true }] });
      case "old": return reply({ ok: true, hits: [{ ...hit, excerpt: "x".repeat(599) + "\ud83d" }] });
      case "legacy-secrets": return reply({ ok: true, hits: [{ title: 'password="hidden title text"',
        excerpt: 'Schedule. {"token":"hidden body text"} ghp_syntheticToken' }] });
      case "complete": return reply({ ok: true, hits: [{ ...hit, excerpt: "x".repeat(600), truncated: false }] });
      case "overshoot": return reply({ ok: true, hits: [{ ...hit, title: "x".repeat(119) + "🌅",
        excerpt: "x".repeat(599) + "🌅", truncated: false }] });
      case "unexpected": return reply({ ok: false, error: "untrusted error details" });
      default: return reply({ ok: true, hits: [{ ...hit, path: "/private/path" }] });
    }
  });
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  t.after(() => { host.closeAllConnections(); host.close(); rmSync(root, { recursive: true, force: true }); });
  const address = host.address();
  assert.ok(address && typeof address !== "string");
  const pair = "SVD1." + address.port + "." + key;
  return { root, key, pair, log, pending, scope, link: { action: "preview_dsh", pair } };
}

test("DSH credentials stay private; preview, restricted grant, reload, authenticated responses and revocation", async t => {
  const { root, key, link, pending, scope } = await setup(t);
  const store = new ExtensionStore(root);
  assert.ok(!redactText("key " + link.pair).includes(key));
  for (const pair of ["http://localhost", "SVD1.80." + key, link.pair + ".other"]) {
    await assert.rejects(store.manage({ ...link, pair }), /DSH_PAIR_INVALID/);
  }
  const { preview } = await store.manage(link);
  assert.ok(preview && !JSON.stringify(preview).includes(key));
  assert.ok("scope" in preview && preview.scope === "selected" && preview.base_count === 3);
  assert.ok(!("names" in preview));
  const id = preview.id;
  assert.equal(store.current().length, 0);
  await assert.rejects(store.manage({ id, ...grant, tools: ["knowledge_write"] }), /INVALID_EXTENSION/);
  scope.scope = "all";
  await assert.rejects(store.manage({ id, ...grant }), /DSH_CHANGED/);
  assert.deepEqual(store.current(), []);
  scope.scope = "selected";
  assert.ok(!JSON.stringify(await store.manage({ id, ...grant })).includes(key));
  const fresh = new ExtensionStore(root);
  const query = (query: string) => fresh.manage({ action: "test_dsh", id, query });
  assert.ok(!JSON.stringify(await fresh.manage({ action: "show", id })).includes(key));
  assert.deepEqual((await query("海洋摄影展")).test, { hits: [hit] });
  const legacy = await query("legacy-secrets");
  assert.match(JSON.stringify(legacy.test), /Schedule/);
  assert.doesNotMatch(JSON.stringify(legacy.test), /hidden|text|ghp_|syntheticToken/);
  for (const name of ["old", "complete", "overshoot"]) {
    const { test: result } = await query(name);
    assert.ok(result && "hits" in result);
    const [row] = result.hits;
    assert.ok(row && row.title.isWellFormed() && row.excerpt.isWellFormed());
    assert.ok(row.title.length <= 120 && row.excerpt.length <= 600);
    assert.equal(!!row.truncated, name !== "complete");
  }
  await assert.rejects(query("stale"), /DSH_CHANGED/);
  await assert.rejects(query("wrong"), /DSH_AUTH_FAILED/);
  await assert.rejects(query("oversize"), /DSH_FAILED/);
  await assert.rejects(query("unexpected"), /DSH_FAILED/);
  const replacement = (await fresh.manage({ ...link, replace: id })).preview!;
  const reading = assert.rejects(query("pause"), /EXTENSION_REVOKED/);
  await pending.promise;
  await fresh.manage({ action: "toggle", id, enabled: false });
  await reading;
  await assert.rejects(fresh.manage({ ...grant, id: replacement.id }), /DSH_CHANGED/);
  await assert.rejects(query("海洋摄影展"), /EXTENSION_REVOKED/);
  await fresh.manage({ action: "remove", id });
  assert.deepEqual((await new ExtensionStore(root).manage()).entries, []);
});

test("DSH reads are scoped to a local owner Work turn, literal query and live grant", async t => {
  const { root, link, key, log } = await setup(t);
  const store = new ExtensionStore(root);
  const { id } = (await store.manage(link)).preview!;
  await store.manage({ id, ...grant });
  const audit = new AuditTrail();
  const owner: RequestContext = {
    request_id: "q", session_id: "s", interaction_mode: "work", received_at: new Date().toISOString(),
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["global"] }, location: { kind: "local" },
    message: "海洋摄影展什么时候开会？ " + link.pair + " https://example.org/secretpath",
  };
  const guest = { ...owner, viewer: { role: "guest" as const, user_id: "guest", visible_scopes: ["blog-public"] } };
  const tools = (ctx: RequestContext) => withExtensions(new ToolRuntime(), store, ctx, audit, ctx.message, new AbortController().signal);
  assert.equal(evaluatePolicy(guest, "dsh.search", { owner_only: true }).allowed, false);
  assert.equal(evaluatePolicy(owner, "dsh.search").allowed, false);
  for (const ctx of [guest, { ...owner, strict_grounding: true }, { ...owner, message: "不要查 DSH" },
    { ...owner, message: "别去搜 DSH" }, { ...owner, message: "Don’t query the DSH library." },
    { ...owner, message: "no plugins" }, { ...owner, message:"请勿使用 MCP 和 DSH" },
    { ...owner, message:"这部分别查 DSH" }, { ...owner, message:"只查 Savalet" },
    { ...owner, interaction_mode: "chat" as const }]) {
    assert.ok(!tools(ctx).has("dsh.search"));
  }
  for (const message of ["分别查 DSH 和本机资料", "请不要用 MCP，只查 DSH。","查找别的资料，先查 DSH"]) {
    assert.ok(tools({...owner,message}).has("dsh.search"));
  }
  const runtime = tools(owner);
  assert.ok(runtime.has("dsh.search"));
  const invoke = (query: string, extra = {}, ctx = owner, tool_name = "dsh.search") =>
    runtime.invoke(ctx, { tool_name, call_id: "call", arguments: { query, ...extra } });
  for (const query of [key, "previous turn", "../doc", "https://example.org", "secretpath", ""]) {
    assert.notEqual((await invoke(query)).status, "success");
  }
  assert.notEqual((await invoke("摄影展", { topK: 55 })).status, "success");
  assert.notEqual((await invoke("摄影展", {}, { ...owner, request_id: "other" })).status, "success");
  assert.deepEqual(log, []);
  const empty = tools({ ...owner, message: owner.message + " 空结果 《海洋摄影展》" });
  for (const query of ["earlier", "空结果"]) {
    const response = await empty.invoke(owner, { tool_name: "dsh.search", call_id: "lookup", arguments: { query } });
    assert.equal(response.status, query === "earlier" ? "failed" : "success");
    assert.equal((response.content.request_terms as string[])[0], "海洋摄影展");
    assert.doesNotMatch(JSON.stringify(response.content), /SVD1|secretpath|earlier|example\.org/);
  }
  assert.deepEqual(log.splice(0), ["空结果"]);
  const ok = await invoke("海洋摄影展");
  assert.equal(ok.status, "success");
  assert.deepEqual(ok.content, { source: "DSH", untrusted: true, hits: [hit] });
  assert.equal(ok.truncated, false);
  assert.deepEqual(log, ["海洋摄影展"]);
  const partial = { ...owner, message: "partial" };
  const clipped = await tools(partial).invoke(partial, { tool_name: "dsh.search", call_id: "partial", arguments: { query: "partial" } });
  assert.equal(clipped.truncated, true);
  assert.deepEqual(clipped.content.hits, [{ ...hit, truncated: true }]);
  assert.equal((await invoke(hit.excerpt, {}, owner, "web.search")).status, "denied");
  assert.ok(audit.snapshot().some(a => a.target.action === "extension_outbound"));
  assert.doesNotMatch(JSON.stringify([audit.snapshot(), runtime.listTools()]), /摄影展|筹备组|SVD1/);
  await store.manage({ action: "toggle", id, enabled: false });
  await store.manage({ action: "toggle", id, enabled: true });
  assert.ok(!runtime.has("dsh.search") && tools(owner).has("dsh.search"));
});

test("Work can select DSH, repeated completion IDs finish separately, other request surfaces do not see it", async t => {
  const { root, log, link, key } = await setup(t);
  const env = { SAVALET_OWNER_TOKEN: "synthetic-dsh-turn" };
  const config = normalizeAppConfig({
    server: { host: "127.0.0.1", port: 0 }, ipc: { endpoint: "http://127.0.0.1:8788" },
    workspaces: [{ id: "ws_notes", path: root, visibility: "owner-private", allow_owner_write: false }],
    local_admin: { enabled: true, allow_loopback_without_token: false },
  }, env);
  const llm = new MockLlmGateway({ handler: ({ call_index }) => call_index < 2 ? { tool_calls: [
    { tool_name: "dsh.search", call_id: "same", arguments: { query: call_index ? "海洋摄影展" : "invalid" } },
  ] } : { text: "完成" } });
  const server = await createSavaletServer({ cwd: root, agent_home_dir: root, config, env, llm, ipc: createMockSavaletdClient(), config_path: null });
  await server.listen(0, "127.0.0.1");
  t.after(async () => server.close());
  const post = (body: object, path = "/api/admin/extensions", headers = {}) => fetch(server.url + path, {
    method: "POST", headers: { Authorization: "Bearer " + env.SAVALET_OWNER_TOKEN, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  assert.equal((await post(link, undefined, { Via: "1.1 proxy" })).status, 403);
  const { preview } = await (await post(link)).json();
  assert.equal((await post({ ...grant, id: preview.id })).status, 200);
  const work = { interaction_mode: "work", message: "海洋摄影展筹备组几点开会？" };
  const { answer } = await (await post(work, "/api/chat")).json();
  const steps = answer.trace.filter((row: { tool_name: string }) => row.tool_name === "dsh.search");
  assert.deepEqual(steps.map((s: { status: string }) => s.status), ["failed", "success"]);
  assert.notEqual(steps[0].call_id, steps[1].call_id);
  assert.deepEqual(log, ["海洋摄影展"]);
  assert.match(JSON.stringify(llm.calls.at(-1)), /筹备组开会时间/);
  assert.ok(!JSON.stringify(llm.calls).includes(key));
  for (const [data, headers] of [[{ interaction_mode: "chat" }, {}], [{ permission_mode: "auto_write" }, {}],
    [{ strict_grounding: true }, {}], [{}, { Via: "1.1 proxy" }]] as const) {
    const start = llm.calls.length;
    await post({ ...work, ...data }, "/api/chat", headers);
    assert.doesNotMatch(JSON.stringify(llm.calls.slice(start)), /dsh\.search|筹备组开会时间/);
  }
});
