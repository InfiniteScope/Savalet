import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  IpcClientError,
  createHttpSavaletdClient,
  type Evidence,
} from "@savalet/contracts";

interface TestServer {
  url: string;
  close(): Promise<void>;
}

async function startServer(
  handler: (body: Record<string, unknown>, response: ServerResponse, request: IncomingMessage) => void,
): Promise<TestServer> {
  const server = createServer((request, response) => {
    let raw = "";
    request.on("data", (chunk) => {
      raw += String(chunk);
    });
    request.on("end", () => {
      let body: Record<string, unknown> = {};
      try {
        const parsed: unknown = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = {};
      }
      handler(body, response, request);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test("HTTP IPC sends bearer authentication and workspace.list_dir to /ipc/v1", async () => {
  const params = { visible_scopes: ["ws:notes"], workspace_id: "ws_notes", rel_dir: "docs", limit: 2 };
  const result = {
    workspace_id: "ws_notes", rel_dir: "docs", truncated: true,
    entries: [
      { rel_path: "docs/guide.md", name: "guide.md", kind: "file", size_bytes: 34 },
      { rel_path: "docs/research", name: "research", kind: "dir", size_bytes: 0 },
    ],
  };
  const seen: Array<{ method: unknown; params: unknown; url?: string; authorization?: string }> = [];
  const server = await startServer((body, response, request) => {
    seen.push({ method: body.method, params: body.params, url: request.url, authorization: request.headers.authorization });
    response.end(JSON.stringify({ protocol_version: "v1", request_id: body.request_id, ok: true, result }));
  });
  try {
    const client = createHttpSavaletdClient(server.url, { auth_token: "test-ipc-token" });
    assert.deepEqual(await client.listDir!(params), result);
    assert.deepEqual(seen, [{ method: "workspace.list_dir", params, url: "/ipc/v1", authorization: "Bearer test-ipc-token" }]);
  } finally {
    await server.close();
  }
});

test("HTTP IPC client sends v1 envelope and reads result", async () => {
  const seen: Array<Record<string, unknown>> = [];
  const server = await startServer((body, response) => {
    seen.push(body);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        protocol_version: "v1",
        request_id: body.request_id,
        ok: true,
        result: { version: "0.1.0-test", workspaces_ready: 1, index_queue_depth: 0 },
      }),
    );
  });

  try {
    const client = createHttpSavaletdClient(server.url, { timeout_ms: 1000 });
    const health = await client.health();
    assert.equal(health.version, "0.1.0-test");
    assert.equal(health.workspaces_ready, 1);
    assert.equal(seen[0]?.protocol_version, "v1");
    assert.equal(seen[0]?.method, "system.health");
    assert.deepEqual(seen[0]?.params, {});
    assert.equal(typeof seen[0]?.request_id, "string");
  } finally {
    await server.close();
  }
});

test("HTTP IPC client converts error envelopes with reason_code", async () => {
  const server = await startServer((body, response) => {
    response.writeHead(403, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        protocol_version: "v1",
        request_id: body.request_id,
        ok: false,
        error: {
          code: "SCOPE_FORBIDDEN",
          message: "private workspace",
          reason_code: "SCOPE_FORBIDDEN",
        },
      }),
    );
  });

  try {
    const client = createHttpSavaletdClient(server.url, { timeout_ms: 1000 });
    await assert.rejects(
      () => client.listCatalog({ visible_scopes: ["blog-public"], limit: 10, offset: 0 }),
      (error: unknown) =>
        error instanceof IpcClientError &&
        error.code === "SCOPE_FORBIDDEN" &&
        error.reason_code === "SCOPE_FORBIDDEN",
    );
  } finally {
    await server.close();
  }
});

test("HTTP IPC client filters out-of-scope evidence returned by a buggy server", async () => {
  const publicEvidence: Evidence = {
    evidence_id: "ev_pub",
    doc_id: "d_pub",
    source_type: "article",
    source_id: "post",
    title: "public",
    locator: { path: "content/blog/a.md", start_line: 1, end_line: 2 },
    text: "public text",
    content_version: "blake3:pub",
    visibility: "blog-public",
  };
  const privateEvidence: Evidence = {
    ...publicEvidence,
    evidence_id: "ev_priv",
    doc_id: "d_priv",
    title: "private",
    visibility: "owner-private",
  };

  const server = await startServer((body, response) => {
    const result =
      body.method === "index.slice"
        ? { evidence: privateEvidence, truncated: false }
        : { hits: [publicEvidence, privateEvidence] };
    response.writeHead(200, { "content-type": "application/json" });
    response.end(
      JSON.stringify({
        protocol_version: "v1",
        request_id: body.request_id,
        ok: true,
        result,
      }),
    );
  });

  try {
    const client = createHttpSavaletdClient(server.url, { timeout_ms: 1000 });
    const result = await client.searchIndex({
      visible_scopes: ["blog-public"],
      query: "tarjan",
      mode: "hybrid",
      top_k: 10,
    });
    assert.deepEqual(result.hits.map((hit) => hit.evidence_id), ["ev_pub"]);

    await assert.rejects(
      () =>
        client.sliceDocument({
          visible_scopes: ["blog-public"],
          doc_id: "d_priv",
          start_line: 1,
          end_line: 2,
        }),
      (error: unknown) =>
        error instanceof IpcClientError && error.reason_code === "SCOPE_FORBIDDEN",
    );
  } finally {
    await server.close();
  }
});

test("HTTP IPC client times out hanging requests", async () => {
  const server = await startServer((body, response) => {
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          protocol_version: "v1",
          request_id: body.request_id,
          ok: true,
          result: { version: "late", workspaces_ready: 0, index_queue_depth: 0 },
        }),
      );
    }, 200);
  });

  try {
    const client = createHttpSavaletdClient(server.url, { timeout_ms: 20 });
    await assert.rejects(
      () => client.health(),
      (error: unknown) => error instanceof IpcClientError && error.code === "IPC_TIMEOUT",
    );
  } finally {
    await server.close();
  }
});

test("HTTP IPC client rejects non-loopback endpoints by default", () => {
  assert.throws(
    () => createHttpSavaletdClient("http://example.com"),
    (error: unknown) => error instanceof IpcClientError && error.code === "INVALID_BASE_URL",
  );
});

test("HTTP IPC client times out even if the injected fetch ignores abort", async () => {
  const hangingFetch: typeof fetch = () => new Promise<Response>(() => {});
  const client = createHttpSavaletdClient("http://127.0.0.1:8788", {
    timeout_ms: 20,
    fetch_impl: hangingFetch,
  });
  await assert.rejects(
    () => client.health(),
    (error: unknown) => error instanceof IpcClientError && error.code === "IPC_TIMEOUT",
  );
});

test("HTTP IPC client locally denies empty scope path checks", async () => {
  const client = createHttpSavaletdClient("http://127.0.0.1:1", { timeout_ms: 20 });
  const result = await client.checkPath({
    visible_scopes: [],
    workspace_id: "ws_blog",
    rel_path: "content/blog/a.md",
    op: "read",
  });
  assert.equal(result.allowed, false);
  assert.equal(result.reason_code, "SCOPE_FORBIDDEN");

  const envResult = await client.checkPath({
    visible_scopes: ["blog-public"],
    workspace_id: "ws_blog",
    rel_path: "../.env",
    op: "read",
  });
  assert.equal(envResult.allowed, false);
  assert.equal(envResult.reason_code, "PATH_FORBIDDEN");
});
