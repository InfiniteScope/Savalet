import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { listenHttp } from "@savalet/contracts/listen";
import { createUserProfileService } from "@savalet/app-server";
import { createDefaultCliRuntime } from "./index.ts";

function seed(home: string, endpoint: string) {
  mkdirSync(join(home, "config"));
  writeFileSync(join(home, "config/savalet.local.yaml"), `
ipc:
  endpoint: ${endpoint}
storage:
  data_dir: ./data
  sqlite_path: ./data/index.db
workspaces:
  - id: ws_notes
    path: ./notes
    visibility: ws:notes
`);
  mkdirSync(join(home, "data"));
  const db = new DatabaseSync(join(home, "data/index.db"));
  try {
    db.exec(`
      CREATE TABLE files(file_id, doc_id, workspace_id, rel_path, mime, size_bytes,
        content_hash, processing_depth, visibility, index_state, source_updated_at, indexed_at, error_message);
      INSERT INTO files VALUES ('f1','doc1','ws_notes','notes.md','text/markdown',80,
        'hash','deep-index','ws:notes','indexed',NULL,NULL,NULL);
      CREATE TABLE chunks(id INTEGER PRIMARY KEY, file_id, doc_id, workspace_id, rel_path,
        start_line, end_line, title, text, content_hash, heading, chunk_index);
      INSERT INTO chunks VALUES (1,'f1','doc1','ws_notes','notes.md',1,2,
        'LOCAL_FIXTURE','# LOCAL_FIXTURE
        Horizon markers','hash','LOCAL_FIXTURE',0);
      CREATE VIRTUAL TABLE chunk_fts USING fts5(text);
      INSERT INTO chunk_fts(rowid,text) SELECT id,text FROM chunks;
    `);
  } finally {
    db.close();
  }
}

function run(home: string, args: string[], env: NodeJS.ProcessEnv, input = "") {
  return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: home, windowsHide: true, timeout: 15_000,
      env: { SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir(), TMPDIR: tmpdir(),
        SAVALET_HOME: home, ...env },
    });
    let out = "", err = "";
    child.stdout.setEncoding("utf8").on("data", s => { out += s; });
    child.stderr.setEncoding("utf8").on("data", s => { err += s; });
    child.on("error", reject);
    child.on("close", code => resolve({ code, out, err }));
    child.stdin.end(input);
  });
}

test("CLI and stdio profile reads follow the configured loopback model and independent retrieval settings", async t => {
  const home = mkdtempSync(join(tmpdir(), "profile-entry-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sent: string[] = [];
  const model = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { model, input } = JSON.parse(body);
    assert.equal(req.headers.authorization, undefined);
    assert.doesNotMatch(body, /先列工具|mock-secret/);
    assert.doesNotMatch(body, /weights_revision|a{32}/);
    sent.push(model + " " + req.url);
    res.end(JSON.stringify({ embeddings: input.map((x: string) => /园艺|浇一次水/.test(x) ? [1, 0] : [0, 1]) }));
  });
  const { port } = await listenHttp(model, 0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => model.close(() => resolve())));
  const base = "http://127.0.0.1:" + port;
  seed(home, "http://127.0.0.1:1");
  appendFileSync(join(home, "config/savalet.local.yaml"),
    "\nembedding:\n  provider: loopback_http\n  model: yaml-model\n  dimensions: 2\n  base_url: " + base + "/api/embed\n");
  const env = { SAVALET_MODELS_PATH: "./custom-models.json", SAVALET_RAG_SETTINGS_PATH: "./custom-rag.json" };
  const storage_path = join(home, "data/user-profile.json");
  const service = createUserProfileService({ storage_path });
  const ctx = { request_id: "test", session_id: "settings", message: "", received_at: new Date().toISOString(),
    viewer: { role: "owner" as const, user_id: "owner", visible_scopes: ["global"] }, location: { kind: "local" as const } };
  const [scene] = await service.manageScenario!(ctx, { action: "create", label: "家庭园艺" });
  await service.upsertEntry(ctx, { user_id: "owner", scope: scene!.scope, category: "communication", origin: "explicit",
    key: "care", value: "先列工具", source_session_id: "settings" });
  const query = "兰花多久浇一次水？";
  const args = [join(import.meta.dirname, "main.ts"), "brief", query, "--mode", "lexical", "--format", "json"];
  const mcp = [join(import.meta.dirname, "../../mcp-server/src/main.ts"), "--preferences-only"];
  const call = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "savalet_get_user_profile", arguments: { query } } }) + "\n";
  async function verify(expected: string | null) {
    const runtime = await createDefaultCliRuntime({ cwd: home, env });
    assert.equal(runtime.deps.profile_embedding?.model ?? null, expected?.split(" ")[0] ?? null);
    const before = sent.length;
    const cli = await run(home, args, env);
    const stdio = await run(home, mcp, env, call);
    for (const result of [cli, stdio]) {
      assert.equal(result.code, 0, result.err);
      assert.equal(result.out.includes("先列工具"), !!expected, result.out);
      assert.doesNotMatch(result.out + result.err, /mock-secret|isError":true/);
    }
    assert.deepEqual(sent.slice(before), expected ? [expected, expected] : []);
  }
  await verify("yaml-model /api/embed");
  assert.ok(!readdirSync(home).some(f => f.startsWith("custom-")));
  writeFileSync(join(home, env.SAVALET_MODELS_PATH), JSON.stringify({
    version: 1, providers: [], llm_models: [], embedding: { source: "user", protocol: "openai",
      base_url: base + "/v1", model_id: "saved-model", dimensions: 2, api_key: "mock-secret" },
  }));
  await verify("saved-model /v1/embeddings");
  writeFileSync(join(home, env.SAVALET_MODELS_PATH), JSON.stringify({
    version: 1, providers: [], llm_models: [], embedding: { source: "user", protocol: "openai",
      base_url: base + "/v1", model_id: "saved-model", dimensions: 2, weights_revision: "a".repeat(32) },
  }));
  assert.equal((await createDefaultCliRuntime({ cwd: home, env })).deps.profile_embedding?.weights_revision, "a".repeat(32));
  await verify("saved-model /v1/embeddings");
  writeFileSync(join(home, env.SAVALET_RAG_SETTINGS_PATH), JSON.stringify({ retrieval: { preference_embedding_enabled: false } }));
  await verify(null);
});

test("standalone CLI and stdio read an authorized index while an IPC listener requires credentials", async t => {
  const home = mkdtempSync(join(tmpdir(), "knowledge-entry-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const calls: string[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const { method, request_id } = JSON.parse(body);
    calls.push(method);
    res.writeHead(401, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ protocol_version: "v1", request_id, ok: false,
      error: { code: "AUTH_REQUIRED", message: "PRIVATE_SERVER_DETAIL" } }));
  });
  const { port } = await listenHttp(server, 0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const endpoint = "http://127.0.0.1:" + port;
  seed(home, endpoint);
  const bound = { SAVALET_IPC_ENDPOINT: endpoint };
  const cli = join(import.meta.dirname, "main.ts");
  const commands = [
    ["brief", "Horizon", "--mode", "lexical", "--no-profile"],
    ["slice", "doc1"], ["outline", "doc1"],
  ];
  for (const args of commands) {
    const result = await run(home, [cli, ...args, "--format", "json"], {});
    assert.equal(result.code, 0, result.err);
    assert.equal(JSON.parse(result.out).backend_mode, "sqlite_readonly");
    assert.match(result.out, /LOCAL_FIXTURE/);
  }

  const input = ["savalet_brief", "savalet_search_evidence", "savalet_slice_evidence", "savalet_get_outline"]
    .map((name, id) => JSON.stringify({ jsonrpc: "2.0", method: "tools/call", id, params: { name,
      arguments: id < 2 ? { query: "Horizon", mode: "lexical", ...(id ? {} : { include_profile: false }) }
        : { doc_id: "doc1" } } })).join("\n") + "\n";
  const stdio = async (env: NodeJS.ProcessEnv) => {
    const result = await run(home, [join(import.meta.dirname, "../../mcp-server/src/main.ts")], env, input);
    assert.equal(result.code, 0, result.err);
    const lines = result.out.trim().split(/\r?\n/);
    assert.equal(lines.length, 4, result.out);
    assert.deepEqual(lines.map(line => JSON.parse(line).id).sort(), [0, 1, 2, 3]);
    return lines;
  };
  for (const line of await stdio({})) assert.match(line, /LOCAL_FIXTURE/);
  for (const restricted of [{ SAVALET_MCP_USER_ID: "other" }, { SAVALET_MCP_ALLOWED_SCOPES: "blog-public" }]) {
    for (const line of await stdio(restricted)) assert.doesNotMatch(line, /LOCAL_FIXTURE|ws:notes/);
  }
  assert.deepEqual(calls, []);

  for (const args of commands) {
    const result = await run(home, [cli, ...args, "--format", "json"], bound);
    assert.equal(result.code, 1);
    assert.match(result.err, /授权/);
    assert.doesNotMatch(result.out + result.err, /LOCAL_FIXTURE|PRIVATE_SERVER_DETAIL/);
  }
  assert.deepEqual(calls, ["index.search", "index.slice", "catalog.list"]);
  for (const line of await stdio(bound)) {
    assert.equal(JSON.parse(line).result.isError, true, line);
    assert.doesNotMatch(line, /LOCAL_FIXTURE|PRIVATE_SERVER_DETAIL/);
  }
  // The four independent stdio reads may reach IPC out of order. Each must
  // fail once, without a retry or falling back to the available local index.
  assert.deepEqual(calls.slice(3).sort(), ["catalog.list", "index.search", "index.search", "index.slice"]);
  assert.deepEqual(readdirSync(join(home, "data")), ["index.db"]);
});
