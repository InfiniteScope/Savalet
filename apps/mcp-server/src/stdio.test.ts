import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { createMockSavaletdClient, IpcClientError } from "@savalet/contracts";
import { createMcpServer, runStdioServer, type JsonRpcResponse, type McpToolCallResult } from "./index.ts";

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
  return { send, path: join(home, "索引 file.sqlite") };
}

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
