import assert from "node:assert/strict";
import test from "node:test";
import { catalogSnapshot, createHttpSavaletdClient, createMockSavaletdClient, IPC_PROTOCOL_VERSION } from "./index.ts";

test("IPC protocol version is locked to v1", () => {
  assert.equal(IPC_PROTOCOL_VERSION, "v1");
});

test("IPC index activity returns counters only, rejecting ambiguous or invalid snapshots", async () => {
  const row = { id: 1, started_at: "2026-01-03T00:00:00Z", files_done: 2, files_total: 4,
    embedding: true, chunks_done: 15, chunks_total: 100 };
  let jobs: unknown = [{ ...row, workspace_id: "private", name: "ignored" }];
  const client = createHttpSavaletdClient("http://127.0.0.1:8788", {
    fetch_impl: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.method, "index.activity");
      assert.deepEqual(body.params, {});
      return Response.json({ protocol_version: IPC_PROTOCOL_VERSION, request_id: body.request_id, ok: true, result: { jobs } });
    },
  });
  assert.deepEqual(await client.indexActivity!(), { jobs: [row] });
  for (jobs of [null, [row, row], [null], [{ ...row, chunks_done: 200 }], [{ ...row, issue: "private" }],
    [{ ...row, id: "path" }], [{ ...row, started_at: "private" }]]) {
    await assert.rejects(client.indexActivity!(), { code: "IPC_PROTOCOL_ERROR" });
  }
});

test("IPC keeps failed reads distinct from zero matches and enforces workspace in addition to visibility", async () => {
  let result: unknown = {};
  const client = createHttpSavaletdClient("http://127.0.0.1:8788", {
    fetch_impl: async (_, init) => Response.json({ protocol_version: IPC_PROTOCOL_VERSION,
      request_id: JSON.parse(String(init?.body)).request_id, ok: true, result }),
  });
  const scope = { workspace_id: "notes", visible_scopes: ["owner-private"] };
  const query = () => client.searchIndex({ ...scope, query: "orchard", mode: "lexical", top_k: 3 });
  for (result of [null, {}, { hits: {} }, { hits: [null] }, { hits: [{ doc_id: "x" }] }]) {
    await assert.rejects(query(), { code: "IPC_PROTOCOL_ERROR" });
  }
  await assert.rejects(client.listCatalog({ ...scope, offset: 0, limit: 5 }), { code: "IPC_PROTOCOL_ERROR" });
  await assert.rejects(client.recentChanges({ ...scope, limit: 5 }), { code: "IPC_PROTOCOL_ERROR" });
  result = { hits: [] };
  assert.deepEqual((await query()).hits, []);
  const hit = { visibility: "owner-private", doc_id: "d", evidence_id: "e", text: "text", locator: { workspace_id: "notes" } };
  result = { hits: [hit, { ...hit, locator: { workspace_id: "different" } }, { ...hit, visibility: "other" }] };
  assert.deepEqual((await query()).hits, [hit]);
});

test("HTTP IPC uses the configured path and leaves Authorization absent by default", async () => {
  const client = createHttpSavaletdClient("http://127.0.0.1:8788/custom", {
    fetch_impl: async (url, init) => {
      assert.equal(new URL(String(url)).pathname, "/custom");
      assert.equal(new Headers(init?.headers).has("authorization"), false);
      const body = JSON.parse(String(init?.body));
      assert.equal(body.method, "workspace.list_dir");
      assert.deepEqual(body.params, { visible_scopes: ["ws:notes"], workspace_id: "ws_notes" });
      return Response.json({
        protocol_version: IPC_PROTOCOL_VERSION, request_id: body.request_id, ok: true,
        result: { workspace_id: "ws_notes", rel_dir: "", entries: [], truncated: false },
      });
    },
  });
  assert.deepEqual(await client.listDir!({ visible_scopes: ["ws:notes"], workspace_id: "ws_notes" }), {
    workspace_id: "ws_notes", rel_dir: "", entries: [], truncated: false,
  });
});

test("HTTP summary enforces the requested scope and workspace and drops a broader digest", async () => {
  const counts = { workspace_id: "ws_notes", visibility: "ws:notes", file_count: 7, indexed_count: 2 };
  const client = createHttpSavaletdClient("http://127.0.0.1:8788", {
    fetch_impl: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.method, "catalog.summary");
      return Response.json({
        protocol_version: IPC_PROTOCOL_VERSION, request_id: body.request_id, ok: true,
        result: { workspaces: [counts, { ...counts, visibility: "hidden" }, { ...counts, workspace_id: "other" }],
          source_snapshot: "sha256:" + "f".repeat(64) },
      });
    },
  });
  assert.deepEqual(await client.catalogSummary!({
    visible_scopes: ["ws:notes"], workspace_id: "ws_notes", include_snapshot: true,
  }), { workspaces: [counts] });
});

test("embedding status is scoped and rejects invalid counts", async () => {
  let compatible = 4;
  const counts = { workspace_id: "a", visibility: "ws:a", compatible, unmarked: 2, different: 1 };
  const client = createHttpSavaletdClient("http://127.0.0.1:8788", {
    fetch_impl: async (_, init) => {
      const body = JSON.parse(String(init?.body));
      assert.equal(body.method, "index.embedding_status");
      return Response.json({
        protocol_version: IPC_PROTOCOL_VERSION, request_id: body.request_id, ok: true,
        result: { runtime: { mode: "hashing", dimensions: 64 }, workspaces: [
          { ...counts, compatible }, { ...counts, visibility: "owner-private" }, { ...counts, workspace_id: "b" },
        ] },
      });
    },
  });
  const query = () => client.embeddingStatus!({ visible_scopes: ["ws:a"], workspace_id: "a" });
  assert.deepEqual(await query(), { runtime: { mode: "hashing", dimensions: 64 }, workspaces: [counts] });
  compatible = -1;
  await assert.rejects(query(), { code: "INVALID_RESPONSE" });
});

test("mock client filters catalog and search by visible_scopes", async () => {
  const client = createMockSavaletdClient({
    files: [
      {
        file_id: "fl_1",
        doc_id: "d_pub",
        workspace_id: "ws_blog",
        rel_path: "blog/tarjan.md",
        mime: "text/markdown",
        size_bytes: 1200,
        content_hash: "blake3:aaa",
        processing_depth: "deep-index",
        visibility: "blog-public",
        index_state: "indexed",
        source_updated_at: "2026-10-01T00:00:00Z",
        indexed_at: "2026-11-18T00:00:00Z",
        error_message: null,
      },
      {
        file_id: "fl_2",
        doc_id: "d_priv",
        workspace_id: "ws_notes",
        rel_path: "private/secret.md",
        mime: "text/markdown",
        size_bytes: 300,
        content_hash: "blake3:bbb",
        processing_depth: "deep-index",
        visibility: "owner-private",
        index_state: "indexed",
        source_updated_at: "2026-10-02T00:00:00Z",
        indexed_at: "2026-11-18T00:00:00Z",
        error_message: null,
      },
    ],
  });

  const guestCatalog = await client.listCatalog({
    visible_scopes: ["blog-public"],
    limit: 10,
    offset: 0,
  });
  assert.equal(guestCatalog.total, 1);
  assert.equal(guestCatalog.files[0]?.doc_id, "d_pub");
  const summary = await client.catalogSummary!({ visible_scopes: ["blog-public"], include_snapshot: true });
  assert.deepEqual(summary, {
    workspaces: [{ workspace_id: "ws_blog", visibility: "blog-public", file_count: 1, indexed_count: 1 }],
    source_snapshot: catalogSnapshot(guestCatalog.files),
  });

  const filteredCatalog = await client.listCatalog({
    visible_scopes: ["blog-public"],
    filters: { processing_depth: "deep-index", index_state: "indexed", path_prefix: "blog/" },
    limit: 10,
    offset: 0,
  });
  assert.equal(filteredCatalog.total, 1);

  const emptyFiltered = await client.listCatalog({
    visible_scopes: ["blog-public"],
    filters: { path_prefix: "other/" },
    limit: 10,
    offset: 0,
  });
  assert.equal(emptyFiltered.total, 0);

  const pathCheck = await client.checkPath({
    visible_scopes: ["blog-public"],
    workspace_id: "ws_blog",
    rel_path: "../.env",
    op: "read",
  });
  assert.equal(pathCheck.allowed, false);
  assert.equal(pathCheck.reason_code, "PATH_FORBIDDEN");
});
