import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { apply } from "./index.mjs";
import { openResponse, sealRequest } from "./protocol.mjs";

// These fixtures exercise the live HTTP listener with a minimal Cordis service
// double. A separate smoke test uses the installed DSH runtime and plugin copy.
async function fixture(t) {
  const dir = fileURLToPath(new URL("../../artifacts/tests/", import.meta.url));
  mkdirSync(dir, { recursive: true });
  const profileDir = mkdtempSync(join(dir, "dsh-bridge-"));
  t.after(() => rmSync(profileDir, { recursive: true, force: true }));
  const plugin = join(profileDir, "node_modules/dsh-knowledge");
  writeFileSyncAfterMkdir(plugin, "package.json", JSON.stringify({ name: "dsh-knowledge", version: "0.5.2" }));
  for (const part of ["knowledge", "tool-knowledge"]) writeFileSyncAfterMkdir(join(plugin, "lib", part), "index.js", "");
  const reserve = createServer();
  reserve.listen(0, "127.0.0.1");
  await once(reserve, "listening");
  const port = reserve.address().port;
  reserve.close();
  await once(reserve, "close");

  const state = { ids: ["a"], enabled: true, rerank: "", calls: [], guards: [] };
  const ctx = {
    knowledge: {
      isEnabled: () => state.enabled,
      enabledScope: () => state.all ? undefined : state.ids,
      enabledBases: () => state.ids.map(id => ({ id })),
      getConfigFor: () => ({ rerankModel: state.rerank }),
    },
    effect: setup => { state.close = setup(); },
    tools: {
      get: name => state.hidden ? undefined : { name },
      guard: check => state.guards.push(check),
      async execute({ calls, signal }) {
        assert.equal(calls.length, 1);
        const [{ type, name, id, arguments: args }] = calls;
        const params = JSON.parse(args);
        state.calls.push({ type, name, params });
        await state.before?.(signal);
        if (state.guards.some(check => check({ name, callId: id, arguments: params }))) {
          return { results: [{ callId: id, result: { isError: true } }] };
        }
        await state.after?.();
        return { results: [{ callId: id, result: {
          isError: false,
          content: [{ type: "text", text: state.display ?? "Plan Approved" }],
          value: {
            query: params.query, mode: "lexical", reranked: false,
            retrieval: { vector: { attempted: false }, lexical: { succeeded: true } },
            hits: [
              { baseId: state.base ?? "a", documentTitle: "Plan", text: "Approved", score: 1, location: "private" },
              { baseId: "a", documentTitle: "Other", text: "irrelevant", score: 0 },
            ],
          },
        } }] };
      },
    },
  };
  const file = join(profileDir, "savalet-bridge.pair");
  await apply(ctx, { port, profileDir });
  t.after(() => state.close());
  const [prefix, endpoint, key] = readFileSync(file, "utf8").trim().split(".");
  assert.equal(prefix, "SVD1");
  assert.equal(endpoint, String(port));
  function post(body, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, method: "POST", path: "/savalet/v1", agent: false,
        headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body), ...headers } }, res => {
        const chunks = [];
        res.on("data", chunk => chunks.push(chunk));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      });
      req.on("error", reject);
      req.end(body);
    });
  }
  async function send(params) {
    const { id, body } = sealRequest(params, key);
    const reply = await post(body);
    assert.equal(reply.status, 200);
    return openResponse(reply.body, key, id);
  }
  const info = await send({ action: "info" });
  assert.equal(info.ok, true);
  const search = (changes = {}) => send({ action: "search", query: "Plan", fingerprint: info.fingerprint, ...changes });
  return { state, post, key, file, send, search, info, config: { profileDir, port }, ctx };
}

function writeFileSyncAfterMkdir(dir, name, text) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), text);
}

test("one guarded lexical invocation, bounded result and no generic tool forwarding", async t => {
  const { state, search } = await fixture(t);
  assert.deepEqual(await search(), { ok: true, hits: [{ title: "Plan", excerpt: "Approved" }] });
  for (const change of [{ tool: "knowledge_delete_base" }, { mode: "auto" }, { baseId: "b" },
    { query: "x".repeat(181) }, { query: "../user" }, { query: "" }]) {
    assert.equal((await search(change)).error, "DSH_DENIED");
  }
  assert.deepEqual(state.calls, [
    { type: "tool-call", name: "knowledge_search", params: { query: "Plan", mode: "lexical", topK: 4 } },
  ]);
  state.guards.unshift(() => "Denied by original DSH policy");
  assert.equal((await search()).error, "DSH_DENIED");
});

test("reject replay, invalid envelopes, browser requests and misdirected replies", async t => {
  const { key, post } = await fixture(t);
  const { id, body } = sealRequest({ action: "info" }, key);
  const reject = { status: 401, body: "" };
  for (const headers of [{ Origin: "https://example.org" }, { "Sec-Fetch-Mode": "cors" },
    { Host: "example.org" }, { "Content-Type": "text/plain" }]) assert.deepEqual(await post(body, headers), reject);
  assert.deepEqual(await post("invalid"), reject);
  assert.deepEqual(await post("a".repeat(4097)), reject);
  assert.deepEqual(await post(sealRequest({ action: "info" }, randomBytes(32).toString("base64url")).body), reject);
  const reply = await post(body);
  assert.equal(reply.status, 200);
  assert.equal(openResponse(reply.body, key, id).ok, true);
  assert.throws(() => openResponse(reply.body, key, id + "x"));
  assert.deepEqual(await post(reply.body), reject);
  assert.deepEqual(await post(body), reject);
});

test("a full replay window reports busy only for fresh authenticated requests and recovers", async t => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const { post, key, info, state, search } = await fixture(t);
  // One info request was issued by fixture(). Keep every accepted ID live.
  const first = sealRequest({ action: "info" }, key);
  assert.equal((await post(first.body)).status, 200);
  for (let i = 2; i < 180; i++) {
    assert.equal((await post(sealRequest({ action: "info" }, key).body)).status, 200);
  }
  const request = sealRequest({ action: "search", query: "Plan", fingerprint: info.fingerprint }, key);
  assert.deepEqual(await post(request.body), { status: 429, body: "" });
  const reject = { status: 401, body: "" };
  assert.deepEqual(await post(first.body), reject);
  assert.deepEqual(await post(sealRequest({ action: "info" }, randomBytes(32).toString("base64url")).body), reject);
  assert.deepEqual(await post(request.body, { Origin: "https://example.org" }), reject);
  assert.equal(state.calls.length, 0);
  now += 61_001;
  assert.deepEqual(await post(first.body), reject);
  assert.equal((await search()).ok, true);
  assert.equal(state.calls.length, 1);
});

test("visibility, rerank, approval-time changes, post-call changes and content filters fail closed", async t => {
  const { state, info, search, send } = await fixture(t);
  assert.equal(info.scope, "selected");
  assert.equal(info.base_count, 1);
  assert.ok(!Object.hasOwn(info, "ids"));
  state.all = true;
  const all = await send({ action: "info" });
  assert.equal(all.scope, "all");
  assert.notEqual(all.fingerprint, info.fingerprint);
  assert.equal((await search()).error, "DSH_CHANGED");
  state.all = false;
  state.hidden = true;
  assert.equal((await send({ action: "info" })).error, "DSH_UNAVAILABLE");
  state.hidden = false;
  state.enabled = false;
  assert.equal((await search()).error, "DSH_DENIED");
  state.enabled = true;
  state.rerank = "configured";
  assert.equal((await search()).error, "DSH_DENIED");
  state.rerank = "";
  state.ids = [];
  assert.equal((await search()).error, "DSH_DENIED");
  state.ids = ["a", "b"];
  assert.equal((await search()).error, "DSH_CHANGED");
  assert.equal(state.calls.length, 0);
  state.ids = ["a"];
  state.before = () => { state.enabled = false; };
  assert.equal((await search()).error, "DSH_DENIED");
  state.enabled = true;
  state.before = undefined;
  state.after = () => state.ids.push("b");
  assert.equal((await search()).error, "DSH_CHANGED");
  state.ids = ["a"];
  state.after = undefined;
  state.base = "b";
  assert.equal((await search()).error, "DSH_DENIED");
  state.base = "a";
  state.display = "Filtered result";
  assert.deepEqual(await search(), { ok: true, hits: [] });
});

test("only one invocation can run at a time", async t => {
  const { state, search } = await fixture(t);
  const waiting = Promise.withResolvers();
  const started = Promise.withResolvers();
  state.before = () => { started.resolve(); return waiting.promise; };
  const task = search();
  await started.promise;
  try { assert.equal((await search()).error, "DSH_BUSY"); }
  finally { waiting.resolve(); }
  assert.equal((await task).ok, true);
});

test("reject a damaged or insecure pairing file without rewriting it", async t => {
  const { ctx, file, config } = await fixture(t);
  if (process.platform !== "win32") {
    chmodSync(file, 0o644);
    await assert.rejects(apply(ctx, config), /savalet-bridge\.pair/);
    chmodSync(file, 0o600);
  }
  writeFileSync(file, "damaged");
  await assert.rejects(apply(ctx, config), /savalet-bridge\.pair/);
  assert.equal(readFileSync(file, "utf8"), "damaged");
});
