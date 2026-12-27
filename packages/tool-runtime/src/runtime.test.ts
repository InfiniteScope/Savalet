import assert from "node:assert/strict";
import test from "node:test";
import {
  IpcClientError,
  createMockSavaletdClient,
  type Evidence,
  type RequestContext,
  type SavaletdClient,
  type ToolResult,
} from "@savalet/contracts";
import { AuditTrail } from "@savalet/policy-core";
import {
  ToolRuntime,
  createCoreToolAdapters,
  createWebToolAdapters,
  registerCoreToolAdapters,
  sanitizeToolResult,
} from "./index.ts";

function guestCtx(): RequestContext {
  return {
    request_id: "req_t1",
    session_id: "ses_t1",
    message: "看看博客内容",
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "guest", user_id: "anon", visible_scopes: ["blog-public"] },
    location: { kind: "web", page_url: "https://infinitescope.site/blog" },
  };
}

function ownerCtx(): RequestContext {
  return {
    request_id: "req_t2",
    session_id: "ses_t2",
    message: "写笔记",
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:notes"] },
    location: { kind: "local", workspace_id: "ws_notes" },
  };
}

const PUBLIC_EVIDENCE: Evidence = {
  evidence_id: "ev_pub",
  doc_id: "d_pub",
  source_type: "article",
  source_id: "post_tarjan",
  title: "Tarjan 算法相关文章",
  locator: {
    workspace_id: "ws_blog",
    path: "content/blog/tarjan.md",
    start_line: 42,
    end_line: 68,
    url: "https://infinitescope.site/blog/tarjan",
  },
  text: "Tarjan 算法通过 dfn 与 low 数组求强连通分量。",
  content_version: "blake3:pub",
  visibility: "blog-public",
  score: 0.9,
};

const PRIVATE_EVIDENCE: Evidence = {
  evidence_id: "ev_priv",
  doc_id: "d_priv",
  source_type: "note",
  source_id: "note_diary",
  title: "私人日记",
  locator: {
    workspace_id: "ws_notes",
    path: "private/diary.md",
    start_line: 1,
    end_line: 5,
  },
  text: "这是只允许主人读取的私人日记。",
  content_version: "blake3:priv",
  visibility: "owner-private",
};

function makeIpc() {
  return createMockSavaletdClient({
    files: [
      {
        file_id: "fl_pub",
        doc_id: "d_pub",
        workspace_id: "ws_blog",
        rel_path: "content/blog/tarjan.md",
        mime: "text/markdown",
        size_bytes: 1200,
        content_hash: "blake3:pub",
        processing_depth: "deep-index",
        visibility: "blog-public",
        index_state: "indexed",
        source_updated_at: "2026-10-01T00:00:00Z",
        indexed_at: "2026-11-18T00:00:00Z",
        error_message: null,
      },
      {
        file_id: "fl_priv",
        doc_id: "d_priv",
        workspace_id: "ws_notes",
        rel_path: "private/diary.md",
        mime: "text/markdown",
        size_bytes: 300,
        content_hash: "blake3:priv",
        processing_depth: "deep-index",
        visibility: "owner-private",
        index_state: "indexed",
        source_updated_at: "2026-11-18T00:00:00Z",
        indexed_at: "2026-11-18T00:00:00Z",
        error_message: null,
      },
    ],
    changes: [
      {
        change_id: "chg_pub",
        workspace_id: "ws_blog",
        file_id: "fl_pub",
        rel_path: "content/blog/tarjan.md",
        change_type: "modified",
        old_hash: "blake3:old",
        new_hash: "blake3:pub",
        source_time: "2026-10-01T00:00:00Z",
        detected_at: "2026-11-18T00:00:00Z",
        visibility: "blog-public",
      },
      {
        change_id: "chg_priv",
        workspace_id: "ws_notes",
        file_id: "fl_priv",
        rel_path: "private/diary.md",
        change_type: "modified",
        old_hash: "blake3:old",
        new_hash: "blake3:priv",
        source_time: "2026-11-18T00:00:00Z",
        detected_at: "2026-11-18T00:00:00Z",
        visibility: "owner-private",
      },
    ],
    evidences: [PUBLIC_EVIDENCE, PRIVATE_EVIDENCE],
  });
}

test("tool runtime denies unregistered tool and enforces policy before execution", async () => {
  const runtime = new ToolRuntime();
  let executed = false;

  runtime.register({
    name: "local_notes.write",
    action: "note.write",
    resolveTarget: (args) => ({ scope: "ws:notes", rel_path: String(args.path ?? "") }),
    execute: async () => {
      executed = true;
      return { call_id: "c1", status: "success", content: {}, evidence_ids: [], truncated: false };
    },
  });

  const result = await runtime.invoke(ownerCtx(), {
    call_id: "c1",
    tool_name: "local_notes.write",
    arguments: { path: "notes/demo.md" },
  });

  assert.equal(executed, false);
  assert.equal(result.status, "pending_approval");
});

test("guest note.write and shell.exec are denied before execution", async () => {
  let noteExecuted = false;
  let shellExecuted = false;
  const runtime = new ToolRuntime();
  runtime.register({
    name: "local_notes.write",
    action: "note.write",
    resolveTarget: () => ({ scope: "ws:notes", rel_path: "notes/demo.md" }),
    execute: async () => {
      noteExecuted = true;
      return { call_id: "", status: "success", content: {}, evidence_ids: [], truncated: false };
    },
  });
  runtime.register({
    name: "shell.exec",
    action: "shell.exec",
    resolveTarget: () => ({}),
    execute: async () => {
      shellExecuted = true;
      return { call_id: "", status: "success", content: {}, evidence_ids: [], truncated: false };
    },
  });

  const noteResult = await runtime.invoke(guestCtx(), {
    call_id: "c1",
    tool_name: "local_notes.write",
    arguments: {},
  });
  assert.equal(noteResult.status, "denied");
  assert.equal(noteResult.content.reason_code, "ACTION_FORBIDDEN");

  const shellResult = await runtime.invoke(ownerCtx(), {
    call_id: "c2",
    tool_name: "shell.exec",
    arguments: {},
  });
  assert.equal(shellResult.status, "denied");
  assert.equal(shellResult.content.reason_code, "ACTION_FORBIDDEN");

  assert.equal(noteExecuted, false);
  assert.equal(shellExecuted, false);
});

test("argument validation and runtime-controlled arguments block execution", async () => {
  let executed = false;
  const runtime = new ToolRuntime();
  runtime.register({
    name: "demo.validate",
    action: "knowledge.search",
    validate: () => [{ field: "query", message: "缺少查询词" }],
    resolveTarget: () => ({ scope: "blog-public" }),
    execute: async () => {
      executed = true;
      return { call_id: "", status: "success", content: {}, evidence_ids: [], truncated: false };
    },
  });
  runtime.register({
    name: "demo.controlled",
    action: "knowledge.search",
    resolveTarget: () => ({ scope: "blog-public" }),
    execute: async () => {
      executed = true;
      return { call_id: "", status: "success", content: {}, evidence_ids: [], truncated: false };
    },
  });

  const invalid = await runtime.invoke(guestCtx(), {
    call_id: "c1",
    tool_name: "demo.validate",
    arguments: {},
  });
  assert.equal(invalid.status, "failed");
  assert.equal(invalid.content.reason_code, "INVALID_ARGUMENTS");

  const controlled = await runtime.invoke(guestCtx(), {
    call_id: "c2",
    tool_name: "demo.controlled",
    arguments: { visible_scopes: ["owner-private"] },
  });
  assert.equal(controlled.status, "failed");
  assert.equal(controlled.content.reason_code, "INVALID_ARGUMENTS");
  const malformed = await runtime.invoke(guestCtx(), {
    call_id: "c3",
    tool_name: "demo.controlled",
    arguments: {},
    arguments_parse_error: "Expected a JSON object",
  });
  assert.equal(malformed.status, "failed");
  assert.equal(malformed.content.reason_code, "INVALID_ARGUMENTS");
  assert.equal(executed, false);
});

test("large results are truncated, redacted and keep a next_cursor", async () => {
  const runtime = new ToolRuntime({ max_content_chars: 200, max_items: 2 });
  runtime.register({
    name: "demo.large",
    action: "knowledge.search",
    resolveTarget: () => ({ scope: "blog-public" }),
    execute: async () =>
      ({
        call_id: "",
        status: "success",
        content: {
          text: `${"长文本".repeat(500)} C:\\Users\\admin\\.ssh\\id_rsa`,
          evidences: [PUBLIC_EVIDENCE, PUBLIC_EVIDENCE, PUBLIC_EVIDENCE],
        },
        evidence_ids: ["ev_pub"],
        truncated: false,
      }) as ToolResult,
  });

  const result = await runtime.invoke(guestCtx(), {
    call_id: "c1",
    tool_name: "demo.large",
    arguments: {},
  });

  assert.equal(result.truncated, true);
  assert.equal(typeof result.next_cursor, "string");
  assert.match(result.next_cursor ?? "", /^chars:/);
  assert.ok(String(result.content.text).length < 500);
  assert.doesNotMatch(JSON.stringify(result.content), /Users\\admin|id_rsa/);
  assert.equal((result.content.evidences as unknown[]).length, 2);
});

test("sanitizeToolResult is immutable and preserves evidence ids", () => {
  const result: ToolResult = {
    call_id: "call_x",
    status: "success",
    content: {
      text: `${"x".repeat(300)} D:/Laptop/private.md`,
      files: [1, 2, 3, 4],
    },
    evidence_ids: ["ev_1", "ev_1", "ev_2"],
    truncated: false,
  };
  const sanitized = sanitizeToolResult(result, { max_content_chars: 100, max_items: 2 });
  assert.equal(sanitized.call_id, "call_x");
  assert.deepEqual(sanitized.evidence_ids, ["ev_1", "ev_2"]);
  assert.equal(sanitized.truncated, true);
  assert.equal((sanitized.content.files as unknown[]).length, 2);
  assert.notEqual(sanitized.content, result.content);
  assert.doesNotMatch(JSON.stringify(sanitized.content), /Laptop\/private/);
});

test("core adapters enforce visible_scopes for catalog, changes, search and slice", async () => {
  const runtime = new ToolRuntime();
  registerCoreToolAdapters(runtime, makeIpc());

  const catalog = await runtime.invoke(guestCtx(), {
    call_id: "c1",
    tool_name: "catalog.query",
    arguments: { limit: 10 },
  });
  assert.equal(catalog.status, "success");
  const files = catalog.content.files as Array<Record<string, unknown>>;
  assert.equal(files.length, 1);
  assert.equal(files[0]?.visibility, "blog-public");
  assert.equal(catalog.content.total, 1);

  const changes = await runtime.invoke(guestCtx(), {
    call_id: "c2",
    tool_name: "changes.recent",
    arguments: { limit: 10 },
  });
  const changeRows = changes.content.changes as Array<Record<string, unknown>>;
  assert.equal(changeRows.length, 1);
  assert.equal(changeRows[0]?.visibility, "blog-public");

  const search = await runtime.invoke(guestCtx(), {
    call_id: "c3",
    tool_name: "knowledge.search",
    arguments: { query: "tarjan", top_k: 5 },
  });
  assert.equal(search.status, "success");
  assert.deepEqual(search.evidence_ids, ["ev_pub"]);
  assert.equal((search.content.evidences as Evidence[]).length, 1);
  assert.equal((search.content.evidences as Evidence[])[0]?.visibility, "blog-public");

  const publicSlice = await runtime.invoke(guestCtx(), {
    call_id: "c4",
    tool_name: "knowledge.slice",
    arguments: { doc_id: "d_pub", start_line: 1, end_line: 20 },
  });
  assert.equal(publicSlice.status, "success");
  assert.deepEqual(publicSlice.evidence_ids, ["ev_pub"]);

  const privateSlice = await runtime.invoke(guestCtx(), {
    call_id: "c5",
    tool_name: "knowledge.slice",
    arguments: { doc_id: "d_priv", start_line: 1, end_line: 20 },
  });
  assert.equal(privateSlice.status, "denied");
  assert.equal(privateSlice.content.reason_code, "SCOPE_FORBIDDEN");
  assert.deepEqual(privateSlice.evidence_ids, []);
});

test("core slice adapter maps IpcClientError scope denials to denied", async () => {
  const base = makeIpc();
  const ipc: SavaletdClient = {
    ...base,
    async sliceDocument() {
      throw new IpcClientError("SCOPE_FORBIDDEN", "证据不属于当前可见范围", {
        reason_code: "SCOPE_FORBIDDEN",
      });
    },
  };
  const runtime = new ToolRuntime();
  registerCoreToolAdapters(runtime, ipc);

  const result = await runtime.invoke(guestCtx(), {
    call_id: "c1",
    tool_name: "knowledge.slice",
    arguments: { doc_id: "d_priv", start_line: 1, end_line: 20 },
  });
  assert.equal(result.status, "denied");
  assert.equal(result.content.reason_code, "SCOPE_FORBIDDEN");
});

test("a vanished source fails a slice without returning cached text or reporting a scope denial", async () => {
  const runtime = new ToolRuntime();
  registerCoreToolAdapters(runtime, {
    ...makeIpc(),
    async sliceDocument() {
      throw new IpcClientError("PATH_NOT_FOUND", "unavailable");
    },
  });
  const result = await runtime.invoke(guestCtx(), {
    call_id: "c1", tool_name: "knowledge.slice", arguments: { doc_id: "d_pub", start_line: 1, end_line: 20 },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.content.reason_code, "PATH_NOT_FOUND");
  assert.deepEqual(result.evidence_ids, []);
});

test("a file selector restricts approved evidence and can never widen a workspace",async()=>{
  const ipc = makeIpc();
  const runtime = new ToolRuntime();
  registerCoreToolAdapters(runtime, ipc);
  const names: unknown[] = [];
  const accessible = { ...PRIVATE_EVIDENCE, visibility: "ws:notes" };
  ipc.searchIndex = async p => {
    names.push(p.source_path);
    return { hits: [PRIVATE_EVIDENCE, PUBLIC_EVIDENCE, accessible] };
  };
  const run = (path: unknown, ctx = ownerCtx()) => runtime.invoke(ctx, {
    call_id: "by-file", tool_name: "knowledge.search", arguments: { query:"日记", source_path: path },
  });
  const owned = await run("private\\diary.md");
  assert.equal(owned.status,"success");
  assert.equal((owned.content.hits as Evidence[]).length,1);
  assert.equal((owned.content.hits as Evidence[])[0]!.visibility,"ws:notes");
  assert.deepEqual((await run("diary.md",guestCtx())).content.hits, []);
  assert.deepEqual((await run("other/diary.md")).content.hits, []);
  for (const invalid of ["../diary.md","/etc/a",null,false]) assert.notEqual((await run(invalid)).status,"success");
  assert.deepEqual(names, ["private/diary.md","diary.md","other/diary.md"]);
});

test("an alternate search spelling is not substituted into the actual evidence or query",async()=>{
  const ipc=makeIpc();
  const runtime=new ToolRuntime();
  registerCoreToolAdapters(runtime,ipc);
  const received:string[]=[];
  let visibility="ws:notes";
  ipc.searchIndex=async p=>{
    received.push(p.query);
    return {hits:p.mode==="lexical" ? [{...PRIVATE_EVIDENCE,visibility,text:"Survey the polar ice with an IRM instrument."}] : []};
  };
  const out=await runtime.invoke(ownerCtx(),{
    call_id:"reader",tool_name:"knowledge.search",arguments:{query:"IMR polar ice"},
  });
  assert.equal(out.status,"success");
  assert.deepEqual(received,["IMR polar ice","polar ice"]);
  assert.match(String(out.content.match_note),/近似拼写/);
  assert.equal((out.content.hits as Evidence[])[0]?.text,"Survey the polar ice with an IRM instrument.");
  visibility="owner-private";
  const hidden=await runtime.invoke(ownerCtx(),{
    call_id:"blocked",tool_name:"knowledge.search",arguments:{query:"IMR polar ice"},
  });
  assert.equal(hidden.content.match_note,undefined);
  assert.deepEqual(hidden.evidence_ids,[]);
  assert.doesNotMatch(JSON.stringify(hidden.content),/IRM/);
});

test("core adapters reject attempts to supply visible_scopes", async () => {
  const runtime = new ToolRuntime();
  registerCoreToolAdapters(runtime, makeIpc());

  const result = await runtime.invoke(guestCtx(), {
    call_id: "c1",
    tool_name: "knowledge.search",
    arguments: { query: "tarjan", visible_scopes: ["owner-private"] },
  });
  assert.equal(result.status, "failed");
  assert.equal(result.content.reason_code, "INVALID_ARGUMENTS");
});

test("core adapters report list of tool descriptors for agent loop", () => {
  const runtime = new ToolRuntime();
  registerCoreToolAdapters(runtime, makeIpc());
  const names = runtime.listTools().map((tool) => tool.name).sort();
  assert.deepEqual(names, [
    "catalog.query",
    "changes.recent",
    "knowledge.outline",
    "knowledge.search",
    "knowledge.slice",
  ]);
  const searchTool = runtime.listTools().find((tool) => tool.name === "knowledge.search");
  assert.equal(searchTool?.parameters.required?.[0], "query");
});

test("tool runtime writes an immutable audit entry for every policy decision", async () => {
  const audit = new AuditTrail({ now: () => new Date("2026-11-18T10:00:00Z") });
  const runtime = new ToolRuntime({ audit });
  registerCoreToolAdapters(runtime, makeIpc());

  await runtime.invoke(guestCtx(), {
    call_id: "c1",
    tool_name: "catalog.query",
    arguments: { limit: 5 },
  });

  const entries = audit.snapshot();
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.action, "catalog.read");
  assert.equal(entries[0]?.reason_code, "ALLOWED");
  assert.equal(entries[0]?.role, "guest");
  assert.equal(Object.isFrozen(entries[0]), true);
});

test("createCoreToolAdapters can be installed manually", () => {
  const adapters = createCoreToolAdapters(makeIpc());
  assert.equal(adapters.length, 5);
  assert.equal(adapters.every((tool) => typeof tool.resolveTarget === "function"), true);
});

test("knowledge.outline adapter returns L0/L1 outline within visible_scopes and blocks out-of-scope docs", async () => {
  const runtime = new ToolRuntime();
  registerCoreToolAdapters(runtime, makeIpc());

  const ok = await runtime.invoke(guestCtx(), {
    call_id: "c_outline_pub",
    tool_name: "knowledge.outline",
    arguments: { doc_id: "d_pub", max_depth: 3 },
  });
  assert.equal(ok.status, "success");
  assert.equal(ok.content.doc_id, "d_pub");
  assert.match(String(ok.content.markdown ?? ""), /文档大纲/);

  const denied = await runtime.invoke(guestCtx(), {
    call_id: "c_outline_priv",
    tool_name: "knowledge.outline",
    arguments: { doc_id: "d_priv" },
  });
  assert.equal(denied.status, "denied");
  assert.equal(denied.content.reason_code, "SCOPE_FORBIDDEN");
});

test("slice resumes before the backend cursor and never loses the end of a long line", async () => {
  const runtime = new ToolRuntime({ max_content_chars: 7 });
  const lines = ["abc", "123456𐐀9abcd", "end", "extra"];
  registerCoreToolAdapters(runtime, {
    ...makeIpc(),
    async sliceDocument({ start_line }) {
      const start = start_line ?? 1;
      return {
        evidence: {
          ...PUBLIC_EVIDENCE, text: lines.slice(start - 1, 3).join("\n"),
          locator: { ...PUBLIC_EVIDENCE.locator, start_line: start, end_line: 3 },
        },
        truncated: true, next_cursor: "line:4",
      };
    },
  });
  const read = (start_line: number, start_column = 1) => runtime.invoke(guestCtx(), {
    call_id: "slice", tool_name: "knowledge.slice", arguments: { doc_id: "d_pub", start_line, start_column },
  });
  const head = await read(1);
  assert.equal(head.content.text, "abc");
  assert.equal(head.content.line_range, "L1-L1");
  assert.equal(head.next_cursor, "line:2");
  const left = await read(2);
  assert.equal(left.content.text, "123456");
  assert.equal(left.next_cursor, "line:2:column:7");
  const right = await read(2, 7);
  assert.equal(String(left.content.text) + right.content.text, lines[1]);
  assert.equal(right.next_cursor, "line:3");
  assert.equal((await read(3)).next_cursor, "line:4");
  assert.equal((await read(2, 8)).status, "failed");
  assert.equal((await read(2, 1000)).status, "failed");
});

test("catalog.query filters by path_prefix and name_contains within visible_scopes", async () => {
  const runtime = new ToolRuntime();
  registerCoreToolAdapters(runtime, makeIpc());

  const matched = await runtime.invoke(guestCtx(), {
    call_id: "c_cat_filter",
    tool_name: "catalog.query",
    arguments: { path_prefix: "content/blog/", name_contains: "tarjan" },
  });
  assert.equal(matched.status, "success");
  assert.equal(matched.content.total, 1);
  assert.equal((matched.content.files as Array<{ rel_path: string }>)[0]?.rel_path, "content/blog/tarjan.md");

  const empty = await runtime.invoke(guestCtx(), {
    call_id: "c_cat_miss",
    tool_name: "catalog.query",
    arguments: { name_contains: "diary" },
  });
  assert.equal(empty.status, "success");
  assert.equal(empty.content.total, 0);
});

test("catalog.query paginates matches beyond the initial catalog window without leaking private counts", async () => {
  const fixture = await makeIpc().listCatalog({ visible_scopes: ["blog-public"], offset: 0, limit: 1 });
  const files = Array.from({ length: 605 }, (_, i) => ({
    ...fixture.files[0]!, doc_id: "doc_" + i, file_id: "file_" + i,
    visibility: i === 604 ? "owner-private" : "blog-public",
    rel_path: i < 600 ? `a/${i}.md` : `Z_100%/Study_${i}.md`,
  }));
  const ipc = createMockSavaletdClient({ files });
  const runtime = new ToolRuntime({ max_items: 2 });
  registerCoreToolAdapters(runtime, ipc);
  for (const offset of [0, 2]) {
    const page = await runtime.invoke(guestCtx(), {
      call_id: "page_" + offset, tool_name: "catalog.query",
      arguments: { path_prefix: "z_100%\\", name_contains: "STUDY_", limit: 50, offset },
    });
    assert.equal(page.status, "success");
    assert.equal(page.content.total, 4);
    assert.deepEqual((page.content.files as Array<{ doc_id: string }>).map((f) => f.doc_id),
      ["doc_" + (600 + offset), "doc_" + (601 + offset)]);
    assert.equal(page.next_cursor, offset === 0 ? "offset:2" : undefined);
    assert.equal(page.truncated, offset === 0);
  }
});

test("createWebToolAdapters validates arguments and preserves external-untrusted evidence boundary", async () => {
  const runtime = new ToolRuntime();
  const webEvidence: Evidence = {
    evidence_id: "ev_web_1",
    doc_id: "d_web_1",
    source_type: "web",
    source_id: "web-search:bing:example.com",
    title: "Example Release",
    locator: { workspace_id: null, path: null, url: "https://example.com/release" },
    text: "Release notes body",
    content_version: "sha256:abc",
    visibility: "external-untrusted",
    score: null,
  };
  for (const tool of createWebToolAdapters({
    async searchWeb(_ctx, query) {
      return { query, provider: "bing", evidences: [webEvidence], warnings: ["EXTERNAL_EVIDENCE_UNTRUSTED"] };
    },
    async searchRelated() {
      return { evidences: [webEvidence], warnings: [] };
    },
    async fetchUrl(url) {
      return {
        url,
        title: "Example Release",
        markdown: "# Release\nDetails",
        truncated: true,
        total_chars: 9000,
        published_at: "2026-12-10",
        evidence: webEvidence,
      };
    },
  })) {
    runtime.register(tool);
  }

  const badUrl = await runtime.invoke(guestCtx(), {
    call_id: "c_bad_url",
    tool_name: "web.fetch",
    arguments: { url: "file:///etc/passwd" },
  });
  assert.equal(badUrl.status, "failed");
  assert.equal(badUrl.content.reason_code, "INVALID_ARGUMENTS");

  const searchRes = await runtime.invoke(guestCtx(), {
    call_id: "c_ws",
    tool_name: "web.search",
    arguments: { query: "DeepSeek 2026", freshness: "month" },
  });
  assert.equal(searchRes.status, "success");
  assert.deepEqual(searchRes.evidence_ids, ["ev_web_1"]);

  const fetchRes = await runtime.invoke(guestCtx(), {
    call_id: "c_wf",
    tool_name: "web.fetch",
    arguments: { url: "https://example.com/release", max_chars: 2000, offset: 0 },
  });
  assert.equal(fetchRes.status, "success");
  assert.equal(fetchRes.next_cursor, "offset:2000");
});

test("knowledge.search refreshes settings and redacts the joined window before clipping", async () => {
  const ipc = createMockSavaletdClient({ files: [] });
  let enabled = true;
  const flags: boolean[] = [];
  ipc.searchIndex = async p => {
    flags.push(p.parent_child_enabled ?? false);
    assert.equal(p.adjacent_chunks, 1);
    assert.equal("preference_embedding_enabled" in p, false);
    return { hits: [{
      ...PUBLIC_EVIDENCE, text: "between-segments\nTarjan", context_before: "Header\npassword=",
      context_after: "appendix " + "x".repeat(400), context_start_line: 40, context_end_line: 75,
    }] };
  };
  const runtime = new ToolRuntime();
  for (const tool of createCoreToolAdapters(ipc, {
    evidence_text_chars: 128,
    retrieval: () => ({ parent_child_enabled: enabled, preference_embedding_enabled: true, adjacent_chunks: 1 }),
  })) runtime.register(tool);
  for (enabled of [true, false]) {
    const result = await runtime.invoke(guestCtx(), {
      call_id: "search", tool_name: "knowledge.search", arguments: { query: "Tarjan" },
    });
    assert.equal(result.status, "success");
    const body = JSON.stringify(result.content);
    assert.match(body, /相邻前文.*Tarjan.*相邻后文/u);
    assert.doesNotMatch(body, /context_(?:before|after)|between-segments|x{129}/);
  }
  assert.deepEqual(flags, [true, false]);
});

test("knowledge search focuses a tail hit and leaves a cursor for the unseen prefix", async () => {
  const ipc = createMockSavaletdClient({ files: [] });
  ipc.searchIndex = async () => ({hits: [{ ...PUBLIC_EVIDENCE,
    text: "other line\n".repeat(90) + "inspection window 2028, every Friday",
  }]});
  const runtime = new ToolRuntime();
  for (const tool of createCoreToolAdapters(ipc, { evidence_text_chars: 64 })) runtime.register(tool);
  const result = await runtime.invoke(guestCtx(), {
    call_id: "search", tool_name: "knowledge.search", arguments: { query: "inspection window 2028" },
  });
  assert.equal(result.status, "success");
  assert.match(JSON.stringify(result.content.hits), /every Friday/);
  assert.equal(result.truncated, true);
  assert.equal(result.next_cursor, "doc:d_pub:line:42");
});

test("a cut cannot expose text from an otherwise redacted multi-line key", async () => {
  const ipc = createMockSavaletdClient({ files: [] });
  const label = "PRIVATE KEY";
  ipc.searchIndex = async () => ({hits: [{ ...PUBLIC_EVIDENCE,
    text: ["intro", "-----BEGIN " + label + "-----", "mock-data-".repeat(32), "-----END " + label + "-----", "end"].join("\n"),
  }]});
  const runtime = new ToolRuntime();
  for (const tool of createCoreToolAdapters(ipc, { evidence_text_chars: 72 })) runtime.register(tool);
  const result = await runtime.invoke(guestCtx(), {
    call_id: "search", tool_name: "knowledge.search", arguments: { query: "intro" },
  });
  assert.equal(result.status, "success");
  assert.match(JSON.stringify(result.content.hits), /redacted-secret/);
  assert.doesNotMatch(JSON.stringify(result.content.hits), /mock-data|PRIVATE KEY/);
});

test("a clipped hit resumes on the incomplete line, not the following one", async () => {
  const ipc = createMockSavaletdClient({ files: [] });
  ipc.searchIndex = async () => ({ hits: [{ ...PUBLIC_EVIDENCE, text: "abc\n" + "x".repeat(300) }] });
  const runtime = new ToolRuntime();
  for (const tool of createCoreToolAdapters(ipc, { evidence_text_chars: 60 })) runtime.register(tool);
  const result = await runtime.invoke(guestCtx(), {
    call_id: "search", tool_name: "knowledge.search", arguments: { query: "abc" },
  });
  assert.equal(result.next_cursor, "doc:d_pub:line:43");
});

test("document failures do not expose parser logs or imply a permission problem", async () => {
  for (const code of ["UNSUPPORTED_CONTENT", "INDEX_STALE", "INVALID_RANGE", "SCOPE_FORBIDDEN"]) {
    const ipc = createMockSavaletdClient({ files: [] });
    const fail = async () => { throw new IpcClientError(code, "internal stack trace"); };
    ipc.sliceDocument = fail;
    ipc.getOutline = fail;
    const runtime = new ToolRuntime();
    for (const tool of createCoreToolAdapters(ipc)) runtime.register(tool);
    for (const tool_name of ["knowledge.slice", "knowledge.outline"]) {
      const result = await runtime.invoke(ownerCtx(), { call_id: "read", tool_name, arguments: { doc_id: "d_page" } });
      assert.equal(result.status, code === "SCOPE_FORBIDDEN" ? "denied" : "failed");
      assert.equal(result.content.reason_code, code);
      assert.doesNotMatch(JSON.stringify(result.content), /internal stack/);
    }
  }
});
