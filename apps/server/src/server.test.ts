import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, parse as parsePath } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type {
  Answer,
  Evidence,
  FileRecord,
  RequestContext,
  SavaletdClient,
  SecurityCheckPathParams,
  UserProfileEntry,
  UserProfileExport,
  UserProfileStatus,
} from "@savalet/contracts";
import { buildDocumentOutline, createMockSavaletdClient } from "@savalet/contracts";
import { createMockLlmGateway, MockLlmGateway } from "@savalet/llm-gateway";
import { createDefaultAppServices, createPluginRuntime, type PluginRuntime } from "./runtime.ts";
import { createAnnotationStore, type AnnotationStore } from "@savalet/annotations";
import { createAgentTelemetryStore } from "./telemetry.ts";
import { createPluginSettingsStore } from "./plugin-settings.ts";
import { createHarnessSettingsStore, type HarnessSettingsStore } from "./harness-settings.ts";
import { buildOwnerContext } from "./context.ts";
import { createUserProfileService, type KnowledgeProfileSource, type UserProfileService } from "@savalet/profile-user";
import {
  createEmbeddingBridgeServer,
  createSavaletServer,
  normalizeAppConfig,
  parseConfigYaml,
  type FolderPickResult,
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
    harnessSettings?: HarnessSettingsStore;
    ipc?: SavaletdClient;
    llm?: import("@savalet/llm-gateway").LlmGateway;
    env?: Record<string, string | undefined>;
    folderPicker?: () => Promise<FolderPickResult>;
    configPath?: string | null;
    config_path?: string | null;
    knowledge_org_path?: string;
    annotations_db_path?: string;
    annotations_store?: AnnotationStore;
    plugin_settings_path?: string;
    telemetry_path?: string;
    runtime?: PluginRuntime;
    now?: () => number;
    agent_home_dir?: string;
    savalet_logger?: import("./logger.ts").SavaletLogger;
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
    ...(options.llm ? { llm: options.llm } : {}),
    ...(options.profile ? { services: { profile_user: options.profile } } : {}),
    ...(options.harnessSettings ? { harness_settings: options.harnessSettings } : {}),
    ...(options.folderPicker ? { folder_picker: options.folderPicker } : {}),
    ...(options.knowledge_org_path ? { knowledge_org_path: options.knowledge_org_path } : {}),
    ...(options.annotations_db_path ? { annotations_db_path: options.annotations_db_path } : {}),
    ...(options.annotations_store ? { annotations_store: options.annotations_store } : {}),
    ...(options.plugin_settings_path ? { plugin_settings_path: options.plugin_settings_path } : {}),
    ...(options.telemetry_path ? { telemetry_path: options.telemetry_path } : {}),
    ...(options.runtime ? { runtime: options.runtime } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.agent_home_dir ? { agent_home_dir: options.agent_home_dir } : {}),
    ...(options.savalet_logger ? { savalet_logger: options.savalet_logger } : {}),
    config_path: options.configPath ?? options.config_path ?? null,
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

test("recent owner chats suggest scenarios automatically, with review and durable dismissal over HTTP", async t => {
  const { base } = await startServer(t, { handler: async () => answer("关于露营和滑雪的建议。") });
  const endpoint = "/api/admin/profile/scenarios";
  const headers = { Authorization: "Bearer " + OWNER_TOKEN };
  type Scene = import("@savalet/contracts").ProfileScenario;
  const list = async (): Promise<Scene[]> => (await (await fetch(base + endpoint, { headers })).json()).scenarios;
  for (const [n, message] of ["介绍一下家庭园艺", "讲讲家庭园艺", "介绍一下陶瓷修复", "讲讲陶瓷修复"].entries()) {
    const res = await postJson(base, "/api/chat", { message, session_id: "topic_" + n }, headers);
    assert.equal(res.status, 200);
  }
  let proposals: Scene[] = [];
  for (let n = 0; n < 60; n++) {
    proposals = (await list()).filter(p => p.suggestion);
    if (proposals.length >= 2) break;
    await delay(60);
  }
  assert.deepEqual(proposals.map(p => p.label).sort(), ["家庭园艺", "陶瓷修复"]);
  assert.equal(proposals[0]!.suggestion!.conversations, 2);
  const scope = proposals[0]!.scope;
  const accept = { action: "accept", scope };
  assert.equal((await postJson(base, endpoint, accept)).status, 403);
  assert.equal((await postJson(base, endpoint, { ...accept, keywords: "bad" }, headers)).status, 400);
  assert.equal((await postJson(base, endpoint, accept, headers)).status, 200);
  assert.equal((await postJson(base, endpoint, accept, headers)).status, 400);
  assert.equal((await postJson(base, endpoint, { action: "dismiss", scope: proposals[1]!.scope }, headers)).status, 200);
  assert.equal((await postJson(base, "/api/admin/profile/synthesize", {}, headers)).status, 200);
  const settled = await list();
  assert.equal(settled.length, 1);
  assert.equal(settled[0]!.scope, scope);
  assert.equal(settled[0]!.custom, true);
  assert.equal(settled[0]!.suggestion, undefined);
});

test("profile scenarios are owner-managed and context packs expose labels only for included preferences", async t => {
  const { base } = await startServer(t);
  const endpoint = "/api/admin/profile/scenarios";
  const headers = { Authorization: "Bearer " + OWNER_TOKEN };
  const create = { action: "create", label: "手工制作", keywords: ["皮具缝线"] };
  assert.equal((await fetch(base + endpoint)).status, 403);
  assert.equal((await postJson(base, endpoint, create)).status, 403);
  assert.deepEqual(await (await fetch(base + endpoint, { headers })).json(), { scenarios: [] });
  const added = await postJson(base, endpoint, create, headers);
  assert.equal(added.status, 200);
  const { scenarios: [item] } = await added.json();
  assert.ok(item.scope.startsWith("domain:s_"));
  assert.equal((await postJson(base, endpoint, { ...create, action: "update", scope: "ws:notes" }, headers)).status, 400);
  assert.equal((await postJson(base, endpoint, { ...create, keywords: [123] }, headers)).status, 400);
  assert.equal((await postJson(base, endpoint, create, headers)).status, 400);
  const empty = await postJson(base, endpoint, { ...create, label: "个人旅行" }, headers);
  const { scenarios: [, second] } = await empty.json();
  const saved = await postJson(base, "/api/admin/profile", {
    scope: item.scope, category: "communication", value: "在步骤前列出工具和材料", key: "supplies",
  }, headers);
  assert.ok(saved.ok);
  assert.equal((await postJson(base, endpoint, { action: "delete", scope: item.scope }, headers)).status, 400);
  assert.equal((await postJson(base, endpoint, { action: "delete", scope: second.scope }, headers)).status, 200);
  const preview = await fetch(base + "/api/admin/context-pack/preview?profile_only=1&domain=" + item.scope, { headers });
  assert.equal(preview.status, 200);
  const body = await preview.json();
  assert.match(body.combined_markdown, /手工制作/);
  assert.match(body.combined_markdown, /工具和材料/);
  assert.doesNotMatch(body.combined_markdown, /个人旅行|皮具缝线|domain:s_/);
});

test("background activity requires a direct local owner and only reports counters for live work", { timeout: 15_000 }, async t => {
  let reads = 0, time = Date.now();
  const ipc = createMockSavaletdClient();
  ipc.indexActivity = async () => {
    reads++;
    return { jobs: [{ id: 96, started_at: new Date(time).toISOString(), files_done: 0, files_total: 1,
      embedding: true, chunks_done: 128, chunks_total: 250 }] };
  };
  const started = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  const { base } = await startServer(t, { now: () => time, ipc, handler: async () => {
    started.resolve();
    await gate.promise;
    return answer("private answer");
  } });
  const url = base + "/api/admin/background-tasks";
  const headers = { Authorization: "Bearer " + OWNER_TOKEN };
  assert.ok([401, 403].includes((await fetch(url)).status));
  for (const extra of [{ "X-Forwarded-For": "127.0.0.1" }, { Via: "proxy" }, { Origin: "https://example.org" }]) {
    assert.equal((await fetch(url, { headers: { ...headers, ...extra } as Record<string, string> })).status, 403);
  }
  assert.equal((await postJson(base, "/api/admin/background-tasks", {}, headers)).status, 405);
  const remote = await startServer(t, { config: makeConfig(".", { deployment: { mode: "server" } }), ipc });
  assert.equal((await fetch(remote.base + "/api/admin/background-tasks", { headers })).status, 403);
  assert.equal(reads, 0);
  const pending = postJson(base, "/api/chat", { message: "private question" }, headers);
  try {
    await started.promise;
    const response = await fetch(url, { headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    const body = await response.json();
    assert.doesNotMatch(JSON.stringify(body), /private|notes|sender|session|authorization/i);
    assert.deepEqual(body.tasks.map((row: any) => row.kind).sort(), ["chat", "embedding"]);
    assert.equal(body.tasks.find((row: any) => row.kind === "embedding").current_progress.done, 128);
    time += 1000;
  } finally { gate.resolve(); }
  assert.equal((await pending).status, 200);
  const completed = await (await fetch(url, { headers })).json();
  assert.equal(completed.tasks.find((row: any) => row.kind === "chat").state, "completed");
  time += 16_000;
  const later = await (await fetch(url, { headers })).json();
  assert.equal(later.tasks.some((row: any) => row.kind === "chat"), false);
});

test("storage transfer requires a local owner and rejects proxy and remote origins", async t => {
  const home = mkdtempSync(join(tmpdir(), "savalet-transfer-access-"));
  const { base } = await startServer(t, {
    notesRoot: home, agent_home_dir: home, config: makeConfig(home, { storage: { data_dir: home } }),
  });
  const route = "/api/admin/storage/transfer";
  const req = { action: "list" };
  const headers = { Authorization: "Bearer " + OWNER_TOKEN };
  const ok = await postJson(base, route, req, headers);
  assert.equal(ok.status, 200);
  assert.equal((await ok.json() as { directory: string }).directory, join(home, "transfers"));
  assert.equal((await postJson(base, route, req, { ...headers, "X-Forwarded-Host": "proxy" })).status, 403);
  assert.ok([401, 403].includes((await postJson(base, route, req, { Origin: "https://example.org" })).status));
  const remote = await startServer(t, { config: makeConfig(home, { deployment: { mode: "server" } }) });
  assert.equal((await postJson(remote.base, route, req, headers)).status, 403);
});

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
    ["blog-public", "local-notes", "research-agent"],
  );
  assert.deepEqual(plugins.filter((plugin) => plugin.enabled).map((plugin) => plugin.id).sort(),
    ["blog-public", "local-notes"]);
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

test("chat response session IDs round-trip with history without crossing authenticated roles", async (t) => {
  const contexts: RequestContext[] = [];
  const { base } = await startServer(t, {
    handler: async (ctx) => {
      contexts.push(ctx);
      return answer("第二项是练琴。", "LOCAL_RAG");
    },
  });
  async function chat(session_id: string | undefined, owner: boolean) {
    const res = await postJson(base, "/api/chat", { session_id, message: "帮我安排一下" },
      owner ? { Authorization: `Bearer ${OWNER_TOKEN}` } : {});
    assert.equal(res.status, 200);
    return (await res.json()).session_id as string;
  }
  for (const id of [undefined, "s".repeat(80)]) {
    const first = await chat(id, true);
    assert.match(first, /^owner:[\w-]+$/);
    assert.equal(await chat(first, true), first);
    assert.equal(contexts.at(-1)?.session_window?.recent_messages?.at(-1)?.content, "第二项是练琴。");
    const guest = await chat(first, false);
    assert.match(guest, /^guest:[\w-]+$/);
    assert.equal(await chat(guest, false), guest);
    assert.ok(!contexts.at(-1)?.session_window?.recent_messages?.length);
    assert.notEqual(await chat(guest, true), first);
    assert.ok(!contexts.at(-1)?.session_window?.recent_messages?.length);
  }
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

test("public chat preview narrows even an authenticated owner to the guest library", async (t) => {
  const contexts: RequestContext[] = [];
  const { base } = await startServer(t, {
    handler: async (ctx) => {
      contexts.push(ctx);
      return answer(ctx.viewer.role === "owner" ? "私人资料" : "公开文章");
    },
  });
  const headers = { Authorization: "Bearer " + OWNER_TOKEN };
  const body = { message: "看哪些资料？", session_id: "preview", workspace_id: "ws_notes" };
  const privateChat = await postJson(base, "/api/chat", body, headers);
  assert.equal(privateChat.status, 200);
  assert.equal(contexts[0]?.viewer.role, "owner");
  for (const credentials of [headers, {}]) {
    const response = await postJson(base, "/api/public/chat/stream", {
      ...body, role: "owner", interaction_mode: "work", permission_mode: "auto_write",
      visible_scopes: ["ws:notes"], partition_id: "ws_notes",
    }, credentials);
    assert.equal(response.status, 200);
    const stream = await response.text();
    assert.match(stream, /公开文章/);
    assert.doesNotMatch(stream, /私人资料/);
    const ctx = contexts.at(-1)!;
    assert.equal(ctx.viewer.role, "guest");
    assert.deepEqual(ctx.viewer.visible_scopes, ["blog-public"]);
    assert.equal(ctx.location.workspace_id, undefined);
    assert.equal(ctx.session_id, "guest:preview");
    assert.ok(!JSON.stringify(ctx.session_window).includes("私人资料"));
  }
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
    assert.equal("root_path" in workspace, false);
  }
});

test("catalog exclusion is local owner only and resolves identity and scope on the server", async t => {
  const root = mkdtempSync(join(tmpdir(), "savalet-path-actions-"));
  const { base, ipc } = await startServer(t, { notesRoot: root });
  const auth = { Authorization: "Bearer " + OWNER_TOKEN };
  const proxy = { ...auth, "X-Forwarded-Host": "example.org" };
  const paths = base + "/api/admin/workspaces?include_paths=1";
  assert.equal((await fetch(paths)).status, 403);
  assert.equal((await fetch(paths, { headers: proxy })).status, 403);
  const rows = await (await fetch(paths, { headers: auth })).json() as { workspaces: { root_path?: string }[] };
  assert.equal(rows.workspaces[0].root_path, undefined);
  assert.equal(rows.workspaces[1].root_path, root);
  const org = await (await fetch(base + "/api/admin/knowledge", { headers: auth })).json() as {
    partitions: { roots: { workspace_id: string; resolved_path?: string }[] }[];
  };
  assert.equal(org.partitions.flatMap(p => p.roots).find(r => r.workspace_id === "ws_notes")?.resolved_path, root);
  const path = "/api/admin/catalog/exclusion";
  const file = { workspace_id: "ws_notes", file_id: "f123", doc_id: "d123", rel_path: "测试 1.md", excluded: true };
  assert.equal((await postJson(base, path, file)).status, 403);
  assert.equal((await postJson(base, path, file, proxy)).status, 403);
  assert.equal((await postJson(base, path, { ...file, workspace_id: "ws_blog_public" }, auth)).status, 403);
  assert.equal((await postJson(base, path, { ...file, excluded: 1 }, auth)).status, 400);
  assert.equal((await postJson(base, path, file, auth)).status, 503);
  const calls: unknown[] = [];
  ipc.setCatalogExcluded = async params => {
    calls.push(params);
    return { excluded: params.excluded, in_catalog: !params.excluded };
  };
  for (const excluded of [true, false]) {
    const response = await postJson(base, path, { ...file, excluded, visible_scopes: ["blog-public"] }, auth);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { excluded, in_catalog: !excluded });
    assert.deepEqual(calls.at(-1), { ...file, excluded, visible_scopes: ["owner-private"] });
  }
  const remote = await startServer(t, { config: makeConfig(root, { deployment: { mode: "server" } }), ipc });
  assert.equal((await postJson(remote.base, path, file, auth)).status, 403);
  assert.equal((await fetch(remote.base + "/api/admin/catalog?index_state=deleted", { headers: auth })).status, 403);
  assert.equal(calls.length, 2);
});

test("owner feedback routes corrections, inferred drafts and recall misses and rejects guests", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-feedback-http-"));
  const dataDir = join(notesRoot, "data");
  const config = makeConfig(notesRoot, {
    storage: { data_dir: dataDir, sqlite_path: join(dataDir, "fixture.sqlite") },
  });
  const profile = createUserProfileService({ storage_path: join(notesRoot, "profile.json") });
  const evidence: Evidence = {
    evidence_id: "ev_feedback", doc_id: "doc_feedback", source_type: "article",
    source_id: "doc_feedback", title: "SQLite checkpoint",
    locator: { workspace_id: "ws_blog_public", path: "blog/sqlite.md", start_line: 4, end_line: 8 },
    text: "SQLite checkpoint behavior is documented.", content_version: "hash",
    visibility: "blog-public", score: 0.75,
  };
  const ipc: SavaletdClient = {
    ...createMockSavaletdClient({ files: [], changes: [], evidences: [evidence] }),
    async searchIndex() { return { hits: [evidence] }; },
    async sliceDocument(params) {
      assert.ok(params.visible_scopes.includes("blog-public"));
      const hit = params.doc_id === "outside"
        ? { ...evidence, doc_id: "outside", visibility: "ws:unauthorized" }
        : evidence;
      return { evidence: hit, truncated: false };
    },
  };
  const llm = new MockLlmGateway({ handler: () => ({ text: "SQLite [ev_feedback]。" }) });
  const { base } = await startServer(t, {
    notesRoot, config, ipc, llm, profile, annotations_db_path: join(dataDir, "annotations.sqlite"),
  });
  const headers = { Authorization: "Bearer " + OWNER_TOKEN };
  const path = "/api/admin/chat/feedback";
  const chatInput = { message: "解释 SQLite checkpoint", session_id: "feedback_session" };
  const chat = await postJson(base, "/api/chat", chatInput, headers);
  assert.equal(chat.status, 200);
  const reply = await chat.json();
  assert.equal(reply.answer.calibration.level, "strong");
  const stream = await postJson(base, "/api/chat/stream", chatInput, headers);
  const streamText = await stream.text();
  const done = JSON.parse(streamText.match(/event: done\r?\ndata: (.+)/)![1]!);
  assert.deepEqual(done.answer.calibration, reply.answer.calibration);
  assert.notEqual(done.session_context.assistant_message_id, reply.session_context.assistant_message_id);
  const stored = await (await fetch(base + "/api/admin/sessions/feedback_session", { headers })).json();
  assert.equal(stored.session.messages.find((entry: { id: string }) =>
    entry.id === reply.session_context.assistant_message_id).calibration.level, "strong");

  const feedback = {
    session_id: chatInput.session_id, message_id: reply.session_context.assistant_message_id,
    query: "forged query", evidence_ids: ["ev_forged"],
  };
  const post = (reason: string, note: string, extra: Record<string, unknown> = {}) =>
    postJson(base, path, { ...feedback, reason, note, ...extra }, headers);
  assert.equal((await fetch(base + path)).status, 403);
  assert.equal((await postJson(base, path, { ...feedback, role: "owner", reason: "missed_retrieval", note: "no" })).status, 403);
  assert.equal((await fetch(base + path + "/unknown", { method: "DELETE" })).status, 403);
  assert.equal((await post("unknown", "no")).status, 400);
  assert.equal((await post("missed_retrieval", "   ")).status, 400);
  assert.equal((await post("missed_retrieval", "x".repeat(1001))).status, 400);
  assert.equal((await post("outdated_source", "bad anchor", { doc_id: evidence.doc_id, anchor_end_line: 3 })).status, 400);
  assert.equal((await post("outdated_source", "private doc", { doc_id: "outside", scope: "blog-public" })).status, 404);

  const correction = await post("outdated_source", "正确版本使用 TF1。 api_key=private-secret-value", {
    doc_id: evidence.doc_id, anchor_start_line: 4, anchor_end_line: 8,
  });
  assert.equal(correction.status, 201);
  const fixed = await correction.json();
  assert.equal(fixed.message, "已沉淀为勘误批注");
  assert.equal(fixed.item.query, chatInput.message);
  assert.deepEqual(fixed.item.evidence_ids, ["ev_feedback"]);
  assert.equal(fixed.item.rel_path, "blog/sqlite.md");
  assert.doesNotMatch(fixed.item.note, /private-secret-value/);
  const annotations = await (await fetch(base + "/api/admin/annotations?doc_id=doc_feedback", { headers })).json();
  assert.ok(annotations.annotations.some((row: Record<string, unknown>) =>
    row.annotation_id === fixed.item.routed_id && row.kind === "correction" && row.status === "active" &&
    row.origin === "owner" && row.source_agent === "chat-feedback" && row.anchor_start_line === 4 &&
    row.anchor_end_line === 8 && row.visibility === "owner-private",
  ));
  assert.equal((await postJson(base, "/api/chat", chatInput, headers)).status, 200);
  assert.match(llm.calls.at(-1)!.envelope.dynamic_suffix.join("\n"), /正确版本使用 TF1/);
  assert.match(llm.calls.at(-1)!.envelope.dynamic_suffix.join("\n"), /版本提示：.*勘误批注/);
  const offline = await createDefaultAppServices(config, ipc, undefined, notesRoot, {});
  const owner = buildOwnerContext({}, chatInput.message, config);
  const shared = await offline.annotations?.listActiveForDocs(owner, [evidence.doc_id], new Map());
  assert.equal(shared?.[0]?.annotation_id, fixed.item.routed_id);
  assert.equal((await postJson(base, "/api/chat", chatInput)).status, 200);
  assert.doesNotMatch(llm.calls.at(-1)!.envelope.dynamic_suffix.join("\n"), /TF1|版本提示/);

  const unanchored = await post("wrong_understanding", "这轮理解偏了");
  assert.equal(unanchored.status, 201);
  assert.equal((await unanchored.json()).item.routed_id, undefined);
  const styleNote = "Prefer brief direct answers with bullet points.";
  const style = await post("style_or_term", styleNote);
  assert.equal(style.status, 201);
  const draft = (await style.json()).item;
  assert.equal(draft.routed_to, "profile");
  const profileEntries = await (await fetch(base + "/api/admin/profile?status=draft", { headers })).json();
  assert.ok(profileEntries.entries.some((entry: UserProfileEntry) =>
    entry.entry_id === draft.routed_id && entry.origin === "inferred" && entry.status === "draft",
  ));
  assert.equal((await postJson(base, "/api/admin/profile/reject", { entry_id: draft.routed_id }, headers)).status, 200);
  const retried = await post("style_or_term", styleNote);
  assert.equal(retried.status, 201);
  assert.equal((await retried.json()).item.routed_id, undefined);

  const missed = await post("missed_retrieval", "没有搜到新版索引笔记");
  assert.equal(missed.status, 201);
  const miss = (await missed.json()).item;
  assert.equal(miss.routed_to, "recall_miss");
  const filtered = await (await fetch(base + path + "?reason=missed_retrieval", { headers })).json();
  assert.deepEqual(filtered.items, [miss]);
  assert.deepEqual(filtered.stats, { total: 5, missed_retrieval: 1, annotation_created: 1, profile_drafted: 1 });
  const mission = await fetch(base + "/api/admin/mission-control", { headers });
  assert.equal(mission.status, 200);
  assert.equal((await mission.json()).inflow.missed_retrievals, 1);
  assert.equal(existsSync(join(dataDir, "chat-feedback.json")), false);
  assert.equal((await fetch(base + path + "/" + miss.feedback_id, { method: "DELETE", headers })).status, 200);
  const cleared = await (await fetch(base + path + "?reason=missed_retrieval", { headers })).json();
  assert.deepEqual(cleared.items, []);
  assert.equal(cleared.stats.total, 4);
  for (const note of ["本轮写博客时，只给标题。", "在这个项目里请使用内部术语。"]) {
    assert.equal((await (await post("style_or_term", note)).json()).item.routed_id, undefined);
  }
  const routine = "以后写博客时，先给两个标题，因为我要对比风格。";
  const id = (await (await post("style_or_term", routine)).json()).item.routed_id;
  assert.ok(id);
  const pending = await (await fetch(base + "/api/admin/profile?status=draft", { headers })).json();
  const proposal = pending.entries.find((e: UserProfileEntry) => e.entry_id === id);
  assert.equal(proposal.value, "写博客时，先给两个标题。");
  assert.equal(proposal.evidence.excerpt, routine);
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

test("profile samples diverse private notes and verifies catalog, document, scope and version before using excerpts", async t => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-samples-"));
  const profile = createUserProfileService({ storage_path: join(notesRoot, "profile.json") });
  let captured: readonly KnowledgeProfileSource[] = [];
  profile.synthesizeFromKnowledge = async (_ctx, sources) => {
    captured = sources;
    return [];
  };
  const file = (rel_path: string): FileRecord => ({
    file_id: rel_path, doc_id: rel_path, rel_path, mime: rel_path.endsWith(".md") ? "text/markdown" : "application/json",
    workspace_id: "ws_notes", visibility: "ws:notes", index_state: "indexed", size_bytes: 32,
    content_hash: "latest", processing_depth: "deep-index", indexed_at: null, error_message: null,
    source_updated_at: "2026-01-01T00:00:00Z",
  });
  const files = [
    file("package.json"), file("tsconfig.json"), file("笔记/一.md"), file("笔记/二.md"), file("笔记/三.md"),
    file("绘画/颜色.md"), file("校验/跨库.md"), file("范围/公开.md"), file("文档/错误.md"), file("版本/过期.md"),
    { ...file("照片/春日.jpg"), index_state: "skipped" as const, mime: "image/jpeg", processing_depth: "catalog-only" as const },
    { ...file("隐藏/错库.md"), workspace_id: "ws_other" }, { ...file("隐藏/博客.md"), visibility: "blog-public" },
    { ...file("隐藏/已删除.md"), index_state: "deleted" as const },
  ];
  const ipc = createMockSavaletdClient();
  const reads: Parameters<SavaletdClient["sliceDocument"]>[0][] = [];
  const catalogs: Parameters<SavaletdClient["listCatalog"]>[0][] = [];
  ipc.listCatalog = async params => {
    catalogs.push(params);
    return { files, total: files.length };
  };
  ipc.sliceDocument = async params => {
    reads.push(params);
    const path = params.doc_id;
    return { evidence: {
      evidence_id: "ev", source_type: "note", source_id: "notes", title: "记录",
      doc_id: path.includes("错误") ? "different" : path,
      locator: { workspace_id: path.includes("跨库") ? "ws_other" : "ws_notes", path },
      visibility: path.includes("公开") ? "blog-public" : "ws:notes",
      content_version: path.includes("过期") ? "old" : "latest",
      text: "---\ntags: [风景]\n---",
    } };
  };
  const { base } = await startServer(t, { notesRoot, ipc, profile });
  const result = await postJson(base, "/api/admin/profile/synthesize", {}, { Authorization: "Bearer " + OWNER_TOKEN });
  assert.equal(result.status, 200);
  assert.ok(catalogs.some(c => c.workspace_id === "ws_notes" && c.visible_scopes.includes("ws:notes") &&
    !c.visible_scopes.includes("blog-public")));
  assert.equal(reads.length, 6);
  assert.equal(new Set(reads.map(r => r.doc_id.split("/")[0])).size, 6);
  assert.ok(reads.every(r => r.workspace_id === "ws_notes" && r.visible_scopes.join() === "ws:notes" && r.doc_id.endsWith(".md")));
  assert.equal(captured[0]?.sample_files.length, 11);
  assert.ok(captured[0]?.sample_files.some(f => f.mime === "image/jpeg"));
  assert.deepEqual(captured[0]?.excerpts.map(e => e.rel_path.split("/")[0]).sort(), ["笔记", "绘画"]);
});

test("admin profile synthesize scans catalogRes.files and owner sessions programmatically and supports batch review", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-profile-synth-"));
  const recentIso = new Date(Date.now() - 2 * 24 * 3600 * 1000).toISOString();
  const ipc = createMockSavaletdClient({
    files: [
      {
        file_id: "fl_py_1",
        doc_id: "doc_py_1",
        workspace_id: "ws_notes",
        rel_path: "数学建模/data_clean.py",
        mime: "text/x-python",
        size_bytes: 512,
        content_hash: "hash_py_1",
        processing_depth: "full",
        visibility: "ws:notes",
        index_state: "indexed",
        source_updated_at: recentIso,
        indexed_at: recentIso,
        error_message: null,
      },
      {
        file_id: "fl_md_1",
        doc_id: "doc_md_1",
        workspace_id: "ws_notes",
        rel_path: "数学建模/优化模型笔记.md",
        mime: "text/markdown",
        size_bytes: 820,
        content_hash: "hash_md_1",
        processing_depth: "full",
        visibility: "ws:notes",
        index_state: "indexed",
        source_updated_at: recentIso,
        indexed_at: recentIso,
        error_message: null,
      },
      {
        file_id: "fl_pub_1",
        doc_id: "doc_pub_1",
        workspace_id: "ws_blog_public",
        rel_path: "posts/rust_guide.md",
        mime: "text/markdown",
        size_bytes: 300,
        content_hash: "hash_pub_1",
        processing_depth: "full",
        visibility: "blog-public",
        index_state: "indexed",
        source_updated_at: recentIso,
        indexed_at: recentIso,
        error_message: null,
      },
    ],
    evidences: [
      {
        evidence_id: "ev_py_1",
        doc_id: "doc_py_1",
        chunk_id: "ck_py_1",
        title: "data_clean.py",
        excerpt: "import numpy as np\nimport pandas as pd\n# 数学建模数据清洗",
        locator: { workspace_id: "ws_notes", path: "数学建模/data_clean.py", start_line: 1, end_line: 10 },
        visibility: "ws:notes",
        content_version: "hash_py_1",
        score: 1,
      },
    ],
    changes: [],
  });

  const { base } = await startServer(t, { notesRoot, ipc });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  // 先产生一条真实主人会话，验证 synthesize 会一并读取持久化对话（用户提问 + Savalet 回复）
  const chatRes = await postJson(
    base,
    "/api/chat",
    {
      message: "以后先给结论，尽量用程序化代码减少 LLM 调用，界面保持克制简洁。",
      session_id: "ses_synth_hist",
      workspace_id: "ws_notes",
    },
    headers,
  );
  assert.equal(chatRes.status, 200);

  // 明确指令随请求进入待审，后续批量归纳不能再生成同样的建议。
  const immediate = await fetch(base + "/api/admin/profile?status=draft", { headers });
  assert.equal(immediate.status, 200);
  const { entries: early } = await immediate.json() as { entries: UserProfileEntry[] };
  const instructions = early.filter(e => ["engineering_constraints", "visual_design_taste"].includes(e.key));
  assert.equal(instructions.length, 2);
  assert.ok(instructions.every(e => e.scope === "ws:notes" && e.status === "draft"));

  // 公开访客不得触发归纳
  const guestSynth = await fetch(`${base}/api/admin/profile/synthesize`, { method: "POST" });
  assert.equal(guestSynth.status, 403);

  // 主人无 body 触发默认纯程序化归纳（同时覆盖 catalogRes.files 与持久化历史会话）
  const synthRes = await fetch(`${base}/api/admin/profile/synthesize`, {
    method: "POST",
    headers,
  });
  assert.equal(synthRes.status, 200);
  const synthBody = (await synthRes.json()) as {
    created: UserProfileEntry[];
    entries: UserProfileEntry[];
    scanned_workspaces: number;
    scanned_files: number;
    scanned_sessions: number;
    mode: string;
  };
  assert.equal(synthBody.mode, "programmatic");
  assert.equal(synthBody.scanned_workspaces, 1);
  assert.equal(synthBody.scanned_files, 2);
  assert.ok(synthBody.scanned_sessions >= 1);
  assert.ok(synthBody.created.length >= 4, `应归纳出目录与对话草稿，实际 ${synthBody.created.length}`);
  assert.ok(synthBody.created.some((e) => e.key === "primary_domains"));
  assert.ok(synthBody.created.some((e) => e.key === "tech_stack"));
  for (const instruction of instructions) {
    const matches = synthBody.entries.filter(e => e.key === instruction.key);
    assert.deepEqual(matches.map(e => e.entry_id), [instruction.entry_id]);
    assert.ok(!synthBody.created.some(e => e.key === instruction.key));
  }

  // 即时和后台两条通道产生的草稿都要经本人审核。
  const pending = synthBody.entries.filter(e => e.status === "draft");
  const batchRes = await postJson(
    base,
    "/api/admin/profile/review-batch",
    { action: "confirm", entry_ids: pending.map((e) => e.entry_id) },
    headers,
  );
  assert.equal(batchRes.status, 200);
  const batchBody = (await batchRes.json()) as { updated: UserProfileEntry[]; entries: UserProfileEntry[] };
  assert.equal(batchBody.updated.length, pending.length);
  assert.ok(batchBody.updated.every((e) => e.status === "active"));

  // 导出验证自然语言 Agent 简报
  const exportRes = await fetch(`${base}/api/admin/profile/export`, { headers });
  assert.equal(exportRes.status, 200);
  const exportBody = (await exportRes.json()) as UserProfileExport;
  assert.match(exportBody.markdown_snippet, /^## 协作偏好/);
  assert.doesNotMatch(exportBody.markdown_snippet, /个人画像速览|资料涉及|资料中出现|长期深耕/);
  assert.ok(exportBody.entries.some(e => e.key === "primary_domains"));
  assert.doesNotMatch(exportBody.markdown_snippet, /Rust/);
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

test("uninstalling public Q&A closes guest access across restarts, reinstall is private until enabled", async t => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-plugin-removed-"));
  const plugin_settings_path = join(notesRoot, "data", "plugin-settings.json");
  const { base, server } = await startServer(t, { notesRoot, plugin_settings_path });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" };
  const patch = (url: string, data: unknown) => fetch(url + "/api/admin/plugins/blog-public", {
    method: "PATCH", headers, body: JSON.stringify(data),
  });
  assert.equal((await patch(base, { installed: false, enabled: true })).status, 400);
  assert.equal((await patch(base, { settings: { obsolete: true } })).status, 200);
  const removed = await patch(base, { installed: false });
  assert.equal(removed.status, 200);
  const plugin = (await removed.json()).plugin;
  assert.equal(plugin.installed, false);
  assert.equal(plugin.reinstallable, true);
  assert.deepEqual(plugin.settings, {});
  assert.equal(server.runtime.plugin_host.has("blog-public"), false);
  assert.equal(server.runtime.tools.has("blog.search"), false);
  assert.equal((await patch(base, { enabled: true })).status, 409);
  const other = await startServer(t, { plugin_settings_path });
  assert.equal(other.server.runtime.plugin_host.has("blog-public"), false);
  for (const url of [base, other.base]) {
    for (const path of ["/api/chat", "/api/chat/stream"]) {
      assert.equal((await postJson(url, path, { message: "articles" })).status, 403);
    }
    assert.equal((await fetch(url + "/atlas")).status, 404);
    assert.equal((await fetch(url + "/api/admin/plugins", { headers })).status, 200);
    assert.ok([401, 403].includes((await postJson(url, "/api/context/brief", { query: "docs" })).status));
    assert.ok([401, 403].includes((await postJson(url, "/mcp", {
      jsonrpc: "2.0", id: 1, method: "tools/list",
    })).status));
  }
  const reinstall = await patch(other.base, { installed: true });
  const response = await reinstall.json();
  assert.equal(reinstall.status, 200, response.error);
  const restored = response.plugin;
  assert.equal(restored.installed, true);
  assert.equal(restored.enabled, false);
  assert.equal((await postJson(other.base, "/api/chat", { message: "articles" })).status, 403);
  assert.equal((await patch(other.base, { enabled: true })).status, 200);
  assert.equal(other.server.runtime.tools.has("blog.search"), true);
  assert.equal((await postJson(other.base, "/api/chat", { message: "articles" })).status, 200);
});

test("owner plugin controls revoke live tools and hooks and restore persisted settings at startup", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-plugin-http-"));
  const pluginSettingsPath = join(notesRoot, "data", "plugin-settings.json");
  const { server, base } = await startServer(t, { notesRoot, plugin_settings_path: pluginSettingsPath });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };
  const route = "/api/admin/plugins";
  const patch = (id: string, body: unknown, auth: Record<string, string> = headers) =>
    fetch(`${base}${route}/${id}`, {
      method: "PATCH", headers: { "Content-Type": "application/json", ...auth }, body: JSON.stringify(body),
    });

  assert.equal((await fetch(base + route)).status, 403);
  assert.equal((await patch("blog-public", { enabled: false }, {})).status, 403);
  const initialResponse = await fetch(base + route, { headers });
  assert.equal(initialResponse.status, 200);
  const initial = await initialResponse.json();
  assert.equal(initial.deployment_mode, "local");
  const plugin = (id: string) => initial.plugins.find((item: { id: string }) => item.id === id);
  const blog = plugin("blog-public");
  const notes = plugin("local-notes");
  const research = plugin("research-agent");
  const dock = plugin("harness-dock");
  const companion = plugin("desktop-companion");
  assert.equal(companion.enabled, false);
  assert.equal(companion.toggleable, false);
  assert.match(companion.security_boundary, /不会读取剪贴板/);
  assert.equal(blog.enabled, true);
  assert.equal(blog.title, "公开问答");
  assert.match(blog.security_boundary, /只读/);
  assert.match(notes.security_boundary, /默认逐次确认.*自动写入/);
  assert.match(dock.security_boundary, /知侍不能向终端发送命令/);
  assert.match(dock.security_boundary, /停用插件会结束所有终端会话/);
  assert.ok(blog.tools.includes("blog.search"));
  assert.ok(blog.hooks.some((hook: { event: string }) => hook.event === "context.assemble"));
  assert.equal(notes.toggleable, true);
  assert.equal(research.installed, true);
  assert.equal(research.toggleable, true);
  assert.equal(research.enabled, false);
  assert.equal(dock.planned, false);
  assert.equal(dock.toggleable, false);
  assert.equal((await patch("third-party", { enabled: true })).status, 404);
  const dockResponse = await patch("harness-dock", { enabled: true });
  assert.equal(dockResponse.status, 403);
  assert.equal((await dockResponse.json()).error, "DESKTOP_ONLY");
  assert.equal((await patch("blog-public", { enabled: "false" })).status, 400);

  const off = await patch("blog-public", { enabled: false, settings: { compact: true } });
  assert.equal(off.status, 200);
  const disabled = (await off.json()).plugin;
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.tools, []);
  assert.deepEqual(disabled.hooks, []);
  assert.equal(server.runtime.tools.has("blog.search"), false);
  const ownerCtx = buildOwnerContext({}, "", server.config);
  const hooked = await server.runtime.plugin_host.dispatchHook("context.assemble", ownerCtx);
  assert.equal(hooked.handlers, 0);
  const health = await (await fetch(base + "/api/health")).json();
  assert.equal(health.plugins.find((plugin: { id: string }) => plugin.id === "blog-public").enabled, false);

  assert.equal((await postJson(base, "/api/public/chat/stream", { message: "预览" }, headers)).status, 403);
  const restarted = await startServer(t, { plugin_settings_path: pluginSettingsPath });
  const recovered = await (await fetch(restarted.base + route, { headers })).json();
  assert.equal(restarted.server.runtime.tools.has("blog.search"), false);
  assert.deepEqual(recovered.plugins[0].settings, { compact: true });
  assert.equal(recovered.plugins[0].enabled, false);
  const on = await patch("blog-public", { enabled: true });
  assert.equal(on.status, 200);
  assert.equal((await on.json()).plugin.enabled, true);
  assert.equal(server.runtime.tools.has("blog.search"), true);
  assert.equal((await server.runtime.plugin_host.dispatchHook("context.assemble", ownerCtx)).handlers, 1);
  const events = (await (await fetch(base + route, { headers })).json()).events;
  assert.ok(events.some((event: { event: string; plugin_id: string }) =>
    event.event === "disabled" && event.plugin_id === "blog-public"));
  assert.ok(server.savalet_logger.query().entries.some((entry) => entry.event === "plugin_settings_updated"));

  assert.equal((await patch("local-notes", { enabled: false })).status, 200);
  assert.equal(server.runtime.tools.has("local_notes.write"), false);
  assert.equal((await postJson(base, "/api/admin/notes/confirm", {}, headers)).status, 403);
  assert.equal((await patch("local-notes", { enabled: true })).status, 200);
  assert.equal(server.runtime.tools.has("local_notes.write"), true);

  rmSync(pluginSettingsPath);
  mkdirSync(pluginSettingsPath);
  const failed = await patch("blog-public", { enabled: false });
  assert.equal(failed.status, 500);
  assert.equal((await failed.json()).error, "PLUGIN_SETTINGS_WRITE_FAILED");
  assert.equal(server.runtime.tools.has("blog.search"), true);
});

test("research agent toggles live, publishes a read-only patch approval, and backs up the confirmed note", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-research-http-"));
  const settings = join(notesRoot, "data", "plugin-settings.json");
  const rel_path = "research.md";
  const note = join(notesRoot, rel_path);
  const original = "# Results\r\nold result\r\n";
  writeFileSync(note, original);
  const args = {
    workspace_id: "ws_notes", scope: "ws:notes", rel_path,
    target_text: "old result", replacement_text: "revised result", reason: "Correct the finding",
  };
  const { server, base, calls } = await startServer(t, {
    notesRoot, plugin_settings_path: settings,
    handler: async (ctx, deps) => {
      const { tools } = deps as { tools: PluginRuntime["tools"] };
      const call = { call_id: "patch", tool_name: "research.patch_note", arguments: args };
      const result = await tools.invoke(ctx, call);
      assert.equal(result.status, ctx.viewer.role === "owner" ? "pending_approval" : "denied");
      if (ctx.viewer.role === "owner") await tools.invoke(ctx, { ...call, call_id: "duplicate" });
      return answer("Review the proposed change.");
    },
  });
  const headers = { Authorization: "Bearer " + OWNER_TOKEN };
  const plugins = "/api/admin/plugins";
  const confirm = "/api/admin/notes/confirm";
  const toggle = (enabled: boolean) => fetch(base + plugins + "/research-agent", {
    method: "PATCH", headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
  const patchArgs = { ...args, mode: "patch" };
  assert.equal((await postJson(base, confirm, patchArgs, headers)).status, 403);
  assert.equal((await toggle(true)).status, 200);
  const toolNames = ["research.outline_read", "research.propose_annotation", "research.patch_note"];
  for (const tool of toolNames) assert.equal(server.runtime.tools.has(tool), true);
  const ctx = buildOwnerContext({}, "", server.config);
  const route = { route: "AGENT_LOOP" };
  const hook = () => server.runtime.plugin_host.dispatchHook("context.assemble", ctx, route, "AGENT_LOOP");
  assert.equal((await hook()).handlers, 1);

  const restarted = await startServer(t, { plugin_settings_path: settings });
  assert.equal(restarted.server.runtime.tools.has("research.patch_note"), true);

  const chat = await postJson(base, "/api/chat", { message: "Update the research note" }, headers);
  assert.equal(chat.status, 200);
  const { approvals } = await chat.json();
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].tool_name, "research.patch_note");
  const { diff_preview, ...argumentsSent } = approvals[0].arguments;
  assert.deepEqual(argumentsSent, patchArgs);
  assert.match(diff_preview, /@@ -2,1 \+2,1 @@\n-old result\r\n\+revised result/);
  const guest = await postJson(base, "/api/chat", { message: "Update the research note" });
  assert.deepEqual((await guest.json()).approvals, []);
  assert.equal(readFileSync(note, "utf8"), original);
  assert.equal((await postJson(base, confirm, approvals[0].arguments)).status, 403);
  assert.equal((await postJson(base, confirm, { ...patchArgs, scope: "blog-public" }, headers)).status, 403);
  assert.equal((await postJson(base, confirm, { ...patchArgs, workspace_id: "ws_blog_public" }, headers)).status, 403);

  const bound = { ...approvals[0].arguments, approval_id: approvals[0].approval_id };
  assert.match(bound.approval_id, /^apr_/);
  assert.equal((await postJson(base, confirm, { ...bound, replacement_text: "other" }, headers)).status, 409);
  const response = await postJson(base, confirm, bound, headers);
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.status, "success");
  assert.equal(result.rel_path, rel_path);
  assert.equal(result.audit.confirmed_by, "owner");
  assert.equal(result.audit.path_check, "allowed");
  assert.match(result.backup_path, /^research\.md\.savalet-bak\./);
  assert.deepEqual(await (await postJson(base, confirm, bound, headers)).json(), result);
  assert.equal((await postJson(base, confirm, { ...bound, target_text: "other" }, headers)).status, 409);
  assert.equal((await postJson(base, confirm, { ...bound, mode: "append" }, headers)).status, 409);
  assert.equal(readFileSync(join(notesRoot, result.backup_path), "utf8"), original);
  const updated = original.replace(args.target_text, args.replacement_text);
  assert.equal(readFileSync(note, "utf8"), updated);
  assert.equal(result.bytes_written, Buffer.byteLength(updated));
  assert.ok(calls.some((call) => call.workspace_id === "ws_notes" && call.rel_path === rel_path && call.op === "write_note"));
  assert.ok(server.savalet_logger.query().entries.some((entry) => entry.event === "note_patch_confirmed"));

  const stale = await postJson(base, confirm, args, headers);
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).reason_code, "TARGET_NOT_FOUND");
  writeFileSync(note, original);
  const second = await (await postJson(base, "/api/chat", { message: "Check the snapshot" }, headers)).json();
  const proposal = second.approvals[0];
  const changed = original + "Separate edit\r\n";
  writeFileSync(note, changed);
  const changedResponse = await postJson(base, confirm, {
    ...proposal.arguments, approval_id: proposal.approval_id,
  }, headers);
  assert.equal(changedResponse.status, 409);
  const changedResult = await changedResponse.json();
  assert.equal(changedResult.error, "TARGET_CHANGED");
  assert.match(changedResult.approval_receipt.text, /原文已变动/);
  assert.equal(readFileSync(note, "utf8"), changed);
  writeFileSync(note, updated);
  assert.equal((await toggle(false)).status, 200);
  for (const tool of toolNames) assert.equal(server.runtime.tools.has(tool), false);
  assert.equal((await hook()).handlers, 0);
  assert.equal((await postJson(base, confirm, {
    ...patchArgs, target_text: args.replacement_text, replacement_text: "unapproved",
  }, headers)).status, 403);
  assert.equal(readFileSync(note, "utf8"), updated);
});

test("the agent loop uses the research hook and verifies citations from section slices", async (t) => {
  const outline = buildDocumentOutline({
    doc_id: "public_research", file_id: "file", workspace_id: "ws_blog_public", rel_path: "research.md",
    title: "Research", mime: "text/markdown", visibility: "blog-public", content_hash: "v1",
    text: "# Findings\nThe published finding.\n",
  });
  const node = outline.nodes[0]!;
  const llm = new MockLlmGateway({ handler: ({ call_index }) =>
    call_index === 0 ? {
      tool_calls: [{
        call_id: "read", tool_name: "research.outline_read",
        arguments: { doc_id: outline.doc_id, node_id: node.node_id },
      }],
    } : { text: "已发表的发现 [ev_research]。" },
  });
  const { base } = await startServer(t, {
    llm,
    ipc: {
      ...createMockSavaletdClient(),
      async getOutline(params) {
        assert.deepEqual(params.visible_scopes, ["blog-public"]);
        return { outline };
      },
      async sliceDocument(params) {
        assert.deepEqual(params.visible_scopes, ["blog-public"]);
        return {
          evidence: {
            evidence_id: "ev_research", source_type: "article", doc_id: outline.doc_id, source_id: outline.file_id,
            title: outline.title, content_version: outline.content_hash, visibility: outline.visibility,
            text: "The published finding.",
            locator: { path: outline.rel_path, start_line: node.start_line, end_line: node.end_line },
          },
          truncated: false,
        };
      },
    },
  });
  assert.equal((await fetch(base + "/api/admin/plugins/research-agent", {
    method: "PATCH",
    headers: { Authorization: "Bearer " + OWNER_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  })).status, 200);
  const response = await postJson(base, "/api/chat", { message: "跨时间对比一下这些文章的变化" });
  assert.equal(response.status, 200);
  const { answer: researchAnswer } = await response.json();
  assert.equal(researchAnswer.route, "AGENT_LOOP");
  assert.deepEqual(researchAnswer.evidence_ids, ["ev_research"]);
  assert.match(llm.calls[0]!.envelope.dynamic_suffix.join("\n"), /用 research\.outline_read/);
  assert.doesNotMatch(llm.calls[0]!.envelope.dynamic_suffix.join("\n"), /research\.propose_annotation/);
});

test("research annotation tool stores an owner-private draft even when enabled from config", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-research-drafts-"));
  const annotations = createAnnotationStore({ db_path: ":memory:" });
  t.after(() => annotations.close());
  const outline = buildDocumentOutline({
    doc_id: "note_doc", file_id: "note_file", workspace_id: "ws_notes", rel_path: "research.md",
    title: "Research", mime: "text/markdown", visibility: "ws:notes", content_hash: "v1",
    text: "# Findings\nCurrent original text.\n",
  });
  writeFileSync(join(notesRoot, outline.rel_path), "# Findings\nCurrent original text.\n");
  const { server } = await startServer(t, {
    notesRoot,
    config: makeConfig(notesRoot, { plugins: { "research-agent": { enabled: true } } }),
    ipc: { ...createMockSavaletdClient(), async getOutline() { return { outline }; } },
    annotations_store: annotations,
  });
  const result = await server.runtime.tools.invoke(buildOwnerContext({}, "", server.config), {
    call_id: "draft", tool_name: "research.propose_annotation",
    arguments: {
      doc_id: outline.doc_id, node_id: outline.nodes[0]?.node_id, kind: "correction",
      title: "Check a detail", body: "The interpretation needs review.",
    },
  });
  assert.equal(result.status, "success");
  const draft = annotations.getById(String(result.content.annotation_id));
  assert.equal(draft?.doc_id, outline.doc_id);
  assert.equal(draft?.source_content_hash, outline.content_hash);
  assert.equal(draft?.status, "draft");
  assert.equal(draft?.origin, "agent_draft");
  assert.equal(draft?.source_agent, "research-agent");
  assert.equal(draft?.visibility, "owner-private");
  assert.equal(draft?.anchor_start_line, outline.nodes[0]?.start_line);
  assert.equal(readFileSync(join(notesRoot, outline.rel_path), "utf8"), "# Findings\nCurrent original text.\n");
});

test("server mode locks local notes and rejects research patches with the research plugin enabled", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-plugin-server-mode-"));
  const config = makeConfig(notesRoot, { deployment: { mode: "server" } });
  const options = { data_dir: notesRoot, storage_path: join(notesRoot, "plugin-settings.json") };
  createPluginSettingsStore(options).update("local-notes", { enabled: true });
  const ipc = createMockSavaletdClient({ files: [], changes: [], evidences: [] });
  const runtime = await createPluginRuntime(config, ipc);
  assert.equal(runtime.plugin_host.isEnabled("research-agent"), false);
  const { base } = await startServer(t, {
    notesRoot, config, ipc, runtime, plugin_settings_path: options.storage_path,
  });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}`, "Content-Type": "application/json" };
  const route = "/api/admin/plugins";
  const payload = await (await fetch(base + route, { headers })).json();
  assert.equal(payload.deployment_mode, "server");
  assert.equal(runtime.tools.has("local_notes.write"), false);
  assert.equal(payload.plugins[1].installed, true);
  assert.equal(payload.plugins[1].enabled, false);
  assert.equal(payload.plugins[1].toggleable, false);
  assert.equal(payload.plugins[2].installed, true);
  assert.equal(payload.plugins[2].toggleable, true);
  assert.equal(payload.plugins[2].enabled, false);
  const enabled = JSON.stringify({ enabled: true });
  const locked = await fetch(`${base}${route}/local-notes`, { method: "PATCH", headers, body: enabled });
  assert.equal(locked.status, 403);
  assert.equal((await locked.json()).error, "LOCAL_ONLY");
  const research = await fetch(`${base}${route}/research-agent`, { method: "PATCH", headers, body: enabled });
  assert.equal(research.status, 200);
  assert.equal((await research.json()).plugin.enabled, true);
  const args = {
    workspace_id: "ws_notes", scope: "ws:notes", rel_path: "keep.md",
    mode: "patch", target_text: "old", replacement_text: "new",
  };
  const note = join(notesRoot, args.rel_path);
  writeFileSync(note, "old");
  const invocation = await runtime.tools.invoke(buildOwnerContext({}, "", config), {
    call_id: "server-patch", tool_name: "research.patch_note",
    arguments: { workspace_id: args.workspace_id, scope: args.scope, rel_path: args.rel_path,
      target_text: args.target_text, replacement_text: args.replacement_text },
  });
  assert.equal(invocation.status, "denied");
  assert.equal(invocation.content.reason_code, "ACTION_FORBIDDEN");
  assert.equal((await postJson(base, "/api/admin/notes/confirm", args, headers)).status, 403);
  assert.equal(readFileSync(note, "utf8"), "old");
});

test("mission control aggregates recent agent activity, scoped inflow and partitions without an LLM", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-mission-http-"));
  const now = Date.parse("2026-12-08T12:00:00.000Z");
  const day = 24 * 60 * 60 * 1000;
  const telemetryPath = join(notesRoot, "agent-telemetry.jsonl");
  const telemetry = createAgentTelemetryStore({ file_path: telemetryPath });
  function record(client: string, ageDays: number, query?: string) {
    telemetry.record({
      client_name: client, transport: "mcp_stdio", role: "owner", status: "allowed",
      tool_name: "savalet_outline_document", duration_ms: 10, estimated_tokens_saved: 20,
      timestamp: new Date(now - day * ageDays).toISOString(), query,
    });
  }
  record("Codex CLI", 2, "outline anchors");
  record("Expired Agent", 8);
  for (const client of ["Claude Code", "OpenCode", "Antigravity", "Kimi Code", "Cursor", "Windsurf"]) {
    record(client, 4);
  }

  let time = now - 1000;
  const annotations = createAnnotationStore({ db_path: ":memory:", now: () => new Date(time++) });
  const source = {
    doc_id: "doc_public", workspace_id: "ws_blog_public", rel_path: "article.md",
    scope: "blog-public", source_content_hash: "original", body: "Private annotation body",
    source_agent: "Codex",
  };
  annotations.propose({ ...source, title: "Stale annotation" }, { origin: "owner" });
  for (let index = 0; index < 501; index++) {
    annotations.propose({
      ...source, doc_id: `doc_draft_${index}`, title: `Annotation ${index}`,
    });
  }
  const invisible = annotations.propose({ ...source, scope: "ws:unconfigured", title: "Invisible" });
  const ipc = createMockSavaletdClient({
    files: [{
      ...source, file_id: "file_public", size_bytes: 400, mime: "text/markdown",
      processing_depth: "deep-index", visibility: "blog-public", content_hash: "updated",
      index_state: "indexed", indexed_at: null, source_updated_at: null, error_message: null,
    }],
    changes: [], evidences: [],
  });
  const llm = new MockLlmGateway();
  const { base } = await startServer(t, {
    notesRoot, ipc, profile: makeProfileService(), annotations_store: annotations,
    telemetry_path: telemetryPath, now: () => now, llm,
  });
  t.after(() => annotations.close());
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}`, "X-Savalet-Client": "Codex CLI" };
  const brief = await postJson(base, "/api/context/brief", {
    query: "SQLite checkpoint api_key=private-secret-value C:/Users/admin/private.md", include_profile: false,
  }, headers);
  assert.equal(brief.status, 200);
  const mcp = await postJson(base, "/mcp", {
    jsonrpc: "2.0", id: 1, method: "tools/call",
    params: { name: "savalet_search_evidence", arguments: { query: "SQLite evidence" } },
  }, headers);
  assert.equal(mcp.status, 200);
  assert.equal((await mcp.json()).result.isError, undefined);
  const guestBrief = await postJson(base, "/api/context/brief", { query: "guest-only topic" }, {
    "X-Savalet-Client": "Codex CLI",
  });
  assert.equal(guestBrief.status, 200);
  assert.equal((await fetch(base + "/api/admin/mission-control")).status, 403);
  const response = await fetch(base + "/api/admin/mission-control", { headers });
  assert.equal(response.status, 200);
  const mission = await response.json();
  assert.equal(mission.agents.length, 6);
  const [codex] = mission.agents;
  assert.equal(codex.client, "Codex CLI");
  assert.equal(codex.calls_24h, 3);
  assert.equal(codex.calls_7d, 4);
  assert.ok(codex.saved_tokens_7d > 20);
  assert.equal(codex.last_seen_at, new Date(now).toISOString());
  assert.deepEqual(new Set(codex.recent_tools), new Set([
    "savalet_outline_document", "savalet_search_evidence", "savalet_brief",
  ]));
  assert.ok(codex.recent_queries.some((query: string) => query.includes("SQLite checkpoint")));
  assert.ok(codex.recent_queries.includes("SQLite evidence"));
  assert.doesNotMatch(JSON.stringify(mission), /private-secret-value|guest-only topic|Invisible|Private annotation body/);
  assert.doesNotMatch(readFileSync(telemetryPath, "utf8"), /private-secret-value|guest-only topic|private\.md/);
  const logs = await (await fetch(base + "/api/admin/telemetry/agents", { headers })).json();
  assert.ok(logs.recent.every((entry: object) => !("query_preview" in entry)));
  const countUrl = base + "/api/admin/mission-control/counts";
  assert.equal((await fetch(countUrl)).status, 403);
  const counts = await (await fetch(countUrl, { headers })).json();
  assert.equal(typeof counts.profile_sync_pending, "boolean");
  assert.deepEqual(counts, {
    active_annotations: 1, pending_annotations: 501, stale_annotations: 1, calls_7d: logs.total_calls,
    pending_profile_drafts: 1, profile_sync_pending: counts.profile_sync_pending,
  });
  const profileOnly = await (await fetch(countUrl + "?profile_only=1", { headers })).json();
  assert.deepEqual(profileOnly, { pending_profile_drafts: 1, profile_sync_pending: profileOnly.profile_sync_pending });
  const annUrl = base + "/api/admin/annotations";
  const last = await (await fetch(annUrl + "?limit=50&offset=500", { headers })).json();
  assert.equal(last.stats.total, 502);
  assert.equal(last.stats.stale, 1);
  assert.equal(last.stats.draft, 501);
  assert.equal(last.stats.active, 1);
  assert.equal(last.total, 502);
  assert.equal(last.annotations.length, 2);
  assert.equal(last.annotations[1].title, "Stale annotation");
  const changed = await (await fetch(annUrl + "?status=active&drift=stale&limit=1", { headers })).json();
  assert.equal(changed.total, 1);
  assert.equal(changed.annotations[0].title, "Stale annotation");
  assert.deepEqual(changed.stats, last.stats);
  assert.equal((await fetch(annUrl + "?offset=-1", { headers })).status, 400);
  assert.equal((await fetch(annUrl + "?limit=301", { headers })).status, 400);
  const hidden = annUrl + "/" + invisible.annotation_id;
  assert.equal((await postJson(hidden, "/approve", {}, headers)).status, 404);
  assert.equal((await fetch(hidden, { method: "DELETE", headers })).status, 404);
  assert.equal(annotations.getById(invisible.annotation_id)?.status, "draft");
  assert.equal(mission.inflow.pending_annotations, 501);
  assert.equal(mission.inflow.stale_annotations, 1);
  assert.equal(mission.inflow.pending_profile_drafts, 1);
  assert.equal(mission.inflow.annotation_previews.length, 5);
  assert.equal(mission.inflow.annotation_previews[0].title, "Annotation 500");
  assert.equal(mission.inflow.profile_draft_previews[0].id, "up_draft");
  assert.equal(mission.partitions.find((item: { scope: string }) => item.scope === "blog-public").doc_count, 1);
  assert.equal(mission.cli_hint.brief_cmd, "bin/savalet.cmd brief");
  assert.equal(llm.callCount, 0);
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

test("loopback embedding bridge forwards vector requests and sanitizes upstream errors", async (t) => {  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-embed-bridge-"));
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

function sessionCookieOf(response: Response): string {
  const setCookie = response.headers.get("set-cookie") ?? "";
  return setCookie.split(";")[0] ?? "";
}

test("local deployment auto-bootstraps a HttpOnly session cookie without manual token", async (t) => {
  const roles: string[] = [];
  const { base } = await startServer(t, {
    handler: async (ctx) => {
      roles.push(ctx.viewer.role);
      return answer("本机对话", "DIRECT_QUERY");
    },
  });

  const boot = await fetch(`${base}/api/auth/local-bootstrap`);
  assert.equal(boot.status, 200);
  const body = (await boot.json()) as Record<string, unknown>;
  assert.equal(body.deployment_mode, "local");
  assert.equal(body.authenticated, true);
  assert.equal(body.role, "owner");
  assert.equal(body.auth_method, "local_auto");
  const setCookie = boot.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /savalet_owner_session=/);
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.ok(!setCookie.includes(OWNER_TOKEN));

  const cookie = sessionCookieOf(boot);
  assert.ok(cookie.startsWith("savalet_owner_session="));

  const session = await fetch(`${base}/api/auth/session`, { headers: { Cookie: cookie } });
  const sessionBody = (await session.json()) as Record<string, unknown>;
  assert.equal(sessionBody.authenticated, true);
  assert.equal(sessionBody.role, "owner");
  assert.equal(sessionBody.auth_method, "local_auto");

  const chat = await postJson(base, "/api/chat", { message: "本机问题" }, { Cookie: cookie });
  assert.equal(chat.status, 200);
  assert.equal(((await chat.json()) as Record<string, unknown>).role, "owner");
  assert.deepEqual(roles, ["owner"]);
});

test("local bootstrap rejects forwarded proxy headers", async (t) => {
  const { base } = await startServer(t);
  const response = await fetch(`${base}/api/auth/local-bootstrap`, {
    headers: { "X-Forwarded-For": "203.0.113.7" },
  });
  assert.equal(response.status, 403);
  assert.equal(((await response.json()) as Record<string, unknown>).error, "AUTH_REQUIRED");
  assert.equal(response.headers.get("set-cookie"), null);
});

test("server deployment disables local bootstrap, supports login cookie auth and logout revocation", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-"));
  const config = makeConfig(notesRoot, { deployment: { mode: "server" } });
  const { base } = await startServer(t, { notesRoot, config });

  const disabled = await fetch(`${base}/api/auth/local-bootstrap`);
  assert.equal(disabled.status, 404);

  const denied = await postJson(base, "/api/auth/login", { token: "wrong-token" });
  assert.equal(denied.status, 401);
  assert.equal(((await denied.json()) as Record<string, unknown>).error, "AUTH_REQUIRED");
  assert.equal(denied.headers.get("set-cookie"), null);

  const login = await postJson(base, "/api/auth/login", { token: OWNER_TOKEN });
  assert.equal(login.status, 200);
  const loginBody = (await login.json()) as Record<string, unknown>;
  assert.equal(loginBody.deployment_mode, "server");
  assert.equal(loginBody.authenticated, true);
  assert.equal(loginBody.auth_method, "session_cookie");
  const setCookie = login.headers.get("set-cookie") ?? "";
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.ok(!setCookie.includes(OWNER_TOKEN));

  const cookie = sessionCookieOf(login);
  const session = await fetch(`${base}/api/auth/session`, { headers: { Cookie: cookie } });
  const sessionBody = (await session.json()) as Record<string, unknown>;
  assert.equal(sessionBody.authenticated, true);
  assert.equal(sessionBody.role, "owner");
  assert.equal(sessionBody.auth_method, "session_cookie");

  const admin = await fetch(`${base}/api/admin/workspaces`, { headers: { Cookie: cookie } });
  assert.equal(admin.status, 200);

  const logout = await postJson(base, "/api/auth/logout", {}, { Cookie: cookie });
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get("set-cookie") ?? "", /Max-Age=0/);
  assert.equal(((await logout.json()) as Record<string, unknown>).authenticated, false);

  const after = await fetch(`${base}/api/auth/session`, { headers: { Cookie: cookie } });
  assert.equal(((await after.json()) as Record<string, unknown>).authenticated, false);
});

test("server session cookie rejects cross-site state changes", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-"));
  const config = makeConfig(notesRoot, { deployment: { mode: "server" } });
  const { base } = await startServer(t, { notesRoot, config });

  const login = await postJson(base, "/api/auth/login", { token: OWNER_TOKEN });
  const cookie = sessionCookieOf(login);
  assert.ok(cookie.length > 0);

  const crossSite = await postJson(
    base,
    "/api/auth/logout",
    {},
    { Cookie: cookie, Origin: "https://evil.example" },
  );
  assert.equal(crossSite.status, 403);

  const stillValid = await fetch(`${base}/api/auth/session`, { headers: { Cookie: cookie } });
  assert.equal(((await stillValid.json()) as Record<string, unknown>).authenticated, true);

  const crossSiteAdmin = await postJson(
    base,
    "/api/admin/scan",
    {},
    { Cookie: cookie, Origin: "https://evil.example" },
  );
  assert.equal(crossSiteAdmin.status, 403);

  const sameOrigin = await postJson(
    base,
    "/api/auth/logout",
    {},
    { Cookie: cookie, Origin: base },
  );
  assert.equal(sameOrigin.status, 200);
});

test("health reports deployment mode without leaking session secrets", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-"));
  const config = makeConfig(notesRoot, { deployment: { mode: "server" } });
  const { base } = await startServer(t, { notesRoot, config });
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 200);
  const body = (await response.json()) as Record<string, unknown>;
  assert.equal(body.deployment_mode, "server");
  assert.ok(!JSON.stringify(body).includes(OWNER_TOKEN));
});

test("session cookie marks Secure behind HTTPS proxy unless disabled", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-"));
  const secureConfig = makeConfig(notesRoot, {
    deployment: { mode: "server", cookie_secure: "auto" },
  });
  const secureServer = await startServer(t, { notesRoot, config: secureConfig });
  const secureLogin = await postJson(
    secureServer.base,
    "/api/auth/login",
    { token: OWNER_TOKEN },
    { "X-Forwarded-Proto": "https" },
  );
  assert.equal(secureLogin.status, 200);
  assert.match(secureLogin.headers.get("set-cookie") ?? "", /;\s*Secure/i);

  const neverRoot = mkdtempSync(join(tmpdir(), "savalet-server-"));
  const neverConfig = makeConfig(neverRoot, {
    deployment: { mode: "server", cookie_secure: "never" },
  });
  const neverServer = await startServer(t, { notesRoot: neverRoot, config: neverConfig });
  const neverLogin = await postJson(
    neverServer.base,
    "/api/auth/login",
    { token: OWNER_TOKEN },
    { "X-Forwarded-Proto": "https" },
  );
  assert.equal(neverLogin.status, 200);
  assert.doesNotMatch(neverLogin.headers.get("set-cookie") ?? "", /;\s*Secure/i);
});

test("modern /mcp separates direct loopback, forwarded guests and explicit owner credentials", async (t) => {
  const version = "2026-07-28";
  const list = async (base: string, extra: Record<string, string> = {}, status = 200) => {
    const res = await postJson(base, "/mcp", {
      jsonrpc: "2.0", id: 0, method: "tools/list",
      params: { _meta: { "io.modelcontextprotocol/protocolVersion": version, "io.modelcontextprotocol/clientCapabilities": {} } },
    }, { "MCP-Protocol-Version": version, "Mcp-Method": "tools/list", ...extra });
    assert.equal(res.status, status);
    if (status !== 200) return [];
    const { result } = await res.json() as { result: { tools: { name: string }[] } };
    return result.tools.map(({ name }) => name);
  };
  const root = mkdtempSync(join(tmpdir(), "savalet-http-interop-"));
  const config = makeConfig(root, { local_admin: { enabled: true, allow_loopback_without_token: true } });
  const { base } = await startServer(t, { notesRoot: root, config, env: {} });
  assert.equal((await list(base)).length, 7);
  for (const header of ["X-Forwarded-For", "X-Real-IP", "Forwarded", "X-Forwarded-Host", "X-Forwarded-Proto"]) {
    const names = await list(base, { [header]: "127.0.0.1" });
    assert.equal(names.length, 4);
    assert.ok(!names.includes("savalet_get_user_profile"));
  }
  await list(base, { Origin: "https://example.invalid" }, 403);
  await list(base, { Authorization: "Basic denied" }, 401);
  assert.equal((await list(base, { Referer: "https://example.invalid/" })).length, 4);
  const other = mkdtempSync(join(tmpdir(), "savalet-http-token-"));
  const secured = await startServer(t, {
    notesRoot: other,
    config: makeConfig(other, {
      local_admin: { enabled: true, allow_loopback_without_token: true },
      server: { host: "127.0.0.1", port: 0, guest_rate_limit: { requests_per_minute: 1, daily_token_budget: 0 } },
    }),
  });
  assert.equal((await list(secured.base)).length, 4);
  await list(secured.base, {}, 429);
  const owner = await list(secured.base, { Authorization: "Bearer " + OWNER_TOKEN });
  assert.equal(owner.length, 7);
  assert.ok(owner.includes("savalet_get_user_profile"));
});

test("mounted Streamable HTTP /mcp and /api/context/brief enforce owner vs guest boundaries", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-mcp-"));
  const profile = makeProfileService();
  const ipc = createMockSavaletdClient({
    files: [],
    changes: [],
    evidences: [
      {
        evidence_id: "ev_public_tarjan",
        doc_id: "doc_pub_1",
        source_type: "article",
        source_id: "content/blog/tarjan.md",
        title: "Tarjan 算法",
        locator: {
          workspace_id: "ws_blog_public",
          path: "content/blog/tarjan.md",
          start_line: 1,
          end_line: 20,
        },
        text: "Tarjan 算法用于求有向图的强连通分量。",
        content_version: "v1",
        visibility: "blog-public",
        score: 0.95,
      },
      {
        evidence_id: "ev_private_note",
        doc_id: "doc_priv_1",
        source_type: "note",
        source_id: "notes/secret.md",
        title: "Tarjan 私人复盘",
        locator: {
          workspace_id: "ws_notes",
          path: "notes/secret.md",
          start_line: 1,
          end_line: 10,
        },
        text: "仅主人可见的 Tarjan 内部复盘内容。",
        content_version: "v1",
        visibility: "ws:notes",
        score: 0.92,
      },
    ],
  });
  const { base } = await startServer(t, { notesRoot, ipc, profile });

  // 1) 无效 Bearer Token 被拒绝为 401
  const badAuth = await postJson(
    base,
    "/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { Authorization: "Bearer wrong-token" },
  );
  assert.equal(badAuth.status, 401);

  // 2) 主人 Bearer Token 调用 /mcp savalet_brief 拿到公开+私人证据与 active 画像
  const ownerBrief = await postJson(
    base,
    "/mcp",
    {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "savalet_brief", arguments: { query: "Tarjan", include_profile: true } },
    },
    { Authorization: `Bearer ${OWNER_TOKEN}` },
  );
  assert.equal(ownerBrief.status, 200);
  const ownerRpc = (await ownerBrief.json()) as {
    result: { structuredContent: { evidences: Array<{ evidence_id: string }>; user_profile_markdown?: string } };
  };
  assert.ok(ownerRpc.result.structuredContent.evidences.some((e) => e.evidence_id === "ev_private_note"));
  assert.match(ownerRpc.result.structuredContent.user_profile_markdown ?? "", /用户画像/);

  // 3) 匿名访客调用 /api/context/brief 严格限制在 blog-public 且无画像
  const guestBrief = await postJson(base, "/api/context/brief", {
    query: "Tarjan",
    include_profile: true,
  });
  assert.equal(guestBrief.status, 200);
  const guestBody = (await guestBrief.json()) as {
    scopes_used: string[];
    evidences: Array<{ evidence_id: string }>;
    user_profile_markdown?: string;
  };
  assert.deepEqual(guestBody.scopes_used, ["blog-public"]);
  assert.equal(guestBody.user_profile_markdown, undefined);
  assert.equal(guestBody.evidences.some((e) => e.evidence_id === "ev_private_note"), false);
});

test("local zero-token mode authorizes direct loopback headless MCP/Brief callers while blocking cross-origin CSRF", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-mcp-local-"));
  const profile = makeProfileService();
  const ipc = createMockSavaletdClient({
    files: [],
    changes: [],
    evidences: [
      {
        evidence_id: "ev_priv_local",
        doc_id: "doc_priv_local",
        source_type: "note",
        source_id: "notes/secret.md",
        title: "本地私有笔记",
        locator: { workspace_id: "ws_notes", path: "notes/secret.md", start_line: 1, end_line: 5 },
        text: "仅本机主人可见的私有笔记。",
        content_version: "v1",
        visibility: "ws:notes",
        score: 0.9,
      },
    ],
  });
  // 本地桌面单人模式：未设置 SAVALET_OWNER_TOKEN
  const { base } = await startServer(t, { notesRoot, ipc, profile, env: {} });

  // 1) 无头本机回环外部 Agent（无 Origin 头）自动获得 owner 视野与用户画像
  const localBrief = await postJson(base, "/api/context/brief", {
    query: "私有笔记",
    include_profile: true,
  });
  assert.equal(localBrief.status, 200);
  const localBody = (await localBrief.json()) as {
    scopes_used: string[];
    evidences: Array<{ evidence_id: string }>;
    user_profile_markdown?: string;
  };
  assert.ok(localBody.scopes_used.includes("ws:notes"));
  assert.ok(localBody.evidences.some((e) => e.evidence_id === "ev_priv_local"));
  assert.match(localBody.user_profile_markdown ?? "", /用户画像/);

  // 2) 跨域网页请求（伪造 Origin）仍被降级为 guest，防 CSRF
  const csrfBrief = await postJson(
    base,
    "/api/context/brief",
    { query: "私有笔记", include_profile: true },
    { Origin: "https://evil.example" },
  );
  assert.equal(csrfBrief.status, 200);
  const csrfBody = (await csrfBrief.json()) as {
    scopes_used: string[];
    evidences: Array<{ evidence_id: string }>;
    user_profile_markdown?: string;
  };
  assert.deepEqual(csrfBody.scopes_used, ["blog-public"]);
  assert.equal(csrfBody.user_profile_markdown, undefined);
  assert.equal(csrfBody.evidences.length, 0);

  // 3) 伪造无效 Bearer Token 仍严格拒返 401
  const badBearer = await postJson(
    base,
    "/mcp",
    { jsonrpc: "2.0", id: 1, method: "tools/list" },
    { Authorization: "Bearer forged-token" },
  );
  assert.equal(badBearer.status, 401);
});

function parseSse(text: string): Array<{ event: string; data: any }> {
  return text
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
}

test("SSE stream forwards route, thinking, tool and delta events before done", async (t) => {
  const { base } = await startServer(t, {
    handler: async (_ctx, deps) => {
      const trace = (deps as { onTrace?: (event: unknown) => void }).onTrace;
      trace?.({ type: "route", route: "LOCAL_RAG", reason: "test", model_tier: "fast" });
      trace?.({ type: "thinking_delta", text: "先检索。" });
      trace?.({ type: "thinking_done", text: "先检索。", duration_ms: 12 });
      trace?.({
        type: "tool_start",
        call_id: "call_1",
        tool_name: "ipc.searchIndex",
        label: "检索知识库",
        summary: "tarjan",
      });
      trace?.({
        type: "tool_end",
        call_id: "call_1",
        tool_name: "ipc.searchIndex",
        label: "检索知识库",
        status: "success",
        duration_ms: 8,
        result_summary: "命中 1 条",
        preview: "[ev_test] Tarjan",
      });
      trace?.({ type: "text_delta", text: "实时正文。" });
      return {
        ...answer("实时正文。"),
        reasoning: "先检索。",
        trace: [
          {
            call_id: "call_1",
            tool_name: "ipc.searchIndex",
            label: "检索知识库",
            summary: "tarjan",
            status: "success",
            duration_ms: 8,
            result_summary: "命中 1 条",
          },
        ],
      };
    },
  });

  const response = await postJson(base, "/api/chat/stream", { message: "讲讲 Tarjan" });
  assert.equal(response.status, 200);
  const events = parseSse(await response.text());
  assert.equal(events[0]?.event, "start");
  assert.equal(events.find((entry) => entry.event === "route")?.data.route, "LOCAL_RAG");
  assert.equal(
    events.filter((entry) => entry.event === "thinking_delta").map((entry) => entry.data.text).join(""),
    "先检索。",
  );
  assert.equal(events.find((entry) => entry.event === "thinking_done")?.data.duration_ms, 12);
  assert.equal(events.find((entry) => entry.event === "tool_start")?.data.label, "检索知识库");
  assert.equal(events.find((entry) => entry.event === "tool_end")?.data.result_summary, "命中 1 条");
  assert.equal(
    events.filter((entry) => entry.event === "delta").map((entry) => entry.data.text).join(""),
    "实时正文。",
  );
  const done = events.find((entry) => entry.event === "done");
  assert.equal(done?.data.answer.reasoning, "先检索。");
  assert.equal(done?.data.answer.trace[0].tool_name, "ipc.searchIndex");
});

test("admin catalog searches beyond the first 5,000 files in one scoped IPC request per page", async (t) => {
  const files = Array.from({ length: 5103 }, (_, i) => ({
    file_id: "fl_" + i, doc_id: "d_" + i, workspace_id: "ws_notes",
    rel_path: i < 5100 ? `notes/${i}.md` : `zz_论文/Work_2026%复盘${i}.md`,
    mime: "text/markdown", size_bytes: 80, content_hash: "h" + i, processing_depth: "deep-index" as const,
    visibility: "owner-private", index_state: i === 5102 ? "failed" as const : "indexed" as const,
    source_updated_at: null, indexed_at: null, error_message: null,
  }));
  const ipc = createMockSavaletdClient({ files, changes: [], evidences: [] });
  const requests: Parameters<typeof ipc.listCatalog>[0][] = [];
  const list = ipc.listCatalog.bind(ipc);
  ipc.listCatalog = async (params) => {
    if (params.workspace_id === "ws_notes" && params.filters?.index_state === "indexed") requests.push(params);
    return list(params);
  };
  const { base } = await startServer(t, { ipc });
  const keyword = "论文\\work_2026%复盘";
  const query = new URLSearchParams({ q: keyword, workspace_id: "ws_notes", limit: "1", offset: "1", index_state: "indexed" });
  const path = `${base}/api/admin/catalog?${query}`;
  assert.equal((await fetch(path)).status, 403);
  const reply = await fetch(path, { headers: { Authorization: `Bearer ${OWNER_TOKEN}` } });
  assert.equal(reply.status, 200);
  const result = await reply.json();
  assert.equal(result.total, 2);
  assert.deepEqual(result.files.map((f: { doc_id: string }) => f.doc_id), ["d_5101"]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]?.filters?.name_contains, keyword);
  assert.equal(requests[0]?.limit, 1);
  assert.equal(requests[0]?.offset, 1);
});

test("admin catalog and document endpoints filter paths and support keyword paging", async (t) => {
  const files = [
    {
      file_id: "fl_1",
      doc_id: "d_pub",
      workspace_id: "ws_blog_public",
      rel_path: "content/blog/tarjan.md",
      mime: "text/markdown",
      size_bytes: 100,
      content_hash: "h1",
      processing_depth: "deep-index" as const,
      visibility: "blog-public",
      index_state: "indexed" as const,
      source_updated_at: "2026-11-01T00:00:00Z",
      indexed_at: "2026-11-01T00:00:00Z",
      error_message: null,
    },
    {
      file_id: "fl_2",
      doc_id: "d_note",
      workspace_id: "ws_notes",
      rel_path: "notes/tarjan-review.md",
      mime: "text/markdown",
      size_bytes: 200,
      content_hash: "h2",
      processing_depth: "deep-index" as const,
      visibility: "owner-private",
      index_state: "indexed" as const,
      source_updated_at: "2026-11-02T00:00:00Z",
      indexed_at: "2026-11-02T00:00:00Z",
      error_message: null,
    },
    {
      file_id: "fl_3",
      doc_id: "d_other",
      workspace_id: "ws_notes",
      rel_path: "notes/other.md",
      mime: "text/markdown",
      size_bytes: 50,
      content_hash: "h3",
      processing_depth: "deep-index" as const,
      visibility: "owner-private",
      index_state: "failed" as const,
      source_updated_at: "2026-11-03T00:00:00Z",
      indexed_at: null,
      error_message: "parse failed",
    },
  ];
  const ipc = createMockSavaletdClient({
    files,
    changes: [],
    evidences: [
      {
        evidence_id: "ev_doc",
        doc_id: "d_pub",
        source_type: "article",
        source_id: "content/blog/tarjan.md",
        title: "Tarjan 算法",
        locator: {
          workspace_id: "ws_blog_public",
          path: "/srv/secret/content/blog/tarjan.md",
          start_line: 1,
          end_line: 20,
          url: "file:///srv/secret/content/blog/tarjan.md",
        },
        text: "正文 key=sk-abcdefghijklmnopqrstuv",
        content_version: "v1",
        visibility: "blog-public",
      },
    ],
  });
  const { base } = await startServer(t, { ipc });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  const catalog = await fetch(`${base}/api/admin/catalog?q=tarjan&limit=1&offset=0`, { headers });
  assert.equal(catalog.status, 200);
  const catalogBody = (await catalog.json()) as {
    files: Array<{ rel_path: string }>;
    total: number;
    workspaces: Array<{ id: string }>;
  };
  assert.equal(catalogBody.total, 2);
  assert.equal(catalogBody.files.length, 1);
  assert.match(catalogBody.files[0]?.rel_path ?? "", /tarjan/);
  assert.equal(catalogBody.workspaces.length, 2);

  const filtered = await fetch(`${base}/api/admin/catalog?index_state=failed`, { headers });
  assert.equal(filtered.status, 200);
  assert.equal(((await filtered.json()) as { total: number }).total, 1);

  const invalidState = await fetch(`${base}/api/admin/catalog?index_state=unknown`, { headers });
  assert.equal(invalidState.status, 400);

  const document = await fetch(`${base}/api/admin/document?doc_id=d_pub`, { headers });
  assert.equal(document.status, 200);
  const documentBody = (await document.json()) as {
    evidence: { locator: { path?: string; url?: string }; text: string };
    truncated: boolean;
  };
  assert.equal(documentBody.evidence.locator.path, undefined);
  assert.equal(documentBody.evidence.locator.url, undefined);
  assert.ok(!documentBody.evidence.text.includes("sk-abcdefghijklmnopqrstuv"));
  assert.equal(documentBody.truncated, false);

  const missingDoc = await fetch(`${base}/api/admin/document?doc_id=d_missing`, { headers });
  assert.equal(missingDoc.status, 404);
});

test("two manual profile forms with the same title return one creation and a readable conflict", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-manual-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profile = createUserProfileService({ storage_path: join(dir, "profile.json") });
  const { base } = await startServer(t, { profile });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };
  const responses = await Promise.all(["a", "b"].map(suffix => postJson(base, "/api/admin/profile", {
    key: "explicit_" + suffix.repeat(16), scope: "global", category: "constraint",
    label: "Editing notes", value: "Private input " + suffix, status: "active",
  }, headers)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 409]);
  const body = await responses.find(r => r.status === 409)!.json();
  assert.equal(body.error, "INVALID_STATE");
  assert.match(body.message, /已有/);
  assert.doesNotMatch(JSON.stringify(body), /Private input/);
});

test("admin profile POST creates active or draft entries inside owner scopes", async (t) => {
  const profile = makeProfileService();
  const captured: Array<Record<string, unknown>> = [];
  profile.upsertEntry = async (_ctx, input) => {
    captured.push({ ...input });
    return profileEntry(
      `up_manual_${captured.length}`,
      input.origin === "inferred" ? "draft" : "active",
      input.scope,
    );
  };
  const { base } = await startServer(t, { profile });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  const active = await postJson(
    base,
    "/api/admin/profile",
    {
      scope: "ws:notes",
      category: "communication",
      key: "answer_style",
      value: "先给结论再展开",
      status: "active",
    },
    headers,
  );
  assert.equal(active.status, 200);
  assert.equal(((await active.json()) as { entry: UserProfileEntry }).entry.status, "active");

  const draft = await postJson(
    base,
    "/api/admin/profile",
    {
      scope: "global",
      category: "coding_style",
      key: "preferred_language",
      value: "Rust",
      status: "draft",
    },
    headers,
  );
  assert.equal(draft.status, 200);
  const draftEntry = ((await draft.json()) as { entry: UserProfileEntry }).entry;
  assert.equal(draftEntry.status, "draft");
  assert.equal(captured[0]?.origin, "explicit");
  assert.equal(captured[0]?.source_session_id, "manual_webui");
  assert.equal(captured[0]?.excerpt, "先给结论再展开");
  assert.equal(captured[1]?.origin, "inferred");

  const blogPublic = await postJson(
    base,
    "/api/admin/profile",
    { scope: "blog-public", category: "communication", key: "x", value: "y" },
    headers,
  );
  assert.equal(blogPublic.status, 403);
  assert.equal(((await blogPublic.json()) as Record<string, unknown>).error, "SCOPE_FORBIDDEN");

  const guest = await postJson(base, "/api/admin/profile", {
    scope: "global",
    category: "communication",
    key: "x",
    value: "y",
  });
  assert.equal(guest.status, 403);
});

test("local workspace register, pick-folder and unregister persist only savalet.local.yaml", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-ws-"));
  const newWorkspace = join(notesRoot, "research-notes");
  mkdirSync(newWorkspace, { recursive: true });
  const { base, server } = await startServer(t, {
    notesRoot,
    folderPicker: async () => ({ cancelled: false, path: newWorkspace }),
  });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  const created = await postJson(
    base,
    "/api/admin/workspaces",
    { name: "Research Notes", path: newWorkspace, allow_owner_write: true },
    headers,
  );
  assert.equal(created.status, 200);
  const createdBody = (await created.json()) as {
    workspace: { id: string; name: string; visibility: string; path: string };
    scan: { workspace_id: string };
  };
  assert.match(createdBody.workspace.id, /^ws_research-notes_[0-9a-f]{4}$/);
  assert.equal(createdBody.workspace.visibility, "ws:research-notes");
  assert.equal(createdBody.scan.workspace_id, createdBody.workspace.id);
  assert.ok(server.config.workspaces.some((workspace) => workspace.id === createdBody.workspace.id));
  assert.ok(server.config.mcp.allowed_scopes.includes("ws:research-notes"));
  const localConfig = join(notesRoot, "config", "savalet.local.yaml");
  assert.equal(existsSync(localConfig), true);
  assert.match(readFileSync(localConfig, "utf8"), /Research Notes/);
  const parsedLocal = parseConfigYaml(readFileSync(localConfig, "utf8"));
  assert.ok(
    (parsedLocal.workspaces as Array<{ id?: string }>).some(
      (workspace) => workspace.id === createdBody.workspace.id,
    ),
  );

  const picked = await postJson(base, "/api/admin/workspaces/pick-folder", {}, headers);
  assert.equal(picked.status, 200);
  assert.deepEqual(await picked.json(), { cancelled: false, path: newWorkspace });

  const rootPath = await postJson(
    base,
    "/api/admin/workspaces",
    { name: "Root", path: parsePath(notesRoot).root },
    headers,
  );
  assert.equal(rootPath.status, 403);
  assert.equal(((await rootPath.json()) as Record<string, unknown>).error, "PATH_FORBIDDEN");

  const homePath = await postJson(
    base,
    "/api/admin/workspaces",
    { name: "Home", path: homedir() },
    headers,
  );
  assert.equal(homePath.status, 403);

  const removed = await fetch(
    `${base}/api/admin/workspaces/${encodeURIComponent(createdBody.workspace.id)}`,
    { method: "DELETE", headers },
  );
  assert.equal(removed.status, 200);
  assert.equal(server.config.workspaces.some((workspace) => workspace.id === createdBody.workspace.id), false);
  assert.doesNotMatch(readFileSync(localConfig, "utf8"), new RegExp(createdBody.workspace.id));

  const removeCompat = await postJson(
    base,
    "/api/admin/workspaces/remove",
    { workspace_id: createdBody.workspace.id },
    headers,
  );
  assert.equal(removeCompat.status, 404);
});

test("server mode forbids local workspace mutation and folder picking", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-server-ws-mode-"));
  const config = makeConfig(notesRoot, { deployment: { mode: "server" } });
  const { base } = await startServer(t, {
    notesRoot,
    config,
    folderPicker: async () => ({ cancelled: false, path: notesRoot }),
  });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  const create = await postJson(
    base,
    "/api/admin/workspaces",
    { name: "Blocked", path: notesRoot },
    headers,
  );
  assert.equal(create.status, 403);
  assert.equal(((await create.json()) as Record<string, unknown>).error, "ACTION_FORBIDDEN");

  const pick = await postJson(base, "/api/admin/workspaces/pick-folder", {}, headers);
  assert.equal(pick.status, 403);

  const inspect = await postJson(
    base,
    "/api/admin/workspaces/inspect",
    { path: notesRoot },
    headers,
  );
  assert.equal(inspect.status, 403);

  const remove = await postJson(
    base,
    "/api/admin/workspaces/remove",
    { workspace_id: "ws_notes" },
    headers,
  );
  assert.equal(remove.status, 403);
});

test("local workspace inspect previews directory files without registering or indexing", async (t) => {
  const { writeFileSync } = await import("node:fs");
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-inspect-notes-"));
  const previewDir = mkdtempSync(join(tmpdir(), "savalet-inspect-target-"));
  writeFileSync(join(previewDir, "guide.md"), "# Guide\n", "utf8");
  writeFileSync(join(previewDir, ".env"), "SECRET=1\n", "utf8");
  t.after(() => {
    rmSync(previewDir, { recursive: true, force: true });
  });
  let registered = 0;
  const ipc = createMockSavaletdClient({ files: [], changes: [], evidences: [] });
  ipc.registerWorkspace = async (params) => {
    registered += 1;
    return { workspace_id: params.workspace_id, scanned_files: 0, changes_count: 0 };
  };
  const { base } = await startServer(t, { notesRoot, ipc });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  const res = await postJson(base, "/api/admin/workspaces/inspect", { path: previewDir }, headers);
  assert.equal(res.status, 200);
  const body = (await res.json()) as {
    estimated_files: number;
    top_entries: string[];
    already_registered: boolean;
    will_actions: string[];
  };
  assert.equal(body.estimated_files, 1);
  assert.deepEqual(body.top_entries, ["guide.md"]);
  assert.equal(body.already_registered, false);
  assert.ok(body.will_actions.length >= 2);
  assert.equal(registered, 0);
});

test("closing the server drains an in-progress directory profile before releasing its data directory", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "savalet-profile-close-"));
  const notesRoot = join(root, "notes");
  const library = join(root, "library");
  mkdirSync(notesRoot);
  mkdirSync(library);
  const ipc = createMockSavaletdClient({ files: [], changes: [], evidences: [] });
  const catalogSummary = ipc.catalogSummary!;
  let started = false;
  let finished = false;
  let release!: () => void;
  const snapshot = new Promise<void>(resolve => { release = resolve; });
  ipc.catalogSummary = async params => {
    if (params.include_snapshot) {
      started = true;
      await snapshot;
      finished = true;
    }
    return catalogSummary(params);
  };
  const { base, server } = await startServer(t, {
    ipc, notesRoot, configPath: join(root, "savalet.local.yaml"),
    knowledge_org_path: join(root, "knowledge-org.json"),
  });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  try {
    const res = await postJson(base, "/api/admin/partitions", { name: "资料", path: library },
      { Authorization: `Bearer ${OWNER_TOKEN}` });
    assert.equal(res.status, 200);
    for (let i = 0; i < 100 && !started; i++) await delay(10);
    assert.equal(started, true);
    const closing = server.close();
    assert.equal(server.close(), closing);
    let closed = false;
    void closing.then(() => { closed = true; });
    await delay(20);
    assert.equal(closed, false);
    release();
    await closing;
    assert.equal(finished, true);
  } finally {
    release();
  }
});

test("knowledge partitions and groups support multi-root mounting, partition-scoped catalog/chat, and display-only grouping", async (t) => {
  const { writeFileSync } = await import("node:fs");
  const tempBase = mkdtempSync(join(tmpdir(), "savalet-knowledge-org-"));
  const notesRoot = join(tempBase, "notes");
  const infblogDir = join(tempBase, "InfBlog");
  const stagingDir = join(tempBase, "InfBlogStaging");
  const npmSafeDir = join(tempBase, "npm-safe");
  const dailyDir = join(tempBase, "DailyLikeTrees");
  const orgPath = join(tempBase, "knowledge-org.json");
  const localYaml = join(tempBase, "savalet.local.yaml");
  for (const dir of [notesRoot, infblogDir, stagingDir, npmSafeDir, dailyDir]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(infblogDir, "post1.md"), "# Post 1\n", "utf8");
  writeFileSync(join(stagingDir, "draft2.md"), "# Draft 2\n", "utf8");
  writeFileSync(join(npmSafeDir, "README.md"), "# npm-safe\n", "utf8");
  writeFileSync(join(dailyDir, "README.md"), "# DailyLikeTrees\n", "utf8");

  const dynamicFiles: FileRecord[] = [];
  const registeredVisibilities = new Map<string, string>();
  const unregisteredIds: string[] = [];
  const ipc = createMockSavaletdClient({ files: dynamicFiles, changes: [], evidences: [] });
  ipc.registerWorkspace = async (params) => {
    registeredVisibilities.set(params.workspace_id, params.visibility);
    dynamicFiles.push({
      file_id: `fl_${params.workspace_id}`,
      doc_id: `d_${params.workspace_id}`,
      workspace_id: params.workspace_id,
      rel_path: `${params.workspace_id}/readme.md`,
      mime: "text/markdown",
      size_bytes: 64,
      content_hash: `blake3:${params.workspace_id}`,
      processing_depth: "deep-index",
      visibility: params.visibility,
      index_state: "indexed",
      source_updated_at: "2026-11-22T00:00:00Z",
      indexed_at: "2026-11-22T00:00:00Z",
      error_message: null,
    });
    return { workspace_id: params.workspace_id, scanned_files: 1, changes_count: 1 };
  };
  ipc.unregisterWorkspace = async (params) => {
    unregisteredIds.push(params.workspace_id);
    return { workspace_id: params.workspace_id, removed_files: 1 };
  };

  let capturedChatCtx: RequestContext | null = null;
  const { base } = await startServer(t, {
    notesRoot,
    ipc,
    config_path: localYaml,
    knowledge_org_path: orgPath,
    handler: async (ctx) => {
      capturedChatCtx = ctx;
      return {
        text: "ok",
        route: "LOCAL_RAG",
        evidence_ids: [],
        content_version: "v1",
        usage: { model_calls: 0, input_tokens: 0, output_tokens: 0, latency_ms: 1 },
        warnings: [],
      };
    },
  });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  // Test hooks run in registration order. Close the server before deleting the parent of notesRoot.
  t.after(() => rmSync(tempBase, { recursive: true, force: true }));
  // 1. 创建分组“开源项目”
  const grpRes = await postJson(base, "/api/admin/groups", { name: "开源项目" }, headers);
  assert.equal(grpRes.status, 200);
  const { group: ossGroup } = (await grpRes.json()) as { group: { id: string; name: string } };
  assert.equal(ossGroup.name, "开源项目");

  // 2. 创建顶级分区 InfBlog
  const ptRes = await postJson(
    base,
    "/api/admin/partitions",
    { name: "InfBlog", path: infblogDir },
    headers,
  );
  assert.equal(ptRes.status, 200);
  const { partition: infPartition } = (await ptRes.json()) as {
    partition: { id: string; scope: string; roots: Array<{ workspace_id: string }> };
  };
  assert.equal(infPartition.roots.length, 1);
  const root1Id = infPartition.roots[0]!.workspace_id;

  // 3. 向 InfBlog 分区追加第二个本机目录
  const addRootRes = await postJson(
    base,
    `/api/admin/partitions/${encodeURIComponent(infPartition.id)}/roots`,
    { path: stagingDir, name: "博客暂存处" },
    headers,
  );
  assert.equal(addRootRes.status, 200);
  const { partition: updatedInf, root: root2 } = (await addRootRes.json()) as {
    partition: { id: string; scope: string; roots: Array<{ workspace_id: string }> };
    root: { workspace_id: string };
  };
  assert.equal(updatedInf.roots.length, 2);
  assert.equal(
    registeredVisibilities.get(root2.workspace_id),
    infPartition.scope,
    "同分区新增目录必须共享完全相同的 visibility scope",
  );

  // 4. 分区编目必须返回该分区下两个目录的全部文件
  const catRes = await fetch(
    `${base}/api/admin/catalog?partition_id=${encodeURIComponent(infPartition.id)}`,
    { headers },
  );
  assert.equal(catRes.status, 200);
  const catBody = (await catRes.json()) as { files: FileRecord[]; total: number };
  assert.equal(catBody.total, 2);
  const wsIdsInCatalog = new Set(catBody.files.map((f) => f.workspace_id));
  assert.ok(wsIdsInCatalog.has(root1Id) && wsIdsInCatalog.has(root2.workspace_id));

  // 5. 分区作用域对话：收窄 visible_scopes 到该分区且不锁死单个 workspace_id
  const chatRes = await postJson(
    base,
    "/api/chat",
    { message: "看看博客和暂存处有什么", partition_id: infPartition.id },
    headers,
  );
  assert.equal(chatRes.status, 200);
  assert.ok(capturedChatCtx);
  assert.deepEqual(capturedChatCtx!.viewer.visible_scopes, [infPartition.scope, "global"]);
  assert.equal(capturedChatCtx!.location.workspace_id, undefined);

  // 6. 新建两个开源项目分区并归入“开源项目”分组；验证分组绝不扩大可见范围，删除分组不删分区
  const npmRes = await postJson(
    base,
    "/api/admin/partitions",
    { name: "npm-safe", path: npmSafeDir, group_id: ossGroup.id },
    headers,
  );
  assert.equal(npmRes.status, 200);
  const { partition: npmPt } = (await npmRes.json()) as {
    partition: { id: string; scope: string; group_id: string | null };
  };
  const dailyRes = await postJson(
    base,
    "/api/admin/partitions",
    { name: "DailyLikeTrees", path: dailyDir, group_id: ossGroup.id },
    headers,
  );
  assert.equal(dailyRes.status, 200);
  const { partition: dailyPt } = (await dailyRes.json()) as {
    partition: { id: string; scope: string; group_id: string | null };
  };
  assert.equal(npmPt.group_id, ossGroup.id);
  assert.equal(dailyPt.group_id, ossGroup.id);
  assert.notEqual(npmPt.scope, dailyPt.scope);

  // 对 npm-safe 对话时，不能看到同组 DailyLikeTrees 的 scope
  await postJson(base, "/api/chat", { message: "检查 npm-safe", partition_id: npmPt.id }, headers);
  assert.ok(!capturedChatCtx!.viewer.visible_scopes.includes(dailyPt.scope));

  // 删除分组后，成员分区保留并退回未分组
  const delGrpRes = await fetch(`${base}/api/admin/groups/${encodeURIComponent(ossGroup.id)}`, {
    method: "DELETE",
    headers,
  });
  assert.equal(delGrpRes.status, 200);
  const orgRes = await fetch(`${base}/api/admin/knowledge`, { headers });
  const orgBody = (await orgRes.json()) as {
    groups: unknown[];
    partitions: Array<{ id: string; group_id: string | null; protected?: boolean; file_count: number }>;
  };
  assert.equal(orgBody.groups.length, 0);
  assert.equal(orgBody.partitions.find((p) => p.id === npmPt.id)?.group_id, null);
  assert.equal(orgBody.partitions.find((p) => p.id === dailyPt.id)?.group_id, null);
  assert.equal(orgBody.partitions.find((p) => p.id === infPartition.id)?.file_count, 2);

  // 7. 移除次目录成功；移除最后一个目录返回 409；删除整个分区成功；受保护公开分区不可删除
  const rmRoot2 = await fetch(
    `${base}/api/admin/partitions/${encodeURIComponent(infPartition.id)}/roots/${encodeURIComponent(root2.workspace_id)}`,
    { method: "DELETE", headers },
  );
  assert.equal(rmRoot2.status, 200);
  const rmLastRoot = await fetch(
    `${base}/api/admin/partitions/${encodeURIComponent(infPartition.id)}/roots/${encodeURIComponent(root1Id)}`,
    { method: "DELETE", headers },
  );
  assert.equal(rmLastRoot.status, 409);

  const delInf = await fetch(`${base}/api/admin/partitions/${encodeURIComponent(infPartition.id)}`, {
    method: "DELETE",
    headers,
  });
  assert.equal(delInf.status, 200);
  assert.ok(unregisteredIds.includes(root1Id) && unregisteredIds.includes(root2.workspace_id));

  const publicPt = orgBody.partitions.find((p) => p.protected);
  assert.ok(publicPt);
  const delPublic = await fetch(`${base}/api/admin/partitions/${encodeURIComponent(publicPt!.id)}`, {
    method: "DELETE",
    headers,
  });
  assert.equal(delPublic.status, 403);
});

test("server mode forbids knowledge group and partition mutations", async (t) => {
  const tempBase = mkdtempSync(join(tmpdir(), "savalet-srv-org-"));
  const notesRoot = join(tempBase, "notes");
  const targetDir = join(tempBase, "target");
  mkdirSync(notesRoot, { recursive: true });
  mkdirSync(targetDir, { recursive: true });
  const config = makeConfig(notesRoot, { deployment: { mode: "server" } });
  const { base } = await startServer(t, {
    notesRoot,
    config,
    knowledge_org_path: join(tempBase, "knowledge-org.json"),
  });
  t.after(() => rmSync(tempBase, { recursive: true, force: true }));
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  const getRes = await fetch(`${base}/api/admin/knowledge`, { headers });
  assert.equal(getRes.status, 200);
  const getBody = (await getRes.json()) as { can_manage_local: boolean };
  assert.equal(getBody.can_manage_local, false);

  const grpRes = await postJson(base, "/api/admin/groups", { name: "远程建组" }, headers);
  assert.equal(grpRes.status, 403);
  const ptRes = await postJson(
    base,
    "/api/admin/partitions",
    { name: "远程分区", path: targetDir },
    headers,
  );
  assert.equal(ptRes.status, 403);
});

test("structured logger persists redacted JSONL logs and exposes owner-only /api/admin/logs", async (t) => {
  const { existsSync, readFileSync } = await import("node:fs");
  const { createSavaletLogger } = await import("./logger.ts");
  const tempBase = mkdtempSync(join(tmpdir(), "savalet-logs-test-"));
  const notesRoot = join(tempBase, "notes");
  const logDir = join(tempBase, "logs");
  mkdirSync(notesRoot, { recursive: true });

  const savaletLogger = createSavaletLogger({
    log_dir: logDir,
    persist: true,
    now: () => new Date("2026-11-22T09:00:00.000Z"),
  });
  savaletLogger.error("savaletd", "index_failed", "测试错误包含 sk-1234567890abcdef1234567890", {
    api_key: "secret-key-should-be-redacted",
    workspace_id: "ws_school",
  });

  const { base } = await startServer(t, {
    notesRoot,
    savalet_logger: savaletLogger,
    knowledge_org_path: join(tempBase, "knowledge-org.json"),
  });
  t.after(() => rmSync(tempBase, { recursive: true, force: true }));
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  // 公开访客禁止读取日志
  const guestRes = await fetch(`${base}/api/admin/logs`);
  assert.equal(guestRes.status, 403);

  // 主人上报一条前端日志
  const clientRes = await postJson(
    base,
    "/api/admin/logs/client",
    { level: "warn", event: "folder_pick_fallback", message: "回退到手动路径输入" },
    headers,
  );
  assert.equal(clientRes.status, 200);

  // 按 level=error 与 source=savaletd 检索
  const errRes = await fetch(`${base}/api/admin/logs?level=error&source=savaletd`, { headers });
  assert.equal(errRes.status, 200);
  const errBody = (await errRes.json()) as {
    entries: Array<{ event: string; message: string; meta?: Record<string, unknown> }>;
    total: number;
    log_file: string | null;
  };
  assert.equal(errBody.total, 1);
  assert.equal(errBody.entries[0]?.event, "index_failed");
  assert.ok(!errBody.entries[0]!.message.includes("sk-1234567890abcdef1234567890"));
  assert.equal(errBody.entries[0]?.meta?.api_key, "[REDACTED]");
  assert.ok(errBody.log_file && existsSync(errBody.log_file));
  const diskContent = readFileSync(errBody.log_file!, "utf8");
  assert.ok(!diskContent.includes("secret-key-should-be-redacted"));
  assert.ok(diskContent.includes("folder_pick_fallback"));
});

test("server chat applies harness default_strict_grounding to owner and guests while preventing guests from weakening strict mode", async (t) => {
  const seen: Array<{ role: string; strict?: boolean }> = [];
  const { base } = await startServer(t, {
    handler: async (ctx) => {
      seen.push({ role: ctx.viewer.role, strict: ctx.strict_grounding });
      return answer("ok");
    },
  });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  // 1) 站点默认关闭严格模式时：公开访客默认也走自然模式（false），但可主动收紧至 true
  const guestDefault = await postJson(base, "/api/chat", {
    message: "CP-SAT 是什么？",
  });
  assert.equal(guestDefault.status, 200);
  assert.deepEqual(seen[0], { role: "guest", strict: false });

  const guestOptStrict = await postJson(base, "/api/chat", {
    message: "CP-SAT 是什么？",
    strict_grounding: true,
  });
  assert.equal(guestOptStrict.status, 200);
  assert.deepEqual(seen[1], { role: "guest", strict: true });

  // 2) 主人默认 strict_grounding 为 false，显式传 true 时透传为 true
  const ownerDefault = await postJson(base, "/api/chat", { message: "下午好" }, headers);
  assert.equal(ownerDefault.status, 200);
  assert.deepEqual(seen[2], { role: "owner", strict: false });

  const ownerStrict = await postJson(
    base,
    "/api/chat",
    { message: "CP-SAT 是什么？", strict_grounding: true },
    headers,
  );
  assert.equal(ownerStrict.status, 200);
  assert.deepEqual(seen[3], { role: "owner", strict: true });

  // 3) 站点在 Harness 安全设置中开启 default_strict_grounding: true 后：
  // 公开访客即便伪造 strict_grounding: false 也不得放宽，主人仍可按轮覆盖
  const enableStrict = await fetch(`${base}/api/admin/harness-settings`, {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ safety: { default_strict_grounding: true } }),
  });
  assert.equal(enableStrict.status, 200);

  const guestAttemptDowngrade = await postJson(base, "/api/chat", {
    message: "CP-SAT 是什么？",
    strict_grounding: false,
  });
  assert.equal(guestAttemptDowngrade.status, 200);
  assert.deepEqual(seen[4], { role: "guest", strict: true });

  const ownerOverrideFalse = await postJson(
    base,
    "/api/chat",
    { message: "CP-SAT 是什么？", strict_grounding: false },
    headers,
  );
  assert.equal(ownerOverrideFalse.status, 200);
  assert.deepEqual(seen[5], { role: "owner", strict: false });

  // 4) 非布尔类型返回 400
  const invalid = await postJson(
    base,
    "/api/chat",
    { message: "hello", strict_grounding: "yes" },
    headers,
  );
  assert.equal(invalid.status, 400);
});

test("server exposes layered document outline, cross-agent annotations with drift detection, and local-only agent installer wizard", async (t) => {
  const fakeHome = mkdtempSync(join(tmpdir(), "savalet-srv-agents-"));
  t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  mkdirSync(join(fakeHome, ".claude"), { recursive: true });
  writeFileSync(
    join(fakeHome, ".claude.json"),
    JSON.stringify({ mcpServers: { keepMe: { command: "npx", args: ["keep"] } } }),
    "utf8",
  );

  let currentHash = "blake3:paper_v1";
  const baseIpc = createMockSavaletdClient({
    files: [
      {
        file_id: "f_pub",
        doc_id: "d_pub",
        workspace_id: "ws_blog_public",
        rel_path: "posts/tarjan.md",
        mime: "text/markdown",
        size_bytes: 256,
        content_hash: "blake3:paper_v1",
        processing_depth: "deep-index",
        visibility: "blog-public",
        index_state: "indexed",
        source_updated_at: "2026-12-04T00:00:00Z",
        indexed_at: "2026-12-04T00:00:00Z",
        error_message: null,
      },
    ],
    changes: [],
    evidences: [
      {
        evidence_id: "ev_pub_1",
        doc_id: "d_pub",
        source_type: "article",
        source_id: "posts/tarjan.md",
        title: "Tarjan 算法详解",
        locator: {
          workspace_id: "ws_blog_public",
          path: "posts/tarjan.md",
          start_line: 1,
          end_line: 20,
        },
        text: "# 1 Introduction\nTarjan intro.\n## 1.1 Lowlink\nDetails about lowlink.\n# 2 Implementation\nCode walkthrough.",
        content_version: "blake3:paper_v1",
        visibility: "blog-public",
      },
    ],
  });
  const dynamicIpc: SavaletdClient = {
    ...baseIpc,
    async listCatalog(params) {
      const res = await baseIpc.listCatalog(params);
      return {
        ...res,
        files: res.files.map((f) =>
          f.doc_id === "d_pub" ? { ...f, content_hash: currentHash } : f,
        ),
      };
    },
    async sliceDocument(params) {
      const res = await baseIpc.sliceDocument(params);
      if (params.doc_id === "d_pub") {
        return {
          ...res,
          evidence: {
            ...res.evidence,
            content_version: currentHash,
          },
        };
      }
      return res;
    },
    async getOutline(params) {
      const res = await baseIpc.getOutline!(params);
      if (params.doc_id === "d_pub") {
        return {
          outline: {
            ...res.outline,
            content_hash: currentHash,
          },
        };
      }
      return res;
    },
  };

  const { base } = await startServer(t, {
    ipc: dynamicIpc,
    agent_home_dir: fakeHome,
    llm: createMockLlmGateway({
      handler: ({ envelope }) => {
        const ids = [...envelope.dynamic_suffix.join("\n").matchAll(/\[(sec_[^\]]+)\]/g)].map(
          (m) => m[1]!,
        );
        const nodeSummaries: Record<string, string> = {};
        if (ids[0]) nodeSummaries[ids[0]] = "介绍系统核心目标与架构约束。";
        return {
          text: JSON.stringify({
            l0_summary: "本文总结了分层架构与安全边界设计。",
            node_summaries: nodeSummaries,
          }),
          usage: { input_tokens: 60, output_tokens: 30, total_tokens: 90, estimated_cost_usd: 0 },
        };
      },
    }),
  });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  // 1) M1 分层文档大纲 API（默认 0-LLM + 可选触发 LLM 章节摘要增强）
  const outlineRes = await fetch(`${base}/api/admin/documents/d_pub/outline`, { headers });
  assert.equal(outlineRes.status, 200);
  const outlineBody = (await outlineRes.json()) as {
    outline: { doc_id: string; summary_source: string; nodes: unknown[] };
    markdown: string;
  };
  assert.equal(outlineBody.outline.doc_id, "d_pub");
  assert.equal(outlineBody.outline.summary_source, "deterministic");
  assert.equal(outlineBody.outline.nodes.length, 3);
  assert.match(outlineBody.markdown, /文档大纲/);

  const summarizeRes = await postJson(
    base,
    "/api/admin/documents/d_pub/outline/summarize",
    { force: true },
    headers,
  );
  assert.equal(summarizeRes.status, 200);
  const summarizeBody = (await summarizeRes.json()) as {
    outline: { summary_source: string; l0_summary: string };
  };
  assert.equal(summarizeBody.outline.summary_source, "llm");
  assert.match(summarizeBody.outline.l0_summary, /分层架构/);

  // 2) M2 主人新建批注 -> 模拟源文件哈希变更 -> 自动检测 stale -> 一键 reverify 恢复 fresh
  const createAnn = await postJson(
    base,
    "/api/admin/annotations",
    {
      doc_id: "d_pub",
      kind: "pitfall",
      title: "递归栈溢出风险",
      body: "大图需改为显式迭代栈。",
      anchor_start_line: 1,
      anchor_end_line: 20,
    },
    headers,
  );
  assert.equal(createAnn.status, 201);
  const createBody = (await createAnn.json()) as {
    annotation: { annotation_id: string; status: string };
  };
  const createdId = createBody.annotation.annotation_id;
  assert.equal(createBody.annotation.status, "active");

  currentHash = "blake3:paper_v2_changed";
  const staleList = await fetch(`${base}/api/admin/annotations?drift=stale`, { headers });
  assert.equal(staleList.status, 200);
  const staleBody = (await staleList.json()) as {
    annotations: Array<{ annotation_id: string; drift_status: string }>;
    stats: { stale: number };
  };
  assert.equal(staleBody.annotations.length, 1);
  assert.equal(staleBody.annotations[0]?.annotation_id, createdId);
  assert.equal(staleBody.annotations[0]?.drift_status, "stale");
  assert.equal(staleBody.stats.stale, 1);

  const verifyPath = `/api/admin/annotations/${createdId}/reverify`;
  const outdated = await postJson(base, verifyPath, {}, { ...headers, "If-Match": '"blake3:paper_old"' });
  assert.equal(outdated.status, 412);
  const verified = await postJson(base, verifyPath, {}, { ...headers, "If-Match": JSON.stringify(currentHash) });
  assert.equal(verified.status, 200);
  const verifiedBody = (await verified.json()) as { annotation: { drift_status: string } };
  assert.equal(verifiedBody.annotation.drift_status, "fresh");

  // 3) M3a 本地版一键探测、预览与无损接入 Agent（自动备份且保留 keepMe）
  const detectRes = await fetch(`${base}/api/admin/agents/detect`, { headers });
  assert.equal(detectRes.status, 200);
  const detectBody = (await detectRes.json()) as {
    agents: Array<{ id: string; detected: boolean }>;
  };
  // A leftover configuration is available for manual repair but cannot prove the CLI is installed.
  assert.equal(detectBody.agents.find((a) => a.id === "claude-code")?.detected, false);
  const skill = await postJson(base, "/api/admin/agents/skill", {}, headers);
  assert.equal(skill.status, 200);
  assert.equal(skill.headers.get("Content-Type"), "application/zip");
  assert.equal(skill.headers.get("Cache-Control"), "no-store");
  assert.equal(Buffer.from(await skill.arrayBuffer()).subarray(0, 2).toString(), "PK");
  const proxiedSkill = await postJson(base, "/api/admin/agents/skill", {}, { ...headers, "X-Forwarded-Host": "example" });
  assert.equal(proxiedSkill.status, 403);
  const unpreviewed = await postJson(base, "/api/admin/agents/apply", { agents: ["workbuddy"] }, headers);
  assert.equal(unpreviewed.status, 400);
  const conflicting = await postJson(base, "/api/admin/agents/preview", {
    agents: ["codex"], disconnect: true, preferences: "read",
  }, headers);
  assert.equal(conflicting.status, 400);
  const unlisted = await postJson(base, "/api/admin/agents/preview", { agents: ["marvis"] }, headers);
  assert.equal(unlisted.status, 400);

  const previewRes = await postJson(
    base,
    "/api/admin/agents/preview",
    { agents: ["claude-code"], install_skill: true, install_mcp: true },
    headers,
  );
  assert.equal(previewRes.status, 200);
  const previewBody = (await previewRes.json()) as { summary: { total_files: number }; preview_hash: string };
  assert.equal(previewBody.summary.total_files, 2);
  assert.match(previewBody.preview_hash, /^[0-9a-f]{64}$/);
  assert.doesNotMatch(JSON.stringify(previewBody), /keepMe/);
  const changed = await postJson(base, "/api/admin/agents/apply", {
    agents: ["claude-code"], install_skill: false, install_mcp: true, preview_hash: previewBody.preview_hash,
  }, headers);
  assert.equal(changed.status, 409);
  assert.match(await changed.text(), /AGENT_CONFIG_CHANGED/);
  const invalid = await postJson(base, "/api/admin/agents/preview", {
    agents: ["opencode"], preferences: "arbitrary",
  }, headers);
  assert.equal(invalid.status, 400);
  const prefs = { agents: ["codex"], preferences: "feedback" };
  const feedbackPreview = await postJson(base, "/api/admin/agents/preview", prefs, headers);
  assert.equal(feedbackPreview.status, 200);
  const { preview_hash } = await feedbackPreview.json() as { preview_hash: string };
  const denied = await postJson(base, "/api/admin/agents/apply", { ...prefs, preview_hash },
    { ...headers, "X-Forwarded-Host": "example" });
  assert.equal(denied.status, 403);
  const changedPrefs = await postJson(base, "/api/admin/agents/apply", { ...prefs, preferences: "read", preview_hash }, headers);
  assert.equal(changedPrefs.status, 409);
  assert.equal(existsSync(join(fakeHome, ".codex/config.toml")), false);
  const withFeedback = await postJson(base, "/api/admin/agents/apply", { ...prefs, preview_hash }, headers);
  assert.equal(withFeedback.status, 200);
  const configured = await withFeedback.json() as { agents: Array<{ id: string; preferences_mode?: string }> };
  assert.equal(configured.agents.find(a => a.id === "codex")?.preferences_mode, "feedback");
  assert.match(readFileSync(join(fakeHome, ".codex/config.toml"), "utf8"), /--feedback-client=codex/);
  const proxiedDetect = await fetch(`${base}/api/admin/agents/detect`, { headers: { ...headers, "X-Forwarded-Host": "example" } });
  assert.equal(proxiedDetect.status, 403);
  const doctor = "/api/admin/agents/doctor";
  assert.equal((await postJson(base, doctor, {}, { ...headers, "X-Forwarded-Host": "example" })).status, 403);
  assert.equal((await postJson(base, doctor, { command: "node" }, headers)).status, 400);
  assert.equal((await fetch(base + doctor, { headers })).status, 405);
  assert.ok([401, 403].includes((await postJson(base, doctor, {})).status));
  const health = await postJson(base, doctor, {}, headers);
  assert.equal(health.status, 200);
  const report = await health.json();
  assert.deepEqual(Object.keys(report).sort(), ["code", "duration_ms", "ok", "stage"]);
  assert.equal(report.stage, "brief");
  assert.equal(report.code, "SQLITE_UNAVAILABLE");
  assert.equal(report.ok, false);

  const applyRes = await postJson(
    base,
    "/api/admin/agents/apply",
    { agents: ["claude-code"], install_skill: true, install_mcp: true, preview_hash: previewBody.preview_hash },
    headers,
  );
  assert.equal(applyRes.status, 200);
  const applyBody = (await applyRes.json()) as {
    summary: { succeeded: number; backups_created: number };
  };
  assert.equal(applyBody.summary.succeeded, 2);
  assert.equal(applyBody.summary.backups_created, 1);
  const mergedClaude = JSON.parse(readFileSync(join(fakeHome, ".claude.json"), "utf8"));
  assert.ok(mergedClaude.mcpServers.keepMe);
  assert.ok(mergedClaude.mcpServers.savalet);

  // 4) 服务器部署模式下严禁调用本机 Agent 接入向导（403 LOCAL_ONLY）
  const { base: serverModeBase } = await startServer(t, {
    config: makeConfig(fakeHome, {
      deployment: { mode: "server", cookie_secure: "never", cookie_ttl_days: 7 },
    }),
    agent_home_dir: fakeHome,
  });
  const serverModeDetect = await fetch(`${serverModeBase}/api/admin/agents/detect`, { headers });
  assert.equal(serverModeDetect.status, 403);
  assert.equal((await postJson(serverModeBase, doctor, {}, headers)).status, 403);
});

test("profile reads return during synthesis and automatic triggers respect the setting", { timeout: 10_000 }, async (t) => {
  const ipc = createMockSavaletdClient({
    files: [{
      file_id: "file_note",
      doc_id: "doc_note",
      workspace_id: "ws_notes",
      rel_path: "note.md",
      mime: "text/markdown",
      size_bytes: 64,
      content_hash: "hash_note",
      processing_depth: "deep-index",
      visibility: "owner-private",
      index_state: "indexed",
      source_updated_at: null,
      indexed_at: null,
      error_message: null,
    }],
  });
  const settings = createHarnessSettingsStore();
  settings.update({ safety: { auto_extract_profile_drafts: false } });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  let calls = 0;
  const tmpDir = mkdtempSync(join(tmpdir(), "savalet-profile-read-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const profile = createUserProfileService({ storage_path: join(tmpDir, "profile.json") });
  profile.synthesizeFromKnowledge = async () => {
    calls += 1;
    started.resolve();
    await release.promise;
    return [];
  };
  const { base } = await startServer(t, { ipc, profile, harnessSettings: settings });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };
  const profileUrl = base + "/api/admin/profile";
  const getProfile = () => fetch(profileUrl, { headers, signal: AbortSignal.timeout(2000) });
  assert.equal((await getProfile()).status, 200);
  assert.equal((await postJson(base, "/api/admin/scan", { workspace_id: "ws_notes" }, headers)).status, 200);
  await delay(1600);
  assert.equal(calls, 0);

  settings.update({ safety: { auto_extract_profile_drafts: true } });
  const first = await getProfile();
  assert.equal(first.status, 200);
  assert.deepEqual((await first.json()).entries, []);
  await started.promise;
  assert.equal((await getProfile()).status, 200);
  release.resolve();

  settings.update({ safety: { auto_extract_profile_drafts: false } });
  const manual = await fetch(profileUrl + "/synthesize", { method: "POST", headers });
  assert.equal(manual.status, 200);
  assert.equal(calls, 2);
});

test("Wave 2B: admin profile CRUD (keyless POST, PATCH, restore, purge DELETE, prompt_budget), sliceDocument synthesis, read_only profile injection & guest isolation", async (t) => {
  const tmpDir = mkdtempSync(join(tmpdir(), "savalet-server-prof-v2-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const realProfile = createUserProfileService({
    storage_path: join(tmpDir, "user-profile.json"),
  });

  // 1) 验证 runProfileSynthesis 调用 ipc.sliceDocument（修复旧 readSlice 静默失败 Bug）
  let sliceDocumentCalls = 0;
  const mockIpc = createMockSavaletdClient({
    files: [
      {
        file_id: "f_dsh",
        doc_id: "doc_dsh",
        workspace_id: "ws_notes",
        rel_path: "README.md",
        mime: "text/markdown",
        size_bytes: 512,
        content_hash: "h_dsh",
        processing_depth: "deep-index",
        visibility: "ws:notes",
        index_state: "indexed",
        source_updated_at: new Date().toISOString(),
        indexed_at: new Date().toISOString(),
        error_message: null,
      },
      // Knowledge suggestions require multiple distinct documents.
      {
        file_id: "f_note", doc_id: "doc_note", workspace_id: "ws_notes",
        rel_path: "随记.txt", mime: "text/plain", size_bytes: 48, content_hash: "h_note",
        processing_depth: "deep-index", visibility: "ws:notes", index_state: "indexed",
        source_updated_at: null, indexed_at: new Date().toISOString(), error_message: null,
      },
    ],
    evidences: [
      {
        evidence_id: "ev_dsh",
        doc_id: "doc_dsh",
        source_type: "note",
        source_id: "ws_notes",
        title: "DeepSeekHarness README",
        locator: { workspace_id: "ws_notes", path: "README.md", start_line: 1, end_line: 20 },
        text: "# DeepSeekHarness\n```typescript\nexport const harness = true;\n```\n$$y = ax + b$$",
        content_version: "h_dsh",
        visibility: "ws:notes",
        score: 0.95,
      },
    ],
  });
  const spyIpc: SavaletdClient = {
    ...mockIpc,
    async sliceDocument(params) {
      sliceDocumentCalls += 1;
      return mockIpc.sliceDocument(params);
    },
  };

  const llm = createMockLlmGateway({
    replies: [
      { text: "在只读模式下也能自然理解 DeepSeekHarness（DSH）与 CS/EE 背景 [ev_dsh]。" },
      { text: "好的，已明白你的简称习惯 [ev_dsh]。" },
      { text: "公开回答 [ev_dsh]。" },
    ],
  });

  const { base } = await startServer(t, {
    ipc: spyIpc,
    llm,
    profile: realProfile,
  });
  const headers = { Authorization: `Bearer ${OWNER_TOKEN}` };

  // 2) POST /api/admin/profile：无需 key，支持 terminology + meta + pinned + domain_context
  const termRes = await postJson(
    base,
    "/api/admin/profile",
    {
      category: "terminology",
      pinned: true,
      meta: { alias_from: "DSH", alias_to: "DeepSeekHarness" },
      value: "DSH 指代 DeepSeekHarness",
    },
    headers,
  );
  assert.equal(termRes.status, 200);
  const termBody = (await termRes.json()) as { entry: UserProfileEntry };
  assert.equal(termBody.entry.category, "terminology");
  assert.equal(termBody.entry.scope, "global");
  assert.equal(termBody.entry.key, "term_dsh");
  assert.equal(termBody.entry.label, "DSH → DeepSeekHarness");
  assert.equal(termBody.entry.pinned, true);
  assert.equal(termBody.entry.status, "active");

  const domRes = await postJson(
    base,
    "/api/admin/profile",
    {
      scope: "open_source",
      category: "domain_context",
      label: "CS/EE 默认语境",
      value: "术语默认按计算机与电子信息语境理解。",
    },
    headers,
  );
  assert.equal(domRes.status, 200);
  const domBody = (await domRes.json()) as { entry: UserProfileEntry };
  assert.equal(domBody.entry.scope, "domain:open_source");
  assert.equal(domBody.entry.category, "domain_context");

  // 3) PATCH /api/admin/profile/:entry_id 原地编辑 & 404 检查
  const patchRes = await fetch(`${base}/api/admin/profile/${domBody.entry.entry_id}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({
      scope: "global",
      value: "未指明时专业术语默认按 CS/EE 语境理解。",
      pinned: true,
    }),
  });
  assert.equal(patchRes.status, 200);
  const patched = (await patchRes.json()) as { entry: UserProfileEntry };
  assert.equal(patched.entry.scope, "global");
  assert.equal(patched.entry.pinned, true);
  assert.match(patched.entry.value, /CS\/EE/);

  const patch404 = await fetch(`${base}/api/admin/profile/up_nonexistent_id`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ value: "x" }),
  });
  assert.equal(patch404.status, 404);

  // 4) POST /api/admin/profile/synthesize 验证真实读取了 sliceDocument 摘录
  const synthRes = await postJson(base, "/api/admin/profile/synthesize", { mode: "programmatic" }, headers);
  assert.equal(synthRes.status, 200);
  assert.ok(sliceDocumentCalls >= 1, `synthesize 必须调用 ipc.sliceDocument 读取正文摘录，实际 ${sliceDocumentCalls}`);

  // 5) GET /api/admin/profile 返回计数与 prompt_budget
  const listRes = await fetch(`${base}/api/admin/profile`, { headers });
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as {
    entries: UserProfileEntry[];
    active_count: number;
    draft_count: number;
    rejected_count: number;
    prompt_budget: { used_chars: number; budget_chars: number; injected_count: number };
  };
  assert.ok(listBody.active_count >= 2);
  assert.ok(listBody.prompt_budget.budget_chars === 1600);
  assert.ok(listBody.prompt_budget.used_chars > 0);
  assert.ok(listBody.prompt_budget.injected_count >= 2);

  // 6) 驳回草稿 -> 再次 synthesize 不复活 -> POST /api/admin/profile/restore 恢复 -> DELETE?purge_tombstone=1
  const draftToReject = listBody.entries.find((e) => e.status === "draft");
  assert.ok(draftToReject, "synthesize 应产出至少一条草稿");
  const rejRes = await postJson(
    base,
    "/api/admin/profile/reject",
    { entry_id: draftToReject.entry_id },
    headers,
  );
  assert.equal(rejRes.status, 200);

  const resynth = await postJson(base, "/api/admin/profile/synthesize", { mode: "programmatic" }, headers);
  const resynthBody = (await resynth.json()) as { created: UserProfileEntry[] };
  assert.ok(!resynthBody.created.some((e) => e.key === draftToReject.key), "被驳回条目不得在重新扫描后复活");

  const restoreRes = await postJson(
    base,
    "/api/admin/profile/restore",
    { entry_id: draftToReject.entry_id, target_status: "active" },
    headers,
  );
  assert.equal(restoreRes.status, 200);
  assert.equal(((await restoreRes.json()) as { entry: UserProfileEntry }).entry.status, "active");

  const delRes = await fetch(
    `${base}/api/admin/profile/${draftToReject.entry_id}?purge_tombstone=1`,
    { method: "DELETE", headers },
  );
  assert.equal(delRes.status, 200);

  // 7) Bug A 回归验证：主人处于 read_only 权限模式时，Savalet 对话仍正常注入用户画像！
  const roChat = await postJson(
    base,
    "/api/chat",
    { message: "解释一下 DSH 的代码实现原理", permission_mode: "read_only" },
    headers,
  );
  assert.equal(roChat.status, 200);
  const roBody = (await roChat.json()) as { answer: Answer; profile_hints?: unknown[] };
  assert.ok(!roBody.answer.warnings.includes("USER_PROFILE_PREFIX_UNAVAILABLE"));
  const roAnswerCall = llm.calls.at(-1)!;
  assert.match(roAnswerCall.envelope.stable_prefix.join("\n"), /DSH = DeepSeekHarness/);
  assert.match(roAnswerCall.envelope.stable_prefix.join("\n"), /CS\/EE/);

  // 8) 主人正常对话触发实时偏好提取 -> 返回非侵入式 profile_hints；公开访客绝不注入画像且绝无 profile_hints
  const liveHintChat = await postJson(
    base,
    "/api/chat",
    { message: "以后回答先给结论，我把 Savalet 叫做 SV。" },
    headers,
  );
  assert.equal(liveHintChat.status, 200);
  const hintBody = (await liveHintChat.json()) as {
    profile_hints?: Array<{ entry_id: string; category: string; value: string }>;
  };
  assert.ok(Array.isArray(hintBody.profile_hints) && hintBody.profile_hints.length >= 1);
  assert.ok(hintBody.profile_hints.some((h) => h.category === "terminology"));

  const guestChat = await postJson(base, "/api/chat", {
    message: "解释一下 DSH 的代码实现原理",
  });
  assert.equal(guestChat.status, 200);
  const guestBody = (await guestChat.json()) as { profile_hints?: unknown };
  assert.equal(guestBody.profile_hints, undefined, "公开访客绝不得收到 profile_hints");
  const guestLlmPrefix = llm.calls.at(-1)?.envelope.stable_prefix.join("\n") ?? "";
  assert.doesNotMatch(guestLlmPrefix, /DeepSeekHarness|CS\/EE/, "公开访客绝不得注入主人画像");
});

test("chat learns across sessions without reading opted-out or read-only exchanges back into profile drafts", async t => {
  const tmpDir = mkdtempSync(join(tmpdir(), "savalet-chat-learning-"));
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  const profile = createUserProfileService({ storage_path: join(tmpDir, "profile.json") });
  const settings = createHarnessSettingsStore();
  const { base } = await startServer(t, { profile, harnessSettings: settings });
  const headers = { Authorization: "Bearer " + OWNER_TOKEN };
  const ask = async (session_id: string, message: string, readOnly = false) => {
    const res = await postJson(base, "/api/chat", { message, session_id,
      ...(readOnly ? { permission_mode: "read_only" } : {}) }, headers);
    assert.equal(res.status, 200);
    return (await res.json()).profile_hints ?? [];
  };
  settings.update({ safety: { auto_extract_profile_drafts: false } });
  await ask("ses_off", "请举例说明缓存");
  settings.update({ safety: { auto_extract_profile_drafts: true } });
  await ask("ses_read", "请举例说明线程", true);
  assert.deepEqual(await ask("ses_first", "什么是队列，请举例说明"), []);
  const hints = await ask("ses_next", "解释栈，举个例子");
  assert.equal(hints.length, 1);
  assert.match(hints[0].value, /具体例子/);
  const res = await fetch(base + "/api/admin/profile/synthesize", { method: "POST", headers });
  assert.equal(res.status, 200);
  const listed = await fetch(base + "/api/admin/profile?status=draft", { headers });
  const draft = (await listed.json()).entries.find((item: UserProfileEntry) => item.key === "behavior_examples");
  assert.equal(draft.observation_count, 2);
  assert.equal(draft.status, "draft");
});
