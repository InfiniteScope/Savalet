import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import test, { type TestContext } from "node:test";
import { createHttpSavaletdClient, createMockSavaletdClient, IpcClientError, IPC_PROTOCOL_VERSION } from "@savalet/contracts";
import { createMcpServer, main, runStdioServer, type JsonRpcResponse, type McpToolCallResult } from "./index.ts";
import { createUserProfileService } from "@savalet/profile-user";

const args = { query: "alpine", mode: "lexical", include_profile: false };
const call = (id: number, query = args.query) => ({ jsonrpc: "2.0", id, method: "tools/call",
  params: { name: "savalet_brief", arguments: { ...args, query } } });
const ping = { jsonrpc: "2.0", id: "ping", method: "ping" };

function errorPayload(reply: JsonRpcResponse | null) {
  assert.ok(reply && !reply.error, JSON.stringify(reply));
  const result = reply.result as McpToolCallResult;
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  return JSON.parse(result.content[0]!.text);
}

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "savalet MCP 路径 #-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cwd = join(home, "another project");
  const config = join(home, "config", "settings.yaml");
  mkdirSync(cwd);
  mkdirSync(join(home, "config"));
  writeFileSync(config, [
    'storage:', '  data_dir: "data"', '  sqlite_path: "索引 file.sqlite"',
    'workspaces:', '  - id: "station"', '    path: "notes"', '    visibility: "ws:station"',
    'mcp:', '  allowed_scopes:', '    - "ws:station"',
  ].join("\n"));
  const entry = join(home, "linked entry");
  symlinkSync(import.meta.dirname, entry, process.platform === "win32" ? "junction" : "dir");
  const send = (messages: object[], extra: Record<string, string> = {}) => {
    const proc = spawnSync(process.execPath, [join(entry, "main.ts")], {
      input: "\ufeff" + messages.map(message => JSON.stringify(message)).join("\r\n") + "\r\n",
      timeout: 10_000, encoding: "utf8", cwd, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, TMP: tmpdir(), TEMP: tmpdir(), TMPDIR: tmpdir(),
        SAVALET_CONFIG: config, ...extra },
    });
    assert.equal(proc.status, 0, proc.stderr || proc.error?.message);
    assert.ok(proc.stdout.trim(), "MCP launcher exited without a response");
    const replies = proc.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
    assert.equal(replies.length, messages.length);
    return new Map(replies.map(r => [r.id, r]));
  };
  return { send, path: join(home, "索引 file.sqlite"), config, home };
}

test("an existing stdio connection notices a replaced launcher or changed access and requires reconnection", async t => {
  const { config, home } = fixture(t);
  const launcher = join(home, "main.mjs");
  writeFileSync(launcher, "v1");
  const yaml = 'storage:\n  sqlite_path: "missing.sqlite"\nmcp:\n  allowed_scopes: ["blog-public"]\n';
  writeFileSync(config, yaml);
  const input = new PassThrough(), output = new PassThrough();
  const running = main({ SAVALET_CONFIG: config }, false, undefined, {input, output}, pathToFileURL(launcher));
  const ask = async (request: object) => {
    const response = once(output, "data");
    input.write(JSON.stringify(request) + "\n");
    return JSON.parse((await response)[0].toString());
  };
  try {
    assert.equal(errorPayload(await ask(call(1))).error, "SQLITE_UNAVAILABLE");
    const _meta = { "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {} };
    const list = { jsonrpc: "2.0", id: 5, method: "tools/list", params: { _meta } };
    const advertised = (await ask(list)).result;
    assert.ok(advertised.tools.length);
    assert.equal(advertised.ttlMs, undefined);
    writeFileSync(config, yaml + "# unrelated comment\n");
    assert.equal(errorPayload(await ask(call(2))).error, "SQLITE_UNAVAILABLE");
    writeFileSync(config, yaml.replace("blog-public", "global"));
    for (const request of [list, { ...list, method: "server/discover" },
      { ...list, method: "initialize", params: {} }, { ...list, params: {} }]) {
      const response = await ask(request);
      assert.equal(response.error?.data.code, "MCP_RESTART_REQUIRED");
      assert.equal(response.result, undefined);
      assert.doesNotMatch(JSON.stringify(response), /savalet_brief|settings.yaml|blog-public/);
    }
    assert.equal(errorPayload(await ask(call(3))).error, "MCP_RESTART_REQUIRED");
    writeFileSync(config, yaml);
    assert.equal(errorPayload(await ask(call(6))).error, "MCP_RESTART_REQUIRED");
    writeFileSync(launcher, "updated release");
    const stale = errorPayload(await ask({ ...call(4), params: { name: "savalet_search_evidence", arguments: { query: "a" }}}));
    assert.equal(stale.error, "MCP_RESTART_REQUIRED");
    assert.doesNotMatch(stale.message, /missing.sqlite|settings.yaml|main.mjs/);
    assert.deepEqual((await ask(ping)).result, {});
  } finally {
    input.end();
    await running;
  }
});

test("a replaced entry invalidates discovery on its own, but a fresh process can list tools", async t => {
  const { config, home } = fixture(t);
  const path = join(home, "installed.mjs");
  writeFileSync(path, "original");
  for (const replace of [true, false]) {
    const input = new PassThrough(), output = new PassThrough();
    const running = main({ SAVALET_CONFIG: config }, false, undefined, { input, output }, pathToFileURL(path));
    if (replace) writeFileSync(path, "updated release");
    const reply = once(output, "data");
    input.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) + "\n");
    const response = JSON.parse((await reply)[0].toString());
    await running;
    if (replace) assert.equal(response.error?.data.code, "MCP_RESTART_REQUIRED");
    else assert.ok(response.result.tools.length);
  }
});

test("flat read arguments preserve filters, mixed envelopes and malformed filters never broaden the request", async () => {
  const ipc = createMockSavaletdClient();
  const seen: string[] = [];
  ipc.searchIndex = async params => { seen.push(params.workspace_id!); return { hits: [] }; };
  const server = createMcpServer({ ipc, allowed_scopes: ["ws:station", "global"],
    get profile_user(): never { assert.fail("must not attempt an unfiltered profile export"); } });
  const request = (name: string, fields: object) => server.handleMessage({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, ...fields },
  });
  const name = "savalet_search_evidence";
  const ok = await request(name, { query: "alpine", workspace_id: "station" });
  assert.equal((ok?.result as McpToolCallResult).isError, undefined);
  for (const fields of [
    { workspace_id: "station", arguments: { query: "alpine" } }, { query: " " },
    { arguments: { query: "alpine", workspace_id: null } }, { arguments: { query: "alpine", workspaceId: "station" } },
  ]) assert.equal(errorPayload(await request(name, fields)).error, "INVALID_ARGUMENTS");
  for (const fields of [{ query: null }, { query: "x", arguments: {} }, { arguments: { scopeFilter: ["a"] } }]) {
    assert.equal(errorPayload(await request("savalet_get_user_profile", fields)).error, "INVALID_ARGUMENTS");
  }
  assert.deepEqual(seen, ["station"]);
});

test("malformed evidence cannot produce an empty success or poison subsequent stdio requests", async () => {
  const ipc = createMockSavaletdClient();
  const server = createMcpServer({ ipc, allowed_scopes: ["blog-public"] });
  const search = { ...call(2), params: { name: "savalet_search_evidence", arguments: { query: "alpine" } } };
  for (const page of [null, {hits:null}, {hits:[null]}, {hits:[{visibility:"blog-public",doc_id:"d"}]}]) {
    ipc.searchIndex = async () => page as never;
    for (const msg of [call(1), search]) assert.equal(errorPayload(await server.handleMessage(msg)).error, "IPC_PROTOCOL_ERROR");
  }
  const line = await server.handleLine(JSON.stringify(call(3, "大".repeat(90_000))));
  assert.equal(JSON.parse(line!).error.code, -32600);
  assert.deepEqual(JSON.parse((await server.handleLine(JSON.stringify(ping)))!).result, {});
});

test("a failed supplemental lookup preserves primary evidence unless the grant is denied", async () => {
  const ipc = createMockSavaletdClient();
  const server = createMcpServer({ ipc, allowed_scopes: ["blog-public"] });
  const query = "比较《北峰》与《南峰》";
  const primary = { evidence_id: "e1", doc_id: "d1", source_type: "note" as const, source_id: "n1",
    visibility: "blog-public", locator: { path: "guide.md" }, content_version: "v1", title: "北峰", text: "北峰位于湖边。" };
  for (const problem of ["malformed", "IPC_TIMEOUT", "ACTION_FORBIDDEN"]) {
    const seen: string[] = [];
    ipc.searchIndex = async params => {
      seen.push(params.query);
      if (params.query === query) return { hits: [primary] };
      if (problem === "malformed") return { hits: [null] } as never;
      throw new IpcClientError(problem, "private backend details");
    };
    const reply = await server.handleMessage({ ...call(1), params: {
      name: "savalet_search_evidence", arguments: { query, mode: "lexical" },
    } });
    assert.deepEqual(seen, [query, "南峰"]);
    assert.doesNotMatch(JSON.stringify(reply), /private backend details/);
    if (problem === "ACTION_FORBIDDEN") assert.deepEqual(errorPayload(reply), { error: problem });
    else {
      const data = JSON.parse((reply?.result as McpToolCallResult).content[0]!.text);
      assert.equal(data.count, 1);
      assert.equal(data.hits[0].evidence_id, "e1");
    }
  }
});

test("an oversized structured profile gives the caller a bounded, retryable error, never a partial record", async () => {
  const server = createMcpServer({ ipc: createMockSavaletdClient(), allowed_scopes: ["global"],
    profile_user: { exportProfile: async () => ({markdown_snippet:"sensitive".repeat(100_000)}) } as never });
  const args = { name: "savalet_get_user_profile", arguments: {} };
  const response = await server.handleMessage({ ...call(1), params: args });
  assert.equal(errorPayload(response).error, "MCP_RESULT_TOO_LARGE");
  assert.doesNotMatch(JSON.stringify(response), /sensitive/);
});

test("a revoked binding blocks the result of an in-flight search while ping stays available", async t => {
  const { config } = fixture(t);
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const server = createServer(async (req,res) => {
    let data = "";
    for await (const chunk of req) data += String(chunk);
    const { request_id, protocol_version } = JSON.parse(data);
    entered.resolve();
    await release.promise;
    res.end(JSON.stringify({ request_id, protocol_version, ok:true, result:{hits:[]} }));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const input = new PassThrough(), output = new PassThrough();
  const running = main({ SAVALET_CONFIG:config, SAVALET_IPC_ENDPOINT:"http://127.0.0.1:" + addr.port }, false, undefined, {input, output});
  input.write(JSON.stringify(call(1)) + "\n");
  await entered.promise;
  writeFileSync(config, "mcp:\n  allowed_scopes: [\"blog-public\"]\n");
  const heartbeat = once(output, "data");
  input.write(JSON.stringify(ping) + "\n");
  assert.equal(JSON.parse((await heartbeat)[0].toString()).id, "ping");
  const reply = once(output, "data");
  release.resolve();
  input.end();
  assert.equal(errorPayload(JSON.parse((await reply)[0].toString())).error, "MCP_RESTART_REQUIRED");
  await running;
});

test("annotation checks preserve the error class and reject another document before opening storage", async () => {
  const ipc = createMockSavaletdClient();
  const server = createMcpServer({ ipc, allowed_scopes:["global","ws:test"],
    get annotations(): never { assert.fail("storage must remain unopened"); } });
  const request = { ...call(1), params:{ name:"savalet_propose_annotation", arguments:{ doc_id:"d", title:"Note", body:"Test body" } } };
  for (const code of ["IPC_TIMEOUT","AUTH_REQUIRED","SQLITE_READ_ERROR","PATH_NOT_FOUND"]) {
    ipc.sliceDocument = async () => { throw new IpcClientError(code, "private backend detail"); };
    const payload = errorPayload(await server.handleMessage(request));
    assert.equal(payload.error, code);
    assert.doesNotMatch(JSON.stringify(payload), /private/);
  }
  ipc.sliceDocument = async () => ({evidence:{evidence_id:"e",doc_id:"other",visibility:"ws:test",source_type:"note"}} as never);
  assert.equal(errorPayload(await server.handleMessage(request)).error, "SCOPE_FORBIDDEN");
});

test("independent stdio launches discover reviewed handoffs only while the workspace is available", async t => {
  const { send, path, home } = fixture(t);
  function execute(sql: string) {
    const db = new DatabaseSync(path);
    try { db.exec(sql); } finally { db.close(); }
  }
  execute("CREATE TABLE workspaces(workspace_id); INSERT INTO workspaces VALUES ('station'),('other');" +
    "CREATE TABLE workspace_activity(workspace_id,frozen,auto_update);");
  const storage_path = join(home, "review.json");
  const invoke = (name: string, args: object) => {
    const response = send([{ ...call(1), params: { name, arguments: args } }], { SAVALET_PROFILE_USER_PATH: storage_path }).get(1);
    return JSON.parse(response.result.content[0].text);
  };
  const input = { workspace_id: "station", topic: "Transit map" };
  const saved = invoke("savalet_propose_handoff", { ...input, kind: "handoff", done: "Verified route", next: "Check night schedule" });
  assert.equal(saved.status, "draft");
  assert.deepEqual(invoke("savalet_resume_task", {}).workspace_ids, []);
  const review = createUserProfileService({ storage_path });
  const owner = { request_id: "review", session_id: "local", message: "", received_at: new Date().toISOString(),
    viewer: { role: "owner" as const, user_id: "owner", visible_scopes: ["ws:station"] },
    location: { kind: "local" as const } };
  const [draft] = await review.listEntries(owner, { status: "draft" });
  await review.reviewDraft(owner, draft!.entry_id, "active");
  assert.deepEqual(invoke("savalet_resume_task", {}).workspace_ids, ["station"]);
  assert.match(invoke("savalet_resume_task", input).records[0].summary, /Check night schedule/);
  execute("INSERT INTO workspace_activity VALUES ('station', 1, 1)");
  assert.deepEqual(invoke("savalet_resume_task", {}).workspace_ids, []);
});

test("linked stdio launch negotiates protocol and reads only configured evidence from a foreign cwd", t => {
  const { send, path } = fixture(t);
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE files(file_id, doc_id, workspace_id, rel_path, visibility, index_state, content_hash, indexed_at);
      CREATE TABLE chunks(id INTEGER PRIMARY KEY, file_id, doc_id, workspace_id, rel_path, start_line, end_line,
        title, text, content_hash, heading, chunk_index);
      CREATE VIRTUAL TABLE chunk_fts USING fts5(text);
      INSERT INTO files VALUES ('a','doc_a','station','guide.md','ws:station','indexed','v1','today'),
        ('b','doc_b','other','other.md','ws:other','indexed','v1','today');
      INSERT INTO chunks VALUES (1,'a','doc_a','station','guide.md',1,1,'Guide','alpine route','v1','',1),
        (2,'b','doc_b','other','other.md',1,1,'Hidden','alpine private','v1','',1);
      INSERT INTO chunk_fts(rowid,text) SELECT id,text FROM chunks;`);
  } finally { db.close(); }
  const version = "2025-11-25";
  const replies = send([
    { jsonrpc: "2.0", id: 0, method: "initialize", params: { protocolVersion: version } },
    ping, { jsonrpc: "2.0", id: 1, method: "tools/list" }, call(2), call(3, "unrelated"),
    { ...call(4), params: { name: "savalet_brief", ...args, _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {},
    } } },
  ]);
  assert.equal(replies.get(0).result.protocolVersion, version);
  assert.deepEqual(replies.get("ping").result, {});
  assert.ok(replies.get(1).result.tools.some((tool: {name:string}) => tool.name === "savalet_brief"));
  for (const id of [2, 4]) {
    const result = replies.get(id).result;
    assert.equal(result.structuredContent.evidences[0]?.doc_id, "doc_a");
    assert.match(result.content[0].text, /alpine route/);
    assert.doesNotMatch(JSON.stringify(result), /doc_b|alpine private/);
  }
  assert.equal(replies.get(4).result.resultType, "complete");
  assert.deepEqual(replies.get(3).result.structuredContent.evidences, []);
});

test("offline stdio catalog can locate pending files without an evidence index", t => {
  const { send, path } = fixture(t);
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      CREATE TABLE workspace_activity(workspace_id, frozen, auto_update);
      INSERT INTO workspace_activity VALUES ('paused', 1, 1);
      CREATE TABLE files(file_id, doc_id, workspace_id, rel_path, visibility, index_state, size_bytes,
        mime, content_hash, processing_depth, source_updated_at, indexed_at, error_message);
      INSERT INTO files (file_id, doc_id, workspace_id, rel_path, visibility, index_state, size_bytes, error_message) VALUES
        ('a','doc_a','station','field/Guide.pdf','ws:station','pending',42,'private diagnostics'),
        ('b','doc_b','other','field/guide.pdf','ws:other','indexed',23,NULL),
        ('c','doc_c','paused','field/guide.pdf','ws:station','indexed',31,NULL),
        ('d','doc_d','station','field/guide_old.pdf','ws:station','deleted',75,NULL);`);
  } finally { db.close(); }
  const replies = send(["guide", "FIELD/"].map((query, id) => ({
    ...call(id), params: { name: "savalet_search_evidence", arguments: { mode: "catalog", query } },
  })));
  for (const { result } of replies.values()) {
    assert.deepEqual(JSON.parse(result.content[0].text).files, [
      { doc_id: "doc_a", workspace_id: "station", path: "field/Guide.pdf", index_state: "pending", size_bytes: 42 },
    ]);
    assert.doesNotMatch(JSON.stringify(result), /private diagnostics|doc_b|doc_c|doc_d/);
  }
});

test("stdio missing index and refused runtime bindings remain explicit failures while ping stays live", t => {
  const { send } = fixture(t);
  for (const [extra, expected] of [
    [{}, "SQLITE_UNAVAILABLE"],
    [{ SAVALET_DEPLOYMENT_MODE: "server" }, "ACTION_FORBIDDEN"],
    [{ SAVALET_IPC_ENDPOINT: "http://example.invalid" }, "INVALID_BASE_URL"],
  ] as const) {
    const replies = send([call(1), ping], extra);
    assert.deepEqual(errorPayload(replies.get(1)), { error: expected });
    assert.deepEqual(replies.get("ping").result, {});
  }
});

test("a lexical brief without profile never consults embedding or preferences, even with flat arguments", async () => {
  const ipc = createMockSavaletdClient();
  const seen: unknown[] = [];
  ipc.searchIndex = async params => { seen.push([params.mode, params.workspace_id]); return { hits: [] }; };
  const server = createMcpServer({
    ipc, allowed_scopes: ["ws:station","global"],
    get profile_user(): never { assert.fail("unexpected profile access"); },
    get profile_embedding(): never { assert.fail("unexpected embedding access"); },
  });
  const flat = { ...args, workspace_id: "station" };
  const send = (fields: object) => server.handleMessage({ ...call(1), params: { name: "savalet_brief", ...fields } });
  for (const fields of [flat, { arguments: flat }]) {
    const result = (await send(fields))?.result as McpToolCallResult;
    assert.deepEqual(result.structuredContent?.evidences, []);
  }
  for (const fields of [
    { ...flat, arguments: args }, { arguments: { ...args, workspaceId: "unknown" } },
    { arguments: { ...args, include_profile: "false" } }, { ...flat, mode: "unknown" },
    { ...flat, max_chars: "2000" }, { ...flat, query: "" },
  ]) {
    assert.equal(errorPayload(await send(fields)).error, "INVALID_ARGUMENTS");
  }
  assert.deepEqual(seen, [["lexical","station"],["lexical","station"]]);
});

test("a failing retrieval returns a safe classification, never a successful empty brief", async () => {
  const ipc = createMockSavaletdClient();
  const server = createMcpServer({ ipc, allowed_scopes: ["blog-public"] });
  for (const code of ["IPC_TIMEOUT","AUTH_REQUIRED","ACTION_FORBIDDEN","SQLITE_READ_ERROR","IPC_NETWORK_ERROR","unknown"]) {
    let calls = 0;
    ipc.searchIndex = async () => { calls++; throw new IpcClientError(code, "private backend details"); };
    const reply = await server.handleMessage(call(1));
    assert.deepEqual(errorPayload(reply), { error: code === "unknown" ? "TOOL_EXECUTION_FAILED" : code });
    assert.equal(calls, 1);
  }
  ipc.searchIndex = async () => ({} as never);
  assert.deepEqual(errorPayload(await server.handleMessage(call(1))), { error: "IPC_PROTOCOL_ERROR" });
});

test("stdio preserves split UTF-8, request ID types and whole code points at metadata limits", async () => {
  const input = new PassThrough(), output = new PassThrough();
  const replies = new Map<number | string, JsonRpcResponse>();
  output.on("data", chunk => {
    const reply = JSON.parse(chunk.toString());
    replies.set(reply.id, reply);
  });
  const ipc = createMockSavaletdClient();
  const path = "archive/".repeat(32).slice(0, 255) + "🧭.md";
  const title = "名".repeat(298) + "🧭专题";
  ipc.searchIndex = async ({ query }) => ({ hits: [{
    doc_id: "doc_a", evidence_id: "ref_a", visibility: "blog-public", source_type: "note",
    title, text: query + " 截止于五月", source_id: path, content_version: "v1",
    locator: { path, start_line: 2, end_line: 4 },
  }] });
  const running = runStdioServer({ ipc, allowed_scopes: ["blog-public"] }, { input, output });
  for (const message of [call(1, "🧭东区"), { ...call(2), id: "1", params: {
    name: "savalet_search_evidence", arguments: { query: "🧭西区", mode: "lexical" },
  } }]) {
    const line = Buffer.from(JSON.stringify(message) + "\n");
    const split = line.indexOf("🧭") + 2;
    input.write(line.subarray(0, split));
    input.write(line.subarray(split));
  }
  input.end();
  await running;
  assert.equal(replies.size, 2);
  const result = (id: number | string) => replies.get(id)!.result as McpToolCallResult;
  const east = result(1).content[0]!.text;
  assert.match(east, /🧭东区 截止于五月/);
  assert.ok(east.isWellFormed() && !east.includes("�"));
  const west = JSON.parse(result("1").content[0]!.text).hits[0];
  assert.match(west.text, /🧭西区 截止于五月/);
  assert.equal(west.locator.path, path);
  assert.ok(west.source_id.isWellFormed() && !west.source_id.includes("�"));
});

test("cancelled parallel reads stop before lexical repair and leave both slots available", { timeout: 5000 }, async () => {
  const input = new PassThrough(), output = new PassThrough();
  const ipc = createMockSavaletdClient();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const ids: number[] = [];
  const queries: string[] = [];
  output.on("data", chunk => { ids.push(JSON.parse(chunk.toString()).id); });
  ipc.searchIndex = async ({ query }) => {
    queries.push(query);
    if (queries.length === 2) started.resolve();
    await release.promise;
    return { hits: [] };
  };
  const send = (request: object) => input.write(JSON.stringify(request) + "\n");
  const running = runStdioServer({ ipc, allowed_scopes: ["blog-public"] }, { input, output });
  const query = "摄影作品集 原文 页码";
  send(call(1, query));
  send({ ...call(2), params: { name: "savalet_search_evidence", arguments: { query, mode: "lexical" } } });
  await started.promise;
  for (const requestId of [1, 2]) send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
  send(call(3, "fresh"));
  release.resolve();
  input.end();
  await running;
  assert.deepEqual(ids, [3]);
  assert.deepEqual(queries, ["摄影作品集", "摄影作品集", "fresh"]);
});

test("cancelling two active MCP reads releases both HTTP slots before the daemon replies", { timeout: 5000 }, async () => {
  const input = new PassThrough(), output = new PassThrough();
  const started = Promise.withResolvers<void>();
  const ids: number[] = [];
  const signals: AbortSignal[] = [];
  const failures: unknown[] = [];
  output.on("data", chunk => {
    const reply = JSON.parse(chunk.toString());
    ids.push(reply.id);
    if (reply.error || reply.result?.isError) failures.push(reply);
  });
  const ipc = createHttpSavaletdClient("http://127.0.0.1", {
    timeout_ms: 2000,
    fetch_impl: async (_url, init) => {
      const { method, params, request_id } = JSON.parse(String(init?.body));
      assert.equal(method, "index.search");
      assert.ok(!("signal" in params));
      assert.ok(init?.signal);
      if (params.query === "fresh") {
        assert.ok(signals.every(s => s.aborted));
        return Response.json({ protocol_version: IPC_PROTOCOL_VERSION, request_id, ok: true, result: { hits: [] } });
      }
      signals.push(init.signal);
      if (signals.length === 2) started.resolve();
      // Neither a stalled fetch nor a body that never ends should keep the
      // next request queued until the IPC timeout.
      if (signals.length === 1) return new Response(new ReadableStream());
      return new Promise<Response>(() => {});
    },
  });
  const send = (request: object) => input.write(JSON.stringify(request) + "\n");
  const running = runStdioServer({ ipc, allowed_scopes: ["blog-public"] }, { input, output });
  send(call(1, "first"));
  send({ ...call(2), params: { name: "savalet_search_evidence", arguments: { query: "second", mode: "lexical" } } });
  await started.promise;
  for (const requestId of [1, 2]) send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId } });
  send(call(3, "fresh"));
  input.end();
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(signals.length, 2);
  assert.ok(signals.every(s => s.aborted));
  await running;
  assert.deepEqual(ids, [3]);
  assert.deepEqual(failures, []);
});

test("a stalled brief does not block ping or another read, and pending writes stay ordered", { timeout: 5000 }, async () => {
  const input = new PassThrough(), output = new PassThrough();
  const ipc = createMockSavaletdClient();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<void>();
  const ids: Array<string | number> = [];
  const queries: string[] = [];
  output.on("data", chunk => {
    const reply = JSON.parse(chunk.toString());
    ids.push(reply.id);
    if (ids.includes(2) && ids.includes("ping")) ready.resolve();
  });
  ipc.searchIndex = async ({query}) => {
    queries.push(query);
    if (query === "first") { started.resolve(); await release.promise; }
    return { hits: [] };
  };
  const send = (request: object) => input.write(JSON.stringify(request) + "\n");
  const running = runStdioServer({ipc, allowed_scopes:["blog-public"]}, { input, output });
  send(call(1,"first"));
  await started.promise;
  send(call(2,"second"));
  send({ ...call(3), params: { name: "savalet_propose_profile_draft", arguments: {} } });
  send(call(4,"after"));
  send(ping);
  await ready.promise;
  assert.deepEqual(queries, ["first","second"]);
  assert.equal(ids.length, 2);
  send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } });
  input.end();
  release.resolve();
  await running;
  assert.deepEqual(ids.slice(2), [3,4]);
  assert.deepEqual(queries, ["first","second","after"]);
});
