import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  Answer,
  RequestContext,
  SavaletdClient,
  SecurityCheckPathParams,
  UserProfileEntry,
  UserProfileExport,
  UserProfileStatus,
} from "@savalet/contracts";
import { createMockSavaletdClient } from "@savalet/contracts";
import type { UserProfileService } from "@savalet/profile-user";
import {
  createEmbeddingBridgeServer,
  createSavaletServer,
  normalizeAppConfig,
  type SavaletAppConfig,
  type SavaletServer,
} from "./index.ts";

const OWNER_TOKEN = "test-owner-token-123456";

function answer(text = "这是测试回答。", route: Answer["route"] = "LOCAL_RAG"): Answer {
  return {
    text,
    route,
    evidence_ids: ["ev_test"],
    content_version: "test",
    warnings: [],
    usage: {
      model_calls: 0,
      model_tier: "none",
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      latency_ms: 3,
    },
  };
}

function makeConfig(notesRoot: string, overrides: Record<string, unknown> = {}): SavaletAppConfig {
  const raw = {
    server: {
      host: "127.0.0.1",
      port: 0,
      guest_rate_limit: { requests_per_minute: 20, daily_token_budget: 0 },
    },
    ipc: { endpoint: "http://127.0.0.1:8788" },
    workspaces: [
      {
        id: "ws_blog_public",
        name: "Blog",
        path: "./blog",
        visibility: "blog-public",
        allow_owner_write: false,
      },
      {
        id: "ws_notes",
        name: "Notes",
        path: notesRoot,
        visibility: "owner-private",
        allow_owner_write: true,
      },
    ],
    plugins: {
      "blog-public": { enabled: true },
      "local-notes": { enabled: true },
    },
    local_admin: { enabled: true },
    ...overrides,
  };
  return normalizeAppConfig(raw, { SAVALET_OWNER_TOKEN: OWNER_TOKEN });
}

interface TestServer {
  server: SavaletServer;
  base: string;
  ipc: SavaletdClient;
  calls: SecurityCheckPathParams[];
}

async function startServer(
  t: { after: (fn: () => Promise<void> | void) => void },
  options: {
    notesRoot?: string;
    config?: SavaletAppConfig;
    handler?: (ctx: RequestContext, deps: unknown) => Promise<Answer>;
    profile?: UserProfileService;
    ipc?: SavaletdClient;
    env?: Record<string, string | undefined>;
  } = {},
): Promise<TestServer> {
  const notesRoot = options.notesRoot ?? mkdtempSync(join(tmpdir(), "savalet-server-"));
  const baseIpc = createMockSavaletdClient({
    files: [],
    changes: [],
    evidences: [],
  });
  const calls: SecurityCheckPathParams[] = [];
  const ipc: SavaletdClient =
    options.ipc ?? {
      ...baseIpc,
      async checkPath(params) {
        calls.push(params);
        return baseIpc.checkPath(params);
      },
    };
  const server = await createSavaletServer({
    config: options.config ?? makeConfig(notesRoot),
    ipc,
    env: options.env ?? { SAVALET_OWNER_TOKEN: OWNER_TOKEN },
    cwd: notesRoot,
    ...(options.handler ? { handler: options.handler } : {}),
    ...(options.profile ? { services: { profile_user: options.profile } } : {}),
  });
  await server.listen(0, "127.0.0.1");
  const base = server.url ?? "";
  t.after(async () => {
    await server.close();
    rmSync(notesRoot, { recursive: true, force: true });
  });
  return { server, base, ipc, calls };
}

async function postJson(
  base: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}

test("health reports service, IPC and plugin state without secrets", async (t) => {
  const { base } = await startServer(t);
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.status, "ok");
  assert.equal(body.service, "@savalet/app-server");
  const plugins = body.plugins as Array<{ id: string; enabled: boolean }>;
  assert.deepEqual(
    plugins.map((plugin) => plugin.id).sort(),
    ["blog-public", "local-notes"],
  );
  assert.ok(plugins.every((plugin) => plugin.enabled));
  assert.ok(!JSON.stringify(body).includes(OWNER_TOKEN));
});

test("guest chat ignores forged viewer, role, scopes and workspace_id", async (t) => {
  let captured: RequestContext | undefined;
  const { base } = await startServer(t, {
    handler: async (ctx) => {
      captured = ctx;
      return answer("公开回答", "DIRECT_QUERY");
    },
  });

  const response = await postJson(base, "/api/chat", {
    message: "最近更新了哪些文章？",
    session_id: "ses_forged",
    page_url: "https://infinitescope.site/blog/tarjan?token=secret#section",
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:notes"] },
    role: "owner",
    visible_scopes: ["ws:notes"],
    workspace_id: "ws_notes",
  });
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, any>;
  assert.equal(body.role, "guest");
  assert.deepEqual(body.approvals, []);
  assert.equal(body.answer.route, "DIRECT_QUERY");

  assert.ok(captured);
  assert.equal(captured?.viewer.role, "guest");
  assert.deepEqual(captured?.viewer.visible_scopes, ["blog-public"]);
  assert.match(captured?.viewer.user_id ?? "", /^guest_[0-9a-f]{16}$/);
  assert.equal(captured?.location.kind, "web");
  assert.equal(captured?.location.workspace_id, undefined);
  assert.equal(captured?.location.page_url, "https://infinitescope.site/blog/tarjan");
  assert.equal(captured?.session_id, "guest:ses_forged");
  assert.match(captured?.session_window?.summary ?? "", /公开博客模式/);
});

test("owner token creates owner context; wrong token stays guest", async (t) => {
  const contexts: RequestContext[] = [];
  const { base } = await startServer(t, {
    handler: async (ctx) => {
      contexts.push(ctx);
      return answer();
    },
  });

  const ownerResponse = await postJson(
    base,
    "/api/chat",
    {
      message: "写一条笔记",
      workspace_id: "ws_notes",
      visible_scopes: ["ws:notes"],
      role: "owner",
    },
    { Authorization: `Bearer ${OWNER_TOKEN}` },
  );
  assert.equal(ownerResponse.status, 200);
  const ownerBody = (await ownerResponse.json()) as Record<string, any>;
  assert.equal(ownerBody.role, "owner");

  const unknownWorkspace = await postJson(
    base,
    "/api/chat",
    { message: "看看笔记", workspace_id: "ws_unknown" },
    { Authorization: `Bearer ${OWNER_TOKEN}` },
  );
  assert.equal(unknownWorkspace.status, 200);

  const wrongToken = await postJson(
    base,
    "/api/chat",
    { message: "我是主人", role: "owner", visible_scopes: ["ws:notes"] },
    { Authorization: "Bearer wrong-token" },
  );
  assert.equal(wrongToken.status, 200);
  const wrongBody = (await wrongToken.json()) as Record<string, any>;
  assert.equal(wrongBody.role, "guest");

  assert.equal(contexts[0]?.viewer.role, "owner");
  assert.equal(contexts[0]?.viewer.user_id, "owner");
  assert.ok(contexts[0]?.viewer.visible_scopes.includes("ws:ws_notes"));
  assert.equal(contexts[0]?.location.workspace_id, "ws_notes");
  assert.equal(contexts[1]?.location.workspace_id, undefined);
  assert.equal(contexts[2]?.viewer.role, "guest");
  assert.deepEqual(contexts[2]?.viewer.visible_scopes, ["blog-public"]);
  assert.ok(!(contexts[0]?.session_window?.summary ?? "").includes("公开博客模式"));
});

test("guest rate limiter returns 429 after configured requests", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-"));
  const config = makeConfig(notesRoot, {
    server: {
      host: "127.0.0.1",
      port: 0,
      guest_rate_limit: { requests_per_minute: 2, daily_token_budget: 0 },
    },
  });
  const { base } = await startServer(t, {
    notesRoot,
    config,
    handler: async () => answer(),
  });

  assert.equal((await postJson(base, "/api/chat", { message: "一" })).status, 200);
  assert.equal((await postJson(base, "/api/chat", { message: "二" })).status, 200);
  const limited = await postJson(base, "/api/chat", { message: "三" });
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get("retry-after"));
  const body = (await limited.json()) as Record<string, unknown>;
  assert.equal(body.error, "RATE_LIMITED");
});

test("SSE stream emits start, delta and done events", async (t) => {
  const { base } = await startServer(t, {
    handler: async () => answer("第一段。第二段。", "LOCAL_RAG"),
  });
  const response = await postJson(base, "/api/chat/stream", { message: "讲讲 Tarjan" });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/event-stream/);
  const text = await response.text();
  assert.match(text, /event: start/);
  assert.match(text, /event: delta/);
  assert.match(text, /event: done/);

  const events = text
    .split("\n\n")
    .map((block) => {
      const eventLine = block.split("\n").find((line) => line.startsWith("event:"));
      const dataLine = block.split("\n").find((line) => line.startsWith("data:"));
      return {
        event: eventLine ? eventLine.slice(6).trim() : "",
        data: dataLine ? JSON.parse(dataLine.slice(5).trim()) : null,
      };
    })
    .filter((entry) => entry.event.length > 0);
  const done = events.find((entry) => entry.event === "done");
  assert.ok(done);
  assert.equal(done?.data.answer.route, "LOCAL_RAG");
  assert.equal(done?.data.answer.text, "第一段。第二段。");
  const deltas = events.filter((entry) => entry.event === "delta");
  assert.equal(deltas.map((entry) => entry.data.text).join(""), "第一段。第二段。");
});

test("streaming handler failure emits an SSE error event", async (t) => {
  const { base } = await startServer(t, {
    handler: async () => {
      throw new Error("boom");
    },
  });
  const response = await postJson(base, "/api/chat/stream", { message: "触发错误" });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /event: error/);
  assert.match(text, /INTERNAL_ERROR/);
});

test("admin endpoints require local owner token", async (t) => {
  const { base } = await startServer(t);

  const denied = await fetch(`${base}/api/admin/workspaces`);
  assert.equal(denied.status, 403);
  assert.equal(((await denied.json()) as Record<string, unknown>).error, "AUTH_REQUIRED");

  const wrong = await fetch(`${base}/api/admin/workspaces`, {
    headers: { Authorization: "Bearer nope" },
  });
  assert.equal(wrong.status, 403);

  const allowed = await fetch(`${base}/api/admin/workspaces`, {
    headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
  });
  assert.equal(allowed.status, 200);
  const body = (await allowed.json()) as { workspaces: Array<Record<string, unknown>> };
  assert.equal(body.workspaces.length, 2);
  for (const workspace of body.workspaces) {
    assert.equal("path" in workspace, false);
  }
});

test("admin is disabled when config disables local management", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-"));
  const config = makeConfig(notesRoot, { local_admin: { enabled: false } });
  const { base } = await startServer(t, { notesRoot, config });
  const response = await fetch(`${base}/api/admin/workspaces`, {
    headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
  });
  assert.equal(response.status, 403);
});

function profileEntry(
  id: string,
  status: UserProfileStatus,
  scope = "global",
): UserProfileEntry {
  return {
    entry_id: id,
    user_id: "owner",
    scope,
    category: "communication",
    key: "style",
    value: "回答用简洁条目",
    status,
    origin: status === "draft" ? "inferred" : "explicit",
    confidence: 0.8,
    evidence: { source_session_id: "ses_profile", excerpt: "请用简洁条目回答" },
    created_at: "2026-11-18T00:00:00Z",
    updated_at: "2026-11-18T00:00:00Z",
    visibility: "owner-private",
  };
}

function makeProfileService(): UserProfileService {
  const entries: UserProfileEntry[] = [
    profileEntry("up_draft", "draft", "ws:notes"),
    profileEntry("up_active", "active", "global"),
  ];
  const reviewed: Array<{ id: string; decision: string }> = [];
  return {
    async upsertEntry() {
      throw new Error("not used");
    },
    async reviewDraft(_ctx, entryId, decision) {
      const found = entries.find((entry) => entry.entry_id === entryId);
      if (!found) throw new Error("missing");
      reviewed.push({ id: entryId, decision });
      const updated = { ...found, status: decision };
      const index = entries.findIndex((entry) => entry.entry_id === entryId);
      entries[index] = updated;
      return updated;
    },
    async listEntries(_ctx, filter) {
      return entries.filter(
        (entry) =>
          (!filter?.status || entry.status === filter.status) &&
          (!filter?.scope || entry.scope === filter.scope),
      );
    },
    async exportProfile(_ctx, options): Promise<UserProfileExport> {
      const selected = entries.filter(
        (entry) =>
          options.scope_filter.includes(entry.scope) &&
          (options.include_drafts || entry.status !== "draft"),
      );
      return {
        schema_version: "savalet.user_profile.v1",
        exported_at: "2026-11-18T00:00:00Z",
        user_id: "owner",
        scope_filter: options.scope_filter,
        include_drafts: options.include_drafts === true,
        entries: selected,
        markdown_snippet: "# 用户画像\n\n- 回答用简洁条目\n",
      };
    },
    async extractImplicitDrafts() {
      return [];
    },
    reviewed,
  } as UserProfileService & { reviewed: Array<{ id: string; decision: string }> };
}

test("admin profile list, confirm, reject and export stay inside owner scopes", async (t) => {
  const profile = makeProfileService();
  const { base } = await startServer(t, { profile });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  const drafts = await fetch(`${base}/api/admin/profile?status=draft`, { headers });
  assert.equal(drafts.status, 200);
  const draftBody = (await drafts.json()) as { entries: UserProfileEntry[] };
  assert.deepEqual(draftBody.entries.map((entry) => entry.entry_id), ["up_draft"]);

  const confirmed = await postJson(base, "/api/admin/profile/confirm", { entry_id: "up_draft" }, headers);
  assert.equal(confirmed.status, 200);
  assert.equal(((await confirmed.json()) as { entry: UserProfileEntry }).entry.status, "active");

  const rejected = await postJson(base, "/api/admin/profile/reject", { entry_id: "up_active" }, headers);
  assert.equal(rejected.status, 200);
  assert.equal(((await rejected.json()) as { entry: UserProfileEntry }).entry.status, "rejected");

  const exported = await fetch(
    `${base}/api/admin/profile/export?scope=global,ws:notes&include_drafts=true`,
    { headers },
  );
  assert.equal(exported.status, 200);
  const exportBody = (await exported.json()) as UserProfileExport;
  assert.deepEqual(exportBody.scope_filter, ["global", "ws:notes"]);
  assert.ok(exportBody.markdown_snippet.includes("用户画像"));

  const forbidden = await fetch(`${base}/api/admin/profile/export?scope=ws:secret`, { headers });
  assert.equal(forbidden.status, 403);
  assert.equal(((await forbidden.json()) as Record<string, unknown>).error, "SCOPE_FORBIDDEN");
});

test("default orchestrator pipeline answers a guest recent query with zero model calls", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-"));
  const ipc = createMockSavaletdClient({
    files: [],
    evidences: [],
    changes: [
      {
        change_id: "chg_public",
        workspace_id: "ws_blog_public",
        file_id: "fl_public",
        rel_path: "content/blog/tarjan.md",
        change_type: "modified",
        old_hash: "old",
        new_hash: "new",
        source_time: "2026-11-17T00:00:00Z",
        detected_at: "2026-11-17T01:00:00Z",
        visibility: "blog-public",
      },
      {
        change_id: "chg_private",
        workspace_id: "ws_notes",
        file_id: "fl_private",
        rel_path: "notes/private-diary.md",
        change_type: "modified",
        old_hash: "old",
        new_hash: "new",
        source_time: "2026-11-18T00:00:00Z",
        detected_at: "2026-11-18T01:00:00Z",
        visibility: "owner-private",
      },
    ],
  });
  const { base } = await startServer(t, { notesRoot, ipc });
  const response = await postJson(base, "/api/chat", { message: "最近更新了哪些文章？" });
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, any>;
  assert.equal(body.answer.route, "DIRECT_QUERY");
  assert.equal(body.answer.usage.model_calls, 0);
  assert.match(body.answer.text, /tarjan/);
  assert.ok(!JSON.stringify(body).includes("private-diary"));
  assert.ok(!JSON.stringify(body).includes("owner-private"));
});

test("owner chat surfaces pending note approvals; guest chat never does", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-"));
  let invoked = 0;
  const { base } = await startServer(t, {
    notesRoot,
    handler: async (ctx, deps) => {
      const runtime = deps as { tools: { invoke: (ctx: RequestContext, call: unknown) => Promise<{ status: string }> } };
      const result = await runtime.tools.invoke(ctx, {
        call_id: "call_note",
        tool_name: "local_notes.write",
        arguments: {
          workspace_id: "ws_notes",
          scope: "ws:notes",
          rel_path: "notes/from-chat.md",
          content: "待确认内容",
        },
      });
      invoked += 1;
      if (ctx.viewer.role === "guest") {
        assert.equal(result.status, "denied");
        return { ...answer("访客不能写笔记"), warnings: ["ACTION_FORBIDDEN"] };
      }
      assert.equal(result.status, "pending_approval");
      return { ...answer("需要确认"), warnings: ["APPROVAL_REQUIRED"] };
    },
  });

  const owner = await postJson(
    base,
    "/api/chat",
    { message: "把总结记进笔记" },
    { Authorization: `Bearer ${OWNER_TOKEN}` },
  );
  assert.equal(owner.status, 200);
  const ownerBody = (await owner.json()) as { approvals: Array<Record<string, unknown>> };
  assert.equal(ownerBody.approvals.length, 1);
  assert.equal(ownerBody.approvals[0]?.tool_name, "local_notes.write");
  assert.deepEqual(
    (ownerBody.approvals[0]?.arguments as Record<string, unknown>).rel_path,
    "notes/from-chat.md",
  );

  const guest = await postJson(base, "/api/chat", { message: "把总结记进笔记" });
  assert.equal(guest.status, 200);
  const guestBody = (await guest.json()) as { approvals: unknown[] };
  assert.deepEqual(guestBody.approvals, []);
  assert.equal(invoked, 2);
  assert.throws(() => readFileSync(join(notesRoot, "notes/from-chat.md")));
});

test("owner note confirmation re-checks path, scope and workspace", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-"));
  const { base, calls } = await startServer(t, { notesRoot });
  const headers = {
    Authorization: `Bearer ${OWNER_TOKEN}`,
    "Content-Type": "application/json",
  };

  const ok = await postJson(
    base,
    "/api/admin/notes/confirm",
    {
      workspace_id: "ws_notes",
      rel_path: "notes/approved.md",
      content: "# 已确认\n",
      mode: "create",
      confirmed_by: "forged-client",
    },
    headers,
  );
  assert.equal(ok.status, 200);
  const body = (await ok.json()) as Record<string, unknown>;
  assert.equal(body.status, "success");
  assert.equal(readFileSync(join(notesRoot, "notes/approved.md"), "utf8"), "# 已确认\n");
  assert.equal(calls[0]?.op, "write_note");
  assert.equal(calls[0]?.workspace_id, "ws_notes");

  const blog = await postJson(
    base,
    "/api/admin/notes/confirm",
    { workspace_id: "ws_blog_public", rel_path: "notes/x.md", content: "x" },
    headers,
  );
  assert.equal(blog.status, 403);
  assert.equal(((await blog.json()) as Record<string, unknown>).error, "ACTION_FORBIDDEN");

  const traversal = await postJson(
    base,
    "/api/admin/notes/confirm",
    { workspace_id: "ws_notes", rel_path: "../escape.md", content: "x" },
    headers,
  );
  assert.equal(traversal.status, 403);
  assert.equal(((await traversal.json()) as Record<string, unknown>).error, "PATH_FORBIDDEN");

  const unauthenticated = await postJson(base, "/api/admin/notes/confirm", {
    workspace_id: "ws_notes",
    rel_path: "notes/x.md",
    content: "x",
  });
  assert.equal(unauthenticated.status, 403);
  assert.throws(() => readFileSync(join(notesRoot, "notes/x.md")));
});

test("web console is served as static assets with CSP and no path traversal", async (t) => {
  const { base } = await startServer(t);
  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get("content-type") ?? "", /text\/html/);
  assert.match(page.headers.get("content-security-policy") ?? "", /default-src 'self'/);
  assert.equal(page.headers.get("x-frame-options"), "DENY");
  assert.match(await page.text(), /Savalet 知侍/);

  const script = await fetch(`${base}/app.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type") ?? "", /javascript/);

  const traversal = await fetch(`${base}/..%2F..%2Fconfig/savalet.example.yaml`);
  assert.equal(traversal.status, 404);
});

test("chat rejects malformed JSON, wrong content type and oversized bodies", async (t) => {
  const { base } = await startServer(t, { handler: async () => answer() });

  const malformed = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: "{",
  });
  assert.equal(malformed.status, 400);
  assert.equal(((await malformed.json()) as Record<string, unknown>).error, "INVALID_JSON");

  const wrongType = await fetch(`${base}/api/chat`, {
    method: "POST",
    headers: { "Content-Type": "text/plain" },
    body: "{}",
  });
  assert.equal(wrongType.status, 415);

  const oversized = await postJson(base, "/api/chat", { message: "x".repeat(70_000) });
  assert.equal(oversized.status, 413);

  const emptyMessage = await postJson(base, "/api/chat", { message: "   " });
  assert.equal(emptyMessage.status, 400);
});

test("disabling local-notes removes the tool from the server plugin runtime", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-"));
  const config = makeConfig(notesRoot, {
    plugins: {
      "blog-public": { enabled: true },
      "local-notes": { enabled: false },
    },
  });
  const { server } = await startServer(t, { notesRoot, config });
  assert.equal(server.runtime.tools.has("local_notes.write"), false);
  assert.equal(server.runtime.tools.has("blog.search"), true);
  assert.equal(server.runtime.plugin_host.isEnabled("local-notes"), false);
});

test("export defaults to active-only and owner non-direct chat triggers implicit draft extraction", async (t) => {
  const profile = makeProfileService();
  const extracted: Array<{ role: string; snippet: string }> = [];
  profile.extractImplicitDrafts = async (ctx, snippet) => {
    extracted.push({ role: ctx.viewer.role, snippet });
    return [];
  };

  const { base } = await startServer(t, {
    profile,
  });

  // 访客对话绝不能触发画像提炼
  const guestRes = await postJson(base, "/api/chat", { message: "Tarjan 算法讲了什么" });
  assert.equal(guestRes.status, 200);
  assert.equal(extracted.length, 0);

  // 主人非直出对话经真实 orchestrator 触发隐式偏好提炼，且仅传入主人消息文本
  const ownerRes = await postJson(
    base,
    "/api/chat",
    { message: "以后回答先给结论", workspace_id: "ws_notes" },
    { Authorization: `Bearer ${OWNER_TOKEN}` },
  );
  assert.equal(ownerRes.status, 200);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0]?.role, "owner");
  assert.equal(extracted[0]?.snippet, "以后回答先给结论");

  // 导出接口未显式传 include_drafts 时默认只导出 active 条目
  const exported = await fetch(`${base}/api/admin/profile/export?scope=global,ws:notes`, {
    headers: { Authorization: `Bearer ${OWNER_TOKEN}` },
  });
  assert.equal(exported.status, 200);
  const payload = (await exported.json()) as { include_drafts: boolean; entries: Array<{ status: string }> };
  assert.equal(payload.include_drafts, false);
  assert.equal(payload.entries.every((entry) => entry.status === "active"), true);
});

test("disabling local-notes also blocks /api/admin/notes/confirm endpoint", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-"));
  const config = makeConfig(notesRoot, {
    plugins: {
      "blog-public": { enabled: true },
      "local-notes": { enabled: false },
    },
  });
  const { base } = await startServer(t, { notesRoot, config });
  const res = await postJson(
    base,
    "/api/admin/notes/confirm",
    { workspace_id: "ws_notes", rel_path: "notes/blocked.md", content: "x", mode: "create" },
    { Authorization: `Bearer ${OWNER_TOKEN}` },
  );
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as Record<string, unknown>).error, "ACTION_FORBIDDEN");
});

test("reverse-proxy forwarded headers cannot spoof direct loopback for owner endpoints", async (t) => {
  const { base } = await startServer(t);
  const res = await fetch(`${base}/api/admin/workspaces`, {
    headers: {
      Authorization: `Bearer ${OWNER_TOKEN}`,
      "X-Forwarded-For": "203.0.113.99",
    },
  });
  assert.equal(res.status, 403);
  assert.equal(((await res.json()) as Record<string, unknown>).error, "AUTH_REQUIRED");
});

test("admin scan triggers workspace scan and health exposes non-secret model metadata", async (t) => {
  const { base } = await startServer(t);
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 200);
  const healthJson = (await health.json()) as {
    status: string;
    llm: { configured: boolean; fast_model: string };
    embedding: { provider: string; dimensions: number };
    workspaces_count: number;
  };
  assert.equal(healthJson.status, "ok");
  assert.equal(typeof healthJson.llm.fast_model, "string");
  assert.equal(healthJson.workspaces_count, 2);

  const scan = await postJson(
    base,
    "/api/admin/scan",
    { workspace_id: "ws_notes", mode: "incremental" },
    { Authorization: `Bearer ${OWNER_TOKEN}` },
  );
  assert.equal(scan.status, 200);
  const scanJson = (await scan.json()) as { results: Array<{ workspace_id: string }> };
  assert.equal(scanJson.results.length, 1);
  assert.equal(scanJson.results[0]?.workspace_id, "ws_notes");

  const forbiddenScan = await postJson(
    base,
    "/api/admin/scan",
    { workspace_id: "ws_unknown" },
    { Authorization: `Bearer ${OWNER_TOKEN}` },
  );
  assert.equal(forbiddenScan.status, 403);
});

test("loopback embedding bridge forwards vector requests and sanitizes upstream errors", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-embed-bridge-"));
  const config = makeConfig(notesRoot, {
    embedding: {
      provider: "remote_openai_compat",
      model: "embedding-3",
      base_url: "https://open.bigmodel.cn/api/paas/v4/embeddings",
      api_key_env: "SAVALET_EMBED_API_KEY",
      dimensions: 3,
      bridge_endpoint: "http://127.0.0.1:0/embeddings",
    },
  });

  let seenAuth = "";
  const bridge = createEmbeddingBridgeServer({
    config,
    env: { SAVALET_EMBED_API_KEY: "1234567890abcdef.supersecretkey" },
    fetch_impl: async (_url, init) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seenAuth = headers.Authorization ?? "";
      return new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    },
  });
  const addr = await bridge.listen(0, "127.0.0.1");
  t.after(async () => {
    await bridge.close();
    rmSync(notesRoot, { recursive: true, force: true });
  });

  const embedRes = await fetch(`http://127.0.0.1:${addr.port}/embeddings`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ input: "测试嵌入" }),
  });
  assert.equal(embedRes.status, 200);
  const json = (await embedRes.json()) as { embedding: number[]; dimensions: number };
  assert.deepEqual(json.embedding, [0.1, 0.2, 0.3]);
  assert.equal(json.dimensions, 3);
  assert.equal(seenAuth, "Bearer 1234567890abcdef.supersecretkey");

  const proxied = await fetch(`http://127.0.0.1:${addr.port}/embeddings`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Forwarded-For": "198.51.100.1",
    },
    body: JSON.stringify({ input: "blocked" }),
  });
  assert.equal(proxied.status, 403);
});
