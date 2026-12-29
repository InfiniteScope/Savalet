import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { embeddingSpaceId } from "./embedding.ts";
import { createHttpSavaletdClient, IpcClientError } from "./http-client.ts";
import { createLocalKnowledgeClient } from "./knowledge-client.ts";
import { createMockSavaletdClient } from "./mock-client.ts";
import { resolveDocumentOutline } from "./outline.ts";
import { searchWithReference } from "./evidence-order.ts";
import {
  buildSqliteFtsQuery,
  buildSqliteRelaxedFtsQuery,
  createResilientSavaletdClient,
  createSqliteReadonlySavaletdClient,
} from "./sqlite-client.ts";
import type { SavaletdClient } from "./types.ts";

test("exact filenames restrict lexical search to current authorized chunks and rank within a file", async t => {
  const root = mkdtempSync(join(tmpdir(), "savalet-source-"));
  const sqlite_path = createFixtureDb(root);
  const db = new DatabaseSync(sqlite_path);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const path = "示例/展厅 A.md";
  db.prepare("UPDATE files SET rel_path = ? WHERE file_id = 'f_pub'").run(path);
  db.prepare("UPDATE chunks SET rel_path = ? WHERE file_id = 'f_pub'").run(path);
  db.exec(`
    INSERT INTO files SELECT 'f_copy','copy',workspace_id,'archive/展厅 A.md',mime,size_bytes,content_hash,
      processing_depth,visibility,index_state,source_updated_at,indexed_at,error_message,mtime_ns
      FROM files WHERE file_id = 'f_pub';
    INSERT INTO chunks (file_id, doc_id, workspace_id, rel_path, start_line, end_line, title, text, content_hash)
      SELECT file_id,doc_id,workspace_id,rel_path,1,1,'Unrelated','Other edition',content_hash
      FROM files WHERE file_id = 'f_copy';
  `);
  const client = createSqliteReadonlySavaletdClient({ sqlite_path });
  const params = { visible_scopes: ["blog-public"], mode: "hybrid" as const, top_k: 2 };
  const ask = async (query: string) => (await searchWithReference(client, { ...params, query })).hits;
  const page = await ask("根据《展厅 A.md》回答复杂度是多少？");
  assert.equal(page.length, 2);
  assert.equal(page[0]?.locator.path, path);
  assert.match(page[0]!.text, /O\(V\+E\)/);
  assert.equal(page[1]?.doc_id, "copy");
  const exact = await ask("《示例\\展厅 A.MD》");
  assert.equal(exact.length, 2);
  assert.equal(exact[0]!.locator.start_line, 1);
  assert.ok(exact.every(hit => hit.doc_id === "doc_tarjan"));
  assert.deepEqual(await ask("根据《不存在.md》回答 Tarjan 算法的复杂度"), []);
  assert.deepEqual(await ask("harness.pdf"), []);
  const wrong = await searchWithReference(client, { ...params, workspace_id: "ws_notes", query: "《展厅 A.md》" });
  assert.deepEqual(wrong.hits, []);
  db.exec("UPDATE files SET content_hash='revision' WHERE file_id='f_pub'");
  assert.deepEqual(await ask("《示例/展厅 A.md》"), []);
  for (const source_path of ["/etc/a.md", "../a.md", "D:\\a.md", "file:///a.md"]) {
    assert.deepEqual((await client.searchIndex({ ...params, query: "Tarjan", source_path })).hits, []);
  }
});

test("an absent FTS schema, a damaged query and a successful miss are distinct", async t => {
  const root = mkdtempSync(join(tmpdir(), "offline-status-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sqlite_path = createFixtureDb(root);
  const client = createSqliteReadonlySavaletdClient({ sqlite_path });
  const query = { visible_scopes: ["blog-public"], query: "notfoundxyz", mode: "lexical" as const, top_k: 4 };
  assert.deepEqual((await client.searchIndex(query)).hits, []);
  const locked = new DatabaseSync(sqlite_path);
  try {
    locked.exec("BEGIN EXCLUSIVE");
    await assert.rejects(client.searchIndex(query), { code: "SQLITE_BUSY" });
  } finally { locked.close(); }
  assert.deepEqual((await client.searchIndex(query)).hits, []);
  function alter(sql: string) {
    const db = new DatabaseSync(sqlite_path);
    try { db.exec(sql); } finally { db.close(); }
  }
  alter("ALTER TABLE files RENAME COLUMN visibility TO old_visibility");
  await assert.rejects(client.searchIndex(query), { code: "SQLITE_READ_ERROR" });
  alter("DROP TABLE chunk_fts");
  await assert.rejects(client.searchIndex(query), { code: "SQLITE_UNAVAILABLE" });
});

test("indexes predating section metadata retain scoped search and ordered reading without a migration", async t => {
  const root = mkdtempSync(join(tmpdir(), "offline-old-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sqlite_path = createFixtureDb(root);
  const db = new DatabaseSync(sqlite_path);
  try {
    db.exec("ALTER TABLE chunks DROP COLUMN heading; ALTER TABLE chunks DROP COLUMN chunk_index;");
  } finally { db.close(); }
  const client = createSqliteReadonlySavaletdClient({ sqlite_path });
  const visible_scopes = ["blog-public"];
  const results = await client.searchIndex({ visible_scopes, query: "强连通分量", mode: "lexical", top_k: 5, adjacent_chunks: 1 });
  assert.equal(results.hits[0]?.doc_id, "doc_tarjan");
  assert.equal(results.hits[0]?.context_after, undefined);
  const slice = await client.sliceDocument({ visible_scopes, doc_id: "doc_tarjan", start_line: 2, end_line: 4 });
  assert.equal(slice.evidence.text.split("\n").length, 3);
  await assert.rejects(client.sliceDocument({ visible_scopes, doc_id: "doc_secret", start_line: 1, end_line: 2 }),
    { code: "SCOPE_FORBIDDEN" });
});

test("index activity is daemon-only and never falls back to the offline index", async () => {
  const http_client = {
    async indexActivity() { throw new IpcClientError("IPC_TIMEOUT", "timeout"); },
  } as unknown as SavaletdClient;
  const client = createResilientSavaletdClient({ sqlite_path: "", http_client });
  await assert.rejects(client.indexActivity!(), { code:"IPC_TIMEOUT" });
  assert.equal(client.lastMode(), "none");
});

function tokenizeForFts(text: string): string {
  let out = "";
  let word = "";
  const flush = () => {
    if (word.length > 0) {
      out += `${word} `;
      word = "";
    }
  };
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    const isCjk =
      (cp >= 0x3040 && cp <= 0x30ff) ||
      (cp >= 0x3400 && cp <= 0x4dbf) ||
      (cp >= 0x4e00 && cp <= 0x9fff) ||
      (cp >= 0xf900 && cp <= 0xfaff);
    if (isCjk) {
      flush();
      out += `${ch} `;
    } else if (/[\p{L}\p{N}_]/u.test(ch)) {
      word += ch.toLowerCase();
    } else {
      flush();
    }
  }
  flush();
  return out;
}

function vectorBlob(values: number[]): Uint8Array {
  const f32 = new Float32Array(values);
  return new Uint8Array(f32.buffer);
}

function createFixtureDb(dir: string): string {
  const dbPath = join(dir, "savalet.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE workspaces (
      workspace_id TEXT PRIMARY KEY,
      root_path TEXT NOT NULL,
      visibility TEXT NOT NULL,
      default_depth TEXT NOT NULL,
      allow_owner_write INTEGER NOT NULL
    );
    CREATE TABLE files (
      file_id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL UNIQUE,
      workspace_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      mime TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      processing_depth TEXT NOT NULL,
      visibility TEXT NOT NULL,
      index_state TEXT NOT NULL,
      source_updated_at TEXT,
      indexed_at TEXT,
      error_message TEXT,
      mtime_ns INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE changes (
      change_id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      change_type TEXT NOT NULL,
      old_hash TEXT,
      new_hash TEXT,
      source_time TEXT,
      detected_at TEXT NOT NULL,
      visibility TEXT NOT NULL
    );
    CREATE TABLE chunks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_id TEXT NOT NULL,
      doc_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      start_line INTEGER NOT NULL,
      end_line INTEGER NOT NULL,
      title TEXT NOT NULL,
      text TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      heading TEXT NOT NULL DEFAULT '',
      chunk_index INTEGER NOT NULL DEFAULT 0
    );
    CREATE VIRTUAL TABLE chunk_fts USING fts5(text, tokenize = 'unicode61');
    CREATE TABLE chunk_vectors (
      chunk_id INTEGER PRIMARY KEY,
      dim INTEGER NOT NULL,
      vector BLOB NOT NULL
    );
    CREATE TABLE parsed_documents (
      file_id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      parser_fingerprint TEXT NOT NULL,
      text TEXT NOT NULL,
      parser_used TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  db.prepare(
    "INSERT INTO workspaces VALUES (?, ?, ?, ?, ?)",
  ).run("ws_blog", "/tmp/blog", "blog-public", "deep-index", 0);
  db.prepare(
    "INSERT INTO workspaces VALUES (?, ?, ?, ?, ?)",
  ).run("ws_notes", "/tmp/notes", "ws:notes", "deep-index", 1);

  db.prepare(
    "INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
  ).run(
    "f_pub",
    "doc_tarjan",
    "ws_blog",
    "posts/tarjan.md",
    "text/markdown",
    512,
    "blake3:pub11111111",
    "deep-index",
    "blog-public",
    "indexed",
    "2026-12-01T10:00:00Z",
    "2026-12-01T10:01:00Z",
    null,
  );
  db.prepare(
    "INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
  ).run(
    "f_priv",
    "doc_secret",
    "ws_notes",
    "notes/harness.pdf",
    "application/pdf",
    2048,
    "blake3:priv2222222",
    "deep-index",
    "ws:notes",
    "indexed",
    "2026-12-02T10:00:00Z",
    "2026-12-02T10:01:00Z",
    null,
  );

  // Two overlapping chunks for doc_tarjan
  const c1 = db
    .prepare(
      "INSERT INTO chunks (file_id, doc_id, workspace_id, rel_path, start_line, end_line, title, text, content_hash, heading, chunk_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      "f_pub",
      "doc_tarjan",
      "ws_blog",
      "posts/tarjan.md",
      1,
      3,
      "Tarjan 强连通分量",
      "# Tarjan 算法\nTarjan 用于求有向图强连通分量\n维护 dfn 与 low 数组",
      "blake3:pub11111111",
      "Tarjan 算法",
      0,
    );
  const c2 = db
    .prepare(
      "INSERT INTO chunks (file_id, doc_id, workspace_id, rel_path, start_line, end_line, title, text, content_hash, heading, chunk_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      "f_pub",
      "doc_tarjan",
      "ws_blog",
      "posts/tarjan.md",
      3,
      5,
      "Tarjan 强连通分量",
      "维护 dfn 与 low 数组\n当 low[v] == dfn[u] 时出栈\n复杂度 O(V+E)",
      "blake3:pub11111111",
      "Tarjan 算法 > 复杂度",
      1,
    );
  const c3 = db
    .prepare(
      "INSERT INTO chunks (file_id, doc_id, workspace_id, rel_path, start_line, end_line, title, text, content_hash, heading, chunk_index) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(
      "f_priv",
      "doc_secret",
      "ws_notes",
      "notes/harness.pdf",
      1,
      3,
      "Harness Engineering 论文笔记",
      "Agent Harness 设计强调工具编排、上下文压缩与沙盒边界",
      "blake3:priv2222222",
      "核心结论",
      0,
    );

  db.prepare("INSERT INTO chunk_fts (rowid, text) VALUES (?, ?)").run(
    Number(c1.lastInsertRowid),
    tokenizeForFts("Tarjan 算法\n# Tarjan 算法\nTarjan 用于求有向图强连通分量\n维护 dfn 与 low 数组"),
  );
  db.prepare("INSERT INTO chunk_fts (rowid, text) VALUES (?, ?)").run(
    Number(c2.lastInsertRowid),
    tokenizeForFts("Tarjan 算法 > 复杂度\n维护 dfn 与 low 数组\n当 low[v] == dfn[u] 时出栈\n复杂度 O(V+E)"),
  );
  db.prepare("INSERT INTO chunk_fts (rowid, text) VALUES (?, ?)").run(
    Number(c3.lastInsertRowid),
    tokenizeForFts("核心结论\nAgent Harness 设计强调工具编排、上下文压缩与沙盒边界"),
  );

  // Vectors for hybrid search test (4-dim)
  db.prepare("INSERT INTO chunk_vectors (chunk_id, dim, vector) VALUES (?, ?, ?)").run(
    Number(c1.lastInsertRowid),
    4,
    vectorBlob([1, 0, 0, 0]),
  );
  db.prepare("INSERT INTO chunk_vectors (chunk_id, dim, vector) VALUES (?, ?, ?)").run(
    Number(c3.lastInsertRowid),
    4,
    vectorBlob([0, 1, 0, 0]),
  );

  // Cached rich document text for doc_secret
  db.prepare(
    "INSERT INTO parsed_documents VALUES (?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "f_priv",
    "doc_secret",
    "blake3:priv2222222",
    "builtin",
    "第一行：标题\n第二行：Harness 架构\n第三行：上下文压缩\n第四行：安全红线",
    "builtin",
    "2026-12-02T10:01:00Z",
  );

  db.prepare(
    "INSERT INTO changes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run(
    "chg_1",
    "ws_notes",
    "f_priv",
    "notes/harness.pdf",
    "added",
    null,
    "blake3:priv2222222",
    "2026-12-02T10:00:00Z",
    "2026-12-02T10:01:00Z",
    "ws:notes",
  );

  db.close();
  return dbPath;
}

test("workspace freeze invalidates offline reads before ranking, including shared scopes and prior outlines", async t => {
  const root = mkdtempSync(join(tmpdir(), "savalet-activity-"));
  const sqlite_path = createFixtureDb(root);
  const db = new DatabaseSync(sqlite_path);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const url = "http://127.0.0.1:11434/v1/embeddings";
  db.exec(`
    ALTER TABLE chunk_vectors ADD COLUMN space_id TEXT NOT NULL DEFAULT '';
    UPDATE files SET visibility='shared';
    UPDATE changes SET visibility='shared';
  `);
  db.prepare("UPDATE chunk_vectors SET space_id=?").run(embeddingSpaceId("openai", url, "test"));
  let vectorCalls = 0;
  const client = createSqliteReadonlySavaletdClient({
    sqlite_path, embedding: { url, model: "test", dimensions: 4 },
    fetch_impl: async () => {
      vectorCalls++;
      db.exec("UPDATE workspace_activity SET frozen=1 WHERE workspace_id='ws_notes'");
      return Response.json({ data: [{ embedding: [0, 1, 0, 0] }] });
    },
  });
  const visible_scopes = ["shared"];
  const ws = { workspace_id: "ws_notes" };
  const doc = { visible_scopes, doc_id: "doc_secret", start_line: 1, end_line: 2 };
  const query = { visible_scopes, query: "Harness", top_k: 3, mode: "lexical" as const, adjacent_chunks: 2 };
  const list = { visible_scopes, limit: 1, offset: 0 };
  assert.deepEqual((await client.workspaceActivity!(ws)).workspaces, [{ ...ws, frozen: false, auto_update: true }]);
  assert.equal((await client.getOutline!(doc)).outline.doc_id, doc.doc_id);
  const snapshot = await client.catalogSummary!({ visible_scopes, include_snapshot: true });
  assert.equal(snapshot.workspaces.length, 2);
  db.exec(`
    CREATE TABLE workspace_activity(workspace_id TEXT PRIMARY KEY, frozen INTEGER, auto_update INTEGER);
    INSERT INTO workspace_activity VALUES ('ws_notes',0,0);
  `);
  assert.equal((await client.searchIndex(query)).hits.length, 1);
  // Suspend while an embedding request is in flight. Its response cannot
  // reopen a stale DB snapshot even with the same content hash and scope.
  assert.deepEqual((await client.searchIndex({ ...query, ...ws, mode: "vector", vector_min_score: 0 })).hits, []);
  assert.deepEqual((await client.workspaceActivity!(ws)).workspaces, [{ ...ws, frozen: true, auto_update: false }]);
  await assert.rejects(client.setWorkspaceActivity!({ ...ws, frozen: false }), { code: "DAEMON_REQUIRED" });
  for (const mode of ["lexical", "hybrid", "vector"] as const) {
    assert.deepEqual((await client.searchIndex({ ...query, ...ws, mode, parent_child_enabled: true })).hits, []);
  }
  assert.equal(vectorCalls, 1);
  assert.deepEqual((await client.searchIndex({ ...query, source_path: "harness.pdf" })).hits, []);
  assert.equal((await client.listCatalog(list)).total, 1);
  assert.equal((await client.listCatalog(list)).files[0]?.workspace_id, "ws_blog");
  const reduced = await client.catalogSummary!({ visible_scopes, include_snapshot: true });
  assert.equal(reduced.workspaces.length, 1);
  assert.notEqual(reduced.source_snapshot, snapshot.source_snapshot);
  await assert.rejects(client.getOutline!(doc), { code: "SCOPE_FORBIDDEN" });
  await assert.rejects(client.sliceDocument(doc), { code: "SCOPE_FORBIDDEN" });
  db.exec("UPDATE files SET index_state='pending' WHERE workspace_id='ws_notes'");
  const recent = await client.recentChanges({ ...list, include_total: true });
  assert.equal(recent.total, 0);
  assert.equal(recent.pending_count, 0);
  assert.equal((await client.health()).index_queue_depth, 0);
  db.exec("UPDATE workspace_activity SET frozen=0");
  assert.equal((await client.health()).index_queue_depth, 1);
  assert.equal((await client.recentChanges(list)).changes.length, 1);
  assert.equal((await client.sliceDocument(doc)).evidence.doc_id, doc.doc_id);
  assert.equal((await client.catalogSummary!({ visible_scopes, include_snapshot: true })).source_snapshot, snapshot.source_snapshot);
});

test("workspace activity validates IPC identity and acknowledgments without falling back to an offline write", async () => {
  const row = { workspace_id: "demo", frozen: false, auto_update: false };
  const responses = [{ workspaces: [row] }, row, { ...row, workspace_id: "other" },
    { workspaces: [row, row] }, { ...row, frozen: "true" }, { ...row, frozen: true }];
  const methods: string[] = [];
  const http_client = createHttpSavaletdClient("http://127.0.0.1", {
    fetch_impl: async (_, init) => {
      const request = JSON.parse(String(init?.body));
      methods.push(request.method);
      return Response.json({ protocol_version: "v1", request_id: request.request_id, ok: true, result: responses.shift() });
    },
  });
  const client = createResilientSavaletdClient({ sqlite_path: "", http_client });
  assert.deepEqual(await client.workspaceActivity!({}), { workspaces: [row] });
  assert.deepEqual(await client.setWorkspaceActivity!(row), row);
  await assert.rejects(client.setWorkspaceActivity!(row), { code: "INVALID_RESPONSE" });
  await assert.rejects(client.workspaceActivity!({}), { code: "INVALID_RESPONSE" });
  await assert.rejects(client.setWorkspaceActivity!(row), { code: "INVALID_RESPONSE" });
  await assert.rejects(client.setWorkspaceActivity!(row), { code: "INVALID_RESPONSE" });
  assert.deepEqual(methods, ["workspace.activity", "workspace.set_activity", "workspace.set_activity",
    "workspace.activity", "workspace.set_activity", "workspace.set_activity"]);
});

test("mock distinguishes manual refresh from background work, and thaw never grants a new scope", async () => {
  const workspace_id = "demo";
  const scope = { visible_scopes: ["owner-private"] };
  const client = createMockSavaletdClient({
    workspaces: [{ workspace_id, auto_update: true, frozen: false }],
    evidences: [{
      doc_id: "doc", title: "note", text: "northwind", visibility: "owner-private",
      evidence_id: "ev", content_version: "test", locator: { workspace_id }, source_type: "note", source_id: "note.md",
    }],
  });
  const query = { ...scope, query: "northwind", top_k: 1, mode: "lexical" as const };
  const read = { ...scope, doc_id: "doc", start_line: 1, end_line: 1 };
  const scan = { workspace_id, mode: "incremental" as const };
  await assert.rejects(client.setWorkspaceActivity!({ workspace_id: "unknown", frozen: true }), { code: "WORKSPACE_NOT_FOUND" });
  await client.setWorkspaceActivity!({ workspace_id, auto_update: false });
  await client.scanWorkspace(scan);
  assert.equal((await client.searchIndex(query)).hits.length, 1);
  await client.setWorkspaceActivity!({ workspace_id, frozen: true });
  await assert.rejects(client.scanWorkspace(scan), { code: "WORKSPACE_FROZEN" });
  assert.equal((await client.scanWorkspace({ ...scan, background: true })).scanned_files, 0);
  assert.deepEqual((await client.searchIndex(query)).hits, []);
  await assert.rejects(client.getOutline!(read));
  await assert.rejects(client.sliceDocument(read));
  assert.equal((await client.setWorkspaceActivity!({ workspace_id, frozen: false })).auto_update, false);
  assert.equal((await client.searchIndex(query)).hits.length, 1);
  assert.deepEqual((await client.searchIndex({ ...query, visible_scopes: ["blog-public"] })).hits, []);
});

test("offline catalog exposes only explicit exclusions and remains read-only", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-exclusions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sqlite_path = createFixtureDb(dir);
  const client = createSqliteReadonlySavaletdClient({ sqlite_path });
  const list = { visible_scopes: ["ws:notes"], limit: 20, offset: 0 };
  const removed = { ...list, filters: { index_state: "deleted" as const } };
  assert.equal(client.setCatalogExcluded, undefined);
  assert.equal((await client.listCatalog(removed)).total, 0);
  const db = new DatabaseSync(sqlite_path);
  try {
    db.exec(`UPDATE files SET index_state='deleted';
      CREATE TABLE catalog_exclusions(file_id TEXT PRIMARY KEY);
      INSERT INTO catalog_exclusions SELECT file_id FROM files WHERE visibility='ws:notes';`);
  } finally { db.close(); }
  assert.equal((await client.listCatalog(list)).total, 0);
  assert.equal((await client.listCatalog(removed)).total, 1);
  assert.equal((await client.listCatalog({ ...removed, visible_scopes: ["blog-public"] })).total, 0);
});

test("FTS query builders tokenize CJK and progressive relaxed queries safely", () => {
  assert.equal(buildSqliteFtsQuery("Tarjan 强连通分量"), '"tarjan" AND "强 连 通 分 量"');
  const relaxed = buildSqliteRelaxedFtsQuery("请问 Harness 上下文压缩 怎么做？");
  assert.ok(relaxed);
  assert.ok(relaxed.strong_terms.includes("harness"));
  assert.ok(relaxed.strong_terms.includes("上下文压缩"));
  assert.ok(relaxed.fts_expr.includes("OR"));
});

test("wide FTS ranking and narrow BM25 agree on ties and apply authorization before LIMIT", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-wide-fts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sqlite_path = createFixtureDb(dir);
  const client = createSqliteReadonlySavaletdClient({ sqlite_path });
  const db = new DatabaseSync(sqlite_path);
  try {
    db.exec("UPDATE chunk_fts SET text='cargo escort'; UPDATE chunks SET text='cargo escort'");
    const query = "cargo missing";
    const search = async (visible_scopes: string[], top_k = 4) => (await client.searchIndex({
      query, mode: "lexical", visible_scopes, top_k,
    })).hits.map(h => h.evidence_id);
    const narrow = await search(["blog-public"]);
    const wide = ["blog-public", "ws:unused"];
    assert.equal(narrow.length, 2);
    assert.deepEqual(await search(wide), narrow);
    assert.deepEqual(await search(wide, 1), narrow.slice(0, 1));
    const privateOnly = await search(["ws:notes"]);
    assert.equal(privateOnly.length, 1);
    assert.deepEqual(await search(["ws:notes", "ws:unused"], 1), privateOnly);
    db.exec("UPDATE files SET content_hash='replaced' WHERE file_id='f_pub'");
    assert.deepEqual(await search(wide), []);
    assert.deepEqual(await search(["blog-public", "ws:notes"], 1), privateOnly);
  } finally { db.close(); }
});

test("spelling and singular forms use only complete, unambiguous, caller-visible vocabulary", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-spelling-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sqlite_path = createFixtureDb(dir);
  const client = createSqliteReadonlySavaletdClient({ sqlite_path });
  const db = new DatabaseSync(sqlite_path);
  const set = (id: number, term: string) => {
    db.prepare("UPDATE chunk_fts SET text=? WHERE rowid=?").run(term, id);
    db.prepare("UPDATE chunks SET text=? WHERE id=?").run(term, id);
  };
  try {
    set(1, "pineapple");
    set(3, "pineappal");
    const search = async (query: string, visible_scopes = ["blog-public"], workspace_id?: string) =>
      (await client.searchIndex({ query, visible_scopes, workspace_id, mode: "lexical", top_k: 3 })).hits.map(h => h.doc_id);
    const both = ["blog-public", "ws:notes"];
    for (const query of ["pineapples", "pineappel", "pineaapple", "pineaple", "pineapplu"]) {
      assert.deepEqual(await search(query), ["doc_tarjan"], query);
    }
    for (const query of ["PINEAPPEL", '"pineappel"', "pineappleq2", "pineappylx"]) {
      assert.deepEqual(await search(query), [], query);
    }
    assert.deepEqual(await search("pineappel", both), []);
    assert.deepEqual(await search("pineappel", both, "ws_notes"), ["doc_secret"]);
    assert.deepEqual(await search("pineappel", ["blog-public"], "ws_notes"), []);
    db.exec("UPDATE files SET content_hash = 'replaced' WHERE file_id='f_pub'");
    assert.deepEqual(await search("pineappel", both), ["doc_secret"]);
  } finally { db.close(); }
});

test("createSqliteReadonlySavaletdClient enforces visible_scopes and supports CJK search + adjacent context + slice", async () => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-sqlite-client-"));
  try {
    const dbPath = createFixtureDb(dir);
    const client = createSqliteReadonlySavaletdClient({ sqlite_path: dbPath });

    // Health check
    const health = await client.health();
    assert.equal(health.workspaces_ready, 2);
    assert.match(health.version, /sqlite-readonly/);

    // Guest cannot see private workspace docs in catalog, search, or slice
    const guestCatalog = await client.listCatalog({
      visible_scopes: ["blog-public"],
      limit: 20,
      offset: 0,
    });
    assert.equal(guestCatalog.total, 1);
    assert.equal(guestCatalog.files[0]?.doc_id, "doc_tarjan");
    const { catalogSnapshot } = await import("./index.ts");
    const counts = await client.catalogSummary!({ visible_scopes: ["blog-public"], include_snapshot: true });
    assert.equal(counts.workspaces.length, 1);
    assert.equal(counts.workspaces[0]?.visibility, "blog-public");
    assert.equal(counts.workspaces[0]?.indexed_count, 1);
    assert.equal(counts.source_snapshot, catalogSnapshot(guestCatalog.files));
    assert.deepEqual(await client.catalogSummary!({ visible_scopes: [], include_snapshot: true }), { workspaces: [] });
    for (const [prefix, name, expected] of [
      ["POSTS/", "TS\\Tarjan", 1], ["po_ts/", "tarjan", 0], ["posts/", "%", 0], ["", "secret", 0],
    ] as const) {
      const result = await client.listCatalog({
        visible_scopes: ["blog-public"], limit: 1, offset: 0,
        filters: { path_prefix: prefix, name_contains: name },
      });
      assert.equal(result.total, expected);
    }

    const guestSearch = await client.searchIndex({
      visible_scopes: ["blog-public"],
      query: "Harness 上下文压缩",
      mode: "hybrid",
      top_k: 5,
    });
    assert.equal(guestSearch.hits.length, 0);

    await assert.rejects(
      () =>
        client.sliceDocument({
          visible_scopes: ["blog-public"],
          doc_id: "doc_secret",
          start_line: 1,
          end_line: 3,
        }),
      (err: unknown) => err instanceof IpcClientError && err.reason_code === "SCOPE_FORBIDDEN",
    );

    // Owner searches across both scopes with adjacent_chunks deduplication
    const ownerSearch = await client.searchIndex({
      visible_scopes: ["blog-public", "ws:notes"],
      query: "强连通分量",
      mode: "lexical",
      top_k: 5,
      adjacent_chunks: 1,
      include_diagnostics: true,
    });
    assert.equal(ownerSearch.hits.length, 1);
    assert.equal(ownerSearch.hits[0]?.doc_id, "doc_tarjan");
    // Line 3 overlapped between chunk 1 (1-3) and chunk 2 (3-5); context_after should start at line 4 without duplicating line 3.
    assert.ok(ownerSearch.hits[0]?.context_after?.includes("当 low[v] == dfn[u]"));
    assert.ok(!ownerSearch.hits[0]?.context_after?.includes("维护 dfn 与 low 数组"));
    assert.equal(ownerSearch.diagnostics?.effective_mode, "lexical");

    // Slice from chunks (doc_tarjan has no parsed_documents row)
    const tarjanSlice = await client.sliceDocument({
      visible_scopes: ["blog-public"],
      doc_id: "doc_tarjan",
      start_line: 2,
      end_line: 4,
    });
    assert.equal(tarjanSlice.evidence.locator.start_line, 2);
    assert.equal(tarjanSlice.evidence.locator.end_line, 4);
    assert.equal(tarjanSlice.evidence.text.split("\n").length, 3);
    assert.equal(tarjanSlice.next_cursor, "line:5");

    // Slice from parsed_documents (rich PDF doc_secret)
    const pdfSlice = await client.sliceDocument({
      visible_scopes: ["ws:notes"],
      doc_id: "doc_secret",
      start_line: 2,
      end_line: 3,
    });
    assert.match(pdfSlice.evidence.text, /Harness 架构/);
    assert.match(pdfSlice.evidence.text, /上下文压缩/);

    // Write / scan operations strictly rejected in read-only mode
    await assert.rejects(
      () => client.scanWorkspace({ workspace_id: "ws_notes", mode: "incremental" }),
      (err: unknown) => err instanceof IpcClientError && err.code === "DAEMON_REQUIRED",
    );
    const pathDecision = await client.checkPath({
      visible_scopes: ["ws:notes"],
      workspace_id: "ws_notes",
      rel_path: "a.md",
      op: "write_note",
    });
    assert.equal(pathDecision.allowed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parent search joins complementary children only inside a current, visible section", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-sqlite-parent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = createFixtureDb(dir);
  const client = createSqliteReadonlySavaletdClient({ sqlite_path: path });
  const db = new DatabaseSync(path);
  try {
    for (const [i, term] of ["crimson", "orbit", "cedar"].entries()) {
      db.prepare("UPDATE chunks SET heading = 'Notes', text = ? WHERE id = ?").run(term, i + 1);
      db.prepare("UPDATE chunk_fts SET text = ? WHERE rowid = ?").run(term, i + 1);
    }
    const lookup = async (enabled: boolean, max = 0) => (await client.searchIndex({
      visible_scopes: ["blog-public"], query: "crimson orbit cedar", top_k: 4, mode: "lexical",
      parent_child_enabled: enabled, max_chunks_per_doc: max,
    })).hits.map(h => h.text).sort();
    assert.deepEqual(await lookup(false), []);
    assert.deepEqual(await lookup(true), ["crimson", "orbit"]);
    assert.equal((await lookup(true, 1)).length, 1);
    db.exec("UPDATE chunks SET heading = 'Other' WHERE id = 2");
    assert.deepEqual(await lookup(true), []);
    db.exec("UPDATE chunks SET heading = 'Notes', content_hash = 'old' WHERE id = 2");
    assert.deepEqual(await lookup(true), []);
    db.exec("UPDATE chunks SET content_hash = 'blake3:pub11111111' WHERE id = 2");
    for (const [i, text] of ["物流运输", "库存管理"].entries()) {
      db.prepare("UPDATE chunks SET text = ? WHERE id = ?").run(text, i + 1);
      db.prepare("UPDATE chunk_fts SET text = ? WHERE rowid = ?").run(tokenizeForFts(text), i + 1);
    }
    const cjk = await client.searchIndex({
      visible_scopes: ["blog-public"], query: "物流运输库存管理结算", top_k: 4, mode: "lexical", parent_child_enabled: true,
    });
    assert.equal(cjk.hits.length, 2);
  } finally {
    db.close();
  }
});

test("adjacent SQLite reads use sequence order, refill duplicate windows and recheck versions", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-sqlite-adjacent-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = createFixtureDb(dir);
  const client = createSqliteReadonlySavaletdClient({ sqlite_path: path });
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE INDEX idx_chunks_file_seq ON chunks(file_id, chunk_index, id)");
    // 让第三条文档作为较低排名的候选，补足两个重复的 Tarjan 片段。
    db.prepare("UPDATE chunk_fts SET text = ? WHERE rowid = 3").run("Tarjan " + "appendix ".repeat(60));
    const lookup = (radius: number, max = 0) => client.searchIndex({
      visible_scopes: ["blog-public", "ws:notes"],
      query: "Tarjan", top_k: 2, mode: "lexical", adjacent_chunks: radius, max_chunks_per_doc: max,
    });
    const plain = await lookup(0);
    assert.deepEqual(plain.hits.map(h => h.doc_id), ["doc_tarjan", "doc_tarjan"]);
    for (const position of [0, 17]) {
      db.prepare("UPDATE chunks SET chunk_index = ? WHERE id = 2").run(position);
      const result = await lookup(1);
      assert.deepEqual(result.hits.map(h => h.doc_id), ["doc_tarjan", "doc_secret"]);
      assert.equal(result.hits[0]?.evidence_id, plain.hits[0]?.evidence_id);
      assert.equal(result.hits[0]?.context_start_line, 1);
      assert.equal(result.hits[0]?.context_end_line, 5);
      assert.equal(result.hits[1]?.context_start_line, undefined);
    }

    db.exec(`INSERT INTO chunks
        (file_id, doc_id, workspace_id, rel_path, start_line, end_line, title, text, content_hash, heading, chunk_index)
      SELECT file_id, doc_id, workspace_id, rel_path, 6, 6, title, 'new context', content_hash, heading, 28
      FROM chunks WHERE id = 2`);
    const partial = await lookup(1);
    assert.deepEqual(partial.hits.map(h => h.doc_id), ["doc_tarjan", "doc_tarjan"]);
    assert.ok(partial.hits.some(h => h.context_after?.includes("new context")));
    assert.deepEqual((await lookup(1, 1)).hits.map(h => h.doc_id), ["doc_tarjan", "doc_secret"]);

    db.exec("UPDATE files SET content_hash = 'changed' WHERE file_id = 'f_pub'");
    assert.deepEqual((await lookup(1)).hits.map(h => h.doc_id), ["doc_secret"]);
  } finally {
    db.close();
  }
});

test("offline vector plans return identical scoped results when the match lies beyond the size probe", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-sqlite-vector-plan-"));
  const path = createFixtureDb(dir);
  const url = "http://127.0.0.1:11434/v1/embeddings";
  const db = new DatabaseSync(path);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db.exec("ALTER TABLE chunk_vectors ADD COLUMN space_id TEXT NOT NULL DEFAULT ''");
  db.prepare("UPDATE chunk_vectors SET space_id=?").run(embeddingSpaceId("openai", url, "test"));
  const client = createSqliteReadonlySavaletdClient({
    sqlite_path: path, embedding: { url, model: "test", dimensions: 4 },
    fetch_impl: async () => Response.json({ data: [{ embedding: [1, 0, 0, 0] }] }),
  });
  const search = async (workspace_id?: string) => {
    const res = await client.searchIndex({
      visible_scopes: ["blog-public"], workspace_id, mode: "vector", vector_min_score: 0,
      query: "unrelated", top_k: 3, include_diagnostics: true,
    });
    assert.equal(res.diagnostics?.effective_mode, "vector");
    return res.hits.map(h => [h.doc_id, h.evidence_id, h.score]);
  };
  const small = await search();
  assert.ok(small.length > 0 && small.every(([doc]) => doc === "doc_tarjan"));
  assert.deepEqual(await search("ws_blog"), small);
  db.exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 300)
    INSERT INTO files(rowid, file_id, doc_id, workspace_id, rel_path, mime, size_bytes,
                      content_hash, processing_depth, visibility, index_state)
    SELECT -n, 'f'||n, 'd'||n, 'ws_blog', 'a'||n||'.md', 'text/markdown', 10,
           'hash', 'deep-index', 'blog-public', 'indexed' FROM seq;`);
  assert.deepEqual(await search(), small);
  assert.deepEqual(await search("ws_blog"), small);
});

test("offline searches check the model, dimension and scope before sending any text and again after fetch", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-sqlite-vector-scope-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = createFixtureDb(dir);
  const url = "http://127.0.0.1:11434/v1/embeddings";
  const space = embeddingSpaceId("openai", url, "alpha");
  const update = (sql: string) => {
    const db = new DatabaseSync(path);
    try { db.exec(sql); } finally { db.close(); }
  };
  const requests: unknown[] = [];
  let changeDuringFetch = false;
  const search = async (model = "alpha", dimensions = 4, workspace_id?: string) => {
    const client = createSqliteReadonlySavaletdClient({
      sqlite_path: path, embedding: { url, model, dimensions },
      fetch_impl: async (_, opts) => {
        requests.push(JSON.parse(String(opts?.body)).dimensions);
        if (changeDuringFetch) update("UPDATE chunk_vectors SET space_id = 'new model'");
        return Response.json({ data: [{ embedding: [1, 0, 0, 0] }] });
      },
    });
    const result = await client.searchIndex({
      visible_scopes: ["blog-public"], query: "Tarjan", mode: "vector", workspace_id,
      vector_min_score: 0, top_k: 3, include_diagnostics: true,
    });
    assert.ok(result.hits.length > 0);
    assert.ok(result.hits.every(h => h.doc_id !== "doc_secret"));
    return result.diagnostics?.effective_mode;
  };
  assert.equal(await search(), "lexical"); // old schema
  update("ALTER TABLE chunk_vectors ADD COLUMN space_id TEXT NOT NULL DEFAULT ''");
  assert.equal(await search(), "lexical"); // unmarked rows after migration
  update(`UPDATE chunk_vectors SET space_id='${space}' WHERE chunk_id=3`);
  assert.equal(await search(), "lexical"); // only a private row is compatible
  update(`UPDATE chunk_vectors SET space_id='${space}'`);
  assert.equal(await search("bravo"), "lexical"); // different model, same dimension
  assert.equal(await search("alpha", 3), "lexical");
  assert.deepEqual(requests, []);
  assert.equal(await search("alpha", 4, "ws_blog"), "vector");
  update(`CREATE TABLE vector_exclusions (workspace_id TEXT PRIMARY KEY NOT NULL);
          INSERT INTO vector_exclusions VALUES ('ws_blog')`);
  assert.equal(await search(), "lexical");
  update(`DELETE FROM vector_exclusions;
          CREATE TABLE vector_binding (id INTEGER PRIMARY KEY, space_id TEXT, dim INTEGER);
          INSERT INTO vector_binding VALUES(1, '', 0)`);
  assert.equal(await search(), "lexical"); // saved local target predates a system-wide disable
  update(`UPDATE vector_binding SET space_id='${space}', dim=3`);
  assert.equal(await search(), "lexical");
  assert.deepEqual(requests, [4]);
  update("UPDATE vector_binding SET dim=4");
  changeDuringFetch = true;
  assert.equal(await search(), "lexical");
  assert.deepEqual(requests, [4, 4]);
});

test("an old embedding index cannot answer a reweighted model, even across a pending request", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-revision-index-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = createFixtureDb(dir);
  const url = "http://127.0.0.1:11434/v1/embeddings";
  const model = "alpha";
  let revision = "a".repeat(32);
  const db = new DatabaseSync(path);
  db.exec("ALTER TABLE chunk_vectors ADD COLUMN space_id TEXT NOT NULL DEFAULT ''");
  const setSpace = (value?: string) => db.prepare("UPDATE chunk_vectors SET space_id=?")
    .run(embeddingSpaceId("openai", url, model, value));
  setSpace();
  let calls = 0;
  const client = createResilientSavaletdClient({
    sqlite_path: path,
    ipc_endpoint: "http://127.0.0.1:7788",
    get embedding() { return { url, model, dimensions: 4, weights_revision: revision }; },
    fetch_impl: async (target, init) => {
      if (String(target).startsWith("http://127.0.0.1:7788")) throw new TypeError("offline daemon");
      calls++;
      assert.deepEqual(JSON.parse(String(init?.body)), { model, input: "Tarjan", dimensions: 4 });
      if (calls === 2) revision = "b".repeat(32);
      return Response.json({ data: [{ embedding: [1, 0, 0, 0] }] });
    },
  });
  const mode = async () => (await client.searchIndex({ visible_scopes: ["blog-public"],
    query: "Tarjan", mode: "vector", top_k: 3, vector_min_score: 0, include_diagnostics: true })).diagnostics?.effective_mode;
  try {
    assert.equal(await mode(), "lexical");
    assert.equal(calls, 0);
    setSpace(revision);
    assert.equal(await mode(), "vector");
    assert.equal(await mode(), "lexical");
    assert.equal(await mode(), "lexical");
    assert.equal(calls, 2);
    setSpace(revision);
    assert.equal(await mode(), "vector");
    assert.equal(client.lastMode(), "sqlite_readonly");
    assert.equal(calls, 3);
  } finally { db.close(); }
});

test("createSqliteReadonlySavaletdClient performs vector RRF when embedding endpoint responds and degrades smoothly offline", async () => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-sqlite-vec-"));
  try {
    const dbPath = createFixtureDb(dir);
    const db = new DatabaseSync(dbPath);
    db.exec("ALTER TABLE chunk_vectors ADD COLUMN space_id TEXT NOT NULL DEFAULT ''");
    db.prepare("UPDATE chunk_vectors SET space_id=?").run(
      embeddingSpaceId("openai", "http://127.0.0.1:11434/api/embed", "qwen3-embedding:0.6b"),
    );
    db.close();
    // Mock Ollama /api/embed returning [0, 1, 0, 0] -> matches doc_secret semantically even without lexical match!
    const hybridClient = createSqliteReadonlySavaletdClient({
      sqlite_path: dbPath,
      embedding: { url: "http://127.0.0.1:11434/api/embed", model: "qwen3-embedding:0.6b" },
      fetch_impl: async (_, options) => {
        const { input } = JSON.parse(String(options?.body));
        assert.match(input[0], /^Instruct: .*\nQuery: unrelated semantic query$/);
        assert.equal(options?.redirect, "error");
        return new Response(JSON.stringify({ embeddings: [[0, 1, 0, 0]] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    const semantic = await hybridClient.searchIndex({
      visible_scopes: ["blog-public", "ws:notes"],
      query: "unrelated semantic query",
      mode: "hybrid",
      top_k: 3,
      include_diagnostics: true,
    });
    assert.equal(semantic.hits.length, 1);
    assert.equal(semantic.hits[0]?.doc_id, "doc_secret");
    assert.equal(semantic.diagnostics?.effective_mode, "hybrid");
    assert.equal(semantic.diagnostics?.vector_hits, 1);

    // Offline embedding endpoint degrades seamlessly to lexical
    const degradedClient = createSqliteReadonlySavaletdClient({
      sqlite_path: dbPath,
      embedding: { url: "http://127.0.0.1:11434/api/embed", model: "qwen3-embedding:0.6b" },
      fetch_impl: async () => {
        throw new Error("ECONNREFUSED");
      },
    });
    const fallbackRes = await degradedClient.searchIndex({
      visible_scopes: ["blog-public", "ws:notes"],
      query: "Tarjan",
      mode: "hybrid",
      top_k: 3,
      include_diagnostics: true,
    });
    assert.ok(fallbackRes.hits.length >= 1);
    assert.equal(fallbackRes.diagnostics?.effective_mode, "lexical");
    assert.equal(fallbackRes.diagnostics?.vector_available, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("createResilientSavaletdClient falls back on network failure but never bypasses policy errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-resilient-"));
  try {
    const dbPath = createFixtureDb(dir);
    let httpCalls = 0;
    const offlineHttp: SavaletdClient = {
      async health() {
        httpCalls += 1;
        throw new IpcClientError("IPC_NETWORK_ERROR", "ECONNREFUSED");
      },
      async scanWorkspace() {
        throw new IpcClientError("IPC_NETWORK_ERROR", "ECONNREFUSED");
      },
      async catalogSummary() {
        httpCalls += 1;
        throw new IpcClientError("SCOPE_FORBIDDEN", "denied");
      },
      async listCatalog() {
        httpCalls += 1;
        throw new IpcClientError("IPC_NETWORK_ERROR", "ECONNREFUSED");
      },
      async recentChanges() {
        httpCalls += 1;
        throw new IpcClientError("IPC_NETWORK_ERROR", "ECONNREFUSED");
      },
      async searchIndex() {
        httpCalls += 1;
        throw new IpcClientError("IPC_NETWORK_ERROR", "ECONNREFUSED");
      },
      async sliceDocument() {
        httpCalls += 1;
        throw new IpcClientError("SCOPE_FORBIDDEN", "denied", { reason_code: "SCOPE_FORBIDDEN" });
      },
      async checkPath() {
        throw new IpcClientError("IPC_NETWORK_ERROR", "ECONNREFUSED");
      },
    };

    let fakeNow = 10_000;
    const resilient = createResilientSavaletdClient({
      http_client: offlineHttp,
      sqlite_path: dbPath,
      daemon_retry_ms: 5000,
      now: () => fakeNow,
    });

    // First read probes daemon -> falls back to sqlite_readonly
    const res1 = await resilient.searchIndex({
      visible_scopes: ["blog-public"],
      query: "Tarjan",
      mode: "lexical",
      top_k: 3,
    });
    assert.ok(res1.hits.length >= 1);
    assert.equal(resilient.lastMode(), "sqlite_readonly");
    assert.equal(httpCalls, 1);

    // Second read within retry window goes straight to SQLite without wasting a probe
    const res2 = await resilient.health();
    assert.equal(res2.workspaces_ready, 2);
    const counts = await resilient.catalogSummary!({ visible_scopes: ["blog-public"] });
    assert.equal(counts.workspaces[0]?.file_count, 1);
    assert.equal(httpCalls, 1);

    // After retry cooldown, daemon error SCOPE_FORBIDDEN MUST propagate (never fallback!)
    fakeNow += 6000;
    await assert.rejects(
      () =>
        resilient.sliceDocument({
          visible_scopes: ["blog-public"],
          doc_id: "doc_tarjan",
          start_line: 1,
          end_line: 2,
        }),
      (err: unknown) => err instanceof IpcClientError && err.code === "SCOPE_FORBIDDEN",
    );
    assert.equal(httpCalls, 2);
    await assert.rejects(
      () => resilient.catalogSummary!({ visible_scopes: ["blog-public"] }),
      (err: unknown) => err instanceof IpcClientError && err.code === "SCOPE_FORBIDDEN",
    );
    assert.equal(httpCalls, 3);
    await assert.rejects(
      resilient.getOutline!({ visible_scopes: ["blog-public"], doc_id: "doc_tarjan" }),
      { code: "SCOPE_FORBIDDEN" },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cancelling an active read never triggers SQLite or puts subsequent callers into cooldown", async t => {
  const root = mkdtempSync(join(tmpdir(), "savalet-cancel-read-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sqlite_path = createFixtureDb(root);
  const scope = { visible_scopes: ["blog-public"] };
  const doc = { ...scope, doc_id: "doc_tarjan" };
  const query = { ...scope, query: "Tarjan", mode: "lexical" as const, top_k: 1 };
  const calls: string[] = [];
  const signals: AbortSignal[] = [];
  const http_client = createHttpSavaletdClient("http://127.0.0.1", {
    fetch_impl: async (_url, init) => {
      const request = JSON.parse(String(init?.body));
      assert.ok(!("signal" in request.params));
      assert.ok(init?.signal);
      calls.push(request.method);
      signals.push(init.signal);
      if (request.params.query === "next") {
        return Response.json({ protocol_version: "v1", request_id: request.request_id, ok: true, result: { hits: [] } });
      }
      return new Promise<Response>(() => {});
    },
  });
  const client = createResilientSavaletdClient({ http_client, sqlite_path });
  const cancelled = AbortSignal.abort();
  await assert.rejects(client.searchIndex(query, cancelled), { name: "AbortError" });
  assert.deepEqual(calls, []);
  for (const read of [
    (s: AbortSignal) => client.listCatalog({ ...scope, limit: 1, offset: 0 }, s),
    (s: AbortSignal) => client.searchIndex(query, s),
    (s: AbortSignal) => client.sliceDocument({ ...doc, start_line: 1, end_line: 1 }, s),
    (s: AbortSignal) => client.getOutline!(doc, s),
  ]) {
    const ctl = new AbortController();
    const job = read(ctl.signal);
    // Even an application timeout used as the caller's cancellation
    // reason must not be classified as an IPC daemon timeout.
    const reason = new IpcClientError("IPC_TIMEOUT", "local request cancelled");
    ctl.abort(reason);
    await assert.rejects(job, err => err === reason);
    assert.equal(client.lastMode(), "none");
  }
  assert.ok(signals.every(s => s.aborted));
  assert.deepEqual(calls, ["catalog.list", "index.search", "index.slice", "catalog.list"]);
  assert.deepEqual(await client.searchIndex({ ...query, query: "next" }), { hits: [] });
  assert.equal(client.lastMode(), "daemon");
});

test("HTTP denial survives incomplete legacy error bodies without triggering an offline read", async t => {
  const root = mkdtempSync(join(tmpdir(), "savalet-partial-denial-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sqlite_path = createFixtureDb(root);
  for (const [status, reason_code] of [[401, "AUTH_REQUIRED"], [403, "ACTION_FORBIDDEN"], [429, "RATE_LIMITED"]] as const) {
    const http_client = createHttpSavaletdClient("http://127.0.0.1", {
      timeout_ms: 50,
      fetch_impl: async () => new Response(new ReadableStream({
        start(controller) {
          if (status !== 403) controller.error(new Error("response closed"));
          // A 403 response with no body bytes must keep its HTTP status
          // when the IPC timeout fires after the headers.
        },
      }), { status }),
    });
    const client = createResilientSavaletdClient({ http_client, sqlite_path });
    for (const signal of [undefined, new AbortController().signal]) {
      await assert.rejects(client.searchIndex({
        visible_scopes: ["blog-public"], query: "Tarjan", mode: "lexical", top_k: 1,
      }, signal), { code: "IPC_HTTP_ERROR", http_status: status, reason_code });
    }
    assert.equal(client.lastMode(), "none");
  }
});

test("an explicit IPC binding never switches to a readable index, even for outline or a lexical probe", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-pinned-ipc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sqlite_path = createFixtureDb(dir);
  const params = { visible_scopes: ["blog-public"], query: "tarjan.md", mode: "hybrid" as const, top_k: 1 };
  for (const status of [401, 403, 0]) {
    const calls: string[] = [];
    const client = createLocalKnowledgeClient({
      deployment: "local", ipc_endpoint: "http://localhost:9999", sqlite_path,
      env: { SAVALET_IPC_ENDPOINT: "http://127.0.0.1:12345", SAVALET_IPC_TOKEN: "ipc-fixture",
        SAVALET_OWNER_TOKEN: "unused-fixture" },
      fetch_impl: async (url, init) => {
        assert.equal(url, "http://127.0.0.1:12345/ipc/v1");
        assert.equal(init?.redirect, "error");
        assert.equal(new Headers(init?.headers).get("authorization"), "Bearer ipc-fixture");
        const request = JSON.parse(String(init?.body));
        calls.push(request.method);
        if (!status) throw new Error("offline");
        return Response.json({ protocol_version: "v1", request_id: request.request_id,
          ok: true, result: { hits: [] } }, { status });
      },
    });
    const expected = status ? { http_status: status } : { code: "IPC_NETWORK_ERROR" };
    await assert.rejects(searchWithReference(client, params), expected);
    await assert.rejects(resolveDocumentOutline(client, { ...params, doc_id: "doc_tarjan" }), expected);
    await assert.rejects(client.workspaceActivity!({}), expected);
    if (status) assert.deepEqual(calls, ["index.search", "catalog.list", "workspace.activity"]);
    assert.equal(client.setWorkspaceActivity, undefined);
    await assert.rejects(client.scanWorkspace({ workspace_id: "ws_blog", mode: "full" }), { code: "ACTION_FORBIDDEN" });
    assert.equal(client.registerWorkspace, undefined);
  }
});

test("knowledge IPC rejects ambiguous credentials, remote targets and separate service grants", () => {
  const options = { deployment: "local" as const, ipc_endpoint: "http://localhost:12345",
    sqlite_path: ":memory:", env: {} };
  for (const address of ["http://127.example.invalid", "https://user@localhost", "http://[::1]/custom",
    "https://localhost?key=fixture", "file:///unused", "http://localhost/#frag"]) {
    assert.throws(() => createLocalKnowledgeClient({ ...options, ipc_endpoint: address }));
    assert.throws(() => createLocalKnowledgeClient({ ...options, env: { SAVALET_IPC_ENDPOINT: address } }));
  }
  assert.throws(() => createLocalKnowledgeClient({ ...options, deployment: "server" }));
  for (const env of [{ SAVALET_IPC_TOKEN: "orphan" }, { SAVALET_IPC_ENDPOINT: "" },
    { SAVALET_CORE_TOKEN: "restricted" }, { SAVALET_CORE_SCOPES: "blog-public" },
    { SAVALET_SERVER_URL: "http://localhost:12345" }]) {
    assert.throws(() => createLocalKnowledgeClient({ ...options, env }));
  }
});

test("offline metadata counts include older changes and deduplicate files before LIMIT", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-history-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sqlite_path = createFixtureDb(dir);
  const db = new DatabaseSync(sqlite_path);
  try {
    for (let n = 1; n <= 25; n++) {
      db.prepare("INSERT INTO changes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
        "new_" + n, "ws_notes", "f_priv", "notes/harness.PDF", "modified", null, "hash",
        "2027-01-01T00:00:00Z", "2027-01-02T00:00:00Z", "ws:notes");
    }
  } finally { db.close(); }
  const ipc = createSqliteReadonlySavaletdClient({ sqlite_path });
  const params = { visible_scopes: ["ws:notes"], limit: 20, include_total: true, extension: ".PDF" };
  assert.deepEqual(await ipc.recentChanges({ ...params, visible_scopes: [] }),
    { changes: [], pending_count: 0, total: 0, file_count: 0 });
  const old = await ipc.recentChanges({ ...params, since: "2026-12-01T00:00:00Z", until: "2027-01-01T00:00:00Z" });
  assert.equal(old.changes[0]?.change_id, "chg_1");
  assert.equal(old.total, 1);
  const recent = await ipc.recentChanges({ ...params, change_type: "modified" });
  assert.equal(recent.changes.length, 20);
  assert.equal(recent.total, 25);
  assert.equal(recent.file_count, 1);
  assert.equal((await ipc.recentChanges({ ...params, visible_scopes: ["blog-public"] })).total, 0);
  const catalog = { visible_scopes: ["ws:notes", "blog-public"], limit: 1, offset: 0 };
  assert.equal((await ipc.listCatalog({ ...catalog, filters: { extension: "PDF" } })).total, 1);
  assert.equal((await ipc.listCatalog({ ...catalog, filters: { extension: "%" } })).total, 0);
});

test("offline search keeps a valid pending snapshot and refills a crowded lexical window", async t => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-crowding-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = createFixtureDb(dir);
  const ipc = createSqliteReadonlySavaletdClient({ sqlite_path: path });
  const db = new DatabaseSync(path);
  try {
    const lookup = (scopes: string[]) => ipc.searchIndex({
      visible_scopes: scopes, query: "Tarjan", top_k: 2, mode: "lexical", max_chunks_per_doc: 1,
    });
    db.exec("UPDATE files SET index_state = 'pending'");
    assert.equal((await lookup(["blog-public"])).hits.length, 1);
    db.prepare("UPDATE chunk_fts SET text = ? WHERE rowid = 3").run("Tarjan " + "appendix ".repeat(90));
    for (let i = 1; i <= 65; i++) {
      const row = db.prepare("INSERT INTO chunks (file_id, doc_id, workspace_id, rel_path, start_line, end_line, title, text, content_hash, heading, chunk_index) SELECT file_id, doc_id, workspace_id, rel_path, 6, 6, title, 'Tarjan', content_hash, heading, ? FROM chunks WHERE id = 1").run(i + 1);
      db.prepare("INSERT INTO chunk_fts(rowid, text) VALUES (?, 'Tarjan')").run(Number(row.lastInsertRowid));
    }
    assert.deepEqual((await lookup(["blog-public", "ws:notes"])).hits.map(h => h.doc_id), ["doc_tarjan", "doc_secret"]);
    const scoped = () => ipc.searchIndex({
      visible_scopes: ["blog-public", "ws:notes"], workspace_id: "ws_blog",
      query: "Tarjan", top_k: 1, mode: "lexical",
    });
    const scopedHit = (await scoped()).hits[0];
    assert.equal(scopedHit.doc_id, "doc_tarjan");
    assert.equal((await lookup(["blog-public"])).hits.length, 1);
    db.exec("UPDATE files SET content_hash = 'changed' WHERE file_id = 'f_pub'");
    assert.equal((await lookup(["blog-public"])).hits.length, 0);
    assert.equal((await scoped()).hits.length, 0);
    // Trigger the wide plan with catalog-only entries. It must not leak
    // the matching private document, even when there is no live public hit.
    db.exec(`WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 1024)
      INSERT INTO files(file_id, doc_id, workspace_id, rel_path, mime, size_bytes,
                        content_hash, processing_depth, visibility, index_state)
      SELECT 'f'||x, 'd'||x, 'ws_blog', x||'.md', 'text/markdown', 0,
             'h', 'deep-index', 'blog-public', 'pending' FROM n`);
    assert.equal((await lookup(["blog-public"])).hits.length, 0);
    assert.equal((await scoped()).hits.length, 0);
    db.exec("UPDATE files SET content_hash = 'blake3:pub11111111' WHERE file_id = 'f_pub'");
    assert.equal((await scoped()).hits[0].evidence_id, scopedHit.evidence_id);
    assert.deepEqual((await lookup(["blog-public"])).hits.map(h => h.doc_id), ["doc_tarjan"]);
  } finally { db.close(); }
});
