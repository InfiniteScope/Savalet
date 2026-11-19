import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import type { Evidence, SavaletdClient, UserProfileExport } from "@savalet/contracts";
import { createMockSavaletdClient } from "@savalet/contracts";
import { AuditTrail } from "@savalet/policy-core";
import type { UserProfileService } from "@savalet/profile-user";
import {
  MCP_DEFAULT_PROTOCOL_VERSION,
  MCP_READ_ONLY_TOOL_NAMES,
  createMcpServer,
  loadMcpEnvOptions,
  runStdioServer,
  type JsonRpcResponse,
  type McpServer,
} from "./index.ts";

const PUBLIC_EVIDENCE: Evidence = {
  evidence_id: "ev_public",
  doc_id: "doc_public",
  source_type: "article",
  source_id: "tarjan",
  title: "Tarjan 算法",
  locator: {
    workspace_id: "ws_blog_public",
    path: "content/blog/tarjan.md",
    start_line: 10,
    end_line: 40,
    url: "https://infinitescope.site/blog/tarjan",
  },
  text: "Tarjan 使用 dfn 与 low 数组。",
  content_version: "blake3:public",
  visibility: "blog-public",
};

const PRIVATE_EVIDENCE: Evidence = {
  evidence_id: "ev_private",
  doc_id: "doc_private",
  source_type: "note",
  source_id: "diary",
  title: "私人日记 D:/secret/notes.md",
  locator: {
    workspace_id: "ws_notes",
    path: "D:/secret/notes/diary.md",
    start_line: 1,
    end_line: 3,
  },
  text: "私人内容 /home/user/secret.txt api_key: sk-abcdefghijklmnop",
  content_version: "blake3:private",
  visibility: "owner-private",
};

function makeIpc(evidences: Evidence[] = [PUBLIC_EVIDENCE, PRIVATE_EVIDENCE]): SavaletdClient {
  return createMockSavaletdClient({ files: [], changes: [], evidences });
}

function makeProfileService(): UserProfileService & {
  calls: Array<{ scope_filter: string[]; include_drafts: boolean }>;
} {
  const calls: Array<{ scope_filter: string[]; include_drafts: boolean }> = [];
  return {
    calls,
    async upsertEntry() {
      throw new Error("not used");
    },
    async reviewDraft() {
      throw new Error("not used");
    },
    async listEntries() {
      return [];
    },
    async exportProfile(_ctx, options): Promise<UserProfileExport> {
      calls.push({
        scope_filter: options.scope_filter,
        include_drafts: options.include_drafts === true,
      });
      return {
        schema_version: "savalet.user_profile.v1",
        exported_at: "2026-11-18T00:00:00Z",
        user_id: "owner",
        scope_filter: options.scope_filter,
        include_drafts: options.include_drafts === true,
        entries: [],
        markdown_snippet: "# 用户画像\n",
      };
    },
    async extractImplicitDrafts() {
      return [];
    },
  };
}

function makeServer(overrides: Partial<Parameters<typeof createMcpServer>[0]> = {}): {
  server: McpServer;
  audit: AuditTrail;
  profile: ReturnType<typeof makeProfileService>;
} {
  const audit = new AuditTrail();
  const profile = makeProfileService();
  const server = createMcpServer({
    ipc: makeIpc(),
    allowed_scopes: ["blog-public", "ws:notes", "global"],
    profile_user: profile,
    audit,
    now: () => Date.parse("2026-11-18T00:00:00Z"),
    ...overrides,
  });
  return { server, audit, profile };
}

async function rpc(
  server: McpServer,
  method: string,
  params?: unknown,
  id: number | string = 1,
): Promise<JsonRpcResponse> {
  const line = await server.handleLine(
    JSON.stringify({ jsonrpc: "2.0", id, method, ...(params !== undefined ? { params } : {}) }),
  );
  assert.ok(line);
  return JSON.parse(line) as JsonRpcResponse;
}

test("MCP initialize negotiates protocol and advertises only read-only tools", async () => {
  const { server } = makeServer();
  const response = await rpc(server, "initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test-client", version: "1.0.0" },
  });
  assert.equal(response.jsonrpc, "2.0");
  assert.equal(response.id, 1);
  assert.equal((response.result as Record<string, unknown>).protocolVersion, "2025-06-18");
  const capabilities = (response.result as Record<string, any>).capabilities;
  assert.deepEqual(capabilities, { tools: { listChanged: false } });
  const serverInfo = (response.result as Record<string, any>).serverInfo;
  assert.equal(serverInfo.name, "savalet");

  const fallback = await rpc(server, "initialize", { protocolVersion: "1999-01-01" });
  assert.equal(
    (fallback.result as Record<string, unknown>).protocolVersion,
    MCP_DEFAULT_PROTOCOL_VERSION,
  );

  const notification = await server.handleLine(
    JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  );
  assert.equal(notification, null);

  const ping = await rpc(server, "ping", {}, "ping-1");
  assert.deepEqual(ping.result, {});
  assert.equal(ping.id, "ping-1");
});

test("tools/list contains exactly the three frozen read-only tools", async () => {
  const { server } = makeServer();
  const response = await rpc(server, "tools/list");
  const tools = (response.result as { tools: Array<Record<string, any>> }).tools;
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [...MCP_READ_ONLY_TOOL_NAMES].sort(),
  );
  assert.equal(tools.length, 3);
  for (const tool of tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.annotations.destructiveHint, false);
    assert.ok(!/(write|delete|shell|exec)/i.test(tool.name));
    assert.equal(tool.inputSchema.type, "object");
  }
});

test("search evidence stays inside server-allowed scopes and ignores injected visible_scopes", async () => {
  const { server, audit } = makeServer();
  const response = await rpc(server, "tools/call", {
    name: "savalet_search_evidence",
    arguments: {
      query: "Tarjan",
      visible_scopes: ["owner-private", "ws:notes"],
      top_k: 5,
    },
  });
  const result = response.result as { content: Array<{ text: string }>; isError?: boolean };
  assert.notEqual(result.isError, true);
  const payload = JSON.parse(result.content[0]?.text ?? "{}");
  assert.equal(payload.count, 1);
  const hit = payload.hits[0];
  assert.equal(hit.evidence_id, "ev_public");
  assert.equal(hit.locator.url, "https://infinitescope.site/blog/tarjan");
  assert.ok(!JSON.stringify(payload).includes("owner-private"));
  assert.ok(!JSON.stringify(payload).includes("D:/secret"));
  assert.ok(audit.snapshot().some((entry) => entry.action === "knowledge.search" && entry.allowed));
});

test("search rejects invalid arguments without throwing", async () => {
  const { server } = makeServer();
  const missing = await rpc(server, "tools/call", {
    name: "savalet_search_evidence",
    arguments: {},
  });
  assert.equal((missing.result as { isError?: boolean }).isError, true);
  const payload = JSON.parse((missing.result as any).content[0].text);
  assert.equal(payload.error, "INVALID_ARGUMENTS");

  const badTopK = await rpc(server, "tools/call", {
    name: "savalet_search_evidence",
    arguments: { query: "x", top_k: 100 },
  });
  assert.equal((badTopK.result as { isError?: boolean }).isError, true);

  const badMode = await rpc(server, "tools/call", {
    name: "savalet_search_evidence",
    arguments: { query: "x", mode: "sql" },
  });
  assert.equal((badMode.result as { isError?: boolean }).isError, true);
});

test("slice evidence sanitizes locators and refuses out-of-scope or oversized reads", async () => {
  const { server } = makeServer();
  const ok = await rpc(server, "tools/call", {
    name: "savalet_slice_evidence",
    arguments: { doc_id: "doc_public", start_line: 10, end_line: 20 },
  });
  const okPayload = JSON.parse((ok.result as any).content[0].text);
  assert.equal(okPayload.evidence.doc_id, "doc_public");
  assert.equal(okPayload.evidence.locator.path, "content/blog/tarjan.md");

  const privateRead = await rpc(server, "tools/call", {
    name: "savalet_slice_evidence",
    arguments: { doc_id: "doc_private" },
  });
  assert.equal((privateRead.result as { isError?: boolean }).isError, true);
  const privatePayload = JSON.parse((privateRead.result as any).content[0].text);
  assert.equal(privatePayload.error, "SCOPE_FORBIDDEN");

  const oversized = await rpc(server, "tools/call", {
    name: "savalet_slice_evidence",
    arguments: { doc_id: "doc_public", start_line: 1, end_line: 999 },
  });
  assert.equal((oversized.result as { isError?: boolean }).isError, true);
});

test("profile tool enforces allowed scopes and passes review options", async () => {
  const { server, profile, audit } = makeServer();
  const response = await rpc(server, "tools/call", {
    name: "savalet_get_user_profile",
    arguments: { scope_filter: ["global", "ws:notes"], include_drafts: true },
  });
  const payload = JSON.parse((response.result as any).content[0].text);
  assert.equal(payload.schema_version, "savalet.user_profile.v1");
  assert.deepEqual(profile.calls, [
    { scope_filter: ["global", "ws:notes"], include_drafts: true },
  ]);
  assert.ok(
    audit
      .snapshot()
      .some((entry) => entry.action === "profile.user.read" && entry.target.scope === "ws:notes"),
  );

  const forbidden = await rpc(server, "tools/call", {
    name: "savalet_get_user_profile",
    arguments: { scope_filter: ["ws:secret"] },
  });
  assert.equal((forbidden.result as { isError?: boolean }).isError, true);
  assert.equal(JSON.parse((forbidden.result as any).content[0].text).error, "SCOPE_FORBIDDEN");
  assert.equal(profile.calls.length, 1);
});

test("profile tool degrades safely when no profile service is configured", async () => {
  const { server } = makeServer({ profile_user: undefined });
  const response = await rpc(server, "tools/call", {
    name: "savalet_get_user_profile",
    arguments: {},
  });
  assert.equal((response.result as { isError?: boolean }).isError, true);
  assert.equal(
    JSON.parse((response.result as any).content[0].text).error,
    "PROFILE_SERVICE_UNAVAILABLE",
  );
});

test("MCP rejects unknown tools, unknown methods, bad JSON and invalid requests", async () => {
  const { server } = makeServer();

  const unknownTool = await rpc(server, "tools/call", {
    name: "local_notes.write",
    arguments: { rel_path: "notes/x.md", content: "x" },
  });
  assert.equal(unknownTool.error?.code, -32602);

  const unknownMethod = await rpc(server, "resources/list");
  assert.equal(unknownMethod.error?.code, -32601);

  const parseError = await server.handleLine("{not json");
  assert.ok(parseError);
  const parsedParse = JSON.parse(parseError) as JsonRpcResponse;
  assert.equal(parsedParse.error?.code, -32700);
  assert.equal(parsedParse.id, null);

  const invalid = await server.handleLine(JSON.stringify({ id: 1, method: "ping" }));
  assert.equal((JSON.parse(invalid ?? "{}") as JsonRpcResponse).error?.code, -32600);

  const batch = await server.handleLine(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
  assert.equal((JSON.parse(batch ?? "{}") as JsonRpcResponse).error?.code, -32600);

  const notification = await server.handleLine(
    JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "local_notes.write" } }),
  );
  assert.equal(notification, null);
});

test("stdio runner emits one JSON-RPC response per request line in order", async () => {
  const { server: _unused } = makeServer();
  const input = new PassThrough();
  const output = new PassThrough();
  let received = "";
  output.on("data", (chunk: Buffer) => {
    received += chunk.toString("utf8");
  });
  const running = runStdioServer(
    {
      ipc: makeIpc(),
      allowed_scopes: ["blog-public"],
      now: () => 0,
    },
    { input, output },
  );
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" })}\n`);
  input.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`);
  input.end();
  await running;

  const lines = received.trim().split(/\r?\n/);
  assert.equal(lines.length, 2);
  const first = JSON.parse(lines[0] ?? "{}") as JsonRpcResponse;
  const second = JSON.parse(lines[1] ?? "{}") as JsonRpcResponse;
  assert.equal(first.id, 1);
  assert.equal(second.id, 2);
  assert.equal((second.result as { tools: unknown[] }).tools.length, 3);
  assert.equal(_unused.listTools().length, 3);
});

test("MCP env options validate endpoint and parse allowed scopes", () => {
  const parsed = loadMcpEnvOptions({
    SAVALET_IPC_ENDPOINT: "http://127.0.0.1:9999",
    SAVALET_MCP_ALLOWED_SCOPES: "blog-public, ws:notes ,global",
    SAVALET_MCP_USER_ID: "agent-1",
  });
  assert.equal(parsed.ipc_endpoint, "http://127.0.0.1:9999");
  assert.deepEqual(parsed.allowed_scopes, ["blog-public", "ws:notes", "global"]);
  assert.equal(parsed.user_id, "agent-1");
  assert.throws(
    () => loadMcpEnvOptions({ SAVALET_IPC_ENDPOINT: "file:///etc/passwd" }),
    /http\/https/,
  );
});
