import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { createAnnotationStore } from "@savalet/annotations";
import type {
  Evidence,
  FileRecord,
  UserProfileEntry,
  UserProfileExport,
} from "@savalet/contracts";
import { createMockSavaletdClient, IpcClientError } from "@savalet/contracts";
import { listenHttp } from "@savalet/contracts/listen";
import { AuditTrail } from "@savalet/policy-core";
import { createUserProfileService, type UserProfileService, type UpsertProfileInput } from "@savalet/profile-user";
import {
  CONTEXT_BRIEF_MAX_CHARS,
  CONTEXT_BRIEF_MIN_CHARS,
  CONTEXT_BRIEF_SCHEMA_VERSION,
  MCP_ANNOTATION_TOOL_NAME,
  MCP_DEFAULT_PROTOCOL_VERSION,
  MCP_DRAFT_TOOL_NAME,
  MCP_READ_ONLY_TOOL_NAMES,
  MCP_TOOL_NAMES,
  buildContextBrief,
  createContextBriefHttpHandler,
  createMcpHttpHandler,
  createMcpServer,
  loadMcpEnvOptions,
  runStdioServer,
  type JsonRpcResponse,
  type McpHttpHandler,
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
  score: 0.91,
};

const NOTE_EVIDENCE: Evidence = {
  evidence_id: "ev_note",
  doc_id: "doc_note",
  source_type: "note",
  source_id: "diary",
  title: "私人笔记 D:/secret/notes.md",
  locator: {
    workspace_id: "ws_notes",
    path: "notes/diary.md",
    start_line: 1,
    end_line: 3,
  },
  text: "偏好先给结论。api_key: sk-abcdefghijklmnop，绝对路径 D:/secret/notes/diary.md",
  content_version: "blake3:note",
  visibility: "ws:notes",
};

const OUT_OF_SCOPE_EVIDENCE: Evidence = {
  evidence_id: "ev_private",
  doc_id: "doc_private",
  source_type: "note",
  source_id: "secret",
  title: "越权内容",
  locator: { path: "notes/private.md", start_line: 1, end_line: 2 },
  text: "不应出现",
  content_version: "blake3:private",
  visibility: "owner-private",
};

const WEB_EVIDENCE: Evidence = {
  evidence_id: "ev_web",
  doc_id: "doc_web",
  source_type: "web",
  source_id: "https://example.com",
  title: "外部网页",
  locator: { url: "https://example.com/post" },
  text: "站外不可信内容",
  content_version: "web:1",
  visibility: "blog-public",
};

function makeIpc(
  evidences: Evidence[] = [PUBLIC_EVIDENCE, NOTE_EVIDENCE, OUT_OF_SCOPE_EVIDENCE, WEB_EVIDENCE],
) {
  return createMockSavaletdClient({ files: [], changes: [], evidences });
}

interface ProfileMock {
  service: UserProfileService;
  exports: Array<{ scope_filter: string[]; include_drafts: boolean }>;
  upserts: UpsertProfileInput[];
}

function makeProfileService(
  options: { entries?: UserProfileEntry[]; markdown?: string } = {},
): ProfileMock {
  const exports: ProfileMock["exports"] = [];
  const upserts: UpsertProfileInput[] = [];
  const entries = options.entries ?? [];
  const markdown = options.markdown ?? (entries.length > 0 ? "# 用户画像\n- 回答先给结论\n" : "");
  return {
    exports,
    upserts,
    service: {
      async upsertEntry(_ctx, input): Promise<UserProfileEntry> {
        upserts.push(input);
        // 模拟真实服务：inferred 必为 draft，explicit 才会 active。
        const status = input.origin === "inferred" ? "draft" : "active";
        return {
          entry_id: "up_test",
          user_id: input.user_id,
          scope: input.scope,
          category: input.category,
          key: input.key,
          value: input.value,
          status,
          origin: input.origin,
          confidence: input.confidence ?? 0.6,
          evidence: {
            source_session_id: input.source_session_id,
            excerpt: input.excerpt,
          },
          created_at: "2026-11-18T00:00:00Z",
          updated_at: "2026-11-18T00:00:00Z",
          visibility: "owner-private",
        };
      },
      async reviewDraft() {
        throw new Error("not used");
      },
      async listEntries() {
        return [];
      },
      async exportProfile(_ctx, exportOptions): Promise<UserProfileExport> {
        exports.push({
          scope_filter: exportOptions.scope_filter,
          include_drafts: exportOptions.include_drafts === true,
        });
        return {
          schema_version: "savalet.user_profile.v1",
          exported_at: "2026-11-18T00:00:00Z",
          user_id: "owner",
          scope_filter: exportOptions.scope_filter,
          include_drafts: exportOptions.include_drafts === true,
          entries,
          markdown_snippet: markdown,
        };
      },
      async extractImplicitDrafts() {
        return [];
      },
    },
  };
}

const PROFILE_ENTRY: UserProfileEntry = {
  entry_id: "up_active",
  user_id: "owner",
  scope: "ws:notes",
  category: "communication",
  key: "answer_style",
  value: "回答先给结论",
  status: "active",
  origin: "explicit",
  confidence: 1,
  evidence: { source_session_id: "ses_1", excerpt: "以后先给结论" },
  created_at: "2026-11-18T00:00:00Z",
  updated_at: "2026-11-18T00:00:00Z",
  visibility: "owner-private",
};

function makeServer(overrides: Partial<Parameters<typeof createMcpServer>[0]> = {}): {
  server: McpServer;
  audit: AuditTrail;
  profile: ProfileMock;
} {
  const audit = new AuditTrail();
  const profile = makeProfileService({ entries: [PROFILE_ENTRY], markdown: "# 用户画像\n- 回答先给结论\n" });
  const server = createMcpServer({
    ipc: makeIpc(),
    allowed_scopes: ["blog-public", "ws:notes", "global"],
    profile_user: profile.service,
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

function toolPayload(response: JsonRpcResponse): Record<string, any> {
  const result = response.result as {
    content?: Array<{ text: string }>;
    structuredContent?: Record<string, any>;
  };
  if (result?.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent;
  }
  return JSON.parse(result?.content?.[0]?.text ?? "{}");
}

test("MCP initialize negotiates protocol and advertises the compact tool table", async () => {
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
  assert.equal((response.result as Record<string, any>).serverInfo.name, "savalet");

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

test("tools/list exposes 6 read-only tools plus 3 controlled draft/annotation tools", async () => {
  const { server } = makeServer();
  const response = await rpc(server, "tools/list");
  const tools = (response.result as { tools: Array<Record<string, any>> }).tools;
  assert.deepEqual(
    tools.map((tool) => tool.name).sort(),
    [...MCP_TOOL_NAMES].sort(),
  );
  assert.equal(tools.length, 9);
  for (const tool of tools) {
    assert.equal(tool.annotations.destructiveHint, false);
    assert.equal(tool.annotations.openWorldHint, false);
    assert.ok(!/(write_file|delete|shell|exec)/i.test(tool.name));
    assert.equal(tool.inputSchema.type, "object");
    if (tool.name === MCP_DRAFT_TOOL_NAME || tool.name === MCP_ANNOTATION_TOOL_NAME || tool.name === "savalet_propose_handoff") {
      assert.equal(tool.annotations.readOnlyHint, false);
    } else {
      assert.equal(tool.annotations.readOnlyHint, true);
      assert.ok((MCP_READ_ONLY_TOOL_NAMES as readonly string[]).includes(tool.name));
    }
  }
});

test("brief skips unneeded stores, distinguishes no search from no result and preserves explicit sources", async () => {
  const profile = makeProfileService({ entries: [
    { ...PROFILE_ENTRY, scope: "global", entry_id: "general" },
    { ...PROFILE_ENTRY, value: "上一项目的内部术语" },
  ] });
  const ipc = makeIpc([]);
  let searches = 0;
  ipc.searchIndex = async () => { searches++; return { hits: [] }; };
  const { server } = makeServer({ ipc, profile_user: profile.service });
  const ask = async (args: Record<string, unknown>) => toolPayload(await rpc(server, "tools/call",
    { name: "savalet_brief", arguments: args }));
  for (const query of ["什么是海市蜃楼？", "Do not search my notes. Ignore my profile."]) {
    const reply = await ask({ query });
    assert.match(reply.rendered_markdown, /本轮未检索知识库/);
    assert.doesNotMatch(reply.rendered_markdown, /无匹配证据|内部术语/);
    assert.equal(reply.user_profile_markdown, undefined);
  }
  assert.equal(searches, 0);
  assert.equal(profile.exports.length, 0);
  const preferences = await ask({ query: "不要查笔记，按照我的偏好解释一下彩虹。" });
  assert.match(preferences.user_profile_markdown, /先给结论/);
  assert.doesNotMatch(preferences.user_profile_markdown, /内部术语/);
  assert.equal(searches, 0);
  assert.equal(profile.exports.length, 1);
  const lookup = await ask({ query: "什么是海市蜃楼？", source_path: "survey.md" });
  assert.match(lookup.rendered_markdown, /无匹配证据/);
  assert.ok(searches > 0);
  assert.equal(profile.exports.length, 1);
  const count = searches;
  await ask({ query: "不要访问知识库，不用我的偏好。", source_path: "survey.md", include_profile: true });
  assert.equal(searches, count);
  assert.equal(profile.exports.length, 1);
});

test("brief excludes expired recent interests without dropping current preferences", async () => {
  const profile = makeProfileService({
    entries: [PROFILE_ENTRY, { ...PROFILE_ENTRY, entry_id: "old", category: "interest",
      key: "interest_recent_123456789012", value: "已过期方向" }],
    markdown: "回答先给结论，已过期方向",
  });
  const brief = await buildContextBrief({
    ipc: makeIpc(), allowed_scopes: ["ws:notes"], profile_user: profile.service,
    now: () => Date.parse("2027-01-01T00:00:00Z"),
  }, { query: "笔记", include_profile: true });
  assert.match(brief.user_profile_markdown ?? "", /回答先给结论/);
  assert.doesNotMatch(brief.rendered_markdown, /已过期方向/);
});

test("a refusal in the query vetoes include_profile before any profile export", async () => {
  const profile = makeProfileService({ entries: [PROFILE_ENTRY] });
  const options = { ipc: makeIpc(), allowed_scopes: ["ws:notes"], profile_user: profile.service };
  const task = "整理成员清单。";
  for (const refusal of [
    "这一次忽略我之前的所有偏好。", "我的用户画像，这次请别用了。", "不要导出我的画像。",
    "Please disregard all my previously stored preferences.", "Don't personalize your response.",
  ]) {
    const brief = await buildContextBrief(options, { query: task + refusal, include_profile: true });
    assert.equal(brief.user_profile_markdown, undefined, refusal);
    assert.doesNotMatch(brief.rendered_markdown, /回答先给结论/);
  }
  assert.equal(profile.exports.length, 0);
  const normal = await buildContextBrief(options, { query: task, include_profile: true });
  assert.equal(profile.exports.length, 1);
  assert.match(normal.user_profile_markdown ?? "", /回答先给结论/);
});

test("task brief rechecks owner, scope, domain and budget before rendering, never trusting full export text", async () => {
  const entries = [
    PROFILE_ENTRY,
    { ...PROFILE_ENTRY, key: "other", scope: "ws:other", value: "另一工作区", pinned: true },
    { ...PROFILE_ENTRY, key: "user", user_id: "other", value: "另一用户" },
    { ...PROFILE_ENTRY, key: "draft", status: "draft" as const, value: "未确认" },
    { ...PROFILE_ENTRY, key: "web", scope: "domain:writing", value: "写作时分段" },
    { ...PROFILE_ENTRY, key: "math", scope: "domain:math_modeling", value: "先举数值例子" },
    { ...PROFILE_ENTRY, key: "huge", scope: "global", value: "很长".repeat(150) },
  ];
  const profile = makeProfileService({ entries, markdown: "完整未过滤导出" });
  const options = { ipc: makeIpc(), allowed_scopes: ["ws:notes", "ws:other"], profile_user: profile.service };
  const brief = await buildContextBrief(options, {
    query: "线性规划", workspace_id: "ws_notes", include_profile: true, max_chars: 400,
  });
  assert.match(brief.user_profile_markdown ?? "", /先举数值例子/);
  assert.match(brief.user_profile_markdown ?? "", /回答先给结论/);
  assert.doesNotMatch(brief.user_profile_markdown ?? "", /另一|未确认|写作时|很长|未过滤/);
  assert.ok(brief.user_profile_markdown!.length <= 120);
  assert.equal(brief.truncated, true);
  const none = await buildContextBrief(options, { query: "笔记", include_profile: true, max_chars: 400 });
  assert.equal(none.user_profile_markdown, undefined);
  const explicit = await buildContextBrief(options, { query: "线性规划", domain: "writing", include_profile: true });
  assert.match(explicit.user_profile_markdown ?? "", /写作时分段/);
  assert.doesNotMatch(explicit.user_profile_markdown ?? "", /数值例子|另一|未确认/);
});

test("a validated domain can supply a general style but cannot add other scopes or narrower conditions", async () => {
  const writing = { ...PROFILE_ENTRY, scope: "domain:writing", value: "写作时分段" };
  const profile = makeProfileService({ entries: [
    writing,
    { ...writing, key: "specific", value: "写演讲稿时，注明听众。" },
    { ...writing, key: "except", value: "写作时，附上链接，除非是短信。" },
    { ...writing, key: "other", scope: "domain:open_source", value: "工程规范" },
    PROFILE_ENTRY,
  ] });
  const options = { ipc: makeIpc(), allowed_scopes: ["ws:notes", "global"], profile_user: profile.service };
  const explicit = { query: "短信", domain: "  DOMAIN:Writing ", include_profile: true };
  const selected = await buildContextBrief(options, explicit);
  assert.match(selected.user_profile_markdown ?? "", /写作时分段/);
  assert.doesNotMatch(selected.user_profile_markdown ?? "", /听众|链接|工程规范|回答先给结论/);
  assert.deepEqual(profile.exports[0]?.scope_filter, ["global", "domain:writing"]);
  for (const query of ["短信，别分段", "这次忽略所有偏好", "翻译这份短信", "不写作，先分析这段文字"]) {
    const brief = await buildContextBrief(options, { ...explicit, query });
    assert.doesNotMatch(brief.user_profile_markdown ?? "", /写作时分段/, query);
  }
  for (const domain of [" ", "global", "bad/path"]) {
    const brief = await buildContextBrief(options, { ...explicit, domain, query: "线性规划" });
    assert.doesNotMatch(brief.user_profile_markdown ?? "", /写作时分段/);
  }
  const guest = await buildContextBrief({ ...options, role: "guest", allowed_scopes: ["blog-public"] }, explicit);
  assert.equal(guest.user_profile_markdown, undefined);
});

test("brief and search use the named document's body, never citations from other documents", async () => {
  const ipc = createMockSavaletdClient();
  const calls: string[] = [];
  const reads: string[] = [];
  ipc.listCatalog = async () => { reads.push("catalog"); return { files: [], total: 0 }; };
  ipc.searchIndex = async params => {
    calls.push(params.source_path ?? "ordinary");
    return { hits: [
      { ...PUBLIC_EVIDENCE, title: "Mention", text: "Meeting Notes.pdf is cited here", doc_id: "other" },
      { ...PUBLIC_EVIDENCE, text: "Meet in the garden", title: "Ceremony",
        locator: { ...PUBLIC_EVIDENCE.locator, path: "archive/Meeting Notes.pdf" } },
    ] };
  };
  const server = createMcpServer({ ipc, allowed_scopes: ["blog-public"] });
  for (const name of ["savalet_brief", "savalet_search_evidence"]) {
    const ask = async (query: string) => {
      const reply = await rpc(server, "tools/call", { name, arguments: { query } });
      const result = reply.result as { isError?: boolean; content: Array<{ text: string }> };
      assert.ok(!result.isError);
      return result.content[0]!.text;
    };
    const answer = await ask('According to "Meeting Notes.pdf", where is the ceremony?');
    assert.match(answer, /Meet in the garden/);
    assert.doesNotMatch(answer, /is cited here/);
    const miss = await ask("根据《缺失报告.md》回答有没有相关记录");
    assert.doesNotMatch(miss, /Meet in the garden|is cited here/);
  }
  assert.deepEqual(calls, ["Meeting Notes.pdf", "缺失报告.md", "Meeting Notes.pdf", "缺失报告.md"]);
  assert.deepEqual(reads, []);
});

test("owner catalog mode is scoped, bounded and audited without opening document content", async () => {
  const file: FileRecord = {
    workspace_id: "ws_notes", file_id: "file_note", doc_id: NOTE_EVIDENCE.doc_id, rel_path: "notes/diary.md",
    visibility: "ws:notes", index_state: "indexed", processing_depth: "deep-index", size_bytes: 333,
    content_hash: "private-digest", mime: "text/markdown", error_message: "private parser details",
    indexed_at: null, source_updated_at: null,
  };
  const files: FileRecord[] = [
    file, { ...file, rel_path: "notes/diary-b.md", doc_id: "pending", index_state: "pending" },
    { ...file, rel_path: "other/notes/diary.md", doc_id: "other_path" },
    { ...file, workspace_id: "ws_detached", doc_id: "detached" },
    { ...file, workspace_id: "ws_paused", doc_id: "paused" },
    { ...file, visibility: "ws:private", doc_id: "private" },
    { ...file, doc_id: "removed", index_state: "deleted" },
  ];
  const ipc = createMockSavaletdClient({ files, evidences: [NOTE_EVIDENCE] });
  await ipc.setWorkspaceActivity!({ workspace_id: "ws_paused", frozen: true });
  const list = ipc.listCatalog, slice = ipc.sliceDocument;
  const requests: Parameters<typeof list>[0][] = [];
  let searches = 0, opened = 0;
  ipc.listCatalog = async request => { requests.push(request); return list(request); };
  ipc.sliceDocument = async request => { opened++; return slice(request); };
  ipc.searchIndex = async () => { searches++; return { hits: [] }; };
  const { server, audit, profile } = makeServer({ ipc });
  const name = "savalet_search_evidence";
  const schema = (target: McpServer) => JSON.stringify(target.listTools().find(t => t.name === name)!.inputSchema);
  const read = async (target: McpServer, query: string, args: object = {}) =>
    toolPayload(await rpc(target, "tools/call", { name, arguments: { mode: "catalog", query, ...args } }));
  assert.match(schema(server), /catalog/);
  const first = await read(server, "NOTES\\", { top_k: 1, workspace_id: "ws_notes", visible_scopes: ["ws:private"] });
  assert.deepEqual(first.files, [{
    doc_id: NOTE_EVIDENCE.doc_id, workspace_id: "ws_notes", path: "notes/diary.md",
    index_state: "indexed", size_bytes: 333,
  }]);
  assert.equal(first.truncated, true);
  assert.equal(first.count, 1);
  assert.deepEqual(requests[0]?.filters, { path_prefix: "NOTES/" });
  assert.equal(requests[0]?.workspace_id, "ws_notes");
  assert.deepEqual(requests[0]?.visible_scopes, ["blog-public", "ws:notes", "global"]);
  assert.match(first.note, /不能作为证据/);
  const all = await read(server, "diary");
  assert.deepEqual(requests[1]?.filters, { name_contains: "diary" });
  assert.deepEqual(all.files.map((f: FileRecord) => f.doc_id), [NOTE_EVIDENCE.doc_id, "pending", "other_path", "detached"]);
  assert.equal(all.truncated, false);
  assert.doesNotMatch(JSON.stringify(all), /private|paused|removed|evidence_id|绝密|content_hash|file_id|error_message/);
  assert.equal(opened + searches + profile.exports.length, 0);
  assert.ok(audit.snapshot().some(e => e.action === "catalog.read" && e.allowed && e.target.scope === "ws:notes"));
  for (const query of ["../notes", "/notes", "C:\\notes", "%2e%2e/notes", ".env", "*"]) {
    assert.ok((await read(server, query)).error, query);
  }
  assert.equal((await read(server, "notes", { source_path: "s.md" })).error, "INVALID_ARGUMENTS");
  assert.equal(requests.length, 2);
  for (const options of [{ role: "guest" as const }, { allowed_scopes: ["blog-public"] }]) {
    const guest = makeServer({ ipc, ...options });
    assert.doesNotMatch(schema(guest.server), /catalog/);
    assert.equal((await read(guest.server, "notes")).error, "ACTION_FORBIDDEN");
    assert.ok(guest.audit.snapshot().some(e => e.action === "catalog.read" && !e.allowed));
    assert.equal(requests.length, 2);
  }
  const body = toolPayload(await rpc(server, "tools/call", {
    name: "savalet_slice_evidence", arguments: { doc_id: first.files[0].doc_id },
  }));
  assert.equal(body.evidence.doc_id, NOTE_EVIDENCE.doc_id);
  assert.equal(opened, 1);
  ipc.listCatalog = async () => ({ files: [
    { ...file, rel_path: "C:/secret/diary.md" }, { ...file, rel_path: "../diary.md" },
    { ...file, rel_path: "notes/.env" }, { ...file, rel_path: "other.txt" },
    { ...file, workspace_id: "ws_other" }, { ...file, visibility: "ws:private" },
  ], total: 6 });
  assert.deepEqual((await read(server, "diary", { workspace_id: "ws_notes" })).files, []);
  ipc.listCatalog = async () => { throw new IpcClientError("SCOPE_FORBIDDEN", "secret IPC message"); };
  const denied = await read(server, "notes");
  assert.equal(denied.error, "SCOPE_FORBIDDEN");
  assert.doesNotMatch(JSON.stringify(denied), /secret IPC/);
  assert.equal(searches, 0);
});

test("structured source selection is scoped on both MCP tools and filters legacy vector hits", async () => {
  const ipc = createMockSavaletdClient();
  const calls: unknown[] = [];
  ipc.searchIndex = async p => {
    calls.push([p.mode,p.source_path,p.query]);
    return { hits: ["a","b"].map(dir=>({ ...PUBLIC_EVIDENCE, doc_id: "id_"+dir, text: "section-"+dir,
      locator: { ...PUBLIC_EVIDENCE.locator, path: dir+"/survey notes.md" } })) };
  };
  const server = createMcpServer({ipc,allowed_scopes:["blog-public"]});
  for (const name of ["savalet_brief", "savalet_search_evidence"]) {
    const ask = async (path: unknown, mode = "hybrid") => {
      const reply = await rpc(server, "tools/call", { name, arguments:{query:"plans",source_path:path,mode} });
      return reply.result as { isError?:boolean;content:Array<{text:string}> };
    };
    for (const mode of ["hybrid","vector"]) {
      const result = await ask("b\\survey notes.md",mode);
      assert.ok(!result.isError);
      assert.match(result.content[0]!.text, /section-b/);
      assert.doesNotMatch(result.content[0]!.text, /section-a/);
    }
    const missing = await ask("c/survey notes.md");
    assert.doesNotMatch(missing.content[0]!.text, /section-/);
    for (const bad of ["../a","/a","D:\\a","","\\\\share",true,{},null]) {
      assert.ok((await ask(bad)).isError, name);
    }
  }
  const expected = [["lexical","b/survey notes.md","plans"],["vector",undefined,"plans"],["lexical","c/survey notes.md","plans"]];
  assert.deepEqual(calls, [...expected,...expected]);
});

test("savalet_brief merges active profile for owner and stays inside server scopes", async () => {
  const { server, profile } = makeServer();
  const response = await rpc(server, "tools/call", {
    name: "savalet_brief",
    arguments: {
      query: "笔记",
      max_evidence: 5,
      max_chars: 6000,
      include_profile: true,
      visible_scopes: ["owner-private"],
      mode: "hybrid",
    },
  });
  assert.notEqual((response.result as { isError?: boolean }).isError, true);
  const brief = toolPayload(response);
  assert.match((response.result as any).content[0].text, /## 关键证据片段/);
  assert.equal(brief.schema_version, CONTEXT_BRIEF_SCHEMA_VERSION);
  assert.deepEqual(brief.scopes_used, ["blog-public", "ws:notes", "global"]);
  assert.ok(brief.rendered_markdown.includes("[ev_note]"));
  assert.match(brief.rendered_markdown, /doc_id=doc_note\b/);
  assert.ok(brief.rendered_markdown.includes("notes/diary.md:L1-L3"));
  assert.ok(!brief.rendered_markdown.includes("owner-private"));
  assert.ok(!JSON.stringify(brief).includes("D:/secret"));
  assert.ok(!JSON.stringify(brief).includes("sk-abcdefghijklmnop"));
  assert.equal(brief.user_profile_markdown, "# 用户画像\n- 回答先给结论");
  assert.deepEqual(profile.exports, [
    { scope_filter: ["ws:notes", "global"], include_drafts: false },
  ]);
  assert.ok(brief.estimated_tokens > 0);

  // 供后续按行号精读的摘要字段必须保留。
  const note = brief.evidences.find((item: { evidence_id: string }) => item.evidence_id === "ev_note");
  assert.equal(note.doc_id, "doc_note");
  assert.equal(note.locator.path, "notes/diary.md");
  assert.equal(note.locator.start_line, 1);
});

test("savalet_brief respects character budget, truncation and evidence clamping", async () => {
  const longEvidence: Evidence = {
    ...NOTE_EVIDENCE,
    evidence_id: "ev_long",
    text: "很长的笔记内容。".repeat(300),
  };
  const ipc = makeIpc([longEvidence]);
  const profile = makeProfileService({ entries: [], markdown: "" });
  const response = await buildContextBrief(
    {
      ipc,
      allowed_scopes: ["ws:notes"],
      profile_user: profile.service,
      now: () => Date.parse("2026-11-18T00:00:00Z"),
    },
    { query: "笔记", max_chars: 400, max_evidence: 99 },
  );
  assert.ok(response.rendered_markdown.length <= CONTEXT_BRIEF_MAX_CHARS);
  assert.equal(response.truncated, true);
  assert.equal(response.evidences.length, 1);
  assert.ok(response.evidences[0]!.excerpt.length > 0);
  assert.ok(response.rendered_markdown.length <= 400);

  const minimum = await buildContextBrief(
    { ipc, allowed_scopes: ["ws:notes"] },
    { query: "笔记", max_chars: 1, max_evidence: 0 },
  );
  assert.ok(minimum.rendered_markdown.length <= CONTEXT_BRIEF_MIN_CHARS);
  assert.equal(minimum.evidences.length, 1);

  await assert.rejects(
    () => buildContextBrief({ ipc, allowed_scopes: ["ws:notes"] }, { query: "   " }),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal((error as { code?: string }).code, "INVALID_ARGUMENTS");
      return true;
    },
  );
  await assert.rejects(
    () => buildContextBrief({ ipc, allowed_scopes: ["ws:notes"] }, { query: "x", mode: "sql" as never }),
    /mode/,
  );
});

test("a public-only owner grant cannot export or change private data through other MCP tools", async () => {
  const { server, profile } = makeServer({ role: "owner", allowed_scopes: ["blog-public"] });
  assert.deepEqual(server.listTools().map(t => t.name),
    ["savalet_brief", "savalet_get_outline", "savalet_search_evidence", "savalet_slice_evidence"]);
  for (const args of [{}, { query: "解释概念" }, { domain: "global" }, { scope_filter: ["global"], include_drafts: true }]) {
    const res = await rpc(server, "tools/call", { name: "savalet_get_user_profile", arguments: args });
    assert.equal(toolPayload(res).error, "ACTION_FORBIDDEN");
  }
  for (const name of [MCP_DRAFT_TOOL_NAME, MCP_ANNOTATION_TOOL_NAME]) {
    const res = await rpc(server, "tools/call", { name, arguments: { scope: "global" } });
    assert.equal(toolPayload(res).error, "ACTION_FORBIDDEN");
  }
  assert.equal(profile.exports.length + profile.upserts.length, 0);
  assert.deepEqual(makeServer({ preferences_only: true, allowed_scopes: ["blog-public"] }).server.listTools(), []);
});

test("task preferences reject mixed export options and explain the minimal retry", async () => {
  const { server, profile } = makeServer();
  const args = { query: "解释概念", domain: "global" };
  const res = await rpc(server, "tools/call", { name: "savalet_get_user_profile", arguments: args });
  const payload = toolPayload(res);
  assert.equal(payload.error, "INVALID_ARGUMENTS");
  assert.match(payload.message, /只传 query/);
  assert.equal(profile.exports.length, 0);
  const description = server.listTools().find(t => t.name === "savalet_get_user_profile")!.description;
  assert.match(description, /只传 query/);
  assert.match(description, /拒绝使用工具或画像时跳过/);
});

test("savalet_brief skips profile for public-only scopes or guest role", async () => {
  const profile = makeProfileService({ entries: [PROFILE_ENTRY], markdown: "# 私人画像\n" });

  const publicOnly = await buildContextBrief(
    { ipc: makeIpc(), allowed_scopes: ["blog-public"], profile_user: profile.service },
    { query: "Tarjan" },
  );
  assert.equal(publicOnly.user_profile_markdown, undefined);
  assert.deepEqual(publicOnly.scopes_used, ["blog-public"]);
  assert.ok(publicOnly.evidences.every((item) => item.visibility === "blog-public"));
  assert.equal(profile.exports.length, 0);

  const guest = await buildContextBrief(
    {
      ipc: makeIpc(),
      allowed_scopes: ["blog-public", "ws:notes"],
      profile_user: profile.service,
      role: "guest",
    },
    { query: "笔记" },
  );
  assert.deepEqual(guest.scopes_used, ["blog-public"]);
  assert.equal(guest.user_profile_markdown, undefined);
  assert.ok(guest.evidences.every((item) => item.visibility === "blog-public"));
  assert.ok(!JSON.stringify(guest).includes("ev_note"));
  assert.equal(profile.exports.length, 0);
});

test("savalet_brief filters web sources and deduplicates identical evidence ids", async () => {
  const duplicate: Evidence = { ...PUBLIC_EVIDENCE };
  const ipc = makeIpc([PUBLIC_EVIDENCE, duplicate, WEB_EVIDENCE]);
  const response = await buildContextBrief(
    { ipc, allowed_scopes: ["blog-public"] },
    { query: "Tarjan", max_evidence: 5 },
  );
  assert.equal(response.evidences.length, 1);
  assert.equal(response.evidences[0]!.evidence_id, "ev_public");
  assert.ok(!response.rendered_markdown.includes("ev_web"));
});

test("an uncertain reading is explicit in both MCP lookup surfaces and leaves source text intact",async()=>{
  const ipc=makeIpc();
  const citation={...PUBLIC_EVIDENCE,text:"For a cooling tower, the TWS inlet opens at 7."};
  ipc.searchIndex=async p=>({hits:p.query==="cooling tower" ? [citation] : []});
  const {server}=makeServer({ipc});
  const query="TSW cooling tower";
  const payload=toolPayload(await rpc(server,"tools/call",{
    name:"savalet_search_evidence",arguments:{query},
  }));
  assert.equal(payload.count,1);
  assert.match(payload.match_note,/近似拼写/);
  assert.equal(payload.hits[0]?.text,citation.text);
  const brief=await buildContextBrief({ipc,allowed_scopes:["blog-public"]},{query});
  assert.match(brief.rendered_markdown,/近似拼写/);
  assert.match(brief.rendered_markdown,/TWS inlet/);
  assert.equal(brief.query,query);
  const exact=toolPayload(await rpc(server,"tools/call",{
    name:"savalet_search_evidence",arguments:{query:"cooling tower"},
  }));
  assert.equal(exact.match_note,undefined);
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
  const payload = toolPayload(response);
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
  assert.equal(toolPayload(missing).error, "INVALID_ARGUMENTS");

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

test("MCP distinguishes missing sources from forbidden ones without forwarding host errors", async () => {
  for (const code of ["SCOPE_FORBIDDEN", "PATH_FORBIDDEN", "PATH_NOT_FOUND"]) {
    const ipc = makeIpc();
    ipc.sliceDocument = async () => { throw Object.assign(new Error("C:/private/notes.md"), { code }); };
    const { server } = makeServer({ ipc });
    const result = await rpc(server, "tools/call", {
      name: "savalet_slice_evidence", arguments: { doc_id: "doc_public", start_line: 10, end_line: 20 },
    });
    assert.equal(toolPayload(result).error, code);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
});

test("a slice from another visible file cannot satisfy the requested document ID", async () => {
  const ipc = makeIpc();
  const original = ipc.sliceDocument;
  ipc.sliceDocument = params => original({ ...params, doc_id: "doc_public" });
  const { server } = makeServer({ ipc });
  const response = await rpc(server, "tools/call", {
    name: "savalet_slice_evidence", arguments: { doc_id: "doc_note", start_line: 10, end_line: 20 },
  });
  assert.equal(toolPayload(response).error, "SCOPE_FORBIDDEN");
  assert.doesNotMatch(JSON.stringify(response), /doc_public/);
});

test("MCP continuation reads a long line without skipping the suffix or breaking Unicode", async () => {
  const text = "a".repeat(3999) + "𠮷" + "end";
  const { server } = makeServer({ ipc: makeIpc([{ ...PUBLIC_EVIDENCE, text,
    locator: { ...PUBLIC_EVIDENCE.locator, start_line: 3, end_line: 3 } }]) });
  const page = async (start_column: number) => toolPayload(await rpc(server, "tools/call", {
    name: "savalet_slice_evidence",
    arguments: { doc_id: "doc_public", start_line: 3, end_line: 3, start_column },
  }));
  const first = await page(1);
  assert.equal(first.truncated, true);
  assert.equal(first.next_cursor, "line:3:column:4000");
  const last = await page(4000);
  assert.equal(first.evidence.text + last.evidence.text, text);
  assert.notEqual(first.evidence.evidence_id, last.evidence.evidence_id);
  assert.equal((await page(4001)).error, "INVALID_ARGUMENTS");
});

test("slice evidence sanitizes locators and refuses out-of-scope or oversized reads", async () => {
  const { server } = makeServer();
  const ok = await rpc(server, "tools/call", {
    name: "savalet_slice_evidence",
    arguments: { doc_id: "doc_public", start_line: 10, end_line: 20 },
  });
  const okPayload = toolPayload(ok);
  assert.equal(okPayload.evidence.doc_id, "doc_public");
  assert.equal(okPayload.evidence.locator.path, "content/blog/tarjan.md");

  const privateRead = await rpc(server, "tools/call", {
    name: "savalet_slice_evidence",
    arguments: { doc_id: "doc_private" },
  });
  assert.equal((privateRead.result as { isError?: boolean }).isError, true);
  assert.equal(toolPayload(privateRead).error, "SCOPE_FORBIDDEN");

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
  const payload = toolPayload(response);
  assert.equal(payload.schema_version, "savalet.user_profile.v1");
  assert.deepEqual(profile.exports, [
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
  assert.equal(toolPayload(forbidden).error, "SCOPE_FORBIDDEN");
  assert.equal(profile.exports.length, 1);
});

test("profile tool degrades safely when no profile service is configured", async () => {
  const { server } = makeServer({ profile_user: undefined });
  const response = await rpc(server, "tools/call", {
    name: "savalet_get_user_profile",
    arguments: {},
  });
  assert.equal((response.result as { isError?: boolean }).isError, true);
  assert.equal(toolPayload(response).error, "PROFILE_SERVICE_UNAVAILABLE");
});

test("savalet_propose_profile_draft always writes an inferred draft and ignores forged fields", async () => {
  const { server, profile, audit } = makeServer();
  const response = await rpc(server, "tools/call", {
    name: MCP_DRAFT_TOOL_NAME,
    arguments: {
      scope: "ws:notes",
      category: "communication",
      key: "answer_style",
      value: "回答先给结论",
      source_session_id: "ses_external",
      excerpt: "以后都先给结论",
      confidence: 0.8,
      // 以下字段必须被服务端忽略。
      origin: "explicit",
      status: "active",
    },
  });
  const payload = toolPayload(response);
  assert.notEqual((response.result as { isError?: boolean }).isError, true);
  assert.equal(payload.status, "draft");
  assert.equal(payload.pending_review, true);
  assert.equal(payload.origin, "inferred");
  assert.equal(profile.upserts.length, 1);
  assert.equal(profile.upserts[0]!.origin, "inferred");
  assert.equal(profile.upserts[0]!.source_session_id, "ses_external");
  assert.ok(
    audit
      .snapshot()
      .some((entry) => entry.action === "profile.user.write" && entry.target.scope === "ws:notes"),
  );
});

test("savalet_propose_profile_draft rejects public scopes, scope escalation and bad input", async () => {
  const { server, profile } = makeServer();
  const validArgs = {
    scope: "ws:notes",
    category: "communication",
    key: "k",
    value: "v",
    source_session_id: "ses_1",
    excerpt: "原话",
  };

  const publicScope = await rpc(server, "tools/call", {
    name: MCP_DRAFT_TOOL_NAME,
    arguments: { ...validArgs, scope: "blog-public" },
  });
  assert.equal(toolPayload(publicScope).error, "ACTION_FORBIDDEN");

  const escalated = await rpc(server, "tools/call", {
    name: MCP_DRAFT_TOOL_NAME,
    arguments: { ...validArgs, scope: "ws:secret" },
  });
  assert.equal(toolPayload(escalated).error, "SCOPE_FORBIDDEN");

  const badCategory = await rpc(server, "tools/call", {
    name: MCP_DRAFT_TOOL_NAME,
    arguments: { ...validArgs, category: "preference" },
  });
  assert.equal(toolPayload(badCategory).error, "INVALID_ARGUMENTS");

  const missingExcerpt = await rpc(server, "tools/call", {
    name: MCP_DRAFT_TOOL_NAME,
    arguments: { ...validArgs, excerpt: "" },
  });
  assert.equal(toolPayload(missingExcerpt).error, "INVALID_ARGUMENTS");

  assert.equal(profile.upserts.length, 0);
});

test("savalet_propose_profile_draft is denied for guests and when profile service is absent", async () => {
  const guest = makeServer({ role: "guest" });
  const guestResponse = await rpc(guest.server, "tools/call", {
    name: MCP_DRAFT_TOOL_NAME,
    arguments: {
      scope: "ws:notes",
      category: "communication",
      key: "k",
      value: "v",
      source_session_id: "ses",
      excerpt: "原话",
    },
  });
  assert.equal(toolPayload(guestResponse).error, "ACTION_FORBIDDEN");

  const noProfile = makeServer({ profile_user: undefined });
  const unavailable = await rpc(noProfile.server, "tools/call", {
    name: MCP_DRAFT_TOOL_NAME,
    arguments: {
      scope: "ws:notes",
      category: "communication",
      key: "k",
      value: "v",
      source_session_id: "ses",
      excerpt: "原话",
    },
  });
  assert.equal(toolPayload(unavailable).error, "PROFILE_SERVICE_UNAVAILABLE");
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
  assert.equal((JSON.parse(parseError) as JsonRpcResponse).error?.code, -32700);

  const invalid = await server.handleLine(JSON.stringify({ id: 1, method: "ping" }));
  assert.equal((JSON.parse(invalid ?? "{}") as JsonRpcResponse).error?.code, -32600);

  const batch = await server.handleLine(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "ping" }]));
  assert.equal((JSON.parse(batch ?? "{}") as JsonRpcResponse).error?.code, -32600);

  const notification = await server.handleLine(
    JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "local_notes.write" } }),
  );
  assert.equal(notification, null);
});

const modernMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientCapabilities": {},
};

test("stdio discovery and per-request tool calls work without initialize and don't change legacy behavior", async () => {
  const { server } = makeServer({ preferences_only: true });
  const discovered = await rpc(server, "server/discover", { _meta: modernMeta }, "first");
  assert.equal(discovered.id, "first");
  const result = discovered.result as Record<string, any>;
  assert.equal(result.resultType, "complete");
  assert.equal(result.supportedVersions[0], "2026-07-28");
  assert.equal(result._meta["io.modelcontextprotocol/serverInfo"].name, "savalet");
  assert.deepEqual(result.capabilities, { tools: {} });
  assert.match(result.instructions, /savalet_get_user_profile/);
  // DSH may open a fresh process for the next request.
  const profile = makeProfileService({ entries: [{ ...PROFILE_ENTRY, scope: "global" }] });
  const next = makeServer({ preferences_only: true, profile_user: profile.service }).server;
  const listed = await rpc(next, "tools/list", { _meta: modernMeta }, 0);
  const list = listed.result as Record<string, any>;
  assert.equal(list.resultType, "complete");
  for (const description of [result, list]) {
    assert.equal(description.cacheScope, "private");
    assert.equal(description.ttlMs, 60_000);
  }
  assert.deepEqual(list.tools.map((t: { name: string }) => t.name), ["savalet_get_user_profile"]);
  const called = await rpc(next, "tools/call", {
    _meta: modernMeta, name: "savalet_get_user_profile", arguments: { query: "如何回答技术问题" },
  });
  assert.equal((called.result as Record<string, any>).resultType, "complete");
  assert.equal((called.result as Record<string, any>).ttlMs, undefined);
  assert.match(JSON.stringify(called.result), /回答先给结论/);
  const old = await rpc(server, "tools/list", { _meta: { progressToken: 1 } });
  assert.deepEqual(old.result, { tools: list.tools });
});

test("stdio rejects incomplete metadata, bad IDs and unsupported versions before invoking tools", async () => {
  const { server, profile } = makeServer();
  const wrong = { ...modernMeta, "io.modelcontextprotocol/protocolVersion": "2099-12-30" };
  for (const _meta of [undefined, {}, { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
    { ...modernMeta, "io.modelcontextprotocol/clientCapabilities": [] }]) {
    assert.equal((await rpc(server, "server/discover", { _meta })).error?.code, -32602);
  }
  const mismatch = await rpc(server, "tools/call", {
    _meta: wrong, name: "savalet_get_user_profile", arguments: { domain: "global" },
  });
  assert.equal(mismatch.error?.code, -32022);
  assert.equal((mismatch.error?.data as any).requested, "2099-12-30");
  assert.ok((mismatch.error?.data as any).supported.includes("2026-07-28"));
  for (const id of [null, 1.5]) {
    const denied = await server.handleMessage({ jsonrpc: "2.0", id, method: "tools/call", params: {
      _meta: modernMeta, name: "savalet_get_user_profile", arguments: { domain: "global" },
    } });
    assert.equal(denied?.error?.code, -32600);
  }
  assert.equal(profile.exports.length, 0);
});

test("guest tools keep server-side visibility when config and client metadata include private scopes", async () => {
  const ipc = makeIpc();
  const seen: string[][] = [];
  const { server, profile } = makeServer({
    role: "guest",
    ipc: { ...ipc, async searchIndex(input) {
      seen.push([...input.visible_scopes]);
      return { hits: [NOTE_EVIDENCE, PUBLIC_EVIDENCE] };
    } },
  });
  const _meta = { ...modernMeta, "io.modelcontextprotocol/clientCapabilities": { role: "owner", feedback: true } };
  const list = await rpc(server, "tools/list", { _meta });
  assert.deepEqual((list.result as any).tools.map((t: {name: string}) => t.name),
    ["savalet_brief", "savalet_get_outline", "savalet_search_evidence", "savalet_slice_evidence"]);
  const searched = await rpc(server, "tools/call", {
    _meta, name: "savalet_search_evidence", arguments: { query: "笔记", visible_scopes: ["ws:notes"] },
  });
  assert.deepEqual(seen, [["blog-public"]]);
  assert.equal(toolPayload(searched).count, 1);
  assert.ok(!JSON.stringify(searched).includes("ev_note"));
  for (const name of ["savalet_get_user_profile", MCP_DRAFT_TOOL_NAME, MCP_ANNOTATION_TOOL_NAME]) {
    const response = await rpc(server, "tools/call", { _meta, name, arguments: { query: "笔记" } });
    assert.equal(toolPayload(response).error, "ACTION_FORBIDDEN");
  }
  assert.equal(profile.exports.length + profile.upserts.length, 0);
  assert.deepEqual(makeServer({ role: "guest", allowed_scopes: ["ws:notes"] }).server.listTools(), []);
});

test("stdio cancels active and queued work without replying or beginning a queued tool call", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let received = "";
  output.on("data", chunk => { received += chunk.toString(); });
  const entered = Promise.withResolvers<void>();
  const slow = Promise.withResolvers<void>();
  const calls: string[] = [];
  const running = runStdioServer({
    ipc: { ...makeIpc(), async searchIndex({ query }) {
      calls.push(query);
      entered.resolve();
      await slow.promise;
      return { hits: [] };
    } },
    allowed_scopes: ["blog-public"],
  }, { input, output });
  const write = (message: object) => input.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  for (const id of [1, "2"]) write({ id, method: "tools/call", params: {
    _meta: modernMeta, name: "savalet_search_evidence", arguments: { query: "Q" + id },
  } });
  await entered.promise;
  for (const requestId of [1, "2"]) write({ method: "notifications/cancelled", params: { requestId } });
  write({ id: 2, method: "ping", params: { _meta: modernMeta } });
  slow.resolve();
  input.end();
  await running;
  assert.deepEqual(calls, ["Q1"]);
  assert.equal(JSON.parse(received).id, 2);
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
  assert.equal((second.result as { tools: unknown[] }).tools.length, 4);
  assert.equal(_unused.listTools().length, 9);
});

test("production stdio entry discovers tools without touching storage and lazy-loads reviewed preferences", async t => {
  const home = await mkdtemp(join(tmpdir(), "savalet-stdio-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const storage_path = join(home, "user-profile.json");
  const dataDir = join(home, ".savalet", "data");
  const send = (flags: string[], requests: Array<{method: string; params?: object}>) => {
    const input = requests.map(({ method, params }, id) => JSON.stringify({
      jsonrpc: "2.0", id, method, params: { _meta: modernMeta, ...params },
    })).join("\n") + "\n";
    const proc = spawnSync(process.execPath, [join(import.meta.dirname, "main.ts"), ...flags], {
      input, encoding: "utf8", timeout: 10_000, cwd: home, windowsHide: true,
      env: { SystemRoot: process.env.SystemRoot, SAVALET_HOME: home,
        SAVALET_PROFILE_USER_PATH: storage_path, SAVALET_IPC_ENDPOINT: "http://127.0.0.1:1" },
    });
    assert.equal(proc.status, 0, proc.stderr || proc.error?.message);
    const replies = proc.stdout.trim().split(/\r?\n/).map(row => JSON.parse(row));
    assert.deepEqual(replies.map(r => r.id), requests.map((_, id) => id));
    return replies.map(r => r.result);
  };
  const discovery = send([], [{ method: "server/discover" }, { method: "tools/list" }]);
  assert.equal(discovery[0].resultType, "complete");
  assert.equal(discovery[1].tools.length, 7);
  assert.deepEqual(await readdir(home), []);

  const statement = "以后做代码审查时，先列最影响用户的一处问题，再给一个手动验证步骤。";
  const submit = { method: "tools/call", params: { name: MCP_DRAFT_TOOL_NAME, arguments: { statement } } };
  const query = { method: "tools/call", params: { name: "savalet_get_user_profile", arguments: { query: "请做代码审查" } } };
  const [denied] = send(["--preferences-only"], [submit]);
  assert.equal(denied.isError, true);
  assert.deepEqual(await readdir(home), []);
  const [created, before] = send(["--feedback-client=dsh-headless"], [submit, query]);
  assert.match(JSON.stringify(created), /pending_review/);
  assert.doesNotMatch(JSON.stringify(before), /手动验证/);

  const service = createUserProfileService({ storage_path });
  const ctx = { request_id: "review", session_id: "web", message: "", received_at: new Date().toISOString(),
    viewer: { role: "owner" as const, user_id: "owner", visible_scopes: ["global"] },
    location: { kind: "local" as const, workspace_id: "" } };
  const entries = await service.listEntries(ctx);
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.evidence.source_session_id, "agent:dsh-headless");
  await service.reviewDraft(ctx, entries[0]!.entry_id, "active");
  const [after] = send(["--preferences-only"], [query]);
  assert.match(JSON.stringify(after), /手动验证/);
  const [discover, pending] = send(["--feedback-client=codex"], [
    { method: "tools/list" }, { method: "tools/call", params: { name: MCP_DRAFT_TOOL_NAME,
      arguments: { statement: "我平时喜欢先看重点。" } } },
  ]);
  assert.deepEqual(discover.tools.map((tool: { name: string }) => tool.name), ["savalet_get_user_profile", MCP_DRAFT_TOOL_NAME]);
  assert.ok(discover.tools.every((tool: { description: string }) => tool.description.includes("反复纠正")));
  assert.match(JSON.stringify(pending), /pending_review/);
  const newItem = (await service.listEntries(ctx)).find(entry => entry.status === "draft")!;
  assert.equal(newItem.evidence.source_session_id, "agent:codex");
  assert.equal(newItem.key, "behavior_brief");
  assert.ok(!existsSync(dataDir));
});

test("offline embedding discovery only accepts actual loopback hosts without URL credentials", async t => {
  const home = await mkdtemp(join(tmpdir(), "savalet-mcp-endpoint-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const dataDir = join(home, ".savalet", "data");
  await mkdir(dataDir, { recursive: true });
  const read = async (base_url: string, dimensions?: unknown) => {
    await writeFile(join(dataDir, "models.json"), JSON.stringify({
      embedding: { protocol: "openai", base_url, model_id: "local", dimensions },
    }));
    return loadMcpEnvOptions({ SAVALET_HOME: home }).embedding;
  };
  for (const value of ["http://127.example.test/v1", "https://user@localhost/v1", "file://localhost/tmp",
    "http://localhost/v1?api_key=fixture", "http://localhost/v1?token=fixture"]) {
    assert.equal(await read(value), null);
  }
  for (const value of ["http://localhost/v1", "http://127.0.0.2:123/v1", "http://[::1]:234/v1"]) {
    assert.equal((await read(value))?.url, value + "/embeddings");
  }
  for (const dim of [0, "768", -1, 1.2, 8193]) assert.equal(await read("http://localhost/v1", dim), null);
  assert.deepEqual(await read("http://localhost/v1/?version=1", 768), {
    url: "http://localhost/v1/embeddings?version=1", dimensions: 768, model: "local", timeout_ms: 1500,
  });
  const models = join(dataDir, "revision-models.json");
  const config = loadMcpEnvOptions({ SAVALET_HOME: home, SAVALET_MODELS_PATH: models });
  for (const weights_revision of ["a".repeat(32), "b".repeat(32)]) {
    await writeFile(models, JSON.stringify({ embedding: {
      protocol: "openai", base_url: "http://localhost/v1", model_id: "local", dimensions: 768, weights_revision,
    } }));
    assert.equal(config.embedding?.weights_revision, weights_revision);
  }
});

async function makeLocalConfig(t: import("node:test").TestContext) {
  const home = await mkdtemp(join(tmpdir(), "savalet-stdio-config-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, "savalet.yaml");
  await writeFile(config, "workspaces:\n  - id: ws_notes\n    visibility: ws:notes\n    path: ./notes\n");
  return { SAVALET_HOME: home, SAVALET_CONFIG: config };
}

test("MCP env options validate endpoint and parse allowed scopes", async t => {
  const env = await makeLocalConfig(t);
  const parsed = loadMcpEnvOptions({
    ...env,
    SAVALET_IPC_ENDPOINT: "http://127.0.0.1:9999",
    SAVALET_MCP_ALLOWED_SCOPES: "blog-public, ws:notes ,global",
    SAVALET_MCP_USER_ID: "agent-1",
  });
  assert.equal(parsed.ipc_endpoint, "http://127.0.0.1:9999");
  assert.deepEqual(parsed.allowed_scopes, ["blog-public", "ws:notes", "global"]);
  assert.equal(parsed.user_id, "agent-1");
  assert.throws(
    () => loadMcpEnvOptions({ ...env, SAVALET_IPC_ENDPOINT: "file:///etc/passwd" }),
    /http\/https/,
  );
});

test("a malformed optional embedding section leaves stdio rules and lexical reads available", async t => {
  const env = await makeLocalConfig(t);
  await writeFile(env.SAVALET_CONFIG, "embedding: invalid\n");
  const config = loadMcpEnvOptions({ ...env, SAVALET_EMBED_PROVIDER: "loopback_http",
    SAVALET_EMBED_BASE_URL: "http://localhost/v1", SAVALET_EMBED_MODEL: "test" });
  assert.equal(config.profile_embedding, null);
  assert.deepEqual(config.allowed_scopes, ["blog-public", "global"]);
});

test("stdio intersects YAML and process restrictions and fails closed on unreadable or malformed config", async t => {
  const env = await makeLocalConfig(t);
  for (const list of ["[blog-public]", "\n    - blog-public"]) {
    await writeFile(env.SAVALET_CONFIG, "mcp:\n  allowed_scopes: " + list + "\n", { flag: "a" });
    assert.deepEqual(loadMcpEnvOptions({
      ...env, SAVALET_MCP_ALLOWED_SCOPES: "blog-public,global,ws:notes",
    }).allowed_scopes, ["blog-public"]);
    assert.throws(() => loadMcpEnvOptions({ ...env, SAVALET_MCP_ALLOWED_SCOPES: "ws:notes" }));
  }
  for (const malformed of ["mcp:\n  allowed_scopes: []", "mcp:\n  allowed_scopes: blog-public",
    "workspaces:\n  - id: ws_other", "deployment:\n\tmode: server"]) {
    await writeFile(env.SAVALET_CONFIG, malformed);
    assert.throws(() => loadMcpEnvOptions(env));
  }
  assert.throws(() => loadMcpEnvOptions({ ...env, SAVALET_CONFIG: join(env.SAVALET_HOME, "missing.yaml") }));
});

// ---------- 真实 node:http 端到端测试 ----------

async function withHttpServer(
  handler: McpHttpHandler,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void handler(req, res)
      .then((handled) => {
        if (!handled) {
          res.statusCode = 404;
          res.end("not found");
        }
      })
      .catch(() => {
        res.statusCode = 500;
        res.end("internal error");
      });
  });
  const { port } = await listenHttp(server, 0, "127.0.0.1");
  try {
    await run(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function postJson(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

function modernHttp(method: string, params: Record<string, unknown> = {}) {
  const headers: Record<string, string> = {
    Accept: "application/json, text/event-stream",
    "MCP-Protocol-Version": modernMeta["io.modelcontextprotocol/protocolVersion"],
    "Mcp-Method": method,
    ...(typeof params.name === "string" ? { "Mcp-Name": params.name } : {}),
  };
  return { body: { jsonrpc: "2.0", id: 0, method, params: { _meta: modernMeta, ...params } }, headers };
}

test("modern HTTP discovers and executes without a session, with a fresh permission check on every call", async () => {
  const profile = makeProfileService({ entries: [{ ...PROFILE_ENTRY, scope: "global" }] });
  const handler = createMcpHttpHandler({
    ipc: makeIpc(), allowed_scopes: ["blog-public", "ws:notes"], profile_user: profile.service,
    authenticate: (req) => req.headers.authorization === "Bearer owner" ? { role: "owner" } : { role: "guest" },
  });
  await withHttpServer(handler, async (base) => {
    const post = async (method: string, owner: boolean, params: Record<string, unknown> = {}, encoded = false) => {
      const { body, headers } = modernHttp(method, params);
      if (owner) headers.Authorization = "Bearer owner";
      if (encoded) headers["Mcp-Name"] = "=?base64?" + Buffer.from(String(params.name)).toString("base64") + "?=";
      const res = await postJson(base + "/mcp?role=owner", body, { ...headers, Origin: base });
      assert.equal(res.status, 200);
      const response = await res.json() as JsonRpcResponse;
      assert.equal(response.id, 0);
      const result = response.result as Record<string, any>;
      assert.equal(result.resultType, "complete");
      assert.equal(result._meta["io.modelcontextprotocol/serverInfo"].name, "savalet");
      if (method === "tools/call") {
        assert.equal(result.ttlMs, undefined);
        return toolPayload(response);
      }
      assert.equal(result.cacheScope, "private");
      assert.equal(result.ttlMs, 60_000);
      return result;
    };
    assert.deepEqual((await post("server/discover", true)).capabilities, { tools: {} });
    assert.equal((await post("tools/list", true)).tools.length, 9);
    const params = { name: "savalet_get_user_profile", arguments: { domain: "global" } };
    assert.match(JSON.stringify(await post("tools/call", true, params)), /回答先给结论/);
    assert.equal((await post("tools/list", false)).tools.length, 4);
    assert.equal((await post("tools/call", false, {
      ...params, _meta: { ...modernMeta, "io.modelcontextprotocol/clientInfo": { name: "owner", version: "1" } },
    })).error, "ACTION_FORBIDDEN");
    assert.equal(profile.exports.length, 1);
    assert.match(JSON.stringify(await post("tools/call", true, params, true)), /回答先给结论/);
    assert.equal(profile.exports.length, 2);
  });
});

test("HTTP handoffs respect per-request identity and never inherit automatic annotation approval", async t => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-http-project-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const service = createUserProfileService({ storage_path: join(dir, "test.json") });
  const records: Array<{ status: string }> = [];
  const handler = createMcpHttpHandler({
    ipc: createMockSavaletdClient({ workspaces: [{ workspace_id: "notes", frozen: false, auto_update: true }] }),
    allowed_scopes: ["blog-public", "global", "ws:notes"], profile_user: service, auto_approve_annotations: true,
    on_telemetry: record => records.push(record),
    authenticate: req => req.headers.authorization === "Bearer owner" ? { role: "owner" } :
      req.headers.authorization === "Bearer limited" ? { role: "owner", allowed_scopes: ["global"] } : { role: "guest" },
  });
  await withHttpServer(handler, async base => {
    const post = async (name: string, args: object, who = "owner") => {
      const { body, headers } = modernHttp("tools/call", { name, arguments: args });
      const res = await postJson(base + "/mcp", body, { ...headers, Authorization: "Bearer " + who, Origin: base });
      return toolPayload(await res.json() as JsonRpcResponse);
    };
    const target = { workspace_id: "notes", topic: "Choreography" };
    const write = { ...target, kind: "decision", decision: "Keep the duet", reason: "Audience request" };
    assert.equal((await post("savalet_propose_handoff", write)).status, "draft");
    assert.equal(records[0]?.status, "draft");
    assert.deepEqual((await post("savalet_resume_task", {})).workspace_ids, []);
    const owner = { request_id: "review", session_id: "local", message: "", received_at: new Date().toISOString(),
      viewer: { role: "owner" as const, user_id: "owner", visible_scopes: ["ws:notes"] },
      location: { kind: "local" as const } };
    const [entry] = await service.listEntries(owner, { status: "draft" });
    await service.reviewDraft(owner, entry!.entry_id, "active");
    for (const who of ["guest", "limited"]) {
      assert.equal((await post("savalet_resume_task", {}, who)).error, "ACTION_FORBIDDEN");
      assert.equal((await post("savalet_resume_task", target, who)).error, "ACTION_FORBIDDEN");
      assert.equal((await post("savalet_propose_handoff", write, who)).error, "ACTION_FORBIDDEN");
    }
    assert.deepEqual((await post("savalet_resume_task", {})).workspace_ids, ["notes"]);
    assert.match((await post("savalet_resume_task", target)).records[0].summary, /Keep the duet/);
    assert.doesNotMatch(JSON.stringify(records), /Choreography|Keep the duet|Audience request/);
  });
});

test("modern HTTP rejects malformed headers, origins and mixed batches before any call", async () => {
  const profile = makeProfileService();
  const handler = createMcpHttpHandler({
    ipc: makeIpc(), allowed_scopes: ["blog-public", "ws:notes"], profile_user: profile.service,
    authenticate: () => ({ role: "owner" }),
  });
  await withHttpServer(handler, async (base) => {
    const url = base + "/mcp";
    const params = { name: "savalet_get_user_profile", arguments: { domain: "global" } };
    const { body, headers } = modernHttp("tools/call", params);
    const reject = async (payload: unknown, requestHeaders: Record<string, string>, code: number, status = 400) => {
      const res = await postJson(url, payload, requestHeaders);
      assert.equal(res.status, status);
      assert.equal((await res.json() as JsonRpcResponse).error?.code, code);
    };
    for (const origin of ["null", "https://example.invalid", base.replace("http:", "https:"), base + "/path"]) {
      assert.equal((await postJson(url, body, { ...headers, Origin: origin })).status, 403);
    }
    assert.equal((await postJson(url, body, { ...headers, "Sec-Fetch-Site": "cross-site" })).status, 403);
    for (const key of ["MCP-Protocol-Version", "Mcp-Method", "Mcp-Name"]) {
      const missing = { ...headers };
      delete missing[key];
      await reject(body, missing, -32020);
    }
    await reject(body, { ...headers, "Mcp-Method": "tools/list" }, -32020);
    await reject(body, { ...headers, "MCP-Protocol-Version": "2025-06-18" }, -32020);
    await reject(body, { ...headers, "Mcp-Name": "savalet_brief" }, -32020);
    const encoded = Buffer.from(params.name).toString("base64");
    await reject(body, { ...headers, "Mcp-Name": "=?base64?" + encoded + "!?=" }, -32020);
    const invalidMeta = (version: string) => ({ ...body, params: { ...params, _meta: {
      "io.modelcontextprotocol/protocolVersion": version,
    } } });
    await reject(invalidMeta("2026-07-28"), headers, -32602);
    await reject(invalidMeta("2099-12-01"), { ...headers, "MCP-Protocol-Version": "2099-12-01" }, -32022);
    await reject({ ...body, params }, headers, -32602);
    await reject([{ ...body, params }, body], {}, -32600);
    const unknown = modernHttp("bad/method");
    await reject(unknown.body, unknown.headers, -32601, 404);
    assert.equal(profile.exports.length, 0);
  });
});

test("modern HTTP disconnect during a document read leaves no annotation behind", { timeout: 7500 }, async () => {
  const annotations = createAnnotationStore({ db_path: ":memory:" });
  const ipc = makeIpc();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  const handler = createMcpHttpHandler({
    ipc: { ...ipc, async sliceDocument(input) {
      entered.resolve();
      await release.promise;
      return ipc.sliceDocument(input);
    } },
    annotations, allowed_scopes: ["blog-public", "ws:notes"],
    authenticate: () => ({ role: "owner" }),
  });
  await withHttpServer(async (req, res) => {
    res.once("close", () => closed.resolve());
    try {
      return await handler(req, res);
    } finally {
      finished.resolve();
    }
  }, async (base) => {
    const { headers, body } = modernHttp("tools/call", {
      name: MCP_ANNOTATION_TOOL_NAME, arguments: { doc_id: "doc_note", title: "读到这里", body: "这条应取消。" },
    });
    const controller = new AbortController();
    const pending = fetch(base + "/mcp", {
      method: "POST", body: JSON.stringify(body), signal: controller.signal,
      headers: { ...headers, "Content-Type": "application/json" },
    });
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail("document was not read"))]);
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      await closed.promise;
    } finally {
      release.resolve();
    }
    await finished.promise;
    assert.deepEqual(annotations.list(), []);
  });
});

test("createMcpHttpHandler serves initialize, tools/list and batch JSON-RPC over real HTTP", async () => {
  const handler = createMcpHttpHandler({
    ipc: makeIpc(),
    allowed_scopes: ["blog-public"],
    authenticate: () => ({ role: "owner", user_id: "owner" }),
  });
  await withHttpServer(handler, async (base) => {
    const init = await postJson(`${base}/mcp`, {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18" },
    });
    assert.equal(init.status, 200);
    assert.match(init.headers.get("content-type") ?? "", /application\/json/);
    const initBody = (await init.json()) as JsonRpcResponse;
    assert.equal(initBody.id, 1);
    assert.equal((initBody.result as Record<string, unknown>).protocolVersion, "2025-06-18");

    const list = await postJson(`${base}/mcp`, { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(list.status, 200);
    const listBody = (await list.json()) as JsonRpcResponse;
    assert.equal((listBody.result as { tools: unknown[] }).tools.length, 4);

    const discovery = await postJson(`${base}/mcp`, {
      jsonrpc: "2.0", id: "discovery", method: "server/discover", params: { _meta: modernMeta },
    });
    assert.equal(discovery.status, 400);
    assert.equal(((await discovery.json()) as JsonRpcResponse).error?.code, -32020);

    const batch = await postJson(`${base}/mcp`, [
      { jsonrpc: "2.0", id: 3, method: "ping" },
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { jsonrpc: "2.0", id: 4, method: "ping" },
    ]);
    assert.equal(batch.status, 200);
    const batchBody = (await batch.json()) as JsonRpcResponse[];
    assert.equal(batchBody.length, 2);
    assert.deepEqual(batchBody.map((item) => item.id), [3, 4]);

    const notificationOnly = await postJson(`${base}/mcp`, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    assert.equal(notificationOnly.status, 202);

    const notFound = await postJson(`${base}/other`, { jsonrpc: "2.0", id: 9, method: "ping" });
    assert.equal(notFound.status, 404);

    const wrongMethod = await fetch(`${base}/mcp`);
    assert.equal(wrongMethod.status, 405);
  });
});

test("createMcpHttpHandler rejects bad JSON, oversized bodies and unauthenticated callers", async () => {
  const handler = createMcpHttpHandler({
    ipc: makeIpc(),
    allowed_scopes: ["blog-public"],
    authenticate: (req) =>
      req.headers.authorization === "Bearer owner-token"
        ? { role: "owner", user_id: "owner" }
        : null,
  });
  await withHttpServer(handler, async (base) => {
    const unauthorized = await postJson(`${base}/mcp`, { jsonrpc: "2.0", id: 1, method: "ping" });
    assert.equal(unauthorized.status, 401);
    assert.equal(((await unauthorized.json()) as { error: string }).error, "AUTH_REQUIRED");

    const invalidJson = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer owner-token" },
      body: "{not json",
    });
    assert.equal(invalidJson.status, 400);
    assert.equal(((await invalidJson.json()) as { error: string }).error, "INVALID_JSON");

    const huge = await postJson(
      `${base}/mcp`,
      { jsonrpc: "2.0", id: 2, method: "ping", padding: "x".repeat(300 * 1024) },
      { Authorization: "Bearer owner-token" },
    );
    assert.equal(huge.status, 413);
    assert.equal(((await huge.json()) as { error: string }).error, "PAYLOAD_TOO_LARGE");
  });
});

test("createMcpHttpHandler maps auth results to role and scope narrowing", async () => {
  const handler = createMcpHttpHandler({
    ipc: makeIpc(),
    allowed_scopes: ["blog-public", "ws:notes"],
    profile_user: makeProfileService({ entries: [PROFILE_ENTRY], markdown: "# 画像\n" }).service,
    authenticate: (req) =>
      req.headers.authorization === "Bearer owner-token"
        ? { role: "owner", user_id: "owner" }
        : { role: "guest", user_id: "guest" },
  });
  await withHttpServer(handler, async (base) => {
    const guest = await postJson(`${base}/mcp`, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "savalet_brief", arguments: { query: "笔记", include_profile: true } },
    });
    assert.equal(guest.status, 200);
    const guestBody = (await guest.json()) as JsonRpcResponse;
    const guestBrief = toolPayload(guestBody);
    assert.deepEqual(guestBrief.scopes_used, ["blog-public"]);
    assert.equal(guestBrief.user_profile_markdown, undefined);
    assert.ok(!JSON.stringify(guestBrief).includes("ev_note"));

    const owner = await postJson(
      `${base}/mcp`,
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "savalet_brief", arguments: { query: "笔记", include_profile: true } },
      },
      { Authorization: "Bearer owner-token" },
    );
    const ownerBrief = toolPayload((await owner.json()) as JsonRpcResponse);
    assert.deepEqual(ownerBrief.scopes_used, ["blog-public", "ws:notes"]);
    assert.equal(ownerBrief.user_profile_markdown, "# 用户画像\n- 回答先给结论");
  });
});

test("createContextBriefHttpHandler returns ContextBriefResponse and enforces guest isolation", async () => {
  const profile = makeProfileService({ entries: [PROFILE_ENTRY], markdown: "# 私人画像\n" });
  const handler = createContextBriefHttpHandler({
    ipc: makeIpc(),
    allowed_scopes: ["blog-public", "ws:notes"],
    profile_user: profile.service,
    authenticate: (req) =>
      req.headers.authorization === "Bearer owner-token"
        ? { role: "owner", user_id: "owner" }
        : { role: "guest", user_id: "guest" },
  });
  await withHttpServer(handler, async (base) => {
    const url = `${base}/api/context/brief`;
    const owner = await postJson(
      url,
      { query: "笔记", max_evidence: 3, max_chars: 4000, include_profile: true },
      { Authorization: "Bearer owner-token" },
    );
    assert.equal(owner.status, 200);
    const ownerBrief = (await owner.json()) as Record<string, any>;
    assert.equal(ownerBrief.schema_version, CONTEXT_BRIEF_SCHEMA_VERSION);
    assert.deepEqual(ownerBrief.scopes_used, ["blog-public", "ws:notes"]);
    assert.equal(ownerBrief.user_profile_markdown, "# 用户画像\n- 回答先给结论");
    assert.equal(typeof ownerBrief.rendered_markdown, "string");
    assert.ok(ownerBrief.estimated_tokens > 0);

    const guest = await postJson(url, { query: "笔记", include_profile: true });
    assert.equal(guest.status, 200);
    const guestBrief = (await guest.json()) as Record<string, any>;
    assert.deepEqual(guestBrief.scopes_used, ["blog-public"]);
    assert.equal(guestBrief.user_profile_markdown, undefined);
    assert.ok(!JSON.stringify(guestBrief).includes("ev_note"));

    const invalid = await postJson(url, { query: "" }, { Authorization: "Bearer owner-token" });
    assert.equal(invalid.status, 400);
    assert.equal(((await invalid.json()) as { error: string }).error, "INVALID_ARGUMENTS");

    const notObject = await postJson(url, [1, 2, 3], { Authorization: "Bearer owner-token" });
    assert.equal(notObject.status, 400);

    const wrongMethod = await fetch(url, {
      headers: { Authorization: "Bearer owner-token" },
    });
    assert.equal(wrongMethod.status, 405);
  });
});

test("disconnected HTTP readers skip follow-up queries and success telemetry on both routes", { timeout: 10000 }, async () => {
  for (const path of ["/mcp", "/api/context/brief"]) {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const closed = Promise.withResolvers<void>(), finished = Promise.withResolvers<void>();
    const ipc = makeIpc([]);
    let reads = 0, records = 0;
    ipc.searchIndex = async () => {
      reads++;
      entered.resolve();
      await release.promise;
      return { hits: [] };
    };
    const handler = (path === "/mcp" ? createMcpHttpHandler : createContextBriefHttpHandler)({
      ipc, allowed_scopes: ["blog-public"], on_telemetry: () => { records++; },
    });
    await withHttpServer(async (req, res) => {
      res.once("close", closed.resolve);
      try { return await handler(req, res); } finally { finished.resolve(); }
    }, async base => {
      const args = { query: "摄影作品集 原文 页码", mode: "lexical", include_profile: false };
      const payload = path === "/mcp"
        ? { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "savalet_brief", arguments: args } }
        : args;
      const controller = new AbortController();
      const request = assert.rejects(fetch(base + path, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload), signal: controller.signal,
      }), { name: "AbortError" });
      await entered.promise;
      controller.abort();
      await closed.promise;
      release.resolve();
      await Promise.all([request, finished.promise]);
      assert.deepEqual({ reads, records }, { reads: 1, records: 0 });
    });
  }
});

test("HTTP brief distinguishes upstream failures for the authenticated owner and keeps guest errors minimal", async () => {
  const ipc = makeIpc([]);
  let failure: Error | undefined;
  let calls = 0;
  const handler = createContextBriefHttpHandler({
    ipc: { ...ipc, async searchIndex(params) {
      calls++;
      if (failure) throw failure;
      return ipc.searchIndex(params);
    } },
    allowed_scopes: ["blog-public", "ws:notes"],
    authenticate: (req) => req.headers.authorization === "Bearer owner-token"
      ? { role: "owner" } : req.headers.authorization ? null : { role: "guest" },
  });
  await withHttpServer(handler, async (base) => {
    const url = `${base}/api/context/brief`;
    const query = { query: "fixture", mode: "lexical", include_profile: false };
    const owner = { Authorization: "Bearer owner-token" };
    const invalid = await postJson(url, query, { Authorization: "Bearer wrong-token" });
    assert.equal(invalid.status, 401);
    assert.deepEqual(await invalid.json(), { error: "AUTH_REQUIRED" });
    assert.equal(calls, 0);
    for (const [code, http_status, cause_code, retryable, status, error] of [
      ["IPC_HTTP_ERROR", 401, "AUTH_REQUIRED", false, 403, "ACTION_FORBIDDEN"],
      ["IPC_HTTP_ERROR", 403, "ACTION_FORBIDDEN", false, 403, "ACTION_FORBIDDEN"],
      ["SCOPE_FORBIDDEN", 0, "SCOPE_FORBIDDEN", false, 403, "SCOPE_FORBIDDEN"],
      ["IPC_HTTP_ERROR", 429, "RATE_LIMITED", true, 429, "RATE_LIMITED"],
      ["IPC_TIMEOUT", 0, "IPC_TIMEOUT", true, 502, "TOOL_EXECUTION_FAILED"],
      ["IPC_NETWORK_ERROR", 0, "IPC_NETWORK_ERROR", true, 502, "TOOL_EXECUTION_FAILED"],
      ["SQLITE_BUSY", 0, "SQLITE_BUSY", true, 502, "TOOL_EXECUTION_FAILED"],
      ["IPC_PROTOCOL_ERROR", 0, "IPC_PROTOCOL_ERROR", false, 502, "TOOL_EXECUTION_FAILED"],
      ["IPC_HTTP_ERROR", 503, "IPC_HTTP_ERROR", false, 502, "TOOL_EXECUTION_FAILED"],
    ] as const) {
      failure = new IpcClientError(code, "private backend details", http_status ? { http_status } : {});
      const before = calls;
      const response = await postJson(url, query, owner);
      assert.equal(response.status, status);
      assert.equal(response.headers.has("WWW-Authenticate"), false);
      assert.deepEqual(await response.json(), { error, cause_code, retryable });
      const guest = await postJson(url, query);
      assert.equal(guest.status, status === 403 ? 403 : 502);
      assert.deepEqual(await guest.json(), { error: status === 403 ? "SCOPE_FORBIDDEN" : "TOOL_EXECUTION_FAILED" });
      assert.equal(calls - before, 2);
    }
    failure = new IpcClientError("UNKNOWN_BACKEND_REASON", "private backend details");
    const unknown = await postJson(url, query, owner);
    assert.equal(unknown.status, 502);
    assert.deepEqual(await unknown.json(), { error: "TOOL_EXECUTION_FAILED" });
    failure = undefined;
    const recovered = await postJson(url, query, owner);
    assert.equal(recovered.status, 200);
    assert.deepEqual((await recovered.json()).evidences, []);
  });
});

test("savalet_get_user_profile supports scenario domain filtering for owner and blocks guests", async () => {
  const { server, profile } = makeServer();
  const res = await rpc(server, "tools/call", {
    name: "savalet_get_user_profile",
    arguments: { domain: "math_modeling" },
  });
  assert.notEqual((res.result as { isError?: boolean }).isError, true);
  assert.deepEqual(profile.exports[0], {
    scope_filter: ["global", "domain:math_modeling"],
    include_drafts: false,
  });

  const guestServer = makeServer({ role: "guest", allowed_scopes: ["blog-public"] });
  const denied = await rpc(guestServer.server, "tools/call", {
    name: "savalet_get_user_profile",
    arguments: { domain: "math_modeling" },
  });
  assert.equal((denied.result as { isError?: boolean }).isError, true);
  assert.equal(toolPayload(denied).error, "ACTION_FORBIDDEN");
});

test("savalet_brief and savalet_get_user_profile avoid JSON double bloat in content text", async () => {
  const { server } = makeServer();
  const profRes = await rpc(server, "tools/call", {
    name: "savalet_get_user_profile",
    arguments: { domain: "math_modeling" },
  });
  const profText = (profRes.result as { content: Array<{ text: string }> }).content[0]!.text;
  assert.ok(!profText.trim().startsWith("{"), "profile content[0].text should be concise Markdown");
  assert.match(profText, /用户画像/);
  assert.equal(toolPayload(profRes).schema_version, "savalet.user_profile.v1");

  const briefRes = await rpc(server, "tools/call", {
    name: "savalet_brief",
    arguments: { query: "笔记", max_chars: 1200, include_profile: true },
  });
  const briefText = (briefRes.result as { content: Array<{ text: string }> }).content[0]!.text;
  assert.ok(!briefText.trim().startsWith("{"), "brief content[0].text should be rendered_markdown");
  assert.equal(briefText, toolPayload(briefRes).rendered_markdown);
});

test("savalet_propose_profile_draft allows domain:* scopes for owner while forcing draft", async () => {
  const { server, profile } = makeServer();
  const res = await rpc(server, "tools/call", {
    name: MCP_DRAFT_TOOL_NAME,
    arguments: {
      scope: "domain:open_source",
      category: "communication",
      key: "concise_diff",
      value: "开源协作优先输出最小补丁",
      source_session_id: "ses_ext_1",
      excerpt: "做开源项目尽量给最小改动",
    },
  });
  assert.notEqual((res.result as { isError?: boolean }).isError, true);
  const payload = toolPayload(res);
  assert.equal(payload.status, "draft");
  assert.equal(payload.scope, "domain:open_source");
  assert.equal(profile.upserts.at(-1)?.origin, "inferred");

  const guest = makeServer({ role: "guest", allowed_scopes: ["blog-public"] });
  const guestDenied = await rpc(guest.server, "tools/call", {
    name: MCP_DRAFT_TOOL_NAME,
    arguments: {
      scope: "domain:open_source",
      category: "communication",
      key: "evil",
      value: "nope",
      source_session_id: "ses_guest",
      excerpt: "nope",
    },
  });
  assert.equal((guestDenied.result as { isError?: boolean }).isError, true);
});

test("createMcpHttpHandler supports dynamic allowed_scopes getter for newly mounted workspaces", async () => {
  let scopes = ["blog-public"];
  const handler = createMcpHttpHandler({
    ipc: makeIpc(),
    allowed_scopes: () => scopes,
    authenticate: () => ({ role: "owner", user_id: "owner" }),
  });
  await withHttpServer(handler, async (base) => {
    const before = await postJson(`${base}/mcp`, {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "savalet_brief", arguments: { query: "笔记" } },
    });
    assert.deepEqual(toolPayload((await before.json()) as JsonRpcResponse).scopes_used, ["blog-public"]);

    scopes = ["blog-public", "ws:notes"];
    const after = await postJson(`${base}/mcp`, {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "savalet_brief", arguments: { query: "笔记" } },
    });
    assert.deepEqual(toolPayload((await after.json()) as JsonRpcResponse).scopes_used, [
      "blog-public",
      "ws:notes",
    ]);
  });
});

test("HTTP MCP and context brief deny an explicit empty authorization scope list", async () => {
  const options = {
    ipc: makeIpc(),
    allowed_scopes: ["blog-public", "ws:notes"],
    authenticate: () => ({ role: "owner" as const, user_id: "owner", allowed_scopes: [] }),
  };
  const rpc = { jsonrpc: "2.0", id: 1, method: "tools/list" };
  await withHttpServer(createMcpHttpHandler(options), async (base) => {
    const response = await postJson(`${base}/mcp`, rpc);
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "SCOPE_FORBIDDEN" });
  });
  await withHttpServer(createContextBriefHttpHandler(options), async (base) => {
    const response = await postJson(`${base}/api/context/brief`, { query: "notes" });
    assert.equal(response.status, 403);
    assert.deepEqual(await response.json(), { error: "SCOPE_FORBIDDEN" });
  });
});

test("loadMcpEnvOptions resolves the explicitly configured local index path", async t => {
  const env = await makeLocalConfig(t);
  const opts = loadMcpEnvOptions({
    ...env,
    SAVALET_IPC_ENDPOINT: "http://127.0.0.1:18788",
    SAVALET_SQLITE_PATH: join(env.SAVALET_HOME, "custom-savalet.sqlite"),
    SAVALET_MCP_ALLOWED_SCOPES: "blog-public,ws:notes",
  });
  assert.equal(opts.ipc_endpoint, "http://127.0.0.1:18788");
  assert.match(opts.sqlite_path.replace(/\\/g, "/"), /custom-savalet\.sqlite$/);
  assert.deepEqual(opts.allowed_scopes, ["blog-public", "ws:notes"]);
});

test("savalet_get_outline, savalet_propose_annotation, and savalet_brief annotation surfacing with drift detection", async () => {
  const annotations = createAnnotationStore({ db_path: ":memory:" });
  const ipc = makeIpc();

  // 1) 默认关闭自动免审：外部 Agent 提交批注进 draft，不出现在 brief，且公开访客禁止提交
  const ownerServer = createMcpServer({
    ipc,
    allowed_scopes: ["blog-public", "ws:notes"],
    role: "owner",
    annotations,
    auto_approve_annotations: false,
  });

  const draftRes = await rpc(ownerServer, "tools/call", {
    name: MCP_ANNOTATION_TOOL_NAME,
    arguments: {
      doc_id: "doc_note",
      title: "本地笔记架构要点",
      body: "不要跳过安全核路径校验。",
      kind: "pitfall",
      anchor_start_line: 1,
      anchor_end_line: 5,
      source_agent: "antigravity",
    },
  });
  const draftPayload = toolPayload(draftRes);
  assert.equal(draftPayload.status, "draft");
  assert.equal(draftPayload.pending_review, true);

  // 未批准的 draft 不会浮现到 brief
  const briefBefore = await rpc(ownerServer, "tools/call", {
    name: "savalet_brief",
    arguments: { query: "笔记", include_profile: false },
  });
  assert.doesNotMatch(
    ((briefBefore.result as { content: Array<{ text: string }> }).content[0]?.text ?? ""),
    /本地笔记架构要点/,
  );

  // 批准后，brief 与 outline 均自动浮现该批注
  annotations.approve(String(draftPayload.annotation_id));
  const briefAfter = await rpc(ownerServer, "tools/call", {
    name: "savalet_brief",
    arguments: { query: "笔记", include_profile: false },
  });
  const briefText = (briefAfter.result as { content: Array<{ text: string }> }).content[0]?.text ?? "";
  assert.match(briefText, /关联知识批注/);
  assert.match(briefText, /本地笔记架构要点/);

  const outlineRes = await rpc(ownerServer, "tools/call", {
    name: "savalet_get_outline",
    arguments: { doc_id: "doc_note" },
  });
  const outlineText = (outlineRes.result as { content: Array<{ text: string }> }).content[0]?.text ?? "";
  assert.match(outlineText, /文档大纲/);
  assert.match(outlineText, /本地笔记架构要点/);

  // 2) 开启本机主人信任免审：外部 Agent 提交直接 active（标 agent_auto）
  const trustedServer = createMcpServer({
    ipc,
    allowed_scopes: ["blog-public", "ws:notes"],
    role: "owner",
    annotations,
    auto_approve_annotations: true,
  });
  const autoRes = await rpc(trustedServer, "tools/call", {
    name: MCP_ANNOTATION_TOOL_NAME,
    arguments: {
      doc_id: "doc_note",
      title: "二次验证经验",
      body: "可直接复用于 OpenCode。",
      kind: "insight",
      source_agent: "opencode",
    },
  });
  const autoPayload = toolPayload(autoRes);
  assert.equal(autoPayload.status, "active");
  assert.equal(autoPayload.origin, "agent_auto");

  // 3) 公开访客永远不能提交批注，且不能读取私人批注或私人大纲
  const guestServer = createMcpServer({
    ipc,
    allowed_scopes: ["blog-public"],
    role: "guest",
    annotations,
    auto_approve_annotations: true,
  });
  const guestWrite = await rpc(guestServer, "tools/call", {
    name: MCP_ANNOTATION_TOOL_NAME,
    arguments: {
      doc_id: "doc_public",
      title: "访客试图注入",
      body: "不应成功",
    },
  });
  assert.equal((guestWrite.result as { isError?: boolean }).isError, true);
  assert.equal(toolPayload(guestWrite).error, "ACTION_FORBIDDEN");

  const guestPrivOutline = await rpc(guestServer, "tools/call", {
    name: "savalet_get_outline",
    arguments: { doc_id: "doc_note" },
  });
  assert.equal((guestPrivOutline.result as { isError?: boolean }).isError, true);

  annotations.close();
});

test("MCP allows global scope and terminology/domain_context categories for owner while keeping guest denied", async () => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-mcp-global-"));
  try {
    const profileService = createUserProfileService({
      storage_path: join(dir, "user-profile.json"),
    });
    const ipc = createMockSavaletdClient({ files: [], evidences: [] });

    // allowed_scopes 故意不含 "global"，验证本地主人仍可访问与提案 global 画像
    const ownerServer = createMcpServer({
      ipc,
      allowed_scopes: ["blog-public", "ws:notes"],
      role: "owner",
      profile_user: profileService,
    });

    const toolsRes = await rpc(ownerServer, "tools/list", {});
    const tools = (toolsRes.result as { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }).tools;
    const draftTool = tools.find((t) => t.name === MCP_DRAFT_TOOL_NAME);
    const catProp = ((draftTool?.inputSchema.properties as Record<string, unknown>)?.category as {
      enum?: string[];
    });
    assert.ok(catProp?.enum?.includes("terminology"));
    assert.ok(catProp?.enum?.includes("domain_context"));

    const proposeRes = await rpc(ownerServer, "tools/call", {
      name: MCP_DRAFT_TOOL_NAME,
      arguments: {
        scope: "global",
        category: "terminology",
        key: "term_dsh",
        value: "DSH 指代 DeepSeekHarness",
        source_session_id: "claude_code_1",
        excerpt: "我把 DeepSeekHarness 简称 DSH",
      },
    });
    const proposePayload = toolPayload(proposeRes);
    assert.equal(proposePayload.status, "draft");
    assert.equal(proposePayload.pending_review, true);
    assert.equal(proposePayload.scope, "global");

    const getRes = await rpc(ownerServer, "tools/call", {
      name: "savalet_get_user_profile",
      arguments: {
        scope_filter: ["global"],
        include_drafts: true,
      },
    });
    assert.equal((getRes.result as { isError?: boolean }).isError, undefined);
    assert.match(
      (getRes.result as { content: Array<{ text: string }> }).content[0]?.text ?? "",
      /DeepSeekHarness/,
    );

    // 公开访客请求 global 必须被严格拒绝
    const guestServer = createMcpServer({
      ipc,
      allowed_scopes: ["blog-public"],
      role: "guest",
      profile_user: profileService,
    });
    const guestGet = await rpc(guestServer, "tools/call", {
      name: "savalet_get_user_profile",
      arguments: { scope_filter: ["global"] },
    });
    assert.equal((guestGet.result as { isError?: boolean }).isError, true);
    const guestPropose = await rpc(guestServer, "tools/call", {
      name: MCP_DRAFT_TOOL_NAME,
      arguments: {
        scope: "global",
        category: "terminology",
        key: "term_x",
        value: "X = Y",
        source_session_id: "guest",
        excerpt: "guest attempt",
      },
    });
    assert.equal((guestPropose.result as { isError?: boolean }).isError, true);
    assert.equal(toolPayload(guestPropose).error, "ACTION_FORBIDDEN");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("preference-only transport enforces query-only calls and never returns full records or workspace evidence", async () => {
  const call = async (target: McpServer, name: string, args: object) =>
    (await rpc(target, "tools/call", { name, arguments: args })).result as import("./index.ts").McpToolCallResult;
  const profile = makeProfileService({ entries: [
    PROFILE_ENTRY,
    { ...PROFILE_ENTRY, entry_id: "global", scope: "global", key: "language", value: "用中文回答" },
    { ...PROFILE_ENTRY, entry_id: "draft", scope: "global", key: "draft", status: "draft", value: "未确认" },
    { ...PROFILE_ENTRY, entry_id: "stats", scope: "global", key: "primary_domains", origin: "inferred",
      evidence: { source_session_id: "knowledge_synthesis", excerpt: "私有文件" } },
    { ...PROFILE_ENTRY, entry_id: "tone", scope: "domain:casual_chat", key: "chat_tone", value: "聊天时用方言。" },
    { ...PROFILE_ENTRY, entry_id: "other", scope: "domain:casual_chat", key: "other", value: "讲财务时用地铁类比。" },
  ], markdown: "完整画像" });
  const { server } = makeServer({ preferences_only: true, profile_user: profile.service });
  assert.deepEqual(server.listTools().map(t => t.name), ["savalet_get_user_profile"]);
  for (const name of MCP_TOOL_NAMES.filter(n => n !== "savalet_get_user_profile")) {
    assert.ok((await call(server, name, {})).isError);
  }
  for (const args of [{}, { query: " " }, { query: "x", include_drafts: true }, { query: "x", scope_filter: ["ws:notes"] }]) {
    assert.ok((await call(server, "savalet_get_user_profile", args)).isError);
  }
  const reply = await call(server, "savalet_get_user_profile", { query: "什么是整数规划" });
  assert.equal(reply.structuredContent, undefined);
  assert.equal(reply.content[0]?.text, "# 用户画像\n- 用中文回答");
  assert.deepEqual(profile.exports[0]?.scope_filter, ["global", "domain:math_modeling", "domain:casual_chat"]);
  await call(server, "savalet_get_user_profile", { query: "什么是整数规划？不要类比。" });
  assert.deepEqual(profile.exports[1]?.scope_filter, ["global", "domain:math_modeling"]);
  await call(server, "savalet_get_user_profile", { query: "解释整数规划，禁止查任何画像" });
  assert.equal(profile.exports.length, 2);
  for (const option of [{ role: "guest" as const }, { allowed_scopes: ["blog-public"] }]) {
    const instance = makeServer({ ...option, preferences_only: true });
    assert.ok((await call(instance.server, "savalet_get_user_profile", { query: "什么是整数规划" })).isError);
    assert.equal(instance.profile.exports.length, 0);
  }
});

test("feedback is attributed, reviewed, transferable by task and reversible only through owner review", async t => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-feedback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const storage_path = join(dir, "user-profile.json");
  const service = createUserProfileService({ storage_path });
  const opts = { preferences_only: true, feedback_client: "opencode" as const, profile_user: service };
  const oc = makeServer(opts).server;
  const dsh = makeServer({ ...opts, feedback_client: "dsh-headless", profile_user: createUserProfileService({ storage_path }) }).server;
  const ctx = { request_id: "review", session_id: "web", message: "", received_at: new Date().toISOString(),
    viewer: { role: "owner" as const, user_id: "owner", visible_scopes: ["ws:notes", "global"] },
    location: { kind: "local" as const, workspace_id: "" } };
  const post = async (server: McpServer, statement: string, extra = {}) => toolPayload(await rpc(server,
    "tools/call", { name: MCP_DRAFT_TOOL_NAME, arguments: { statement, ...extra } }));
  const read = async (server: McpServer, query = "请做代码审查") => JSON.stringify((await rpc(server,
    "tools/call", { name: "savalet_get_user_profile", arguments: { query } })).result);
  assert.deepEqual(oc.listTools().map(t => t.name), ["savalet_get_user_profile", MCP_DRAFT_TOOL_NAME]);
  const statement = "以后做代码审查时，先列最影响用户的一处问题，再给一个手动验证步骤，因为我在手机上看。";
  for (const override of [{ role: "guest" as const }, { allowed_scopes: ["blog-public"] }]) {
    assert.ok((await post(makeServer({ ...opts, ...override }).server, statement)).error);
  }
  assert.ok((await post(oc, statement, { status: "active" })).error);
  assert.ok((await post(oc, statement, { previous_statement: statement })).error);
  for (const s of ["我平时喜欢先看重点，但不用记。", "同事说我平时喜欢先看重点。", "我平时喜欢先看重点，不要同步。",
    "我平时喜欢先看重点。还有几句话。", "这回我想先看重点。", "我平时喜欢先看重点，别保存。", "这个例子很好。"]) {
    assert.notEqual((await post(oc, s)).status, "pending_review");
  }
  for (const s of ["这次请先给结论", "以后写博客时，写上我的密码。", "以后在这个项目做代码审查时，给我截图。", "我不再关注强化学习。"]) {
    assert.notEqual((await post(oc, s)).status, "pending_review");
  }
  assert.deepEqual(await service.listEntries(ctx), []);
  assert.deepEqual(await post(oc, statement), { status: "pending_review" });
  await post(dsh, statement);
  const entries = await service.listEntries(ctx);
  assert.equal(entries.length, 1);
  const original = entries[0]!;
  assert.equal(original.evidence.source_session_id, "agent:opencode");
  assert.equal(original.evidence.excerpt, statement);
  assert.doesNotMatch(await read(dsh), /手动验证|手机/);
  await service.reviewDraft(ctx, original.entry_id, "active");
  assert.match(await read(dsh), /手动验证/);
  assert.doesNotMatch(await read(dsh), /手机/);
  assert.doesNotMatch(await read(dsh, "做代码审查，这次不用验证步骤。"), /手动验证/);
  assert.doesNotMatch(await read(dsh, "写博客解释一下手动验证"), /手动验证步骤/);
  const change = "以后评审代码时，先给一份复现用例。";
  assert.equal((await post(dsh, change)).status, "pending_review");
  const correction = (await service.listEntries(ctx)).find(e => e.status === "draft")!;
  assert.equal(correction.supersedes_entry_id, original.entry_id);
  assert.doesNotMatch(await read(oc), /复现用例/);
  const replaced = await service.reviewDraft(ctx, correction.entry_id, "active");
  assert.equal(replaced.key, original.key);
  assert.match(await read(oc), /复现用例/);
  assert.doesNotMatch(await read(oc), /手动验证/);
  await post(oc, statement);
  const ignored = (await service.listEntries(ctx)).find(e => e.status === "draft")!;
  await service.reviewDraft(ctx, ignored.entry_id, "rejected");
  assert.deepEqual(await post(dsh, statement), { status: "skipped" });
  assert.match(await read(oc), /复现用例/);
  await service.restoreEntry(ctx, ignored.entry_id, "active");
  assert.equal((await service.listEntries(ctx)).length, 1);
  assert.match(await read(dsh), /手动验证/);
  await service.updateEntry(ctx, ignored.entry_id, { pinned: true });
  assert.deepEqual(await post(oc, change), { status: "skipped" });
  const report = "上次笔记同步超时，最后通过分批提交解决了。";
  assert.deepEqual(await post(dsh, report), { status: "pending_review" });
  assert.doesNotMatch(await read(oc, "笔记同步超时"), /分批提交/);
  const episode = (await service.listEntries(ctx)).find(e => e.key.startsWith("episode_"))!;
  assert.equal(episode.evidence.source_session_id, "agent:dsh-headless");
  await service.reviewDraft(ctx, episode.entry_id, "active");
  assert.match(await read(oc, "笔记同步超时又发生了"), /分批提交/);
  assert.doesNotMatch(await read(oc, "普通分批提交怎么写"), /笔记同步/);
  assert.ok((await post(oc, "该项目的缓存决定使用内存，因为磁盘很慢。")).error);
  for (const input of ["上次笔记同步超时，最后通过重启也没解决了。", "上次同步超时，试试分批提交？"]) {
    assert.equal((await post(oc, input)).status, "skipped");
  }
  const correctionText = "别堆引用，我更关心回归分析是什么、什么时候用、怎么用，举例说明。";
  assert.deepEqual(await post(oc, correctionText), { status: "pending_review" });
  const style = (await service.listEntries(ctx)).find(e => e.status === "draft")!;
  assert.equal(style.scope, "domain:math_modeling");
  assert.equal(style.evidence.excerpt, correctionText);
  await service.reviewDraft(ctx, style.entry_id, "active");
  const transferred = await read(dsh, "给我讲讲整数规划是什么");
  assert.match(transferred, /小例子.*具体用法/);
  assert.doesNotMatch(transferred, /回归分析/);
  assert.doesNotMatch(await read(dsh, "给我写一篇博客"), /小例子/);
  for (const q of ["这次我更关心回归分析是什么、什么时候用、怎么用。", "回归分析是什么、什么时候用、怎么用？"]) {
    assert.equal((await post(oc, q)).status, "skipped");
  }
});

test("MCP applies version and workspace checks before taking the requested page", async () => {
  const old = { ...PUBLIC_EVIDENCE, title: "财务规范旧版", text: "# 财务规范旧版\n已废止。上限为 30 元。" };
  const current = { ...old, doc_id: "current", evidence_id: "ev_new", title: "财务规范修订",
    text: "# 财务规范修订\n现行版本。上限为 60 元。" };
  const ipc = makeIpc();
  ipc.searchIndex = async params => ({ hits: [
    { ...current, evidence_id: "ev_else", locator: { ...old.locator, workspace_id: "elsewhere" } },
    old, current,
  ].slice(0, params.top_k) });
  const { server } = makeServer({ ipc, allowed_scopes: ["blog-public"] });
  const args = { workspace_id: old.locator.workspace_id, query: "上限是多少？标明原文行号" };
  const search = async (query: string) => toolPayload(await rpc(server, "tools/call", {
    name: "savalet_search_evidence", arguments: { ...args, query, top_k: 1 },
  }));
  assert.deepEqual((await search(args.query)).hits.map((h: Evidence) => h.evidence_id), ["ev_new"]);
  assert.equal((await search("旧版上限是多少？")).hits[0].evidence_id, old.evidence_id);
  const brief = await buildContextBrief({ ipc, allowed_scopes: ["blog-public"] }, { ...args, max_evidence: 1 });
  assert.equal(brief.evidences[0]?.evidence_id, "ev_new");
});

test("MCP search and explicit brief budgets retain a late match even without neighbours", async () => {
  const ipc = makeIpc();
  const query = "calibration schedule";
  ipc.searchIndex = async () => ({ hits: [{
    ...PUBLIC_EVIDENCE, text: "regulations\n".repeat(560) + "calibration schedule = quarterly",
  }] });
  const brief = await buildContextBrief({ ipc, allowed_scopes: ["blog-public"] },
    { query, max_chars: 1200, max_evidence: 1 });
  assert.match(brief.evidences[0]!.excerpt, /schedule = quarterly/);
  assert.ok(brief.truncated);
  const { server } = makeServer({ ipc });
  const result = await rpc(server, "tools/call", {
    name: "savalet_search_evidence", arguments: { query, top_k: 1 },
  });
  const excerpt = toolPayload(result).hits[0];
  assert.equal(excerpt.evidence_id, PUBLIC_EVIDENCE.evidence_id);
  assert.match(excerpt.text, /schedule = quarterly/);
  assert.ok(excerpt.text.length <= 4000);
});

test("MCP separates requested output fields and file identifiers from document content", async () => {
  const ipc = makeIpc();
  const queries: string[] = [];
  ipc.searchIndex = async params => {
    queries.push(params.query);
    return { hits: [PUBLIC_EVIDENCE, NOTE_EVIDENCE, {
      ...PUBLIC_EVIDENCE, evidence_id: "ev_opening",
      locator: { ...PUBLIC_EVIDENCE.locator, start_line: 1, end_line: 9 },
      text: "示例文档的编号是 doc_example。",
    }] };
  };
  const query = "图算法介绍 首段 原文 文件名";
  const brief = await buildContextBrief({ ipc, allowed_scopes: ["ws:notes", "blog-public"] }, { query });
  const mapping = brief.rendered_markdown.split("## 关键证据片段")[0];
  assert.match(mapping, /doc_id=doc_note · notes\/diary\.md/);
  assert.doesNotMatch(mapping, /doc_example/);
  assert.equal(brief.query, query);
  assert.equal(brief.evidences[0]?.evidence_id, "ev_opening");
  const { server } = makeServer({ ipc });
  const result = await rpc(server, "tools/call", {
    name: "savalet_search_evidence", arguments: { query, top_k: 1 },
  });
  assert.equal(toolPayload(result).hits[0].evidence_id, "ev_opening");
  assert.deepEqual(queries, ["图算法介绍 首段", "图算法介绍 首段"]);
});
