import assert from "node:assert/strict";
import test from "node:test";
import { createHttpSavaletdClient, createMockSavaletdClient, IPC_PROTOCOL_VERSION } from "./index.ts";

test("IPC protocol version is locked to v1", () => {
  assert.equal(IPC_PROTOCOL_VERSION, "v1");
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
