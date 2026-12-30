import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import {
  createMockSavaletdClient, IpcClientError, type RequestContext, type SecurityCheckPathParams, type ToolCall, type ToolResult, type WorkspaceRegisterParams,
} from "@savalet/contracts";
import { LlmGatewayError, MockLlmGateway } from "@savalet/llm-gateway";
import { handleRequest } from "@savalet/orchestrator";
import { ToolRuntime } from "@savalet/tool-runtime";
import { confirmCliPatch, createSavaletServer, normalizeAppConfig, parseConfigYaml, type SavaletServerOptions } from "./index.ts";
import { createWorkspaceTools } from "./workspace-tools.ts";
import { createApprovalRegistry } from "./approvals.ts";
import { createSessionStore } from "./sessions.ts";

const OWNER_TOKEN = "workspace-policy-test-owner-token";
const WORKSPACES = "/api/admin/workspaces";
const QUICK_ATTACH = WORKSPACES + "/quick-attach";
const DEFAULT_NOTES = `${WORKSPACES}/default-notes`;
const CONFIRM = "/api/admin/notes/confirm";
const DEFAULT_ID = "ws_local_notes";
const DEFAULT_PATH = "./.savalet/workspaces/local-notes";
const MOUNTED_ID = "ws_mounted";

interface FixtureOptions {
  serverMode?: boolean;
  defaultNotes?: boolean;
  localNotes?: boolean;
  research?: boolean;
  persistSessions?: boolean;
  now?: () => number;
  handler?: SavaletServerOptions["handler"];
  llm?: SavaletServerOptions["llm"];
  register?: (params: WorkspaceRegisterParams) => void | Promise<void>;
}

async function start(t: TestContext, options: FixtureOptions = {}) {
  const cwd = mkdtempSync(join(realpathSync.native(tmpdir()), "savalet-workspace-policy-"));
  const localYaml = join(cwd, "savalet.local.yaml");
  const mountedPath = join(cwd, "mounted");
  mkdirSync(mountedPath);
  const config = normalizeAppConfig({
    deployment: { mode: options.serverMode ? "server" : "local" },
    storage: { data_dir: join(cwd, "data"), sqlite_path: join(cwd, "data", "savalet.sqlite") },
    local_admin: { enabled: true, allow_loopback_without_token: false },
    plugins: {
      // This suite also exercises anonymous, read-only requests to the public site.
      "blog-public": { enabled: true },
      "local-notes": { enabled: options.localNotes ?? true },
      "research-agent": { enabled: options.research ?? true },
    },
    workspaces: [
      { id: MOUNTED_ID, name: "Mounted", path: "./mounted", visibility: "ws:mounted", default_depth: "code-aware" },
      { id: "ws_public", name: "Public", path: "./blog", visibility: "blog-public" },
      { id: "ws_public_extra", name: "Public alias", path: "./blog-extra", visibility: "blog-public:extra", allow_owner_write: true },
      ...(options.defaultNotes ? [{
        id: DEFAULT_ID, name: "本地笔记库", path: DEFAULT_PATH,
        visibility: "ws:local_notes", allow_owner_write: true,
      }] : []),
    ],
  }, { SAVALET_OWNER_TOKEN: OWNER_TOKEN });
  if (options.defaultNotes) mkdirSync(resolve(cwd, DEFAULT_PATH), { recursive: true });
  const ipc = createMockSavaletdClient();
  const checkPath = ipc.checkPath.bind(ipc);
  const registrations = config.workspaces.map((workspace) => ({
    workspace_id: workspace.id, root_path: resolve(cwd, workspace.path), visibility: workspace.visibility,
    default_depth: workspace.default_depth, allow_owner_write: workspace.allow_owner_write,
  }));
  const live = new Map(registrations.map((registration) => [registration.workspace_id, registration]));
  const changes: Array<WorkspaceRegisterParams | string> = [];
  ipc.registerWorkspace = async (params) => {
    changes.push(params);
    live.set(params.workspace_id, params);
    // The real daemon can update the mount before a scan fails.
    await options.register?.(params);
    return { workspace_id: params.workspace_id, scanned_files: 0, changes_count: 0 };
  };
  ipc.unregisterWorkspace = async ({ workspace_id }) => {
    changes.push(workspace_id);
    live.delete(workspace_id);
    return { workspace_id, removed_files: 0 };
  };
  ipc.checkPath = async (params) => {
    if (params.op === "write_note" && !live.get(params.workspace_id)?.allow_owner_write) {
      return { allowed: false, reason_code: "ACTION_FORBIDDEN" };
    }
    return checkPath(params);
  };
  const build = () => createSavaletServer({
    config, ipc, cwd, config_path: localYaml, env: { SAVALET_OWNER_TOKEN: OWNER_TOKEN },
    knowledge_org_path: join(cwd, "data", "knowledge-org.json"),
    ...(options.persistSessions ? { sessions_dir: join(cwd, "sessions") } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.handler ? { handler: options.handler } : {}),
    ...(options.llm ? { llm: options.llm } : {}),
  });
  let server=await build();
  t.after(async () => {
    await server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  let { port } = await server.listen(0, "127.0.0.1");
  async function restart() {
    await server.close();
    server=await build();
    ({port}=await server.listen(0,"127.0.0.1"));
  }
  async function request(method: string, path: string, body?: unknown, owner = true, headers: Record<string, string> = {}) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(owner ? { Authorization: `Bearer ${OWNER_TOKEN}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const events = response.headers.get("Content-Type")?.startsWith("text/event-stream")
      ? Array.from((await response.text()).matchAll(/^event: (.+)\ndata: (.+)$/gm), ([, event, data]) => ({
        event, data: JSON.parse(data!),
      }))
      : undefined;
    return {
      status: response.status, allow: response.headers.get("Allow"), events,
      cookie: response.headers.get("Set-Cookie")?.split(";")[0],
      body: events ? events.find(({ event }) => event === "done")?.data : await response.json(),
    };
  }

  async function root(id: string) {
    const response = await request("GET", "/api/admin/knowledge-org");
    assert.equal(response.status, 200);
    return response.body.partitions.flatMap((partition: { roots: Array<{ workspace_id: string }> }) =>
      partition.roots).find((entry: { workspace_id: string }) => entry.workspace_id === id);
  }

  return {
    cwd, mountedPath, localYaml, config, server, ipc, live, changes, request, root, port, restart,
    patch: (id: string, value: unknown, owner = true) => request("PATCH", `${WORKSPACES}/${id}`, value, owner),
    persisted: () => normalizeAppConfig(parseConfigYaml(readFileSync(localYaml, "utf8"))).workspaces,
  };
}

const PATCH_NOTE = {
  workspace_id: MOUNTED_ID, scope: "ws:mounted", rel_path: "research.md",
  target_text: "original", replacement_text: "revised",
};

test("folder activity belongs to the local owner, survives an app restart and never edits the write grant", async t => {
  const f = await start(t);
  const path = WORKSPACES + "/" + MOUNTED_ID + "/activity";
  const change = (body: unknown) => f.request("PATCH", path, body);
  const snapshot = async () => {
    const row = await f.root(MOUNTED_ID);
    return [row.frozen, row.auto_update, row.allow_owner_write];
  };
  assert.deepEqual(await snapshot(), [false, true, false]);
  assert.notEqual((await f.request("PATCH", path, { frozen: true }, false)).status, 200);
  assert.equal((await f.request("PATCH", path, { frozen: true }, true, { "X-Forwarded-For": "127.0.0.1" })).status, 403);
  for (const body of [{}, { frozen: "false" }, { auto_update: 0 }, { frozen: true, auto_update: false },
    { frozen: true, allow_owner_write: true }, { frozen: false, workspace_id: "ws_public" }]) {
    assert.equal((await change(body)).status, 400);
  }
  assert.equal((await f.request("PATCH", WORKSPACES + "/absent/activity", { frozen: true })).status, 404);
  assert.equal((await change({ auto_update: false })).status, 200);
  assert.deepEqual(await snapshot(), [false, false, false]);
  const scan = () => f.request("POST", "/api/admin/scan", { workspace_id: MOUNTED_ID });
  assert.equal((await scan()).status, 200);
  assert.equal((await change({ frozen: true })).status, 200);
  assert.equal((await change({ auto_update: true })).status, 409);
  assert.deepEqual(await snapshot(), [true, false, false]);
  assert.equal((await scan()).body.error, "WORKSPACE_FROZEN");
  const all = await f.request("POST", "/api/admin/scan", {});
  assert.deepEqual(all.body.skipped_frozen, [MOUNTED_ID]);
  assert.equal(all.body.results.length, 2);
  const org = (await f.request("GET", "/api/admin/knowledge")).body;
  const partition = org.partitions.find((pt: {scope: string}) => pt.scope === "ws:mounted");
  assert.equal((await f.request("POST", "/api/admin/partitions/" + partition.id + "/scan", {mode:"full"})).body.error, "WORKSPACE_FROZEN");
  for (const target of [{ workspace_id: MOUNTED_ID }, { partition_id: partition.id }]) {
    const response = await f.request("POST", "/api/chat", { message: "What files do I have?", ...target });
    assert.equal(response.body.error, "WORKSPACE_FROZEN");
  }
  await f.restart();
  assert.deepEqual(await snapshot(), [true, false, false]);
  assert.equal((await change({ frozen: false })).status, 200);
  assert.deepEqual(await snapshot(), [false, false, false]);
  assert.equal((await scan()).status, 200);
  assert.equal((await change({ auto_update: true })).status, 200);
  assert.deepEqual(await snapshot(), [false, true, false]);
  assert.equal(f.changes.length, 0);
  const hosted = await start(t, { serverMode: true });
  assert.equal((await hosted.request("PATCH", path, { frozen: true })).status, 403);
});

test("folder activity distinguishes a failed save, an offline daemon and an outdated daemon", async t => {
  const f = await start(t);
  const path = WORKSPACES + "/" + MOUNTED_ID + "/activity";
  const change = () => f.request("PATCH", path, { frozen: true });
  const { workspaceActivity, setWorkspaceActivity } = f.ipc;
  const offline = async () => { throw new IpcClientError("IPC_TIMEOUT", "not a UI message"); };
  f.ipc.setWorkspaceActivity = offline;
  assert.equal((await change()).status, 503);
  assert.equal((await f.root(MOUNTED_ID)).frozen, false);
  f.ipc.setWorkspaceActivity = setWorkspaceActivity;
  assert.equal((await change()).status, 200);
  f.ipc.workspaceActivity = offline;
  const unknown = await f.root(MOUNTED_ID);
  assert.equal(unknown.activity_error, "unavailable");
  assert.equal(unknown.frozen, undefined);
  assert.equal((await change()).status, 503);
  assert.equal((await f.request("POST", "/api/admin/scan", { workspace_id: MOUNTED_ID })).status, 503);
  f.ipc.workspaceActivity = workspaceActivity;
  assert.equal((await f.root(MOUNTED_ID)).frozen, true);
  const old = await start(t);
  old.ipc.workspaceActivity = async () => { throw new IpcClientError("METHOD_NOT_FOUND", "old"); };
  assert.equal((await old.root(MOUNTED_ID)).activity_error, "unsupported");
  assert.equal((await old.request("PATCH", path, { frozen: true })).status, 501);
  f.ipc.workspaceActivity = old.ipc.workspaceActivity;
  assert.equal((await f.root(MOUNTED_ID)).activity_error, "unavailable", "losing a previously known flag is not an old install");
});

test("folder activity isolates old sources, derived answers, checkpoints and briefs while preserving local history", async t => {
  const received: string[] = [];
  const f = await start(t, { persistSessions: true, handler: async ctx => {
    received.push(JSON.stringify(ctx.session_window ?? {}));
    const read = ctx.message === "read";
    return {
      text: read ? "hidden-answer" : ctx.message === "paraphrase" ? "hidden-derivative" : "unrelated-response",
      route: read ? "LOCAL_RAG" : ctx.message === "clean" ? "AGENT_LOOP" : "DIRECT_QUERY",
      ...(ctx.message === "clean" ? {trace: [{ call_id: "one", tool_name: "catalog.query", label: "list",
        status: "success" as const, duration_ms: 5, summary: "available folders" }] } : {}),
      evidence_ids: read ? ["hidden-reference"] : [],
      ...(read ? { evidences: [{ evidence_id: "hidden-reference", doc_id: "one", source_type: "note" as const,
        title: "hidden-title", excerpt: "hidden-excerpt", locator: { workspace_id: MOUNTED_ID }, visibility: "ws:mounted" }] } : {}),
      content_version: "test", warnings: [],
      usage: { model_calls: 0, model_tier: "none", input_tokens: 0, output_tokens: 0, cached_tokens: 0, latency_ms: 1 },
    };
  } });
  const path = WORKSPACES + "/" + MOUNTED_ID + "/activity";
  const session_id = "folder-history";
  const sessionPath = "/api/admin/sessions/" + session_id;
  const briefPath = "/api/admin/context-pack/preview";
  const chat = async (message: string) => {
    const result = await f.request("POST", "/api/chat", { message, session_id });
    assert.equal(result.status, 200);
    return received.at(-1)!;
  };
  const partition = (await f.request("GET", "/api/admin/knowledge")).body.partitions
    .find((p: {scope: string}) => p.scope === "ws:mounted");
  const selected = () => f.request("GET", briefPath + "?partition_id=" + partition.id);
  await chat("read");
  assert.match(await chat("paraphrase"), /hidden-answer/);
  for (let i = 0; i < 6; i++) await chat("extra" + i);
  const compact = () => f.request("POST", sessionPath + "/compact", {});
  assert.equal((await compact()).body.compacted, true);
  assert.equal((await selected()).status, 200);
  assert.equal((await f.request("PATCH", path, {frozen: true})).status, 200);
  assert.equal((await compact()).body.error, "WORKSPACE_FROZEN");
  assert.equal((await selected()).body.error, "WORKSPACE_FROZEN");
  const all = (await f.request("GET", briefPath)).body;
  assert.doesNotMatch(all.combined_markdown, /ws:mounted|hidden-answer/);
  assert.equal((await f.request("GET", briefPath + "?profile_only=1")).status, 200);
  assert.doesNotMatch(await chat("clean"), /hidden-|summary|extra[0-9]/);
  await f.restart();
  const isolated = await chat("continue");
  assert.match(isolated, /clean/);
  assert.doesNotMatch(isolated, /hidden-|summary|extra[0-9]/);
  assert.match(JSON.stringify((await f.request("GET", sessionPath)).body), /hidden-answer/);
  assert.match(JSON.stringify((await f.request("GET", sessionPath + "/export")).body), /hidden-derivative/);
  assert.equal((await f.request("PATCH", path, {frozen: false})).status, 200);
  assert.match(await chat("restored"), /summary/);
  assert.equal((await selected()).status, 200);
});

test("folder activity checks uncited patch previews and pending CLI and Work approvals without revoking manual notes", async t => {
  const f = await start(t, { handler: async (ctx, deps) => {
    await deps.tools!.invoke(ctx, { call_id: "edit", tool_name: "local_notes.patch", arguments: PATCH_NOTE });
    return { text: "Check the diff", route: "AGENT_LOOP", evidence_ids: [], content_version: "test", warnings: [],
      usage: { model_calls: 0, model_tier: "none", input_tokens: 0, output_tokens: 0, cached_tokens: 0, latency_ms: 1 } };
  } });
  const path = WORKSPACES + "/" + MOUNTED_ID + "/activity";
  const file = join(f.mountedPath, PATCH_NOTE.rel_path);
  writeFileSync(file, "# sample\noriginal\n");
  assert.equal((await f.patch(MOUNTED_ID, { allow_owner_write: true })).status, 200);
  const ctx: RequestContext = { request_id: "edit", session_id: "edit",
    message: "review", received_at: new Date().toISOString(), location: { kind: "local" },
    viewer: { role: "owner", user_id: "owner", visible_scopes: [PATCH_NOTE.scope] } };
  const preview = (tool_name: string) => f.server.runtime.tools.invoke(ctx, { tool_name, call_id:"edit", arguments:PATCH_NOTE });
  const ask = await f.request("POST", "/api/chat", {message: "review"});
  const approval = ask.body.approvals[0];
  assert.ok(approval?.expected_sha256);
  const confirm = () => f.request("POST", CONFIRM, { ...approval.arguments, approval_id: approval.approval_id });
  assert.equal((await f.request("PATCH", path, { frozen:true })).status, 200);
  for (const name of ["research.patch_note", "local_notes.patch"]) {
    const result = await preview(name);
    assert.equal(result.status, "denied");
    assert.equal(result.content.reason_code, "WORKSPACE_FROZEN");
    assert.equal(result.content.diff_preview, undefined);
  }
  assert.equal((await confirmCliPatch(ctx, f.ipc, f.config, f.server.runtime, f.cwd, approval)).reason_code, "WORKSPACE_FROZEN");
  assert.equal((await confirm()).body.error, "WORKSPACE_FROZEN");
  const manual = { workspace_id: MOUNTED_ID, rel_path: "normal.md", mode: "create", content: "manual" };
  assert.equal((await f.request("POST", CONFIRM, manual)).status, 200);
  assert.equal(readFileSync(file,"utf8"), "# sample\noriginal\n");
  assert.equal((await f.request("PATCH", path, { frozen:false })).status, 200);
  assert.equal((await confirm()).status, 200);
  assert.equal(readFileSync(file, "utf8"), "# sample\nrevised\n");
  assert.equal((await f.request("PATCH", path, { frozen:true })).status, 200);
  assert.equal((await confirm()).status, 200, "completed receipts stay idempotent");
});

test("workspace write policy toggles both write paths, persistence and live registration", async (t) => {
  const toolResults: unknown[] = [];
  const fixture = await start(t, {
    handler: async (ctx, deps) => {
      const result = await deps.tools!.invoke(ctx, {
        call_id: "patch-note", tool_name: "research.patch_note", arguments: PATCH_NOTE,
      });
      const content = result.content as { reason_code?: string };
      toolResults.push([result.status, content.reason_code]);
      return {
        text: "Review the note.", route: "AGENT_LOOP", evidence_ids: [], content_version: "test", warnings: [],
        usage: { model_calls: 0, model_tier: "none", input_tokens: 0, output_tokens: 0, cached_tokens: 0, latency_ms: 1 },
      };
    },
  });
  const { request, patch, root, mountedPath, live, changes, persisted, server } = fixture;
  const note = join(mountedPath, PATCH_NOTE.rel_path);
  writeFileSync(note, "# Research\noriginal\n");
  const create = { workspace_id: MOUNTED_ID, rel_path: "created.md", content: "# Confirmed\n" };
  const chat = () => request("POST", "/api/chat", { message: "Review the patch to the research note" });
  assert.equal((await root(MOUNTED_ID)).allow_owner_write, false);
  assert.equal((await request("POST", CONFIRM, create)).status, 403);
  assert.equal((await request("POST", CONFIRM, PATCH_NOTE)).status, 403);
  assert.deepEqual((await chat()).body.approvals, []);

  const enable = await patch(MOUNTED_ID, { allow_owner_write: true });
  assert.equal(enable.status, 200);
  assert.deepEqual(enable.body.workspace, {
    id: MOUNTED_ID, name: "Mounted", path: "./mounted", visibility: "ws:mounted",
    default_depth: "code-aware", allow_owner_write: true, is_default_notes: false,
  });
  assert.equal(enable.body.persisted, true);
  assert.equal(enable.body.workspaces.find((entry: { id: string }) => entry.id === MOUNTED_ID).allow_owner_write, true);
  assert.equal(persisted().find(({ id }) => id === MOUNTED_ID)?.allow_owner_write, true);
  assert.equal((await root(MOUNTED_ID)).allow_owner_write, true);
  assert.equal((await root(MOUNTED_ID)).is_default_notes, false);
  const expected = {
    workspace_id: MOUNTED_ID, root_path: mountedPath, visibility: "ws:mounted",
    default_depth: "code-aware", allow_owner_write: true,
  };
  assert.deepEqual(live.get(MOUNTED_ID), expected);
  assert.equal((await request("POST", CONFIRM, create)).status, 200);
  assert.equal(readFileSync(join(mountedPath, create.rel_path), "utf8"), create.content);
  const { approvals } = (await chat()).body;
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].tool_name, "research.patch_note");
  assert.match(approvals[0].arguments.diff_preview, /-original\n\+revised/);
  assert.equal(readFileSync(note, "utf8"), "# Research\noriginal\n");
  assert.equal((await request("POST", CONFIRM, approvals[0].arguments)).status, 200);
  assert.equal(readFileSync(note, "utf8"), "# Research\nrevised\n");

  const disable = await patch(MOUNTED_ID, { allow_owner_write: false });
  assert.equal(disable.status, 200);
  assert.equal(disable.body.persisted, true);
  assert.equal(persisted().find(({ id }) => id === MOUNTED_ID)?.allow_owner_write, false);
  assert.equal((await root(MOUNTED_ID)).allow_owner_write, false);
  assert.deepEqual(changes, [expected, { ...expected, allow_owner_write: false }]);
  assert.deepEqual(live.get(MOUNTED_ID), { ...expected, allow_owner_write: false });
  assert.deepEqual((await chat()).body.approvals, []);
  assert.deepEqual(toolResults, [
    ["failed", "WORKSPACE_UNAVAILABLE"], ["pending_approval", "APPROVAL_REQUIRED"],
    ["failed", "WORKSPACE_UNAVAILABLE"],
  ]);
  assert.equal((await request("POST", CONFIRM, { ...create, rel_path: "denied.md" })).status, 403);
  assert.equal((await request("POST", CONFIRM, {
    ...approvals[0].arguments, target_text: "revised", replacement_text: "denied",
  })).status, 403);
  assert.equal(existsSync(join(mountedPath, "denied.md")), false);
  assert.equal(readFileSync(note, "utf8"), "# Research\nrevised\n");
  assert.equal(server.runtime.audit.snapshot().filter((entry) => String(entry.action) === "workspace.update_write_policy").length, 2);
  assert.ok(server.savalet_logger.query().entries.some((entry) => entry.event === "workspace_write_policy_updated"));
});

test("workspace PATCH rejects unauthorized or invalid updates and preserves DELETE", async (t) => {
  const { patch, request, live, changes, localYaml } = await start(t, { defaultNotes: true });
  assert.equal((await patch(MOUNTED_ID, { allow_owner_write: true }, false)).status, 403);
  for (const id of ["ws_public", "ws_public_extra"]) {
    const response = await patch(id, { allow_owner_write: true });
    assert.equal(response.status, 403);
    assert.equal(response.body.error, "SCOPE_FORBIDDEN");
  }
  const defaultNotes = await patch(DEFAULT_ID, { allow_owner_write: false });
  assert.equal(defaultNotes.status, 409);
  assert.deepEqual(defaultNotes.body, {
    error: "DEFAULT_NOTES_MUST_BE_WRITABLE",
    message: "默认笔记产出目录需保持可写状态，如需更换位置请前往「设置 → 存储与数据」。",
  });
  for (const body of [{}, { allow_owner_write: "true" }, { allow_owner_write: 1 }, null, []]) {
    const response = await patch(MOUNTED_ID, body);
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "INVALID_ARGUMENTS");
  }
  const missing = await patch("ws_missing", { allow_owner_write: true });
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, "WORKSPACE_NOT_FOUND");
  const wrongMethod = await request("GET", `${WORKSPACES}/${MOUNTED_ID}`);
  assert.equal(wrongMethod.status, 405);
  assert.equal(wrongMethod.allow, "PATCH, DELETE");
  assert.deepEqual(changes, []);
  assert.equal(existsSync(localYaml), false);
  assert.equal((await request("DELETE", `${WORKSPACES}/${MOUNTED_ID}`)).status, 200);
  assert.equal(live.has(MOUNTED_ID), false);
});

test("failed policy registration restores the previous live permission and leaves config intact", async (t) => {
  const { patch, config, live, localYaml, root, changes } = await start(t, {
    register(params) {
      if (params.allow_owner_write) throw new Error("failed after updating the daemon");
    },
  });
  assert.equal((await patch(MOUNTED_ID, { allow_owner_write: false })).status, 200);
  const before = readFileSync(localYaml, "utf8");
  const failed = await patch(MOUNTED_ID, { allow_owner_write: true });
  assert.equal(failed.status, 502);
  assert.equal(failed.body.error, "WORKSPACE_UPDATE_FAILED");
  assert.equal(config.workspaces.find(({ id }) => id === MOUNTED_ID)?.allow_owner_write, false);
  assert.equal(readFileSync(localYaml, "utf8"), before);
  assert.equal((await root(MOUNTED_ID)).allow_owner_write, false);
  assert.equal(live.get(MOUNTED_ID)?.allow_owner_write, false);
  assert.deepEqual(changes.map((change) => typeof change === "string" ? change : change.allow_owner_write),
    [false, true, false]);
});

test("local owners can create, write to and reset the default notes directory", async (t) => {
  const { cwd, request, root, persisted, config, live, changes, server } = await start(t);
  const defaultResolved = resolve(cwd, DEFAULT_PATH);
  const initial = await request("GET", DEFAULT_NOTES);
  assert.equal(initial.status, 200);
  assert.deepEqual(initial.body, {
    workspace_id: DEFAULT_ID, name: "本地笔记库", path: DEFAULT_PATH, resolved_path: defaultResolved,
    default_path: DEFAULT_PATH, is_custom: false, exists: false, editable: true,
  });
  assert.equal(existsSync(defaultResolved), false);
  assert.equal((await request("GET", DEFAULT_NOTES, undefined, false)).status, 403);
  const method = await request("DELETE", DEFAULT_NOTES);
  assert.equal(method.status, 405);
  assert.equal(method.allow, "GET, PUT");

  const custom = join(cwd, "my-notes");
  assert.equal(existsSync(custom), false);
  assert.equal((await request("PUT", DEFAULT_NOTES, { path: custom }, false)).status, 403);
  assert.equal(existsSync(custom), false);
  const update = await request("PUT", DEFAULT_NOTES, { path: "./my-notes" });
  assert.equal(update.status, 200);
  assert.deepEqual((await request("GET", DEFAULT_NOTES)).body, {
    ...initial.body, path: custom, resolved_path: custom, is_custom: true, exists: true,
  });
  assert.equal(update.body.persisted, true);
  assert.equal(update.body.is_custom, true);
  assert.equal(update.body.resolved_path, custom);
  assert.equal(update.body.workspaces.find((entry: { id: string }) => entry.id === DEFAULT_ID).is_default_notes, true);
  assert.equal((await request("GET", WORKSPACES)).body.workspaces.find((entry: { id: string }) =>
    entry.id === DEFAULT_ID).is_default_notes, true);
  assert.deepEqual(persisted().find(({ id }) => id === DEFAULT_ID), {
    id: DEFAULT_ID, name: "本地笔记库", path: custom, visibility: "ws:local_notes",
    default_depth: "deep-index", allow_owner_write: true,
  });
  assert.equal((await root(DEFAULT_ID)).path, custom);
  assert.equal((await root(DEFAULT_ID)).is_default_notes, true);
  assert.equal((await root(DEFAULT_ID)).allow_owner_write, true);
  assert.ok(config.mcp.allowed_scopes.includes("ws:local_notes"));
  assert.ok(config.mcp.allowed_scopes.includes("ws:ws_local_notes"));
  const registration = {
    workspace_id: DEFAULT_ID, root_path: custom, visibility: "ws:local_notes",
    default_depth: "deep-index", allow_owner_write: true,
  };
  assert.deepEqual(live.get(DEFAULT_ID), registration);
  const note = { workspace_id: DEFAULT_ID, rel_path: "approved.md", content: "# Approved notes\n" };
  assert.equal((await request("POST", CONFIRM, note)).status, 200);
  assert.equal(readFileSync(join(custom, note.rel_path), "utf8"), note.content);

  const reset = await request("PUT", DEFAULT_NOTES, { reset: true });
  assert.equal(reset.status, 200);
  assert.equal(reset.body.persisted, true);
  assert.equal(reset.body.path, DEFAULT_PATH);
  assert.equal(reset.body.resolved_path, defaultResolved);
  assert.equal(reset.body.is_custom, false);
  assert.equal(reset.body.exists, true);
  assert.deepEqual(changes, [registration, DEFAULT_ID, { ...registration, root_path: defaultResolved }]);
  assert.equal(persisted().find(({ id }) => id === DEFAULT_ID)?.path, DEFAULT_PATH);
  assert.equal((await root(DEFAULT_ID)).path, DEFAULT_PATH);
  assert.equal(readFileSync(join(custom, note.rel_path), "utf8"), note.content);
  assert.equal((await request("POST", CONFIRM, note)).status, 200);
  assert.equal(readFileSync(join(defaultResolved, note.rel_path), "utf8"), note.content);
  assert.equal(server.runtime.audit.snapshot().filter((entry) => String(entry.action) === "workspace.update_default_notes").length, 2);
});

test("server owners can inspect default notes metadata and cannot change local workspace policy", async (t) => {
  const { cwd, request, patch, changes } = await start(t, { serverMode: true, defaultNotes: true });
  const read = await request("GET", DEFAULT_NOTES);
  assert.equal(read.status, 200);
  assert.equal(read.body.editable, false);
  assert.equal(read.body.exists, true);
  assert.equal(read.body.resolved_path, resolve(cwd, DEFAULT_PATH));
  assert.equal((await request("GET", DEFAULT_NOTES, undefined, false)).status, 403);
  assert.equal((await request("PUT", DEFAULT_NOTES, { reset: true })).status, 403);
  assert.equal((await patch(MOUNTED_ID, { allow_owner_write: true })).status, 403);
  assert.deepEqual(changes, []);
});

test("default notes rejects unsafe paths before creating any directory or updating registration", async (t) => {
  const { cwd, mountedPath, localYaml, request, changes } = await start(t);
  const file = join(cwd, "file.md");
  writeFileSync(file, "leave this alone\n");
  const linked = join(cwd, "linked");
  symlinkSync(mountedPath, linked, process.platform === "win32" ? "junction" : "dir");
  const driveRoot = parse(cwd).root;
  const systemPath = process.platform === "win32"
    ? join(driveRoot, "Windows", "System32", "SavaletNotes") : "/etc/SavaletNotes";
  const blocked = [".ssh", ".aws", ".gnupg", ".git", ".env.local", "node_modules"];
  const collision = process.platform === "win32" ? join(cwd, "MOUNTED") : mountedPath;
  const cases: Array<[unknown, number, string]> = [
    [homedir(), 403, "PATH_FORBIDDEN"],
    [driveRoot, 403, "PATH_FORBIDDEN"],
    [systemPath, 403, "PATH_FORBIDDEN"],
    [join(cwd, ".savalet", "data", "private-notes"), 403, "PATH_FORBIDDEN"],
    ...blocked.map((component): [string, number, string] =>
      [join(cwd, component, "new"), 403, "PATH_FORBIDDEN"]),
    [linked, 403, "PATH_FORBIDDEN"],
    [join(linked, "new"), 403, "PATH_FORBIDDEN"],
    [join(linked, "nested", "new"), 403, "PATH_FORBIDDEN"],
    [file, 400, "INVALID_ARGUMENTS"],
    [join(file, "child"), 400, "INVALID_ARGUMENTS"],
    [collision, 409, "WORKSPACE_EXISTS"],
    ["   ", 400, "INVALID_ARGUMENTS"],
    ["invalid\0path", 400, "INVALID_ARGUMENTS"],
    [42, 400, "INVALID_ARGUMENTS"],
  ];
  for (const [path, status, error] of cases) {
    const response = await request("PUT", DEFAULT_NOTES, { path });
    assert.equal(response.status, status, JSON.stringify(path));
    assert.equal(response.body.error, error, JSON.stringify(path));
  }
  for (const part of blocked) assert.equal(existsSync(join(cwd, part)), false);
  assert.equal(existsSync(join(mountedPath, "new")), false);
  assert.equal(existsSync(join(mountedPath, "nested")), false);
  assert.equal(readFileSync(file, "utf8"), "leave this alone\n");
  assert.equal(existsSync(localYaml), false);
  assert.deepEqual(changes, []);
});

test("a failed default notes move restores the old live mount and preserves persisted state", async (t) => {
  const { cwd, request, localYaml, root, live, changes } = await start(t, {
    defaultNotes: true,
    register(params) {
      if (params.root_path.endsWith("new-notes")) throw new Error("scan failed after changing root");
    },
  });
  assert.equal((await request("PUT", DEFAULT_NOTES, { reset: true })).status, 200);
  const before = readFileSync(localYaml, "utf8");
  const previous = live.get(DEFAULT_ID)!;
  const customPath = join(cwd, "new-notes");
  const failed = await request("PUT", DEFAULT_NOTES, { path: customPath });
  assert.equal(failed.status, 502);
  assert.equal(failed.body.error, "WORKSPACE_UPDATE_FAILED");
  assert.deepEqual(changes, [previous, DEFAULT_ID, { ...previous, root_path: customPath }, DEFAULT_ID, previous]);
  assert.deepEqual(live.get(DEFAULT_ID), previous);
  assert.equal(readFileSync(localYaml, "utf8"), before);
  assert.equal((await request("GET", DEFAULT_NOTES)).body.path, DEFAULT_PATH);
  assert.equal((await root(DEFAULT_ID)).path, DEFAULT_PATH);
  const note = { workspace_id: DEFAULT_ID, rel_path: "after-failure.md", content: "# Previous workspace\n" };
  assert.equal((await request("POST", CONFIRM, note)).status, 200);
  assert.equal(readFileSync(join(cwd, DEFAULT_PATH, note.rel_path), "utf8"), note.content);
  assert.equal(existsSync(join(customPath, note.rel_path)), false);
});

test("lexical-only partitions protect the initial scan and restore each root's original setting", async t => {
  const events: string[] = [];
  const { request, cwd, config, ipc, persisted } = await start(t, {
    register(params) { events.push("register " + params.workspace_id); },
  });
  const mounted = config.workspaces.find(ws => ws.id === MOUNTED_ID)!;
  const partition = (await request("GET", "/api/admin/knowledge-org")).body.partitions
    .find(p => p.roots.some(r => r.workspace_id === MOUNTED_ID));
  const path = join(cwd, "second");
  mkdirSync(path);
  const base = "/api/admin/partitions/" + partition.id;
  const apply = (embed_enabled?: boolean) => request("PATCH", base, {
    rag_overrides: embed_enabled === undefined ? null : { embed_enabled },
  });
  const setting = () => persisted().find(ws => ws.id === MOUNTED_ID)!;
  mounted.embed_enabled = false;
  assert.equal((await apply(true)).body.index_synced, true);
  assert.equal(setting().embed_enabled, true);
  assert.equal((await apply()).body.index_synced, true);
  assert.equal(setting().embed_enabled, false);
  assert.equal((await apply(false)).body.index_synced, true);
  const configure = ipc.configureIndex!;
  ipc.configureIndex = async () => ({ ok: true, applied_workspaces: 0 });
  assert.equal((await request("POST", base + "/roots", { path })).status, 503);
  assert.deepEqual(events, []);
  ipc.configureIndex = async params => {
    for (const w of params.workspace_overrides ?? []) events.push(`configure ${w.workspace_id} ${w.embed_enabled}`);
    return configure(params);
  };
  const response = await request("POST", base + "/roots", { path });
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const added = persisted().find(ws => ws.path === path)!;
  assert.equal(added.embed_enabled, false);
  assert.deepEqual(events.slice(0, 2), ["configure " + added.id + " false", "register " + added.id]);
  assert.equal((await apply()).body.index_synced, true);
  assert.equal(persisted().find(ws => ws.id === added.id)?.embed_enabled, true);
  assert.equal(setting().embed_enabled, false);
  assert.equal(setting().embed_default, undefined);
  const mixed = (await request("GET", "/api/admin/knowledge-org")).body.partitions.find(p => p.id === partition.id);
  assert.equal(mixed.effective_embed_enabled, true);
  const recall = (workspace_id?: string) => request("POST", "/api/admin/rag/recall-test", {
    partition_id: partition.id, workspace_id, query: "检索", overrides: { search_mode: "hybrid" },
  });
  assert.equal((await recall()).body.effective_params.search_mode, "hybrid");
  assert.equal((await recall(added.id)).body.effective_params.search_mode, "hybrid");
  assert.equal((await recall(MOUNTED_ID)).body.effective_params.search_mode, "lexical");
});

test("each import cancels a partially registered mount when the scan fails", async (t) => {
  const { request, live, cwd, config, localYaml, ipc } = await start(t, {
    register(params) { if (params.root_path.endsWith("fail")) throw new Error("test scan interrupted"); },
  });
  const partition = (await request("GET", "/api/admin/knowledge-org")).body.partitions
    .find(p => p.roots.some(r => r.workspace_id === MOUNTED_ID));
  const path = join(cwd, "fail");
  mkdirSync(path);
  const before = [...live.entries()];
  const saved = JSON.stringify([config.workspaces, config.mcp.allowed_scopes]);
  const disk = existsSync(localYaml) ? readFileSync(localYaml, "utf8") : "";
  const routes = [WORKSPACES, "/api/admin/partitions", `/api/admin/knowledge-partitions/${partition.id}/roots`];
  for (const url of routes) {
    await t.test(url, async () => {
      const response = await request("POST", url, { path, allow_owner_write: true });
      assert.equal(response.status, 502);
      assert.equal(response.body.error, "WORKSPACE_REGISTER_FAILED");
      assert.match(response.body.message, /test scan interrupted/);
      assert.deepEqual([...live.entries()], before);
      assert.equal(JSON.stringify([config.workspaces, config.mcp.allowed_scopes]), saved);
      assert.equal(existsSync(localYaml) ? readFileSync(localYaml, "utf8") : "", disk);
    });
  }
  ipc.unregisterWorkspace = undefined;
  const missingRollback = await request("POST", WORKSPACES, { path });
  assert.equal(missingRollback.status, 502);
  assert.equal(missingRollback.body.rollback_failed, true);
  ipc.registerWorkspace = undefined;
  assert.equal((await request("POST", WORKSPACES, { path })).status, 501);
});

test("import roots compare canonical paths from the configured cwd and isolate public directories", async (t) => {
  const { request, cwd, mountedPath, changes } = await start(t);
  const inspection = await request("POST", WORKSPACES + "/inspect", { path: mountedPath });
  assert.equal(inspection.body.already_registered, true);
  const partition = (await request("GET", "/api/admin/knowledge-org")).body.partitions
    .find(p => p.roots.some(r => r.workspace_id === MOUNTED_ID));
  const child = join(cwd, "blog", "posts");
  mkdirSync(child, { recursive: true });
  for (const url of [WORKSPACES, "/api/admin/partitions", `/api/admin/partitions/${partition.id}/roots`]) {
    const existing = await request("POST", url, { name: "renamed", path: mountedPath, allow_owner_write: true });
    assert.equal(existing.status, 409);
    assert.equal(existing.body.error, "WORKSPACE_EXISTS");
    for (const path of [cwd, child]) {
      const result = await request("POST", url, { path, allow_owner_write: true });
      assert.equal(result.status, 403);
      assert.equal(result.body.error, "PATH_FORBIDDEN");
    }
  }
  assert.deepEqual(changes, []);
});

test("workspace rollback failures are visible and do not mask the original scan error", async (t) => {
  const { request, cwd, ipc } = await start(t, { register() { throw new Error("scan stopped"); } });
  ipc.unregisterWorkspace = async () => { throw new Error("remove stopped"); };
  const path = join(cwd, "test-recovery");
  mkdirSync(path);
  const result = await request("POST", WORKSPACES, { path });
  assert.equal(result.status, 502);
  assert.equal(result.body.rollback_failed, true);
  assert.match(result.body.message, /scan stopped.*重启/);
});

test("workspace and partition creation keep mounted roots read-only unless explicitly enabled", async (t) => {
  const { cwd, request, root, live, persisted } = await start(t);
  const partitions = "/api/admin/knowledge-partitions";
  let partitionId = "";
  for (const allowOwnerWrite of [undefined, "true", true]) {
    for (const kind of ["workspace", "partition", "root"]) {
      const name = `${kind}-${typeof allowOwnerWrite}`;
      const path = join(cwd, name);
      mkdirSync(path);
      const route = kind === "workspace" ? WORKSPACES : kind === "partition" ? partitions : `${partitions}/${partitionId}/roots`;
      const response = await request("POST", route, { name, path, allow_owner_write: allowOwnerWrite });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      if (kind === "partition") partitionId = response.body.partition.id;
      const id = response.body.workspace?.id ?? response.body.root?.workspace_id ??
        response.body.partition.roots[0].workspace_id;
      const expected = allowOwnerWrite === true;
      assert.equal(live.get(id)?.allow_owner_write, expected);
      assert.equal(live.get(id)?.default_depth, "deep-index");
      assert.equal((await root(id)).allow_owner_write, expected);
      assert.equal(persisted().find((entry) => entry.id === id)?.allow_owner_write, expected);
    }
  }
});

test("Chat offers targeted patches without web and a read-only instruction beats auto_write for one turn", async (t) => {
  let offered: string[][] = [];
  const llm = new MockLlmGateway({
    handler: ({ options }) => {
      offered.push(options.tools?.map(tool => tool.name) ?? []);
      // Deliberately ignore the model's tool list. The server must enforce the veto at invocation too.
      if (offered.length === 1) return { text: "", tool_calls: [
        { call_id: "patch", tool_name: "research.patch_note", arguments: PATCH_NOTE },
      ] };
      return { text: "只提供建议。" };
    },
  });
  const { request, mountedPath, patch } = await start(t, { llm });
  assert.equal((await patch(MOUNTED_ID, { allow_owner_write: true })).status, 200);
  const path = join(mountedPath, PATCH_NOTE.rel_path);
  writeFileSync(path, "original");
  const { body: { partitions } } = await request("GET", "/api/admin/knowledge-org");
  const partition_id = partitions.find(({ scope }: { scope: string }) => scope === "ws:mounted").id;
  const message = "不要联网，把工作区 research.md 的「original」修订为「revised」。";
  const input = { interaction_mode: "chat", partition_id, message };
  const stale = await request("POST", "/api/chat", { ...input, partition_id: "pt_missing" });
  assert.equal(stale.status, 404);
  assert.equal((await request("POST", "/api/chat", { message, workspace_id: "ws_missing" })).status, 404);
  assert.equal(offered.length, 0);
  for (const instruction of ["只给建议，别修改文件。", "不要写入，仅读取原文。", "Do not edit any files."]) {
    offered = [];
    const denied = await request("POST", "/api/chat", {
      ...input, interaction_mode: "work", permission_mode: "auto_write",
      message: "检查 research.md 里面的安排。" + instruction,
    });
    assert.equal(denied.status, 200);
    assert.ok(offered.length);
    assert.ok(offered.every(names => !names.includes("research.patch_note") && !names.includes("local_notes.write")));
    assert.deepEqual(denied.body.approvals, []);
    assert.equal(readFileSync(path, "utf8"), "original");
  }
  offered = [];
  const response = await request("POST", "/api/chat", input);
  assert.equal(response.status, 200);
  assert.equal(response.body.answer.route, "AGENT_LOOP");
  assert.ok(offered[0]?.includes("research.patch_note"));
  assert.ok(!offered[0]?.some(name => name.startsWith("web.")));
  assert.equal(response.body.approvals.length, 1);
  assert.equal(readFileSync(path, "utf8"), "original");
  const { approval_id, arguments: args } = response.body.approvals[0];
  assert.equal((await request("POST", CONFIRM, { ...args, approval_id })).status, 200);
  assert.equal(readFileSync(path, "utf8"), "revised");
});

test("repeating a read while editing leaves a bounded opportunity to propose the change", async (t) => {
  const offered: string[][] = [];
  const llm = new MockLlmGateway({
    handler: ({ options }) => {
      offered.push(options.tools?.map(tool => tool.name) ?? []);
      if (offered.length <= 2) return { text: "", tool_calls: [{
        call_id: "read" + offered.length, tool_name: "workspace.read_file",
        arguments: { workspace_id: MOUNTED_ID, rel_path: PATCH_NOTE.rel_path },
      }] };
      return offered.at(-1)?.includes("research.patch_note") ? { text: "", tool_calls: [{
        call_id: "patch", tool_name: "research.patch_note", arguments: PATCH_NOTE,
      }] } : { text: "No tools" };
    },
  });
  const { request, mountedPath, patch } = await start(t, { llm });
  assert.equal((await patch(MOUNTED_ID, { allow_owner_write: true })).status, 200);
  const path = join(mountedPath, PATCH_NOTE.rel_path);
  writeFileSync(path, "original");
  const { body: { partitions } } = await request("GET", "/api/admin/knowledge-org");
  const partition_id = partitions.find(({ scope }: { scope: string }) => scope === "ws:mounted").id;
  const { body } = await request("POST", "/api/chat", {
    interaction_mode: "chat", permission_mode: "controlled_write", partition_id,
    message: "修改 research.md，把「original」修订为「revised」。",
  });
  assert.equal(offered.length, 3);
  assert.ok(!offered[2]?.includes("workspace.read_file"));
  assert.ok(offered[2]?.includes("research.patch_note"));
  assert.equal(body.answer.trace.filter(({ tool_name }) => tool_name === "workspace.read_file").length, 1);
  assert.equal(body.approvals.length, 1);
  assert.equal(body.approvals[0].tool_name, "research.patch_note");
  assert.equal(readFileSync(path, "utf8"), "original");

});

test("a named replacement reads the source before offering just the patch tool", async (t) => {
  const offered: string[][] = [];
  const directLlm = new MockLlmGateway({
    handler: ({ options, envelope }) => {
      offered.push(options.tools?.map(tool => tool.name) ?? []);
      assert.match(envelope.dynamic_suffix.join("\n"), /"content":"original"/);
      return { text: "", tool_calls: [{ call_id: "patch", tool_name: "research.patch_note", arguments: PATCH_NOTE }] };
    },
  });
  const next = await start(t, { llm: directLlm });
  await next.patch(MOUNTED_ID, { allow_owner_write: true });
  const source = join(next.mountedPath, PATCH_NOTE.rel_path);
  const replace = () => next.request("POST", "/api/chat", {
    interaction_mode: "chat", permission_mode: "controlled_write", workspace_id: MOUNTED_ID,
    message: "把工作区 research.md 的「original」修订为「revised」。",
  });
  const missing = await replace();
  assert.match(missing.body.answer.text, /指定路径未找到/);
  assert.deepEqual(offered, []);
  assert.deepEqual(missing.body.approvals, []);
  writeFileSync(source, "original");
  const direct = await replace();
  assert.deepEqual(offered, [["research.patch_note"]]);
  assert.equal(direct.body.approvals[0].tool_name, "research.patch_note");
  assert.equal(readFileSync(source, "utf8"), "original");
});

test("a confirmed multi-file task continues one step at a time and cannot replay prior writes", async (t) => {
  const offered: string[][] = [];
  const write = (rel_path: string, content: string, mode = "create") => ({
    call_id: rel_path + mode, tool_name: "local_notes.write",
    arguments: { workspace_id: MOUNTED_ID, scope: "ws:mounted", rel_path, mode, content },
  });
  let calls = [write("first.md", "one")];
  const answerSteps: string[] = [];
  const llm = new MockLlmGateway({
    handler: ({ options, envelope }) => {
      offered.push(options.tools?.map(tool => tool.name) ?? []);
      answerSteps.push(envelope.dynamic_suffix.join("\n"));
      return calls.length ? { text: "", tool_calls: calls.splice(0) } : { text: "核对完毕" };
    },
  });
  const { request, mountedPath, patch } = await start(t, { llm, defaultNotes: true });
  assert.equal((await patch(MOUNTED_ID, { allow_owner_write: true })).status, 200);
  const { body: { partitions } } = await request("GET", "/api/admin/knowledge-org");
  const partition_id = partitions.find(({ scope }) => scope === "ws:mounted").id;
  const chat = async (params: Record<string, unknown>) => {
    offered.length = 0;
    const response = await request("POST", "/api/chat", {
      interaction_mode: "chat", permission_mode: "controlled_write", partition_id, ...params,
    });
    assert.equal(response.status, 200);
    return response.body;
  };
  const confirm = async (result: { approvals: Array<{ approval_id: string; arguments: Record<string, unknown> }> }) => {
    assert.equal(result.approvals.length, 1);
    const item = result.approvals[0]!;
    const response = await request("POST", CONFIRM, { ...item.arguments, approval_id: item.approval_id });
    assert.equal(response.status, 200);
    return response.body.approval_receipt;
  };
  const first = await chat({
    message: "依次创建 first.md、second.md 和 third.md，内容分别是 one、two 和 three。",
    interaction_mode: "work",
  });
  const { session_id } = first;
  const next = (rel_path: string) => ({ workspace_id: MOUNTED_ID, rel_path });
  assert.deepEqual((await confirm(first)).next_file, next("second.md"));
  calls = [write("first.md", "bad", "append"), write("second.md", "two")];
  const second = await chat({ session_id, message: "请继续。", permission_mode: "auto_write" });
  assert.equal(second.answer.route, "AGENT_LOOP");
  assert.deepEqual(offered, [["local_notes.write"]]);
  assert.ok(second.answer.trace.some(({ status }) => status === "denied"));
  assert.equal(readFileSync(join(mountedPath, "first.md"), "utf8"), "one");
  assert.equal(existsSync(join(mountedPath, "second.md")), false);
  assert.deepEqual((await confirm(second)).next_file, next("third.md"));
  calls = [write("third.md", "three")];
  const third = await chat({ session_id, message: "Please continue." });
  assert.deepEqual(offered, [["local_notes.write"]]);
  assert.equal((await confirm(third)).next_file, undefined);
  writeFileSync(join(mountedPath, "second.md"), "changed outside");
  const verified = await chat({ session_id, message: "核对这两个文件的内容。", permission_mode: "auto_write" });
  assert.deepEqual(verified.approvals, []);
  assert.equal(verified.answer.trace.filter(step => step.tool_name === "workspace.read_file").length, 2);
  assert.deepEqual(offered, [[]]);
  assert.match(answerSteps.at(-1)!, /changed outside/);
  assert.match(answerSteps.at(-1)!, /three/);
});

test("continuation cannot revive a cancelled proposal or carry a write to another partition", async (t) => {
  const offered: string[][] = [];
  let pending = "";
  const llm = new MockLlmGateway({
    handler: ({ options }) => {
      offered.push(options.tools?.map(tool => tool.name) ?? []);
      if (!pending) return { text: "已停止" };
      const rel_path = pending;
      pending = "";
      return { text: "", tool_calls: [{ call_id: "write", tool_name: "local_notes.write",
        arguments: { workspace_id: MOUNTED_ID, rel_path, content: "one" } }] };
    },
  });
  const { request, mountedPath, patch } = await start(t, { llm, defaultNotes: true });
  assert.equal((await patch(MOUNTED_ID, { allow_owner_write: true })).status, 200);
  const { body: { partitions } } = await request("GET", "/api/admin/knowledge-org");
  const partition_id = partitions.find(({ scope }) => scope === "ws:mounted").id;
  const other = partitions.find(({ scope }) => scope === "ws:local_notes").id;
  for (const action of ["cancel", "change", "read_only"]) {
    pending = action + ".md";
    const { body } = await request("POST", "/api/chat", {
      interaction_mode: "work", partition_id, message: "创建 " + pending + " 和 next.md，内容为 one。",
    });
    const item = body.approvals[0];
    const result = action === "cancel"
      ? await request("POST", "/api/admin/approvals/cancel", { approval_id: item.approval_id })
      : await request("POST", CONFIRM, { ...item.arguments, approval_id: item.approval_id });
    assert.equal(result.status, 200);
    offered.length = 0;
    pending = "next.md";
    const reply = await request("POST", "/api/chat", {
      session_id: body.session_id, interaction_mode: "work", permission_mode: action === "read_only" ? "read_only" : "auto_write",
      partition_id: action === "change" ? other : partition_id, message: "继续",
    });
    assert.equal(reply.status, 200);
    assert.ok(offered.every(tools => !tools.includes("local_notes.write")));
    assert.deepEqual(reply.body.approvals, []);
    assert.equal(existsSync(join(mountedPath, "next.md")), false);
  }
});

test("Work narrows unambiguous file reads and restores discovery tools after a miss or partial result", async (t) => {
  const rounds: string[][] = [];
  let read = "";
  let find = false;
  const llm = new MockLlmGateway({
    handler: ({ options }) => {
      rounds.push(options.tools?.map((tool) => tool.name) ?? []);
      if (find && rounds.length === 1) return { text: "", tool_calls: [{
        call_id: "catalog", tool_name: "catalog.query", arguments: { name_contains: "project" },
      }] };
      if (read && find && rounds.length === 2) return { text: "", tool_calls: [{
        call_id: "read", tool_name: "workspace.read_file", arguments: { workspace_id: MOUNTED_ID, rel_path: read },
      }] };
      return { text: "Done" };
    },
  });
  const { mountedPath, request, ipc } = await start(t, { llm });
  writeFileSync(join(mountedPath, "project.md"), "One line");
  writeFileSync(join(mountedPath, "large.md"), "partial\n".repeat(500));
  const { body: { partitions } } = await request("GET", "/api/admin/knowledge-org");
  const partition_id = partitions.find(({ scope }: { scope: string }) => scope === "ws:mounted").id;
  const chat = async (message: string, file = "", byName = false) => {
    rounds.length = 0;
    read = file;
    find = byName;
    const response = await request("POST", "/api/chat", {
      message, interaction_mode: "work", permission_mode: "read_only", partition_id,
    });
    assert.equal(response.status, 200);
    return response.body.answer;
  };
  const byName = "找文件名包含 project 的文档并说明内容";
  read = "project.md";
  const direct = await request("POST", "/api/chat", {
    message: "不要联网，读取 project.md。", interaction_mode: "chat", permission_mode: "read_only", partition_id,
  });
  assert.equal(direct.body.answer.route, "AGENT_LOOP");
  assert.deepEqual(rounds, [["workspace.read_file"]]);
  assert.equal(direct.body.answer.trace.find(({ call_id }) => call_id === "direct_read")?.status, "success");
  writeFileSync(join(mountedPath, "other.csv"), "id,n\na,2");
  const both = await chat("读取 project.md 和 other.csv，合并成一句话。");
  assert.deepEqual(rounds, [[]]);
  assert.equal(both.trace.filter(step => step.tool_name === "workspace.read_file" && step.status === "success").length, 2);
  await chat("读取 project.md 和 missing.md，分别说明内容。");
  assert.ok(rounds[0]?.includes("workspace.search_files"));
  await chat(byName, "", true);
  assert.deepEqual(rounds[0], ["catalog.query"]);
  assert.ok(rounds[1]?.includes("workspace.search_files"));
  const list = ipc.listCatalog;
  ipc.listCatalog = async (params) => params.filters?.name_contains === "project" ? {
    total: 1, files: [{
      file_id: "file1", doc_id: "doc1", workspace_id: MOUNTED_ID, rel_path: "project.md",
      mime: "text/markdown", size_bytes: 8, content_hash: "test", visibility: "ws:mounted",
      processing_depth: "code-aware", index_state: "indexed",
      indexed_at: null, source_updated_at: null, error_message: null,
    }],
  } : list(params);
  await chat(byName, "project.md", true);
  assert.deepEqual(rounds.slice(0, 2), [["catalog.query"], ["workspace.read_file"]]);
  assert.ok(!rounds[2]?.includes("workspace.search_files"));
  for (const path of ["missing.md", "large.md"]) {
    const answer = await chat("读取 " + path, path);
    assert.equal(answer.trace.find(({ call_id }) => call_id === "direct_read")?.status,
      path === "missing.md" ? "failed" : "success");
    assert.equal(rounds.length, 1);
    assert.ok(rounds[0]?.includes("workspace.search_files"));
  }
  const miss = await chat("读取 missing.md 的编号。如果没找到就直说。");
  assert.equal(rounds.length, 0);
  assert.match(miss.text, /指定路径未找到 .*missing\.md/);
  assert.deepEqual(miss.warnings, []);
  for (const message of ["读取报告.pdf", "读取 project.md 并创建副本", "在目录下搜索 *.ts"]) {
    await chat(message);
    assert.ok(rounds[0]?.includes("workspace.search_files"));
  }
});

test("agent loop write guidance is live, plugin-gated and restricted to local owners", async (t) => {
  const message = "跨时间对比一下这些文章的变化";
  for (const options of [
    { localNotes: true, research: false },
    { localNotes: false, research: true },
    { localNotes: false, research: false },
    { localNotes: true, research: true, serverMode: true },
  ]) {
    await t.test(JSON.stringify(options), async (child) => {
      const llm = new MockLlmGateway({ handler: () => ({ text: "Summary." }) });
      const { cwd, request, patch } = await start(child, { ...options, llm, defaultNotes: true });
      const { body: { partitions } } = await request("GET", "/api/admin/knowledge-org");
      const mountedPartition = partitions.find(({ scope }: { scope: string }) => scope === "ws:mounted");
      assert.ok(mountedPartition);
      const guidance = async (owner: boolean, partitionId?: string, workspace_id?: string) => {
        const before = llm.calls.length;
        const response = await request("POST", "/api/chat", { message, partition_id: partitionId, workspace_id }, owner);
        assert.equal(response.status, 200);
        assert.equal(response.body.answer.route, "AGENT_LOOP");
        const suffix = llm.calls[before]!.envelope.dynamic_suffix.join("\n");
        return { suffix, line: suffix.split("\n").find((part) => part.includes("当前可写工作区")) };
      };

      assert.doesNotMatch((await guidance(false, mountedPartition.id)).suffix, /ws_local_notes|当前对话工作区|人工明确确认/);
      const localWithPlugin = !("serverMode" in options) && (options.localNotes || options.research);
      const ownerGlobal = await guidance(true);
      const owner = await guidance(true, mountedPartition.id);
      assert.match(owner.suffix, /workspace\.list_files.*workspace\.read_file.*catalog-only/);
      if (!localWithPlugin) {
        assert.equal(ownerGlobal.line, undefined);
        assert.equal(owner.line, undefined);
        assert.doesNotMatch(owner.suffix, /当前对话工作区|人工明确确认/);
        return;
      }
      assert.ok(ownerGlobal.line);
      assert.match(ownerGlobal.line, /ws_local_notes \(scope: ws:local_notes\)/);
      assert.match(ownerGlobal.line, /\.md、\.txt、\.py、\.ts.*人工明确确认.*Shell 命令或代码/);
      assert.equal(ownerGlobal.line.includes("local_notes.write"), options.localNotes);
      assert.equal(ownerGlobal.line.includes("research.patch_note"), options.research);
      assert.doesNotMatch(ownerGlobal.line, /ws_mounted|ws_public/);
      assert.ok(owner.line);
      assert.match(owner.line, /当前可写工作区（workspace_id 和 scope）：无/);
      assert.doesNotMatch(owner.line, /ws_local_notes|ws_mounted|ws_public/);
      assert.match(owner.suffix, /当前对话工作区为「Mounted」（只读）。根工作区：ws_mounted \(scope: ws:mounted，只读\)/);

      const secondRootPath = join(cwd, "mounted-extra");
      mkdirSync(secondRootPath);
      const secondRoot = await request("POST", `/api/admin/partitions/${mountedPartition.id}/roots`, {
        name: "Mounted extra", path: secondRootPath,
      });
      assert.equal(secondRoot.status, 200);
      assert.equal((await patch(MOUNTED_ID, { allow_owner_write: true })).status, 200);
      const writable = await guidance(true, mountedPartition.id);
      assert.match(writable.line ?? "", /ws_mounted \(scope: ws:mounted\)/);
      assert.doesNotMatch(writable.line ?? "", /ws_local_notes/);
      assert.match(writable.suffix, /当前对话工作区为「Mounted」（可写）。根工作区：ws_mounted \(scope: ws:mounted，可写\)/);
      assert.ok(writable.suffix.includes(`${secondRoot.body.root.workspace_id} (scope: ws:mounted，只读)`));
      const other = secondRoot.body.root.workspace_id;
      const readable = (suffix: string) => suffix.match(/可读 workspace_id：([^。]+)。/)?.[1]?.split("、");
      assert.deepEqual(readable(writable.suffix),[MOUNTED_ID,other]);
      for (const workspace of [MOUNTED_ID,other]) {
        const selected = await guidance(true,undefined,workspace);
        assert.deepEqual(readable(selected.suffix),[workspace]);
        assert.ok(selected.suffix.includes("根工作区：" + workspace + " (scope: ws:mounted，"));
        assert.ok(!selected.suffix.split(/[^\w-]/).includes(workspace === other ? MOUNTED_ID : other),selected.suffix);
      }
      const writableGlobal = await guidance(true);
      assert.match(writableGlobal.line ?? "", /ws_mounted \(scope: ws:mounted\)、ws_local_notes \(scope: ws:local_notes\)/);
      assert.equal((await patch(MOUNTED_ID, { allow_owner_write: false })).status, 200);
      assert.doesNotMatch((await guidance(true)).line ?? "", /ws_mounted/);
    });
  }
});

test("chat note writes infer scope and require owner confirmation before writing to disk", async (t) => {
  const message = "帮我记一条笔记：整理 Tarjan 要点";
  const content = "# 已确认的笔记\n";
  let nextArgs: Record<string, unknown> | undefined;
  const llm = new MockLlmGateway({
    handler: () => {
      const args = nextArgs;
      nextArgs = undefined;
      return args
        ? { tool_calls: [{ call_id: "write", tool_name: "local_notes.write", arguments: args }] }
        : { text: "Summary." };
    },
  });
  const { cwd, ipc, request } = await start(t, { llm, defaultNotes: true });
  const checkPath = ipc.checkPath.bind(ipc);
  const checkedPaths: string[] = [];
  ipc.checkPath = async (params) => {
    if (params.op === "write_note") checkedPaths.push(params.rel_path);
    return checkPath(params);
  };

  for (const scopeArgs of [{}, { scope: "" }]) {
    const relPath = `notes/approval-${checkedPaths.length}.md`;
    const path = resolve(cwd, DEFAULT_PATH, relPath);
    nextArgs = { workspace_id: DEFAULT_ID, rel_path: relPath, content, ...scopeArgs };
    const chat = await request("POST", "/api/chat", { message });
    assert.equal(chat.status, 200);
    assert.equal(chat.body.answer.route, "AGENT_LOOP");
    assert.ok(chat.body.answer.warnings.includes("APPROVAL_REQUIRED"));
    assert.equal(chat.body.approvals.length, 1);
    assert.match(String(chat.body.approvals[0]?.approval_id ?? ""), /^apr_/);
    const { approval_id: _approvalId, ...approvalWithoutId } = chat.body.approvals[0];
    assert.deepEqual(approvalWithoutId, {
      call_id: "write", tool_name: "local_notes.write",
      arguments: { workspace_id: DEFAULT_ID, rel_path: relPath, content, scope: "ws:local_notes" },
    });
    assert.ok(!existsSync(path));
    assert.ok(!checkedPaths.includes(relPath));

    const args = chat.body.approvals[0].arguments;
    assert.equal((await request("POST", CONFIRM, args, false)).status, 403);
    const forged = await request("POST", CONFIRM, { ...args, scope: "ws:mounted" });
    assert.equal(forged.status, 403);
    assert.equal(forged.body.error, "SCOPE_FORBIDDEN");
    assert.ok(!existsSync(path));
    assert.ok(!checkedPaths.includes(relPath));

    const bound = { ...args, approval_id: _approvalId };
    const confirmation = await request("POST", CONFIRM, bound);
    assert.equal(confirmation.status, 200);
    assert.equal(confirmation.body.status, "success");
    const receipt = confirmation.body.approval_receipt;
    assert.equal(receipt.message_id, chat.body.session_context.assistant_message_id);
    assert.equal(receipt.status, "success");
    assert.ok(receipt.text.includes(relPath));
    assert.ok(!receipt.text.includes("需要人工确认"));
    assert.ok(!JSON.stringify(receipt).includes(content.trim()));
    const session = (await request("GET", "/api/admin/sessions/" + encodeURIComponent(chat.body.session_id))).body.session;
    const settled = session.messages.find(item => item.id === receipt.message_id);
    assert.equal(settled.text, receipt.text);
    assert.ok(!settled.warnings?.includes("APPROVAL_REQUIRED"));
    assert.equal(settled.trace.find(item => item.call_id === "write").status, "success");
    assert.deepEqual((await request("POST", "/api/admin/approvals/cancel", { approval_id: _approvalId })).body.approval_receipt, receipt);
    assert.deepEqual((await request("POST", CONFIRM, bound)).body, confirmation.body);
    assert.equal(checkedPaths.filter(p => p === relPath).length, 1);
    assert.equal(checkedPaths.at(-1), relPath);
    assert.equal(readFileSync(path, "utf8"), content);
  }
});

test("cancel and failed confirm settle the original Work turn without executing a later replay", async (t) => {
  const rel_path = "history.md";
  const content = "not a chat message";
  const llm = new MockLlmGateway({
    handler: () => ({ tool_calls: [{
      call_id: "note", tool_name: "local_notes.write", arguments: { workspace_id: DEFAULT_ID, rel_path, content },
    }] }),
  });
  const { request, cwd } = await start(t, { defaultNotes: true, llm, persistSessions: true });
  const path = resolve(cwd, DEFAULT_PATH, rel_path);
  const cancel = "/api/admin/approvals/cancel";
  const chat = async () => (await request("POST", "/api/chat/stream", {
    session_id: "outcomes", message: "新建笔记 history.md", interaction_mode: "work",
  })).body;
  const first = await chat();
  const url = "/api/admin/sessions/" + encodeURIComponent(first.session_context.session_id);
  const proposal = first.approvals[0];
  const id = { approval_id: proposal.approval_id };
  const args = { ...proposal.arguments, ...id };
  assert.equal((await request("POST", cancel, id, false)).status, 403);
  assert.equal((await request("POST", cancel, { approval_id: "expired" })).status, 410);
  const cancelled = await request("POST", cancel, id);
  assert.equal(cancelled.status, 200);
  assert.equal(cancelled.body.approval_receipt.status, "cancelled");
  assert.deepEqual((await request("POST", cancel, id)).body, cancelled.body);
  assert.equal((await request("POST", CONFIRM, args)).body.error, "APPROVAL_CANCELLED");
  assert.equal(existsSync(path), false);
  const second = await chat();
  assert.ok(JSON.stringify(llm.calls.at(-1)?.envelope).includes("已取消新建"));
  writeFileSync(path, "existing");
  const next = second.approvals[0];
  const failed = await request("POST", CONFIRM, { ...next.arguments, approval_id: next.approval_id });
  assert.equal(failed.status, 409);
  assert.equal(failed.body.approval_receipt.status, "failed");
  assert.match(failed.body.approval_receipt.text, /已存在，未覆盖/);
  assert.equal(failed.body.error, "TARGET_EXISTS");
  const saved = (await request("GET", url)).body.session.messages.filter(m => m.role === "assistant");
  assert.deepEqual(saved.map(m => m.trace.at(-1).status), ["cancelled", "failed"]);
  assert.equal(saved[0].text, cancelled.body.approval_receipt.text);
  assert.equal(saved[1].text, failed.body.approval_receipt.text);
  assert.ok(!JSON.stringify(saved).includes(content));
  assert.equal(readFileSync(path, "utf8"), "existing");
});

test("expired or orphaned proposals never append, repeated confirmation appends only once", async (t) => {
  const rel_path = "append.md";
  const llm = new MockLlmGateway({
    handler: () => ({ tool_calls: [{
      call_id: "add", tool_name: "local_notes.write",
      arguments: { workspace_id: DEFAULT_ID, rel_path, mode: "append", content: "once\n" },
    }] }),
  });
  let time = Date.now();
  const { request, cwd } = await start(t, { defaultNotes: true, llm, now: () => time });
  const propose = async (session_id: string) => {
    const chat = await request("POST", "/api/chat", { session_id, message: "追加到笔记 append.md", interaction_mode: "work" });
    const [p] = chat.body.approvals;
    return { ...p.arguments, approval_id: p.approval_id };
  };
  const target = resolve(cwd, DEFAULT_PATH, rel_path);
  const expired = await propose("expiring");
  time += 15 * 60_000 + 1;
  assert.equal((await request("POST", CONFIRM, expired)).status, 410);
  const deleted = await propose("removed");
  assert.equal((await request("DELETE", "/api/admin/sessions/removed")).status, 200);
  assert.equal((await request("POST", CONFIRM, deleted)).status, 410);
  assert.equal(existsSync(target), false);
  const fresh = await propose("repeated");
  const [a, b] = await Promise.all([request("POST", CONFIRM, fresh), request("POST", CONFIRM, fresh)]);
  assert.equal(a.status, 200);
  assert.deepEqual(a.body, b.body);
  assert.equal(readFileSync(target, "utf8"), "once\n");
});

test("chat never proposes writes for guests, server mode or ineligible workspaces", async (t) => {
  for (const serverMode of [false, true]) {
    await t.test(serverMode ? "server mode" : "local mode", async (child) => {
      const results: Array<{ status: string; reason: unknown }> = [];
      const { cwd, request } = await start(child, {
        serverMode, defaultNotes: true,
        handler: async (ctx, deps) => {
          const result = await deps.tools!.invoke(ctx, {
            call_id: "write", tool_name: "local_notes.write", arguments: JSON.parse(ctx.message),
          });
          results.push({ status: result.status, reason: result.content.reason_code });
          return {
            route: "AGENT_LOOP", text: "Summary.", evidence_ids: [], evidences: [], warnings: [],
            usage: { input_tokens: 0, output_tokens: 0, model_calls: 0, duration_ms: 0 },
          };
        },
      });
      const args = { workspace_id: DEFAULT_ID, rel_path: "blocked.md", content: "draft" };
      const attempt = async (overrides: Record<string, unknown>, owner: boolean, reason: string) => {
        const result = await request("POST", "/api/chat", {
          message: JSON.stringify({ ...args, ...overrides }),
        }, owner);
        assert.equal(result.status, 200);
        assert.deepEqual(result.body.approvals, []);
        assert.deepEqual(results.pop(), { status: "denied", reason });
      };

      await attempt({}, false, "ACTION_FORBIDDEN");
      if (serverMode) {
        await attempt({}, true, "ACTION_FORBIDDEN");
        assert.equal((await request("POST", CONFIRM, args)).status, 403);
      } else {
        await attempt({ workspace_id: "ws_missing" }, true, "SCOPE_FORBIDDEN");
        await attempt({ workspace_id: "ws_public_extra" }, true, "SCOPE_FORBIDDEN");
        await attempt({ workspace_id: MOUNTED_ID }, true, "SCOPE_FORBIDDEN");
        await attempt({ scope: "ws:mounted" }, true, "SCOPE_FORBIDDEN");
      }
      assert.ok(!existsSync(resolve(cwd, DEFAULT_PATH, args.rel_path)));
    });
  }
});

const AUTO_NOTE = { workspace_id: DEFAULT_ID, rel_path: "auto.md", content: "# 自动写入\n" };

test("explicit Work calls catalog and note tools under the turn and workspace write policies", async (t) => {
  let nextCall: ToolCall | undefined;
  const llm = new MockLlmGateway({
    handler: () => {
      const call = nextCall;
      nextCall = undefined;
      return call ? { tool_calls: [call] } : { text: "已检查工作区。" };
    },
  });
  const { cwd, ipc, request } = await start(t, { llm, defaultNotes: true });
  const listCatalog = ipc.listCatalog.bind(ipc);
  let listed = false;
  ipc.listCatalog = async (params) => {
    if (params.workspace_id === MOUNTED_ID && params.limit === 7) {
      assert.ok(params.visible_scopes.includes("ws:mounted"));
      listed = true;
    }
    return listCatalog(params);
  };
  const chat = (message: string, permission_mode: string) =>
    request("POST", "/api/chat", { message, interaction_mode: "work", permission_mode });
  nextCall = { call_id: "list", tool_name: "catalog.query", arguments: { workspace_id: MOUNTED_ID, limit: 7 } };
  const list = await chat("列出目录", "read_only");
  assert.equal(list.status, 200);
  assert.equal(list.body.interaction_mode, "work");
  assert.equal(list.body.answer.route, "AGENT_LOOP");
  assert.equal(list.body.answer.interaction_mode, "work");
  assert.ok(listed);
  assert.equal(llm.calls[0]?.budget.model_tier, "main");
  assert.ok(!llm.calls[0]?.options.tools?.some(({ name }) => name === "switch_to_work"));

  const directPath = join(cwd, "work-folder");
  mkdirSync(directPath);
  writeFileSync(join(directPath, "main.py"), "print(42)\n");
  const attached = await request("POST", QUICK_ATTACH, { path: directPath });
  assert.equal(attached.status, 200);
  const workspace_id = attached.body.workspace.id;
  assert.equal(attached.body.workspace.default_depth, "catalog-only");
  for (const [tool_name, args] of [
    ["workspace.list_files", {}],
    ["workspace.read_file", { rel_path: "main.py" }],
  ] as const) {
    const from = llm.calls.length;
    nextCall = { call_id: "direct", tool_name, arguments: { workspace_id, ...args } };
    const reply = await request("POST", "/api/chat", {
      message: "检查工作目录", interaction_mode: "work", permission_mode: "read_only",
      partition_id: attached.body.partition.id,
    });
    assert.equal(reply.status, 200);
    assert.ok(llm.calls[from]?.options.tools?.some(({ name }) => name === tool_name));
    assert.equal(reply.body.answer.trace.find((step: { call_id: string }) => step.call_id === "direct")?.status, "success");
  }

  for (const [permission, workspace, directory, status] of [
    ["controlled_write", DEFAULT_ID, DEFAULT_PATH, "pending_approval"],
    ["auto_write", DEFAULT_ID, DEFAULT_PATH, "success"],
    ["read_only", DEFAULT_ID, DEFAULT_PATH, "denied"],
    ["auto_write", MOUNTED_ID, "mounted", "denied"],
  ] as const) {
    const rel_path = `${permission}.md`;
    const path = resolve(cwd, directory, rel_path);
    const from = llm.calls.length;
    nextCall = {
      call_id: "write", tool_name: "local_notes.write",
      arguments: { ...AUTO_NOTE, workspace_id: workspace, rel_path },
    };
    const reply = await chat("现在你有工作区了", permission);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.answer.route, "AGENT_LOOP");
    assert.equal(reply.body.escalated_to_work, undefined);
    assert.equal(reply.body.answer.trace.find((step: { call_id: string }) => step.call_id === "write")?.status, status);
    assert.equal(llm.calls[from]?.budget.model_tier, "main");
    assert.equal(reply.body.approvals.length, status === "pending_approval" ? 1 : 0);
    assert.equal(existsSync(path), status === "success");
    if (status === "success") assert.equal(readFileSync(path, "utf8"), AUTO_NOTE.content);
  }
});

test("Chat escalation reports the transition in JSON and SSE and keeps guest Work requests in Chat", async (t) => {
  const reason = "需要列出工作区文件";
  const switchCall = { call_id: "switch", tool_name: "switch_to_work", arguments: { reason } };
  const llm = new MockLlmGateway({
    handler: ({ options, envelope }) => {
      if (options.tools?.some(({ name }) => name === "switch_to_work")) {
        return { text: "升档前的草稿", tool_calls: [switchCall] };
      }
      if (options.tools?.some(({ name }) => name === "catalog.query")) {
        if (envelope.dynamic_suffix.includes("尚未调用工具。")) {
          return { tool_calls: [{ call_id: "list", tool_name: "catalog.query", arguments: { limit: 7 } }] };
        }
        return { text: "已列出可见文件。" };
      }
      return { text: "公开答复。", tool_calls: [switchCall] };
    },
  });
  const { ipc, request } = await start(t, { llm, defaultNotes: true });
  const listCatalog = ipc.listCatalog.bind(ipc);
  let toolLists = 0;
  ipc.listCatalog = async (params) => {
    if (params.limit === 7) toolLists += 1;
    return listCatalog(params);
  };
  for (const endpoint of ["/api/chat", "/api/chat/stream"]) {
    const from = llm.calls.length;
    const reply = await request("POST", endpoint, {
      interaction_mode: "chat", message: "我的工作区里有什么？",
    });
    assert.equal(reply.status, 200);
    assert.equal(reply.body.interaction_mode, "chat");
    assert.equal(reply.body.escalated_to_work, true);
    assert.equal(reply.body.escalation_reason, reason);
    assert.equal(reply.body.answer.route, "AGENT_LOOP");
    assert.equal(reply.body.answer.text, "已列出可见文件。");
    assert.equal(reply.body.answer.escalated_to_work, true);
    assert.match(llm.calls[from]!.envelope.dynamic_suffix.join("\n"), /当前可写工作区.*ws_local_notes/);
    assert.equal(llm.calls[from]!.options.tools?.[0]?.name, "switch_to_work");
    if (reply.events) {
      assert.deepEqual(reply.events.filter(({ event }) => event === "route").map(({ data }) => data.route),
        ["LOCAL_RAG", "AGENT_LOOP"]);
      assert.ok(reply.events.some(({ event, data }) => event === "tool_end" && data.tool_name === "mode.switch_to_work"));
      assert.equal(reply.events.filter(({ event }) => event === "delta").map(({ data }) => data.text).join(""),
        reply.body.answer.text);
    }
  }
  assert.equal(toolLists, 2);

  const from = llm.calls.length;
  const guest = await request("POST", "/api/chat", {
    interaction_mode: "work", message: "Tarjan 算法是什么？",
    viewer: { role: "owner", visible_scopes: ["ws:local_notes"] }, permission_mode: "auto_write",
  }, false);
  assert.equal(guest.status, 200);
  assert.equal(guest.body.role, "guest");
  assert.equal(guest.body.interaction_mode, "chat");
  assert.equal(guest.body.answer.interaction_mode, "chat");
  assert.equal(guest.body.answer.route, "LOCAL_RAG");
  assert.equal(guest.body.escalated_to_work, undefined);
  assert.equal(guest.body.answer.escalated_to_work, undefined);
  assert.equal(toolLists, 2);
  assert.equal(llm.calls.length, from + 1);
  assert.equal(llm.calls[from]!.options.tools, undefined);
  assert.doesNotMatch(llm.calls[from]!.envelope.dynamic_suffix.join("\n"), /ws_local_notes|当前可写工作区/);

  for (const [endpoint, owner] of [["/api/chat", true], ["/api/chat/stream", false]] as const) {
    const invalid = await request("POST", endpoint, { interaction_mode: "admin", message: "你好" }, owner);
    assert.equal(invalid.status, 400);
    assert.deepEqual(invalid.body, { error: "INVALID_ARGUMENTS", field: "interaction_mode" });
  }
});

test("auto_write creates and patches notes in the agent loop with IPC checks, audit and backup", async (t) => {
  let nextCall: ToolCall | undefined;
  const llm = new MockLlmGateway({
    handler: () => {
      const call = nextCall;
      nextCall = undefined;
      return call ? { tool_calls: [call] } : { text: "笔记处理完成。" };
    },
  });
  const { cwd, ipc, patch, request, server } = await start(t, { llm, defaultNotes: true, persistSessions: true });
  const checkPath = ipc.checkPath.bind(ipc);
  const checks: SecurityCheckPathParams[] = [];
  ipc.checkPath = async (params) => {
    if (params.op === "write_note") checks.push(params);
    return checkPath(params);
  };
  assert.equal((await patch(MOUNTED_ID, { allow_owner_write: true })).status, 200);
  const researchPath = resolve(cwd, "mounted", PATCH_NOTE.rel_path);
  const original = "# Research\noriginal\n";
  const revised = "# Research\nrevised\n";
  writeFileSync(researchPath, original);

  const message = "帮我记一条笔记：整理 Tarjan 要点";
  const session_id = "ses_auto_write";
  const chat = { message, session_id, permission_mode: "auto_write" };
  const notePath = resolve(cwd, DEFAULT_PATH, AUTO_NOTE.rel_path);
  const createCall = { call_id: "auto-create", tool_name: "local_notes.write", arguments: AUTO_NOTE };
  const patchCall = { call_id: "auto-patch", tool_name: "research.patch_note", arguments: PATCH_NOTE };
  const cases = [
    { call: createCall, endpoint: "/api/chat", path: notePath, text: AUTO_NOTE.content, scope: "ws:local_notes", event: "note_auto_written", mode: "create", checks: 1 },
    { call: patchCall, endpoint: "/api/chat/stream", path: researchPath, text: revised, scope: "ws:mounted", event: "note_auto_patched", mode: "patch", checks: 2 },
  ];
  for (const operation of cases) {
    const from = llm.calls.length;
    checks.length = 0;
    nextCall = operation.call;
    const reply = await request("POST", operation.endpoint, chat);
    assert.equal(reply.status, 200);
    assert.equal(reply.body.answer.route, "AGENT_LOOP");
    assert.equal(reply.body.answer.text, "笔记处理完成。");
    assert.ok(!reply.body.answer.warnings.includes("APPROVAL_REQUIRED"));
    assert.deepEqual(reply.body.approvals, []);
    assert.equal(readFileSync(operation.path, "utf8"), operation.text);
    assert.equal(checks.length, operation.checks);
    for (const check of checks) {
      assert.equal(check.workspace_id, operation.call.arguments.workspace_id);
      assert.equal(check.rel_path, operation.call.arguments.rel_path);
      assert.ok(check.visible_scopes.includes(operation.scope));
    }

    assert.equal(llm.calls.length - from, 2);
    const instructions = llm.calls[from]!.envelope.dynamic_suffix.join("\n");
    assert.match(instructions, /\.py、\.ts.*\.savalet-bak.*auto_write（自动写入·免确认）.*审计日志/);
    assert.match(instructions, /禁止删除文件、写入只读或公开工作区、写入 \.env、密钥或二进制文件，以及执行任意 Shell 命令或代码/);
    const observation = llm.calls[from + 1]!.envelope.dynamic_suffix.find((line) => line.startsWith("已有工具观察"));
    const outcome = JSON.parse(observation!.slice(observation!.indexOf("{")));
    const { backup_path } = outcome.content;
    if (operation.mode === "patch") {
      assert.match(backup_path, /^research\.md\.savalet-bak\.\d+\.[\w-]+$/);
      assert.equal(readFileSync(resolve(cwd, "mounted", backup_path), "utf8"), original);
      assert.equal(reply.events?.find(({ event }) => event === "tool_end")?.data.status, "success");
      assert.ok(!reply.events?.some(({ event }) => event === "approval"));
    } else {
      assert.equal(backup_path, undefined);
    }
    assert.deepEqual(outcome, {
      tool_name: operation.call.tool_name, status: "success", evidence_ids: [], truncated: false,
      content: {
        auto_approved: true, workspace_id: operation.call.arguments.workspace_id,
        scope: operation.scope, rel_path: operation.call.arguments.rel_path,
        bytes_written: Buffer.byteLength(operation.text), mode: operation.mode,
        ...(backup_path ? { backup_path } : {}),
      },
    });
    const entries = server.runtime.audit.snapshot().filter(({ action, target }) =>
      action === "note.write" && target.rel_path === operation.call.arguments.rel_path);
    assert.deepEqual(entries.map(({ role, user_id, allowed, reason_code }) => [role, user_id, allowed, reason_code]), [
      ["owner", "owner", false, "APPROVAL_REQUIRED"], ["owner", "owner", true, "ALLOWED"],
    ]);
    assert.deepEqual(server.savalet_logger.query().entries.find(({ event }) => event === operation.event)?.meta, {
      ...outcome.content, permission_mode: "auto_write", confirmed_by: "owner",
    });
  }

  const controlledPath = "still-controlled.md";
  nextCall = { ...createCall, arguments: { ...AUTO_NOTE, rel_path: controlledPath, scope: "" } };
  const controlled = await request("POST", "/api/chat", { message, session_id });
  assert.equal(controlled.status, 200);
  assert.equal(controlled.body.approvals.length, 1);
  assert.ok(controlled.body.answer.warnings.includes("APPROVAL_REQUIRED"));
  assert.equal(existsSync(resolve(cwd, DEFAULT_PATH, controlledPath)), false);
});

function toolProbe(results: ToolResult[]): NonNullable<SavaletServerOptions["handler"]> {
  return async (ctx, deps) => {
    results.push(await deps.tools!.invoke(ctx, JSON.parse(ctx.message)));
    return {
      text: "Tool checked.", route: "AGENT_LOOP", evidence_ids: [], content_version: "test", warnings: [],
      usage: { model_calls: 0, model_tier: "none", input_tokens: 0, output_tokens: 0, cached_tokens: 0, latency_ms: 1 },
    };
  };
}

function autoWriteChat(tool_name: string, args: Record<string, unknown>) {
  return { permission_mode: "auto_write", message: JSON.stringify({ call_id: "auto", tool_name, arguments: args }) };
}

test("quick-attach defaults to a writable catalog-only partition and supports source writes and patches", async (t) => {
  const results: ToolResult[] = [];
  const { cwd, config, request, live, persisted, root, server } = await start(t, {
    handler: toolProbe(results), persistSessions: true,
  });
  const path = join(cwd, "project");
  mkdirSync(path);
  const reply = await request("POST", QUICK_ATTACH, { path, name: " Project " });
  assert.equal(reply.status, 200);
  const { already_existed, workspace, partition, scan, workspaces, persisted: saved } = reply.body;
  assert.equal(already_existed, false);
  assert.equal(saved, true);
  assert.match(workspace.id, /^ws_project_[a-f0-9]{4}$/);
  assert.deepEqual(workspace, {
    id: workspace.id, name: "Project", path, visibility: "ws:project",
    allow_owner_write: true, default_depth: "catalog-only", is_default_notes: false,
  });
  assert.deepEqual(live.get(workspace.id), {
    workspace_id: workspace.id, root_path: path, visibility: workspace.visibility,
    allow_owner_write: true, default_depth: "catalog-only",
  });
  assert.deepEqual(scan, { workspace_id: workspace.id, scanned_files: 0, changes_count: 0 });
  assert.equal(partition.scope, workspace.visibility);
  assert.equal(partition.roots.length, 1);
  assert.equal((await root(workspace.id)).workspace_id, workspace.id);
  assert.equal(partition.roots[0].workspace_id, workspace.id);
  assert.equal(partition.roots[0].path, path);
  assert.ok(partition.roots[0].allow_owner_write);
  assert.ok(config.mcp.allowed_scopes.includes(workspace.visibility));
  assert.ok(config.mcp.allowed_scopes.includes("ws:" + workspace.id));
  assert.ok(workspaces.some(({ id }: { id: string }) => id === workspace.id));
  assert.deepEqual(persisted().find(({ id }) => id === workspace.id), {
    id: workspace.id, name: "Project", path, visibility: workspace.visibility,
    allow_owner_write: true, default_depth: "catalog-only",
  });
  assert.ok(server.runtime.audit.snapshot().some(({ action, target, allowed }) =>
    String(action) === "workspace.quick_attach" && target.scope === workspace.visibility && allowed));

  const session_id = "quick_attach_session";
  assert.equal((await request("POST", "/api/admin/sessions", { session_id })).status, 201);
  const selected = await request("PATCH", "/api/admin/sessions/" + session_id, { partition_id: partition.id });
  assert.equal(selected.status, 200);
  assert.equal(selected.body.session.partition_id, partition.id);

  for (const permission_mode of ["controlled_write", "auto_write"]) {
    const controlled = permission_mode === "controlled_write";
    const call = async (tool: string, args: Record<string, unknown>) => {
      const response = await request("POST", "/api/chat", {
        ...autoWriteChat(tool, args), session_id, permission_mode,
      });
      assert.equal(response.status, 200);
      return { approvals: response.body.approvals, result: results.pop()! };
    };
    const confirm = async (attempt: Awaited<ReturnType<typeof call>>, checkBefore: () => void) => {
      if (controlled) {
        assert.equal(attempt.result.status, "pending_approval");
        assert.equal(attempt.approvals.length, 1);
        checkBefore();
        assert.equal((await request("POST", CONFIRM, attempt.approvals[0].arguments)).status, 200);
      } else {
        assert.deepEqual(attempt.approvals, []);
        assert.equal(attempt.result.status, "success");
        assert.equal(attempt.result.content.auto_approved, true);
      }
    };
    for (const [extension, content] of [["py", "ready = False\n"], ["ts", "const ready = false;\n"]]) {
      const rel_path = `${permission_mode}.${extension}`;
      const file = join(path, rel_path);
      const target = { workspace_id: workspace.id, scope: workspace.visibility, rel_path };
      await confirm(await call("local_notes.write", { ...target, content }), () => {
        assert.equal(existsSync(file), false);
      });
      assert.equal(readFileSync(file, "utf8"), content);
      const target_text = extension === "py" ? "False" : "false";
      const replacement_text = extension === "py" ? "True" : "true";
      await confirm(await call("research.patch_note", { ...target, target_text, replacement_text }), () => {
        assert.equal(readFileSync(file, "utf8"), content);
      });
      assert.equal(readFileSync(file, "utf8"), content.replace(target_text, replacement_text));
      const backups = readdirSync(path).filter((name) => name.startsWith(rel_path + ".savalet-bak."));
      assert.equal(backups.length, 1);
      assert.equal(readFileSync(join(path, backups[0]!), "utf8"), content);
    }
    const deniedTargets = [
      ...["tool.exe", ".env", "credentials.json"].map((rel_path) => ({
        workspace_id: workspace.id, scope: workspace.visibility, rel_path, reason: "PATH_FORBIDDEN",
      })),
      { workspace_id: MOUNTED_ID, scope: "ws:mounted", rel_path: "main.py", reason: "SCOPE_FORBIDDEN" },
      { workspace_id: "ws_public", scope: "blog-public", rel_path: "main.ts", reason: "SCOPE_FORBIDDEN" },
    ];
    for (const { reason, ...target } of deniedTargets) {
      for (const [tool, args] of [
        ["local_notes.write", { ...target, content: "new" }],
        ["research.patch_note", { ...target, target_text: "old", replacement_text: "new" }],
      ] as const) {
        const denied = await call(tool, args);
        assert.deepEqual(denied.approvals, []);
        const unavailable = tool === "research.patch_note" && target.workspace_id === MOUNTED_ID;
        assert.equal(denied.result.status, unavailable ? "failed" : "denied", `${tool} ${JSON.stringify(target)}`);
        assert.equal(denied.result.content.reason_code, unavailable ? "WORKSPACE_UNAVAILABLE" : reason);
      }
    }
  }
});

test("quick-attach can create a private subfolder with explicit indexing and read-only access", async (t) => {
  const { mountedPath, request, config, live } = await start(t);
  config.workspaces.find(({ id }) => id === MOUNTED_ID)!.default_depth = "metadata";
  const path = join(mountedPath, "new", "demo");
  const result = await request("POST", QUICK_ATTACH, {
    path, name: "Mounted", create_if_missing: true, index_into_kb: true, allow_owner_write: false,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.already_existed, false);
  assert.equal(result.body.persisted, true);
  assert.deepEqual(readdirSync(path), []);
  const { workspace, partition } = result.body;
  assert.notEqual(workspace.id, MOUNTED_ID);
  assert.match(workspace.visibility, /^ws:mounted-[a-f0-9]{4}$/);
  assert.equal(workspace.default_depth, "deep-index");
  assert.equal(live.get(workspace.id)?.default_depth, "deep-index");
  assert.equal(live.get(workspace.id)?.allow_owner_write, false);
  assert.equal(partition.scope, workspace.visibility);
  assert.equal(partition.roots.length, 1);
  assert.equal(partition.roots[0].workspace_id, workspace.id);
  assert.equal(partition.roots[0].allow_owner_write, false);
  assert.equal(config.workspaces.find(({ id }) => id === MOUNTED_ID)?.allow_owner_write, false);
  assert.equal((await request("POST", CONFIRM, { ...AUTO_NOTE, workspace_id: workspace.id })).status, 403);
});

test("direct workspace tools read unindexed text and enforce owner, scope and path boundaries", async (t) => {
  const results: ToolResult[] = [];
  const { cwd, mountedPath, request, ipc, server } = await start(t, { handler: toolProbe(results) });
  const path = join(cwd, "direct-work");
  mkdirSync(join(path, "src"), { recursive: true });
  const contents = "first\r\ntoken=secretabc123\r\nthird\r\n";
  const manyLines = Array.from({ length: 205 }, (_, index) => `line ${index + 1}\n`).join("");
  const pemText = "-----BEGIN PRIVATE KEY-----\nprivate-key-body\n-----END PRIVATE KEY-----\nlast\n";
  writeFileSync(join(path, "src", "main.py"), contents);
  writeFileSync(join(path, "lines.txt"), manyLines);
  writeFileSync(join(path, "empty.txt"), "");
  writeFileSync(join(path, "binary.dat"), Buffer.from([0x41, 0, 0x42]));
  writeFileSync(join(path, "large.txt"), "a".repeat(512 * 1024 + 1));
  writeFileSync(join(path, "pem-in-text.txt"), pemText);
  for (const ignored of [".git", ".savalet", "node_modules", "target", "dist", "__pycache__", ".venv"]) {
    mkdirSync(join(path, ignored));
  }
  for (const secret of [".env", ".env.test", ".envrc", "binary.pem", "private.key", "credentials.json", "secrets.yaml"]) {
    writeFileSync(join(path, secret), "sensitive\n");
  }
  writeFileSync(join(mountedPath, "other.txt"), "outside\n");
  symlinkSync(mountedPath, join(path, "outside"), process.platform === "win32" ? "junction" : "dir");
  symlinkSync(join(path, "src"), join(path, "inside"), process.platform === "win32" ? "junction" : "dir");

  const attached = await request("POST", QUICK_ATTACH, { path });
  assert.equal(attached.status, 200);
  const { workspace, partition } = attached.body;
  assert.equal(workspace.default_depth, "catalog-only");
  const checks: SecurityCheckPathParams[] = [];
  const checkPath = ipc.checkPath.bind(ipc);
  ipc.checkPath = async (params) => {
    checks.push(params);
    if (params.rel_path === "blocked.txt") return { allowed: false, reason_code: "PATH_FORBIDDEN" };
    if (params.rel_path === "gone.txt") return { allowed: false, reason_code: "PATH_NOT_FOUND" };
    if (params.rel_path === "redirect.txt") {
      return { allowed: true, resolved_rel_path: "src/main.py", reason_code: "ALLOWED" };
    }
    return checkPath(params);
  };
  for (const file of ["blocked.txt", "redirect.txt"]) writeFileSync(join(path, file), "not returned\n");

  const call = async (name: string, args: Record<string, unknown>, owner = true) => {
    const reply = await request("POST", "/api/chat", {
      interaction_mode: "work", permission_mode: "read_only", partition_id: partition.id,
      message: JSON.stringify({
        call_id: "direct", tool_name: `workspace.${name}`, arguments: { workspace_id: workspace.id, ...args },
      }),
    }, owner);
    assert.equal(reply.status, 200);
    return results.pop()!;
  };
  const listing = await call("list_files", {});
  assert.equal(listing.status, "success");
  assert.equal(listing.content.workspace_id, workspace.id);
  assert.equal(listing.content.rel_dir, "");
  assert.equal(listing.content.truncated, false);
  assert.deepEqual(listing.content.entries, [
    { name: "binary.dat", rel_path: "binary.dat", kind: "file", size_bytes: 3 },
    { name: "blocked.txt", rel_path: "blocked.txt", kind: "file", size_bytes: 13 },
    { name: "empty.txt", rel_path: "empty.txt", kind: "file", size_bytes: 0 },
    { name: "large.txt", rel_path: "large.txt", kind: "file", size_bytes: 512 * 1024 + 1 },
    { name: "lines.txt", rel_path: "lines.txt", kind: "file", size_bytes: Buffer.byteLength(manyLines) },
    { name: "pem-in-text.txt", rel_path: "pem-in-text.txt", kind: "file", size_bytes: Buffer.byteLength(pemText) },
    { name: "redirect.txt", rel_path: "redirect.txt", kind: "file", size_bytes: 13 },
    { name: "src", rel_path: "src", kind: "dir" },
  ]);
  assert.deepEqual((await call("list_files", { rel_dir: "src" })).content.entries, [
    { name: "main.py", rel_path: "src/main.py", kind: "file", size_bytes: Buffer.byteLength(contents) },
  ]);
  const limited = await call("list_files", { max_entries: 0 });
  assert.equal((limited.content.entries as unknown[]).length, 1);
  assert.equal(limited.truncated, true);
  mkdirSync(join(path, "many"));
  for (let i = 0; i < 101; i++) writeFileSync(join(path, "many", `file-${i}.txt`), "");
  for (const [args, expected] of [[{}, 50], [{ max_entries: 1000 }, 100]] as const) {
    const page = await call("list_files", { rel_dir: "many", ...args });
    assert.equal((page.content.entries as unknown[]).length, expected);
    assert.equal(page.content.truncated, true);
  }
  assert.deepEqual(checks, []);

  const slice = await call("read_file", { rel_path: "src\\main.py", start_line: 2, end_line: 3 });
  assert.equal(slice.status, "success");
  assert.deepEqual(slice.content, {
    workspace_id: workspace.id, rel_path: "src/main.py", start_line: 2, end_line: 3, total_lines: 3,
    content: "token=<redacted-secret>\nthird", truncated: false,
  });
  assert.deepEqual(checks, [{
    visible_scopes: [workspace.visibility, "global"], workspace_id: workspace.id, rel_path: "src/main.py", op: "read",
  }]);
  const lines = await call("read_file", { rel_path: "lines.txt" });
  assert.equal(lines.content.start_line, 1);
  assert.equal(lines.content.end_line, 200);
  assert.equal(lines.content.total_lines, 205);
  assert.equal((lines.content.content as string).split("\n").length, 200);
  assert.equal(lines.truncated, true);
  assert.equal((await call("read_file", { rel_path: "empty.txt" })).content.total_lines, 0);
  writeFileSync(join(path, "gone.txt"), "a denied read must never fall through to the filesystem");
  for (const rel_path of ["gone.txt", "no-such-file.txt"]) {
    const missing = await call("read_file", { rel_path });
    assert.equal(missing.status, "failed");
    assert.equal(missing.content.reason_code, "PATH_NOT_FOUND");
    assert.equal(missing.content.content, undefined);
  }
  const keySlice = await call("read_file", { rel_path: "pem-in-text.txt", start_line: 2, end_line: 2 });
  assert.equal(keySlice.content.content, "");
  assert.equal(keySlice.content.total_lines, 4);
  assert.equal(keySlice.content.truncated, true);

  for (const rel_path of [
    ".env", ".envrc", "credentials.json", "secrets.yaml", "../mounted/other.txt",
    "%2e%2e/mounted/other.txt", "/src/main.py", "src/main.py\0", "outside/other.txt",
    "inside/main.py", "blocked.txt", "redirect.txt",
  ]) {
    const denied = await call("read_file", { rel_path });
    assert.equal(denied.status, "denied", rel_path);
    assert.equal(denied.content.reason_code, "PATH_FORBIDDEN", rel_path);
  }
  for (const [rel_path, code] of [["binary.dat", "UNSUPPORTED_CONTENT"], ["large.txt", "FILE_TOO_LARGE"]]) {
    const unsupported = await call("read_file", { rel_path });
    assert.equal(unsupported.status, "failed", rel_path);
    assert.equal(unsupported.content.reason_code, code);
    assert.equal(unsupported.content.content, undefined);
  }
  for (const rel_dir of [".git", "node_modules", "dist", "outside", "inside", "..", "/src"]) {
    assert.equal((await call("list_files", { rel_dir })).content.reason_code, "PATH_FORBIDDEN", rel_dir);
  }

  for (const [tool, args] of [["list_files", {}], ["read_file", { rel_path: "other.txt" }]] as const) {
    assert.equal((await call(tool, args, false)).content.reason_code, "ACTION_FORBIDDEN");
    assert.equal((await call(tool, { ...args, workspace_id: MOUNTED_ID })).content.reason_code, "SCOPE_FORBIDDEN");
    assert.equal((await call(tool, { ...args, workspace_id: "missing" })).content.reason_code, "SCOPE_FORBIDDEN");
  }
  assert.ok(server.runtime.audit.snapshot().some(({ role, reason_code }) =>
    role === "guest" && reason_code === "ACTION_FORBIDDEN"));
});

test("quick-attach can mount an existing child of a read-only private workspace as explicitly writable", async (t) => {
  const { mountedPath, request } = await start(t);
  const path = join(mountedPath, "focused");
  mkdirSync(path);
  const parent = await request("POST", QUICK_ATTACH, { path: mountedPath });
  const login = await request("POST", "/api/auth/login", { token: OWNER_TOKEN }, false);
  assert.ok(login.cookie);
  const child = await request("POST", QUICK_ATTACH, { path, allow_owner_write: true }, false, { cookie: login.cookie });
  assert.equal(child.status, 200);
  assert.equal(child.body.already_existed, false);
  assert.equal(child.body.workspace.name, "focused");
  assert.equal(child.body.workspace.allow_owner_write, true);
  assert.notEqual(child.body.partition.id, parent.body.partition.id);
  assert.equal(parent.body.workspace.allow_owner_write, false);
});

test("quick-attach reuses exact private and public roots without upgrading writes", async (t) => {
  const { cwd, mountedPath, request, localYaml, changes, config } = await start(t);
  mkdirSync(join(cwd, "blog"));
  const scopes = [...config.mcp.allowed_scopes];
  for (const [path, id] of [[mountedPath, MOUNTED_ID], [join(cwd, "blog"), "ws_public"]]) {
    const reply = await request("POST", QUICK_ATTACH, { path, name: "Change name", allow_owner_write: true, index_into_kb: true });
    assert.equal(reply.status, 200);
    assert.equal(reply.body.already_existed, true);
    assert.equal(reply.body.workspace.id, id);
    assert.equal(reply.body.workspace.allow_owner_write, false);
    assert.equal(reply.body.workspace.default_depth, config.workspaces.find((ws) => ws.id === id)?.default_depth);
    assert.equal(reply.body.partition.roots[0].workspace_id, id);
    assert.equal(reply.body.partition.roots[0].allow_owner_write, false);
    assert.equal(reply.body.persisted, true);
    assert.equal(reply.body.workspaces.length, 3);
  }
  assert.deepEqual(changes, []);
  assert.deepEqual(config.mcp.allowed_scopes, scopes);
  assert.equal(existsSync(localYaml), false);
});

test("directory imports reject invalid indexing choices before registration and protect existing grants", async t => {
  const { cwd, request, changes, config, localYaml } = await start(t);
  const path = join(cwd, "incoming");
  mkdirSync(path);
  const scopes = [...config.mcp.allowed_scopes];
  const org = await request("GET", "/api/admin/knowledge");
  const mounted = org.body.partitions.find((item: { scope: string }) => item.scope === "ws:mounted");
  const routes = [WORKSPACES, "/api/admin/partitions", "/api/admin/partitions/" + mounted.id + "/roots"];
  for (const route of routes) {
    for (const embedding_policy of ["on-demand", "", null, true]) {
      const response = await request("POST", route, { path, embedding_policy });
      assert.equal(response.status, 400);
      assert.equal(response.body.field, "embedding_policy");
    }
  }
  for (const visibility of ["global", "ws:ws_mounted", "ws:public", "ws:mounted"]) {
    const response = await request("POST", WORKSPACES, { path, visibility });
    assert.equal(response.status, 409);
    assert.equal(response.body.error, "SCOPE_CONFLICT");
  }
  assert.equal(changes.length, 0);
  assert.deepEqual(config.mcp.allowed_scopes, scopes);
  assert.equal(existsSync(localYaml), false);
});

test("concurrent imports with the same name keep separate scopes across entry points", async t => {
  const { cwd, request, persisted } = await start(t);
  const routes = [WORKSPACES, "/api/admin/partitions", QUICK_ATTACH, "/api/admin/knowledge-partitions"];
  const responses = await Promise.all(routes.map((route, i) => {
    const path = join(cwd, "source-" + i);
    mkdirSync(path);
    return request("POST", route, {
      path, name: "研究资料", allow_owner_write: false,
      ...(route === QUICK_ATTACH ? {} : { embedding_policy: "on_demand" }),
    });
  }));
  assert.deepEqual(responses.map(response => response.status), [200, 200, 200, 200]);
  const added = persisted().filter(ws => ws.name === "研究资料");
  assert.equal(added.length, routes.length);
  assert.equal(new Set(added.map(ws => ws.visibility)).size, routes.length);
  assert.equal(new Set(added.map(ws => ws.id)).size, routes.length);
  assert.ok(added.every(ws => ws.default_depth === "catalog-only" && !ws.allow_owner_write));
});

test("an occupied fallback scope gets a fresh suffix without touching the previous owner", async t => {
  const { cwd, request, persisted } = await start(t);
  const first = join(cwd, "reserved");
  const path = join(cwd, "also-mounted");
  mkdirSync(first);
  mkdirSync(path);
  const hash = createHash("sha256").update(realpathSync.native(path)).digest("hex").slice(0, 4);
  const visibility = "ws:mounted-" + hash;
  const initial = await request("POST", WORKSPACES, { path: first, visibility });
  assert.equal(initial.status, 200);
  const next = await request("POST", "/api/admin/partitions", { path, name: "Mounted" });
  assert.equal(next.status, 200);
  assert.equal(next.body.partition.scope, visibility + "-2");
  assert.deepEqual(persisted().filter(ws => ws.visibility === visibility).map(ws => ws.id), [initial.body.workspace.id]);
});

test("quick-attach serializes concurrent requests for the same directory", async (t) => {
  const { cwd, request, changes, persisted } = await start(t);
  const path = join(cwd, "concurrent");
  const replies = await Promise.all(Array.from({ length: 4 }, () =>
    request("POST", QUICK_ATTACH, { path, create_if_missing: true })));
  assert.ok(replies.every(({ status }) => status === 200));
  assert.equal(replies.filter(({ body }) => body.already_existed === false).length, 1);
  assert.equal(new Set(replies.map(({ body }) => body.workspace.id)).size, 1);
  assert.equal(new Set(replies.map(({ body }) => body.partition.id)).size, 1);
  assert.equal(changes.length, 1);
  assert.equal(persisted().length, 4);
});

test("quick-attach requires a direct local owner using POST", async (t) => {
  const { cwd, request, changes } = await start(t);
  const path = join(cwd, "untouched");
  const body = { path, create_if_missing: true };
  assert.equal((await request("POST", QUICK_ATTACH, body, false)).status, 403);
  for (const headers of [
    { "x-forwarded-for": "203.0.113.4" },
    { "x-forwarded-for": "127.0.0.1" },
    { "x-real-ip": "127.0.0.1" },
    { "x-forwarded-proto": "https" },
    { forwarded: "for=127.0.0.1" },
  ] as Record<string, string>[]) {
    assert.equal((await request("POST", QUICK_ATTACH, body, true, headers)).status, 403);
  }
  for (const method of ["GET", "PATCH", "PUT", "DELETE"]) {
    const reply = await request(method, QUICK_ATTACH);
    assert.equal(reply.status, 405);
    assert.equal(reply.allow, "POST");
  }
  const login = await request("POST", "/api/auth/login", { token: OWNER_TOKEN }, false);
  assert.ok(login.cookie);
  assert.equal((await request("POST", QUICK_ATTACH, body, false, {
    cookie: login.cookie, origin: "https://example.test",
  })).status, 403);
  assert.deepEqual(changes, []);
  assert.equal(existsSync(path), false);
});

test("quick-attach is unavailable to server-mode owners", async (t) => {
  const { cwd, request, changes } = await start(t, { serverMode: true });
  const path = join(cwd, "untouched");
  const denied = await request("POST", QUICK_ATTACH, { path, create_if_missing: true });
  assert.equal(denied.status, 403);
  assert.equal(denied.body.error, "ACTION_FORBIDDEN");
  assert.deepEqual(changes, []);
  assert.equal(existsSync(path), false);
});

test("quick-attach rejects sensitive, public, invalid and symlinked paths before mounting", async (t) => {
  const { cwd, mountedPath, request, changes, localYaml } = await start(t);
  const blog = join(cwd, "blog");
  const aliasTarget = join(cwd, "public-content");
  const linked = join(mountedPath, "link");
  const file = join(cwd, "file.md");
  const missing = join(cwd, "missing");
  const linkType = process.platform === "win32" ? "junction" : "dir";
  mkdirSync(join(blog, "existing"), { recursive: true });
  mkdirSync(join(aliasTarget, "nested"), { recursive: true });
  symlinkSync(blog, linked, linkType);
  symlinkSync(aliasTarget, join(cwd, "blog-extra"), linkType);
  writeFileSync(file, "unchanged");

  const root = parse(cwd).root;
  const systemPath = process.platform === "win32" ? join(root, "Windows", "System32") : "/etc";
  const cases: ReadonlyArray<readonly [string, unknown, number, boolean?]> = [
    ["empty", "", 400], ["whitespace", " ", 400], ["non-string", 42, 400], ["NUL", "bad\0path", 400],
    ["home root", homedir(), 403], ["drive or filesystem root", root, 403], ["system directory", systemPath, 403],
    ["ancestor of home root", dirname(homedir()), 403],
    ...(process.platform === "win32"
      ? [["other drive root", "D:/", 403], ["network share", "//server/share/directory", 403]] as const
      : []),
    ...[".ssh", ".git", ".aws", ".gnupg", ".hg", ".svn", ".kube", ".docker", "node_modules"]
      .map((name): [string, string, number, boolean] => [name, join(cwd, name, "nested"), 403, true]),
    ["Savalet internal data", join(cwd, ".savalet", "data"), 403, true],
    ["ancestor of public root", cwd, 403],
    ["existing public descendant", join(blog, "existing"), 403],
    ["new public descendant", join(blog, "missing"), 403, true],
    ["descendant of canonical public root", join(aliasTarget, "nested"), 403],
    ["existing file", file, 400], ["ancestor file", join(file, "nested"), 400, true],
    ["missing with no creation", missing, 400, false],
    ["direct symlink", linked, 403],
    ["symlinked ancestor", join(linked, "existing"), 403],
    ["symlinked ancestor when creating", join(linked, "new"), 403, true],
    ["symlinked ancestor with a missing child", join(linked, "new"), 403, false],
  ];
  for (const [label, path, status, create_if_missing] of cases) {
    await t.test(label, async () => {
      const reply = await request("POST", QUICK_ATTACH, { path, create_if_missing });
      assert.equal(reply.status, status);
      assert.equal(reply.body.error, status === 403 ? "PATH_FORBIDDEN" : "INVALID_ARGUMENTS");
    });
  }
  assert.deepEqual(changes, []);
  assert.equal(existsSync(localYaml), false);
  for (const path of [missing, join(blog, "missing"), join(blog, "new"), join(cwd, ".ssh"), join(cwd, ".savalet")]) {
    assert.equal(existsSync(path), false);
  }
  assert.equal(readFileSync(file, "utf8"), "unchanged");
});

test("quick-attach rolls back a partial daemon registration and leaves persisted state intact", async (t) => {
  const { cwd, config, live, changes, localYaml, request, patch } = await start(t, {
    register(params) {
      if (params.workspace_id !== MOUNTED_ID) throw new Error("Scan failed after setting the daemon mount");
    },
  });
  assert.equal((await patch(MOUNTED_ID, { allow_owner_write: false })).status, 200);
  assert.equal((await request("POST", "/api/admin/groups", { name: "Existing group" })).status, 200);
  const orgFile = join(cwd, "data", "knowledge-org.json");
  const files = [localYaml, orgFile];
  const originalFiles = files.map((file) => readFileSync(file, "utf8"));
  const originalConfig = structuredClone(config);
  const originalLive = new Map(live);
  changes.length = 0;
  const path = join(cwd, "scan-fails");
  mkdirSync(path);
  const reply = await request("POST", QUICK_ATTACH, { path });
  assert.equal(reply.status, 502);
  assert.equal(reply.body.error, "WORKSPACE_REGISTER_FAILED");
  assert.deepEqual(config, originalConfig);
  assert.deepEqual(live, originalLive);
  assert.equal(changes.length, 2);
  assert.equal(typeof changes[0], "object");
  assert.equal(changes[1], (changes[0] as WorkspaceRegisterParams).workspace_id);
  assert.deepEqual(files.map((file) => readFileSync(file, "utf8")), originalFiles);
});

test("auto_write keeps the local ownership, workspace, scope, path and tool restrictions", async (t) => {
  const results: ToolResult[] = [];
  const { cwd, ipc, request, server } = await start(t, { defaultNotes: true, handler: toolProbe(results) });
  const notes = resolve(cwd, DEFAULT_PATH);
  for (const dir of ["blog", "blog-extra"]) mkdirSync(resolve(cwd, dir));
  symlinkSync(resolve(cwd, "blog"), resolve(notes, "linked"), process.platform === "win32" ? "junction" : "dir");
  writeFileSync(resolve(notes, "hello.exe"), "binary\0");
  const checkPath = ipc.checkPath.bind(ipc);
  ipc.checkPath = async (params) => params.rel_path === "ipc-denied.md" && params.op === "write_note"
    ? { allowed: false, reason_code: "PATH_FORBIDDEN" }
    : checkPath(params);
  const { body: { partitions } } = await request("GET", "/api/admin/knowledge-org");
  const mounted = partitions.find(({ scope }: { scope: string }) => scope === "ws:mounted");
  assert.ok(mounted);
  const write = autoWriteChat("local_notes.write", AUTO_NOTE);
  const cases = [
    { name: "guest requesting auto_write", body: { ...write, viewer: { role: "owner" } }, owner: false, reason: "ACTION_FORBIDDEN" },
    { name: "read-only workspace", body: autoWriteChat("local_notes.write", { ...AUTO_NOTE, workspace_id: MOUNTED_ID }), reason: "SCOPE_FORBIDDEN" },
    { name: "missing workspace", body: autoWriteChat("local_notes.write", { ...AUTO_NOTE, workspace_id: "ws_missing" }), reason: "SCOPE_FORBIDDEN" },
    { name: "public workspace", body: autoWriteChat("local_notes.write", { ...AUTO_NOTE, workspace_id: "ws_public" }), reason: "SCOPE_FORBIDDEN" },
    { name: "public alias workspace", body: autoWriteChat("local_notes.write", { ...AUTO_NOTE, workspace_id: "ws_public_extra" }), reason: "SCOPE_FORBIDDEN" },
    { name: "forged scope", body: autoWriteChat("local_notes.write", { ...AUTO_NOTE, scope: "ws:mounted" }), reason: "SCOPE_FORBIDDEN" },
    { name: "outside selected partition", body: { ...write, partition_id: mounted.id }, reason: "SCOPE_FORBIDDEN" },
    { name: "non-text extension", body: autoWriteChat("local_notes.write", { ...AUTO_NOTE, rel_path: "hello.exe", mode: "append" }), reason: "PATH_FORBIDDEN" },
    { name: "path traversal", body: autoWriteChat("local_notes.write", { ...AUTO_NOTE, rel_path: "../escape.md" }), reason: "PATH_FORBIDDEN" },
    { name: "symlink outside the workspace", body: autoWriteChat("local_notes.write", { ...AUTO_NOTE, rel_path: "linked/auto.md" }), reason: "PATH_FORBIDDEN", autoDenied: true },
    { name: "IPC denial", body: autoWriteChat("local_notes.write", { ...AUTO_NOTE, rel_path: "ipc-denied.md" }), reason: "PATH_FORBIDDEN", autoDenied: true },
    { name: "file deletion", body: autoWriteChat("local_notes.delete", AUTO_NOTE), reason: "ACTION_FORBIDDEN" },
    { name: "shell execution", body: autoWriteChat("shell.exec", {}), reason: "ACTION_FORBIDDEN" },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async () => {
      const reply = await request("POST", "/api/chat", scenario.body, scenario.owner);
      assert.equal(reply.status, 200);
      assert.deepEqual(reply.body.approvals, []);
      const result = results.pop();
      assert.equal(result?.status, "denied");
      assert.equal(result?.content.reason_code, scenario.reason);
      if (scenario.autoDenied) assert.deepEqual(result?.content, { auto_approved: false, reason_code: scenario.reason });
    });
  }
  for (const dir of [notes, resolve(cwd, "mounted"), resolve(cwd, "blog"), resolve(cwd, "blog-extra")]) {
    assert.equal(existsSync(resolve(dir, AUTO_NOTE.rel_path)), false);
  }
  assert.equal(existsSync(resolve(notes, "../escape.md")), false);
  assert.equal(existsSync(resolve(notes, "ipc-denied.md")), false);
  assert.equal(readFileSync(resolve(notes, "hello.exe"), "utf8"), "binary\0");
  assert.ok(!server.savalet_logger.query().entries.some(({ event }) => event.startsWith("note_auto_")));
});

test("auto_write cannot run for disabled plugins, server owners or proxied loopback requests", async (t) => {
  const cases = [
    { name: "both official plugins disabled", options: { localNotes: false, research: false } },
    { name: "server deployment", options: { serverMode: true } },
    { name: "forwarded external IP", options: {}, headers: { "x-forwarded-for": "203.0.113.4" } },
    { name: "forwarded loopback IP", options: {}, headers: { "x-forwarded-for": "127.0.0.1" }, pendingApproval: true },
    { name: "forwarded protocol", options: {}, headers: { "x-forwarded-proto": "https" }, pendingApproval: true },
  ];
  for (const { name, options, headers, pendingApproval } of cases) {
    await t.test(name, async (child) => {
      const results: ToolResult[] = [];
      const { cwd, request, patch } = await start(child, { ...options, defaultNotes: true, handler: toolProbe(results) });
      if (!options.serverMode) assert.equal((await patch(MOUNTED_ID, { allow_owner_write: true })).status, 200);
      const researchPath = resolve(cwd, "mounted", PATCH_NOTE.rel_path);
      writeFileSync(researchPath, "original\n");
      for (const [tool, args] of [["local_notes.write", AUTO_NOTE], ["research.patch_note", PATCH_NOTE]] as const) {
        const reply = await request("POST", "/api/chat/stream", autoWriteChat(tool, args), true, headers);
        assert.equal(reply.status, 200);
        const result = results.pop();
        if (pendingApproval) {
          assert.equal(result?.status, "pending_approval");
          assert.equal(reply.body.approvals.length, 1);
          assert.equal(reply.body.approvals[0].tool_name, tool);
        } else {
          assert.equal(result?.status, "denied");
          assert.equal(result?.content.reason_code, "ACTION_FORBIDDEN");
          assert.deepEqual(reply.body.approvals, []);
        }
      }
      assert.equal(existsSync(resolve(cwd, DEFAULT_PATH, AUTO_NOTE.rel_path)), false);
      assert.equal(readFileSync(researchPath, "utf8"), "original\n");
      assert.deepEqual(readdirSync(resolve(cwd, "mounted")), [PATCH_NOTE.rel_path]);
    });
  }
});

test("auto_write requires same-origin opt-in from cookie-authenticated owners", async (t) => {
  const results: ToolResult[] = [];
  const { cwd, request } = await start(t, { defaultNotes: true, handler: toolProbe(results) });
  const login = await request("POST", "/api/auth/login", { token: OWNER_TOKEN }, false);
  assert.equal(login.status, 200);
  assert.ok(login.cookie);
  const body = autoWriteChat("local_notes.write", AUTO_NOTE);
  const target = resolve(cwd, DEFAULT_PATH, AUTO_NOTE.rel_path);

  const crossOrigin = await request("POST", "/api/chat", body, false, { cookie: login.cookie, origin: "https://example.test" });
  assert.equal(crossOrigin.status, 200);
  assert.equal(crossOrigin.body.role, "owner");
  assert.equal(results.pop()?.status, "pending_approval");
  assert.equal(crossOrigin.body.approvals.length, 1);
  assert.equal(existsSync(target), false);

  const direct = await request("POST", "/api/chat", body, false, { cookie: login.cookie });
  assert.equal(direct.status, 200);
  assert.deepEqual(direct.body.approvals, []);
  assert.equal(results.pop()?.content.auto_approved, true);
  assert.equal(readFileSync(target, "utf8"), AUTO_NOTE.content);
});

test("auto_write preserves pending approval for other tools and reports executor failures", async (t) => {
  const results: ToolResult[] = [];
  const { cwd, request, server } = await start(t, { defaultNotes: true, handler: toolProbe(results) });
  const name = "test.other_note_tool";
  server.runtime.tools.register({
    name, action: "note.write", resolveTarget: () => ({ scope: "ws:local_notes", rel_path: AUTO_NOTE.rel_path }),
    execute: async () => assert.fail("Unapproved tool must not execute"),
  });
  const unknown = await request("POST", "/api/chat", autoWriteChat(name, AUTO_NOTE));
  assert.equal(unknown.status, 200);
  assert.deepEqual(unknown.body.approvals, [{ call_id: "auto", tool_name: name, arguments: AUTO_NOTE }]);
  assert.equal(results.pop()?.status, "pending_approval");
  const path = resolve(cwd, DEFAULT_PATH, AUTO_NOTE.rel_path);
  assert.equal(existsSync(path), false);

  writeFileSync(path, "original\n");
  const conflict = await request("POST", "/api/chat", autoWriteChat("local_notes.write", AUTO_NOTE));
  assert.equal(conflict.status, 200);
  assert.deepEqual(conflict.body.approvals, []);
  assert.deepEqual(results.pop(), {
    call_id: "auto", status: "failed", content: { auto_approved: false, reason_code: "TARGET_EXISTS" },
    evidence_ids: [], truncated: false,
  });
  assert.equal(readFileSync(path, "utf8"), "original\n");

  const append = await request("POST", "/api/chat", autoWriteChat("local_notes.write", { ...AUTO_NOTE, scope: "", mode: "append" }));
  assert.equal(append.status, 200);
  assert.deepEqual(append.body.approvals, []);
  assert.equal(results.pop()?.content.mode, "append");
  assert.equal(readFileSync(path, "utf8"), "original\n" + AUTO_NOTE.content);
});

test("auto_write rechecks the patch anchor at execution time", async (t) => {
  const results: ToolResult[] = [];
  const { mountedPath, ipc, patch, request } = await start(t, { handler: toolProbe(results) });
  assert.equal((await patch(MOUNTED_ID, { allow_owner_write: true })).status, 200);
  const path = resolve(mountedPath, PATCH_NOTE.rel_path);
  writeFileSync(path, "original\n");
  const checkPath = ipc.checkPath.bind(ipc);
  let writeChecks = 0;
  const changed = "original\noriginal\n";
  ipc.checkPath = async (params) => {
    if (params.op === "write_note" && ++writeChecks === 2) writeFileSync(path, changed);
    return checkPath(params);
  };
  const reply = await request("POST", "/api/chat", autoWriteChat("research.patch_note", PATCH_NOTE));
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.approvals, []);
  assert.deepEqual(results.pop(), {
    call_id: "auto", status: "failed", content: { auto_approved: false, reason_code: "TARGET_AMBIGUOUS" },
    evidence_ids: [], truncated: false,
  });
  assert.equal(readFileSync(path, "utf8"), changed);
  assert.deepEqual(readdirSync(mountedPath), [PATCH_NOTE.rel_path]);
});

test("auto_write rechecks workspace permission after a queued read-only toggle", async (t) => {
  const registering = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const prepared = Promise.withResolvers<ToolResult>();
  const results: ToolResult[] = [];
  const { mountedPath, ipc, patch, request, server } = await start(t, {
    handler: toolProbe(results),
    register: async (params) => {
      if (params.workspace_id === MOUNTED_ID && !params.allow_owner_write) {
        registering.resolve();
        await release.promise;
      }
    },
  });
  assert.equal((await patch(MOUNTED_ID, { allow_owner_write: true })).status, 200);
  const delegate = server.runtime.tools.invoke.bind(server.runtime.tools);
  server.runtime.tools.invoke = async (ctx, call) => {
    const result = await delegate(ctx, call);
    prepared.resolve(result);
    return result;
  };
  const checkPath = ipc.checkPath.bind(ipc);
  const writeChecks: string[] = [];
  ipc.checkPath = async (params) => {
    if (params.op === "write_note") writeChecks.push(params.rel_path);
    return checkPath(params);
  };
  const disable = patch(MOUNTED_ID, { allow_owner_write: false });
  await Promise.race([registering.promise, disable.then(() => assert.fail("Expected a live workspace update"))]);
  const chat = request("POST", "/api/chat", autoWriteChat("local_notes.write", { ...AUTO_NOTE, workspace_id: MOUNTED_ID }));
  try {
    const initial = await Promise.race([prepared.promise, chat.then(() => assert.fail("Expected a tool policy decision"))]);
    assert.equal(initial.status, "pending_approval");
  } finally {
    release.resolve();
  }
  assert.equal((await disable).status, 200);
  const reply = await chat;
  assert.equal(reply.status, 200);
  assert.deepEqual(reply.body.approvals, []);
  assert.deepEqual(results.pop()?.content, { auto_approved: false, reason_code: "SCOPE_FORBIDDEN" });
  assert.deepEqual(writeChecks, []);
  assert.equal(existsSync(resolve(mountedPath, AUTO_NOTE.rel_path)), false);
});

test("session partition settings validate IDs, persist owner preference, and clear it on deletion", async (t) => {
  const { cwd, request } = await start(t, { persistSessions: true, defaultNotes: true });
  const settingsPath = "/api/admin/sessions/settings";
  const sessionPath = "/api/admin/sessions/partition_memory";
  const { body: { partitions } } = await request("GET", "/api/admin/knowledge-org");
  const partition = partitions.find(({ scope }: { scope: string }) => scope === "ws:mounted");
  assert.ok(partition);
  const partitionId: string = partition.id;
  const savedSettings = () => JSON.parse(readFileSync(join(cwd, "sessions", "settings.json"), "utf8"));
  const patchSettings = (body: unknown) => request("PATCH", settingsPath, body);
  const patchSession = (partition_id: string | null) => request("PATCH", sessionPath, { partition_id });

  assert.equal((await request("GET", settingsPath)).body.settings.default_partition_id, null);
  assert.equal((await request("GET", settingsPath, undefined, false)).status, 403);
  assert.equal((await request("PATCH", settingsPath, { default_partition_id: partitionId }, false)).status, 403);
  for (const body of [{}, { default_partition_id: 42 }]) {
    const response = await patchSettings(body);
    assert.equal(response.status, 400);
    assert.equal(response.body.error, "INVALID_ARGUMENTS");
  }

  const combined = await patchSettings({ default_partition_id: partitionId, auto_compact_tokens: 48_000 });
  assert.equal(combined.status, 200);
  assert.equal(combined.body.settings.default_partition_id, partitionId);
  assert.equal(combined.body.settings.auto_compact_tokens, 48_000);
  assert.equal(savedSettings().default_partition_id, partitionId);
  const tokensOnly = await patchSettings({ auto_compact_tokens: "56000" });
  assert.equal(tokensOnly.status, 200);
  assert.equal(tokensOnly.body.settings.auto_compact_tokens, 56_000);
  assert.equal(tokensOnly.body.settings.default_partition_id, partitionId);
  const invalid = await patchSettings({ default_partition_id: "missing_partition", auto_compact_tokens: 64_000 });
  assert.equal(invalid.status, 404);
  assert.equal(invalid.body.error, "PARTITION_NOT_FOUND");
  assert.equal(savedSettings().auto_compact_tokens, 56_000);
  for (const clear of [null, ""]) {
    const cleared = await patchSettings({ default_partition_id: clear });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.settings.default_partition_id, null);
    const restored = await patchSettings({ default_partition_id: partitionId });
    assert.equal(restored.status, 200);
    assert.equal(restored.body.settings.default_partition_id, partitionId);
    assert.equal(restored.body.settings.auto_compact_tokens, 56_000);
  }

  assert.equal((await request("POST", "/api/admin/sessions", { session_id: "partition_memory" })).status, 201);
  for (const clear of [null, ""]) {
    const selected = await patchSession(partitionId);
    assert.equal(selected.status, 200);
    assert.equal(selected.body.session.partition_id, partitionId);
    const cleared = await patchSession(clear);
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.session.partition_id, null);
  }

  const deleted = await request("DELETE", `/api/admin/partitions/${partitionId}`);
  assert.equal(deleted.status, 200);
  assert.equal((await request("GET", settingsPath)).body.settings.default_partition_id, null);
  assert.equal(savedSettings().default_partition_id, null);
  for (const response of [
    await patchSettings({ default_partition_id: partitionId }),
    await patchSession(partitionId),
  ]) {
    assert.equal(response.status, 404);
    assert.equal(response.body.error, "PARTITION_NOT_FOUND");
  }

  const notesPartition = partitions.find(({ scope }: { scope: string }) => scope === "ws:local_notes");
  assert.ok(notesPartition);
  assert.equal((await patchSettings({ default_partition_id: notesPartition.id })).status, 200);
  assert.equal((await request("DELETE", `${WORKSPACES}/${DEFAULT_ID}`)).status, 200);
  assert.equal(savedSettings().default_partition_id, null);
});

test("default notes rejects ancestor and descendant overlap with public or read-only workspaces", async (t) => {
  const { cwd, mountedPath, config, request } = await start(t, { defaultNotes: true });
  const publicWs = config.workspaces.find((ws) => ws.visibility === "blog-public");
  assert.ok(publicWs);
  const publicDir = resolve(cwd, publicWs.path);
  const publicSub = join(publicDir, "nested-notes");
  const mountedSub = join(mountedPath, "nested-notes");

  const overlapPublicSub = await request("PUT", DEFAULT_NOTES, { path: publicSub });
  assert.equal(overlapPublicSub.status, 403);
  assert.equal(overlapPublicSub.body.error, "PATH_FORBIDDEN");
  assert.equal(existsSync(publicSub), false);

  const overlapMountedSub = await request("PUT", DEFAULT_NOTES, { path: mountedSub });
  assert.equal(overlapMountedSub.status, 409);
  assert.equal(overlapMountedSub.body.error, "WORKSPACE_EXISTS");
  assert.equal(existsSync(mountedSub), false);

  const overlapParent = await request("PUT", DEFAULT_NOTES, { path: cwd });
  assert.ok(overlapParent.status === 403 || overlapParent.status === 409);
});

test("workspace.read_file resumes by the visible lines and columns, including escaped source", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-work-pages-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const lines = ["first", '"'.repeat(4300), ...Array.from({ length: 210 }, (_, i) => "line " + i)];
  writeFileSync(join(dir, "sample.md"), lines.join("\r\n"));
  const config = normalizeAppConfig({ workspaces: [
    { id: "ws_code", name: "Code", path: dir, visibility: "ws:code", default_depth: "catalog-only" },
  ] });
  const runtime = new ToolRuntime();
  const ipc = createMockSavaletdClient();
  let checks = 0;
  for (const tool of createWorkspaceTools(config, {
    ...ipc, async checkPath(req) { checks++; return ipc.checkPath(req); },
  }, dir)) runtime.register(tool);
  const ctx: RequestContext = {
    request_id: "page", session_id: "page", received_at: "2026-12-17T00:00:00Z", message: "读取文件",
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:code"] },
    location: { kind: "local", workspace_id: "ws_code" },
  };
  let cursor: string | undefined = "line:1";
  let text = "";
  for (let i = 0; cursor && i < 10; i++) {
    const [, line, , column] = cursor.split(":");
    const page = await runtime.invoke(ctx, {
      call_id: "page" + i, tool_name: "workspace.read_file",
      arguments: { workspace_id: "ws_code", rel_path: "sample.md", start_line: Number(line), start_column: Number(column ?? 1) },
    });
    assert.equal(page.status, "success");
    assert.ok(JSON.stringify(page.content).length < 5500);
    text += (i && !column ? "\n" : "") + page.content.content;
    cursor = page.next_cursor;
    assert.equal(checks, i + 1);
  }
  assert.equal(cursor, undefined);
  assert.equal(text, lines.join("\n"));
  const tail = (options: Record<string, unknown>) => runtime.invoke(ctx, {
    call_id: "tail", tool_name: "workspace.read_file",
    arguments: { workspace_id: "ws_code", rel_path: "sample.md", tail_lines: 2, ...options },
  });
  const last = await tail({});
  assert.equal(last.content.content, lines.slice(-2).join("\n"));
  assert.equal(last.content.start_line, lines.length - 1);
  assert.equal(last.next_cursor, undefined);
  assert.equal((await tail({ start_line: 1 })).status, "failed");
  assert.equal((await tail({ tail_lines: 201 })).status, "failed");
  writeFileSync(join(dir, "sample.md"), "a".repeat(7000) + "only-at-end");
  const long = await tail({});
  assert.equal(long.truncated, true);
  assert.ok(String(long.content.content).endsWith("only-at-end"));
  assert.equal(long.content.start_column, 3012);
});

test("workspace.search_files finds filenames and content safely while skipping ignored dirs and redacting secrets", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-ws-search-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(dir, "src", "algo.ts"), "export function tarjanScc() {\n  const token = 'sk-1234567890abcdef123456';\n  return token;\n}\n");
  writeFileSync(join(dir, "node_modules", "pkg", "ignored.ts"), "export function tarjanScc() {}");
  writeFileSync(join(dir, "src", "other.tsx"), "export const other = 1;");
  writeFileSync(join(dir, "src", "hidden.ts"), "export const hidden = 1;");

  const config = normalizeAppConfig({
    workspaces: [
      { id: "ws_code", name: "Code", path: dir, visibility: "ws:code", default_depth: "catalog-only", allow_owner_write: true },
    ],
  });
  const ipc = createMockSavaletdClient();
  const runtime = new ToolRuntime();
  for (const tool of createWorkspaceTools(config, {
    ...ipc,
    async checkPath(args) {
      if (args.rel_path === "src/hidden.ts") return { allowed: false, reason_code: "PATH_FORBIDDEN" as const };
      return ipc.checkPath(args);
    },
  }, dir)) runtime.register(tool);
  const ownerCtx: RequestContext = {
    request_id: "req_search",
    session_id: "ses_search",
    message: "搜索 tarjanScc",
    received_at: "2026-12-15T12:00:00Z",
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:code"] },
    location: { kind: "local", workspace_id: "ws_code" },
  };

  const contentHit = await runtime.invoke(ownerCtx, {
    call_id: "c_s1",
    tool_name: "workspace.search_files",
    arguments: { workspace_id: "ws_code", query: "tarjanScc" },
  });
  assert.equal(contentHit.status, "success");
  const matches = contentHit.content.matches as Array<{ rel_path: string; line: number; text: string }>;
  assert.equal(matches.length, 1);
  assert.equal(matches[0]?.rel_path, "src/algo.ts");
  assert.equal(matches[0]?.line, 1);

  const secretHit = await runtime.invoke(ownerCtx, {
    call_id: "c_s2",
    tool_name: "workspace.search_files",
    arguments: { workspace_id: "ws_code", query: "token =" },
  });
  assert.equal(secretHit.status, "success");
  const secretText = JSON.stringify(secretHit.content.matches);
  assert.doesNotMatch(secretText, /sk-1234567890abcdef/);

  const globHit = await runtime.invoke(ownerCtx, {
    call_id: "c_s3",
    tool_name: "workspace.search_files",
    arguments: { workspace_id: "ws_code", path_pattern: "*.ts" },
  });
  assert.equal(globHit.status, "success");
  assert.deepEqual(globHit.content.files, ["src/algo.ts"]);
  assert.equal(globHit.content.total_matched_files, 1);
  for (const [path_pattern, case_sensitive, files] of [
    ["SRC\\AL?O.TS", false, ["src/algo.ts"]], ["SRC/*.TS", true, []],
    ["*.tsx", true, ["src/other.tsx"]], ["hidden", false, []],
  ] as const) {
    const page = await runtime.invoke(ownerCtx, {
      call_id: "case", tool_name: "workspace.search_files",
      arguments: { workspace_id: "ws_code", path_pattern, case_sensitive },
    });
    assert.deepEqual(page.content.files, files);
  }
  const sensitive = await runtime.invoke(ownerCtx, {
    call_id: "sensitive", tool_name: "workspace.search_files",
    arguments: { workspace_id: "ws_code", query: "sk-1234567890abcdef" },
  });
  assert.deepEqual(sensitive.content.matches, []);

  // A sparse pattern must let the server process concurrent workspace changes.
  for (let i = 0; i < 70; i++) writeFileSync(join(dir, `fixture-${i}.txt`), "");
  setImmediate(() => { config.workspaces.splice(0); });
  const removed = await runtime.invoke(ownerCtx, {
    call_id: "unmounted", tool_name: "workspace.search_files",
    arguments: { workspace_id: "ws_code", path_pattern: "*.ts" },
  });
  assert.equal(removed.status, "denied");
  assert.equal(removed.content.reason_code, "SCOPE_FORBIDDEN");
});

test("local exact edits require live plugin, target binding and approval without research tools", async (t) => {
  const llm = new MockLlmGateway({ handler: ({ options }) => {
    if (!options.tools?.some(t=>t.name==="local_notes.patch")) return { text:"不可修改" };
    return { text:"",tool_calls:[{call_id:"patch_local",tool_name:"local_notes.patch",arguments:PATCH_NOTE}] };
  } });
  const { request,mountedPath,patch } = await start(t, {llm,research:false});
  await patch(MOUNTED_ID,{allow_owner_write:true});
  const path=join(mountedPath,PATCH_NOTE.rel_path);
  writeFileSync(path,"original");
  const {body:{partitions}}=await request("GET","/api/admin/knowledge-org");
  const partition_id=partitions.find((p:{scope:string})=>p.scope==="ws:mounted").id;
  const propose=async (permission_mode="controlled_write")=>(await request("POST","/api/chat",{
    interaction_mode:"work",partition_id,permission_mode,message:"修改 research.md，把「original」替换为「revised」。",
  })).body.approvals;
  assert.deepEqual(await propose("read_only"),[]);
  const [approval]=await propose();
  assert.equal(approval.tool_name,"local_notes.patch");
  assert.equal(approval.arguments.mode,"patch");
  assert.equal(readFileSync(path,"utf8"),"original");
  const body={...approval.arguments,approval_id:approval.approval_id};
  assert.equal((await request("POST",CONFIRM,{...body,replacement_text:"unapproved"})).status,409);
  assert.equal((await request("POST",CONFIRM,body)).status,200);
  assert.equal(readFileSync(path,"utf8"),"revised");
  writeFileSync(path,"original");
  const [next]=await propose();
  const toggle=await request("PATCH","/api/admin/plugins/local-notes",{enabled:false});
  assert.equal(toggle.status,200);
  assert.equal((await request("POST",CONFIRM,{...next.arguments,approval_id:next.approval_id})).status,403);
  assert.equal(readFileSync(path,"utf8"),"original");
});

test("workspace aggregate checks both inputs through IPC and respects scope and the active root", async t=>{
  const dir=realpathSync.native(mkdtempSync(join(tmpdir(),"table-")));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  writeFileSync(join(dir,"a.csv"),"id,amount\n1,12\n");
  writeFileSync(join(dir,"b.csv"),"id,value\n1,4\n");
  const config=normalizeAppConfig({workspaces:[{id:"ws_notes",name:"Example",path:dir,visibility:"ws:notes"}]});
  const ipc=createMockSavaletdClient();
  const checked:string[]=[];
  const runtime=new ToolRuntime();
  for(const tool of createWorkspaceTools(config,{...ipc,async checkPath(p){
    checked.push(p.rel_path);
    if (p.rel_path === "absent.csv") return {allowed:false,reason_code:"PATH_NOT_FOUND" as const};
    if (p.rel_path === "different.csv") return {allowed:true,reason_code:"ALLOWED" as const,resolved_rel_path:"other.csv"};
    return p.rel_path==="secret.csv" ? {allowed:false,reason_code:"PATH_FORBIDDEN" as const} : ipc.checkPath(p);
  }})) runtime.register(tool);
  const ctx:RequestContext={request_id:"t",session_id:"s",message:"汇总",received_at:new Date().toISOString(),
    viewer:{role:"owner",user_id:"owner",visible_scopes:["ws:notes"]},location:{kind:"local",workspace_id:"ws_notes"}};
  const run=(join_path:string,context=ctx)=>runtime.invoke(context,{call_id:"agg",tool_name:"workspace.aggregate",
    arguments:{workspace_id:"ws_notes",rel_path:"a.csv",sum:"amount",key:"id",join_path,join_sum:"value"}});
  for (const rel_dir of [".", "./", "", "../", "/"]) {
    const listed = await runtime.invoke(ctx, { call_id: "dir", tool_name: "workspace.list_files",
      arguments: { workspace_id: "ws_notes", rel_dir } });
    assert.equal(listed.status, ["../", "/"].includes(rel_dir) ? "denied" : "success", rel_dir);
  }
  const response=await run("b.csv");
  assert.equal(response.status,"success");
  assert.deepEqual(response.content.groups,[{count:1,sum:12,joined_sum:4,difference:8}]);
  assert.deepEqual(checked,["a.csv","b.csv"]);
  for (const path of ["unknown.csv","absent.csv"]) {
    const missed = await run(path);
    assert.equal(missed.status,"failed");
    assert.equal(missed.content.reason_code,"PATH_NOT_FOUND");
    assert.deepEqual(missed.content.rel_path,path);
    assert.equal(missed.content.groups,undefined);
  }
  for (const path of ["","report.md"]) {
    const invalid = await run(path);
    assert.equal(invalid.status,"failed");
    assert.equal(invalid.content.reason_code,"INVALID_ARGUMENTS");
  }
  const mismatch = await run("different.csv");
  assert.equal(mismatch.status,"denied");
  assert.equal(mismatch.content.reason_code,"PATH_FORBIDDEN");
  assert.doesNotMatch(JSON.stringify(mismatch.content),/other\.csv/);
  assert.equal((await run("secret.csv")).status,"denied");
  assert.equal((await run("../b.csv")).status,"denied");
  assert.equal((await run("b.csv",{...ctx,viewer:{...ctx.viewer,role:"guest"}})).status,"denied");
  assert.equal((await run("b.csv",{...ctx,location:{kind:"local",workspace_id:"another"}})).status,"denied");
  assert.equal((await run("b.csv",{...ctx,viewer:{...ctx.viewer,visible_scopes:[]}})).status,"denied");
});

async function workFixture(t: TestContext, llm: MockLlmGateway) {
  const { request, mountedPath, patch, restart, ipc } = await start(t, { llm, research: false });
  await patch(MOUNTED_ID, { allow_owner_write: true });
  const { body: { partitions } } = await request("GET", "/api/admin/knowledge-org");
  const partition_id = partitions.find((p: { scope: string }) => p.scope === "ws:mounted").id;
  const run = async (message: string) => (await request("POST", "/api/chat", {
    interaction_mode: "work", partition_id, permission_mode: "auto_write", message,
  })).body.answer;
  return { run, mountedPath, request, partition_id, restart, ipc };
}

const workRead = (rel_path:string):ToolCall => ({ call_id:"source_"+rel_path,tool_name:"workspace.read_file",
  arguments:{ workspace_id:MOUNTED_ID,rel_path } });

test("a reference read checks each disk path independently and never follows denied content", async t => {
  const llm = new MockLlmGateway({handler:({call_index}) => !call_index
    ? {tool_calls:[workRead("start.md")]} : {text:"已查到入口，后续受限。"}});
  const {request,mountedPath,ipc,partition_id} = await workFixture(t,llm);
  writeFileSync(join(mountedPath,"start.md"),"next: step.md\n");
  writeFileSync(join(mountedPath,"step.md"),"next: blocked.md\n");
  writeFileSync(join(mountedPath,"blocked.md"),"never in a model prompt\nnext: end.md\n");
  const check = ipc.checkPath.bind(ipc);
  const paths: string[] = [];
  ipc.checkPath = async p => {
    if (p.op==="read") {
      paths.push(p.rel_path);
      if (p.rel_path==="blocked.md") return {allowed:false,reason_code:"PATH_FORBIDDEN"};
    }
    return check(p);
  };
  const {body:reply} = await request("POST","/api/chat",{
    interaction_mode:"work", permission_mode:"read_only", partition_id,
    message:"根据 start.md 沿着引用逐份读取并汇总内容。",
  });
  assert.equal(llm.callCount,2);
  assert.deepEqual(paths,["start.md","step.md","blocked.md"]);
  assert.ok(reply.answer.warnings.includes("TOOL_DENIED:workspace.read_file"));
  assert.deepEqual(reply.approvals,[]);
  const suffix=llm.calls[1]!.envelope.dynamic_suffix.join("");
  assert.match(suffix,/next: step.md/);
  assert.doesNotMatch(suffix,/never in a model prompt|next: end.md/);
});

test("a protected JSON edit rejects unrelated patches, appends and adjacent value changes before the real write", async t => {
  const settings = "settings.json";
  const initial = '{"limit":3, "enabled":true}\r\n';
  const patch = (id:string,rel_path:string,target_text:string,replacement_text:string) => ({
    call_id:id,tool_name:"local_notes.patch",arguments:{...PATCH_NOTE,rel_path,target_text,replacement_text},
  });
  let step=0;
  const llm = new MockLlmGateway({ handler: () => {
    switch (step++) {
      case 0:return {tool_calls:[workRead(settings)]};
      case 1:return {tool_calls:[
        patch("wrong","other.json",'"limit":3','"limit":7'),
        patch("wrong_value",settings,'"limit":3','"limit":6'),
        patch("adjacent",settings,'"limit":3, "enabled":true','"limit":7, "enabled":false'),
        {call_id:"append",tool_name:"local_notes.write",arguments:{workspace_id:MOUNTED_ID,mode:"append",rel_path:settings,content:"x"}},
        patch("right",settings,'"limit":3','"limit":7'),
      ]};
      default:return {text:"核对完成。"};
    }
  }});
  const { run,mountedPath }=await workFixture(t,llm);
  for(const path of [settings,"other.json"]) writeFileSync(join(mountedPath,path),initial);
  const answer=await run("请修改 settings.json 的 limit 字段改为 7，不要修改其他字段及注释。");
  assert.ok(answer.warnings.includes("OFF_TARGET_WRITE_SKIPPED"));
  assert.ok(answer.warnings.includes("READ_ONLY_TURN"));
  assert.equal(readFileSync(join(mountedPath,settings),"utf8"),initial.replace("3","7"));
  assert.equal(readFileSync(join(mountedPath,"other.json"),"utf8"),initial);
  assert.deepEqual(answer.trace.filter((s:ToolCall)=>s.tool_name==="local_notes.patch").map((s:ToolCall)=>s.call_id),["right"]);
});

test("an unprovable paragraph boundary downgrades automatic edits to an individual approval", async t => {
  const file="notes.md";
  const llm = new MockLlmGateway({ handler: () => ({tool_calls:[workRead(file),
    ...["other.md",file].map(rel_path=>({call_id:"proposal_"+rel_path,tool_name:"local_notes.patch",
      arguments:{...PATCH_NOTE,rel_path}}))]}) });
  const { request,mountedPath,partition_id }=await workFixture(t,llm);
  for (const name of ["other.md",file]) writeFileSync(join(mountedPath,name),"original\n\nuntouched");
  const {body:reply}=await request("POST","/api/chat",{interaction_mode:"work",partition_id,permission_mode:"auto_write",
    message:"请修改 notes.md 中的首段，不要修改其他段落。"});
  assert.equal(reply.work_task?.stage,"approval");
  assert.equal(reply.approvals.length,1);
  const [a]=reply.approvals;
  assert.equal(a.arguments.rel_path,file);
  assert.equal(readFileSync(join(mountedPath,file),"utf8"),"original\n\nuntouched");
  assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
  assert.equal(readFileSync(join(mountedPath,file),"utf8"),"revised\n\nuntouched");
  assert.equal(readFileSync(join(mountedPath,"other.md"),"utf8"),"original\n\nuntouched");
});

test("relative protections permit only individual reviewed changes to the named modules across resume", async t => {
  const paths=["lib/one.py","lib/two.py","lib/doc.md"];
  const llm=new MockLlmGateway({handler:({call_index})=>{
    if (call_index>=paths.length) return {text:"三份文件均已核对，未运行测试。"};
    const path=paths[call_index]!;
    return {tool_calls:[workRead(path),...["lib/other.py",path].map((rel_path,i)=>({
      call_id:"edit_"+i,tool_name:"local_notes.patch",arguments:{...PATCH_NOTE,rel_path},
    }))]};
  }});
  const {request,mountedPath,partition_id}=await workFixture(t,llm);
  mkdirSync(join(mountedPath,"lib"));
  for (const path of [...paths,"lib/other.py"]) writeFileSync(join(mountedPath,path),"original\r\nunchanged\r\n");
  const turn={interaction_mode:"work",partition_id,permission_mode:"auto_write",session_id:"work030_protected",
    message:"原地修改 lib/one.py、lib/two.py 和 lib/doc.md，将原有标识替换为新标识。不要改非目标段落、其他函数或注释，保留换行和空格，无需执行测试。"};
  let id:string|undefined;
  for(const path of paths){
    const {body:reply}=await request("POST","/api/chat",{...turn,work_task_id:id});
    assert.equal(reply.work_task?.stage,"approval");
    assert.match(reply.answer.text,/最后一次文件确认后仍需继续一次/);
    assert.match(reply.answer.text,/\/resume/);
    id=reply.work_task.id;
    assert.equal(reply.approvals.length,1);
    const [a]=reply.approvals;
    assert.equal(a.arguments.rel_path,path);
    assert.equal(readFileSync(join(mountedPath,path),"utf8"),"original\r\nunchanged\r\n");
    assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
    const [status]=(await request("GET","/api/admin/work-tasks?session_id="+turn.session_id)).body.tasks;
    assert.equal(status.stage,"paused");
    assert.equal(status.reason,"CONTINUE");
    assert.equal(readFileSync(join(mountedPath,path),"utf8"),"revised\r\nunchanged\r\n");
    assert.equal(readFileSync(join(mountedPath,"lib/other.py"),"utf8"),"original\r\nunchanged\r\n");
  }
  const {body:done}=await request("POST","/api/chat",{...turn,work_task_id:id});
  assert.equal(done.work_task.stage,"completed");
  assert.equal(done.work_task.files.length,3);
});

test("approved edits retain safe before/after measurements across a model timeout and server restart",async t=>{
  const patch=(rel_path:string,target_text:string,replacement_text:string)=>({call_id:"p_"+rel_path,tool_name:"local_notes.patch",
    arguments:{...PATCH_NOTE,rel_path,target_text,replacement_text}});
  const csv="records.csv", json="rates.json", code="math.ts", report="summary.md";
  const llm=new MockLlmGateway({handler:({call_index})=>{
    switch (call_index) {
      case 0:return {tool_calls:[patch(csv,"A,13","A,17")]};
      case 1:return {tool_calls:[patch(csv,"A,17","A,21"),patch(json,'"qty":23','"qty":27')]};
      case 2:return {tool_calls:[patch(code,"return 0","return 4")]};
      case 3:throw new LlmGatewayError("TIMEOUT","simulated timeout");
      case 4:return {tool_calls:[patch(json,"27","31"),{call_id:"summary",tool_name:"local_notes.write",
        arguments:{workspace_id:MOUNTED_ID,rel_path:report,mode:"create",content:"36 to 44"}}]};
      default:return {text:"已核对四个文件，数量从 36 变为 44。未运行测试。"};
    }
  }});
  const {request,mountedPath,partition_id,restart}=await workFixture(t,llm);
  writeFileSync(join(mountedPath,csv),"sku,qty\r\nA,13\r\n");
  writeFileSync(join(mountedPath,json),'{"qty":23}\n');
  writeFileSync(join(mountedPath,code),"return 0\n");
  const turn={interaction_mode:"work",permission_mode:"auto_write",partition_id,session_id:"data-recovery",
    message:"请原地修改 records.csv、rates.json 和 math.ts，各数量加 4，最后新建 summary.md 汇总修改前后的数量。保留原格式，无需执行测试。"};
  let id:string|undefined;
  for(const path of [csv,json,code,null,report]){
    const {body}=await request("POST","/api/chat",{...turn,work_task_id:id});
    id=body.work_task.id;
    if(!path) {
      assert.equal(body.work_task.stage,"paused",JSON.stringify(body.answer));
      assert.ok(body.answer.warnings.includes("WORK_INTERRUPTED"));
      await restart();
      continue;
    }
    assert.equal(body.work_task.stage,"approval",JSON.stringify(body.answer));
    const [a]=body.approvals;
    assert.equal(a.arguments.rel_path,path);
    if (path===json || path===report) assert.ok(body.answer.warnings.includes("DUPLICATE_WRITE_SKIPPED"));
    assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
  }
  const {body}=await request("POST","/api/chat",{...turn,work_task_id:id});
  assert.equal(body.work_task.stage,"completed",JSON.stringify(body.answer));
  assert.equal(llm.callCount,6);
  for (const call of llm.calls.slice(4)) {
    const prompt=call.envelope.dynamic_suffix.join("\n");
    assert.match(prompt,/"before":"13","after":"17"/);
    assert.match(prompt,/"before":"23","after":"27"/);
    assert.doesNotMatch(prompt,/A,13|return 0/);
  }
  assert.equal(readFileSync(join(mountedPath,csv),"utf8"),"sku,qty\r\nA,17\r\n");
  assert.equal(readFileSync(join(mountedPath,json),"utf8"),'{"qty":27}\n');
  assert.equal(readFileSync(join(mountedPath,code),"utf8"),"return 4\n");
  assert.equal(readFileSync(join(mountedPath,report),"utf8").trim(),"36 to 44");
});

test("rechecking read access before comparison pauses without a model request and permits a fresh authorized retry",async t=>{
  const rel_path="counts.csv";
  const llm=new MockLlmGateway({handler:({call_index})=>!call_index
    ? {tool_calls:[{call_id:"increment",tool_name:"local_notes.patch",arguments:{...PATCH_NOTE,rel_path,
        target_text:"A,5",replacement_text:"A,8"}}]}
    : {tool_calls:[{call_id:"deliver",tool_name:"local_notes.write",
        arguments:{workspace_id:MOUNTED_ID,rel_path:"result.md",mode:"create",content:"5 to 8"}}]}});
  const {request,mountedPath,partition_id,ipc}=await workFixture(t,llm);
  const path=join(mountedPath,rel_path);
  writeFileSync(path,"sku,qty\nA,5\n");
  const turn={interaction_mode:"work",permission_mode:"controlled_write",partition_id,session_id:"data-revocation",
    message:"修改 counts.csv，把数量增加 3，最后新建 result.md 汇报修改前后的数量。保留其他内容。"};
  const {body:first}=await request("POST","/api/chat",turn);
  const [a]=first.approvals;
  assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
  const check=ipc.checkPath;
  let reads=0;
  ipc.checkPath=async p=>p.op==="read" && ++reads>1 ? {allowed:false,reason_code:"PATH_FORBIDDEN"} : check(p);
  const resume={...turn,work_task_id:first.work_task.id};
  const {body:blocked}=await request("POST","/api/chat",resume);
  assert.equal(blocked.work_task.stage,"paused");
  assert.equal(blocked.work_task.can_resume,true);
  assert.ok(blocked.answer.warnings.includes("WORK_COMPARISON_UNAVAILABLE"));
  assert.match(blocked.answer.text,/无法安全核对.*不能把现值当作原值.*备份/);
  assert.equal(llm.callCount,1);
  assert.deepEqual(blocked.approvals,[]);
  assert.equal(readFileSync(path,"utf8"),"sku,qty\nA,8\n");
  assert.equal(existsSync(join(mountedPath,"result.md")),false);
  ipc.checkPath=check;
  const {body:retry}=await request("POST","/api/chat",resume);
  assert.equal(retry.work_task.stage,"approval",retry.answer.text);
  assert.equal(retry.approvals[0].arguments.rel_path,"result.md");
  assert.equal(llm.callCount,2);
});

test("a verified resume rejects an identical patch even when the old anchor survives, and permits a distinct patch", async t=>{
  const path="one.ts";
  const patch=(id:string,target_text:string,replacement_text:string)=>({call_id:id,tool_name:"local_notes.patch",
    arguments:{...PATCH_NOTE,rel_path:path,target_text,replacement_text}});
  const llm=new MockLlmGateway({handler:({call_index})=>{
    if (call_index===0) return {tool_calls:[workRead(path),patch("one","label","label_one")]};
    if (call_index===1) return {tool_calls:[workRead(path),patch("again","label","label_one"),
      patch("two","second","next")]};
    if (call_index===2) return {tool_calls:[workRead(path),patch("again2","label","label_one")]};
    return {text:"已核对两处调整，未运行测试。"};
  }});
  const {request,mountedPath,partition_id}=await workFixture(t,llm);
  writeFileSync(join(mountedPath,path),"label\nsecond\n");
  const turn={interaction_mode:"work",partition_id,permission_mode:"auto_write",session_id:"work030_repeat",
    message:"修改 one.ts 内的两处标识，保留其余内容，无需执行测试。"};
  let id:string|undefined;
  for(const desired of ["label_one","next"]){
    const {body:reply}=await request("POST","/api/chat",{...turn,work_task_id:id});
    id=reply.work_task.id;
    assert.equal(reply.work_task.stage,"approval");
    const [a]=reply.approvals;
    assert.equal(a.arguments.replacement_text,desired);
    assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
  }
  const {body:done}=await request("POST","/api/chat",{...turn,work_task_id:id});
  assert.equal(done.work_task.stage,"completed");
  assert.ok(done.answer.warnings.includes("DUPLICATE_WRITE_SKIPPED"));
  assert.deepEqual(done.approvals,[]);
  assert.equal(readFileSync(join(mountedPath,path),"utf8"),"label_one\nnext\n");
});

test("an unnamed protected workbook needs an approved name, mode and format",async t=>{
  const workbook=JSON.stringify({headers:["Name","Qty"],rows:[["Blue",4]]});
  const llm=new MockLlmGateway({handler:()=>({tool_calls:[workRead("source.csv"),
    ...["other.md","nested/book.xlsx","book.xlsx","book.xlsx"].map((rel_path,i)=>({
      call_id:"book_"+i,tool_name:"local_notes.write",
      arguments:{workspace_id:MOUNTED_ID,mode:i===2?"append":"create",rel_path,content:workbook}
    }))]})});
  const {request,mountedPath,partition_id}=await workFixture(t,llm);
  writeFileSync(join(mountedPath,"source.csv"),"Name,Qty\nBlue,4\n");
  const {body:reply}=await request("POST","/api/chat",{interaction_mode:"work",partition_id,permission_mode:"auto_write",
    message:"根据 source.csv，生成新的 Excel 工作簿，保留原始数据。"});
  assert.equal(reply.work_task.stage,"approval");
  assert.equal(reply.approvals.length,1);
  assert.deepEqual(readdirSync(mountedPath),["source.csv"]);
  const [a]=reply.approvals;
  assert.equal(a.arguments.rel_path,"book.xlsx");
  assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
  assert.equal(readFileSync(join(mountedPath,"book.xlsx")).subarray(0,2).toString(),"PK");
  assert.equal(readFileSync(join(mountedPath,"source.csv"),"utf8"),"Name,Qty\nBlue,4\n");
});

test("a real approval and resume do not re-open writes to repair a malformed read-only summary",async t=>{
  const rel_path="guide.md";
  const llm=new MockLlmGateway({handler:({call_index})=>{
    if (!call_index) return {tool_calls:[workRead(rel_path),{call_id:"proposal",tool_name:"local_notes.patch",
      arguments:{...PATCH_NOTE,rel_path}}]};
    if (call_index<3) return {tool_calls:[{...workRead(rel_path),call_id:"check_"+call_index}]};
    if (call_index===3) return {text:'<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="local_notes.write">unexpected.md'};
    return {text:"已核对修改。"};
  }});
  const {request,mountedPath,partition_id}=await workFixture(t,llm);
  writeFileSync(join(mountedPath,rel_path),"original\n\nsecond");
  const turn={interaction_mode:"work",partition_id,permission_mode:"auto_write",session_id:"work030_summary",
    message:"请修改 guide.md 中的首段，其他段落不变，然后汇报。"};
  const {body:first}=await request("POST","/api/chat",turn);
  const [a]=first.approvals;
  assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
  const {body:done}=await request("POST","/api/chat",{...turn,work_task_id:first.work_task.id});
  assert.equal(done.work_task.stage,"completed");
  assert.equal(llm.callCount,5);
  assert.ok(done.answer.warnings.includes("WORK_SUMMARY_RETRY"));
  for(const call of llm.calls.slice(3)) {
    assert.equal(call.options.tools,undefined);
    assert.doesNotMatch(call.envelope.dynamic_suffix.join(""),/unexpected\.md|DSML/);
  }
  assert.deepEqual(done.approvals,[]);
  assert.equal(readFileSync(join(mountedPath,rel_path),"utf8"),"revised\n\nsecond");
  assert.equal(existsSync(join(mountedPath,"unexpected.md")),false);
});

test("an outstanding correction on resume needs a new exact approval or stays paused", async t => {
  const rel_path = "guide.md";
  const patch = (target_text: string,replacement_text: string): ToolCall => ({
    call_id: "revision_"+target_text, tool_name: "local_notes.patch",
    arguments: {...PATCH_NOTE,rel_path,target_text,replacement_text},
  });
  const llm = new MockLlmGateway({handler:({call_index})=>{
    if (!call_index) return {tool_calls:[workRead(rel_path),patch("original","original updated")]};
    if (call_index === 3 || call_index === 7) return {text:"还有一处修订没有落盘。正在等待你的批准。"};
    if (call_index === 4) return {tool_calls:[patch("original","original updated")]};
    if (call_index === 8) return {tool_calls:[patch("second","last")]};
    if (call_index >= 10) return {text:"已核对两处修改，未运行测试。"};
    return {tool_calls:[workRead(rel_path)]};
  }});
  const {request,mountedPath,partition_id} = await workFixture(t,llm);
  const disk = join(mountedPath,rel_path);
  writeFileSync(disk,"original\nsecond\n");
  const turn = {interaction_mode:"work",partition_id,permission_mode:"controlled_write",session_id:"review-correction",
    message:"请修改 guide.md 中的两处措辞，其他段落不变，然后汇报。"};
  const {body:first} = await request("POST","/api/chat",turn);
  const [a] = first.approvals;
  assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
  const resume = {...turn,work_task_id:first.work_task.id};
  const {body:paused} = await request("POST","/api/chat",resume);
  assert.equal(paused.work_task.stage,"paused",paused.answer.text);
  assert.equal(paused.work_task.can_resume,true);
  assert.equal(paused.work_task.reason,"WORK_INCOMPLETE");
  assert.ok(paused.answer.warnings.includes("DUPLICATE_WRITE_SKIPPED"));
  assert.deepEqual(paused.approvals,[]);
  assert.match(paused.answer.text,/没有待审批.*断点继续/);
  const {body:next} = await request("POST","/api/chat",resume);
  assert.equal(next.work_task.stage,"approval",next.answer.text);
  assert.equal(next.approvals.length,1);
  const [b] = next.approvals;
  assert.notEqual(a.approval_id,b.approval_id);
  assert.equal(b.arguments.target_text,"second");
  assert.equal(readFileSync(disk,"utf8"),"original updated\nsecond\n");
  assert.equal((await request("POST",CONFIRM,{...b.arguments,approval_id:b.approval_id})).status,200);
  const {body:done} = await request("POST","/api/chat",resume);
  assert.equal(done.work_task.stage,"completed",done.answer.text);
  assert.equal(readFileSync(disk,"utf8"),"original updated\nlast\n");
});

test("a document link filters reviewed candidates and never authorizes a patch", async t => {
  const target="docs/guide.md";
  const entry="index.json";
  const duplicate="guide.md";
  const patch=(id:string,rel_path:string,target_text="A: original")=>({call_id:id,tool_name:"local_notes.patch",
    arguments:{...PATCH_NOTE,rel_path,target_text,replacement_text:"A: revised"}});
  const llm=new MockLlmGateway({handler:()=>({tool_calls:[
    patch("unread",target),workRead(entry),patch("not_read_yet",target),workRead(duplicate),workRead(target),
    patch("bad_path",duplicate),patch("entry",entry),patch("ambiguous",target,"original"),patch("scoped",target),
  ]})});
  const {request,mountedPath,partition_id}=await workFixture(t,llm);
  mkdirSync(join(mountedPath,"docs"));
  writeFileSync(join(mountedPath,entry),JSON.stringify({path:target}));
  const before="A: original\nB: original";
  for(const p of [duplicate,target]) writeFileSync(join(mountedPath,p),before);
  const {body:reply}=await request("POST","/api/chat",{interaction_mode:"work",permission_mode:"auto_write",partition_id,
    message:"根据 index.json 指向的主文档，修改其中一项，不改另一个同名项。"});
  assert.equal(reply.work_task?.stage,"approval");
  assert.equal(reply.approvals.length,1);
  assert.deepEqual(reply.answer.trace.filter((s:ToolCall)=>s.tool_name==="local_notes.patch").map((s:ToolCall)=>s.call_id),["scoped"]);
  const [a]=reply.approvals;
  assert.equal(a.arguments.rel_path,target);
  assert.equal(readFileSync(join(mountedPath,target),"utf8"),before);
  assert.equal((await request("POST",CONFIRM,{...a.arguments,rel_path:duplicate,approval_id:a.approval_id})).status,409);
  assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
  assert.equal(readFileSync(join(mountedPath,target),"utf8"),"A: revised\nB: original");
  assert.equal(readFileSync(join(mountedPath,duplicate),"utf8"),before);
});

test("a composition saved to a literal destination keeps creation tools after lookup, or pauses without a receipt",async t=>{
  for(const deliver of [false,true]){
    const llm=new MockLlmGateway({handler:({call_index:i})=>{
      if (!i) return {tool_calls:[workRead("agenda.md")]};
      if (i===1) return {tool_calls:[workRead("change.md")]};
      if (i===2) return {tool_calls:[{tool_name:"catalog.query",call_id:"search",arguments:{workspace_id:MOUNTED_ID}}]};
      if (i===3 || !deliver) return {text:"本轮没有写入工具，无法保存文件。"};
      if (i===4) return {tool_calls:[{tool_name:"local_notes.write",call_id:"delivery",arguments:{
        workspace_id:MOUNTED_ID,rel_path:"out/memo.md",content:"在一楼集合。",mode:"create",
      }}]};
      return {text:"已保存通知。"};
    }});
    const {request,mountedPath,partition_id}=await workFixture(t,llm);
    writeFileSync(join(mountedPath,"agenda.md"),"后续安排见 change.md");
    writeFileSync(join(mountedPath,"change.md"),"在一楼集合。");
    mkdirSync(join(mountedPath,"out"));
    const message="根据 agenda.md 及后续文件，给志愿者写个活动通知，存到 out/memo.md。只用当前有效的安排。";
    const {body:reply}=await request("POST","/api/chat",{message,interaction_mode:"work",permission_mode:"auto_write",partition_id});
    assert.equal(reply.work_task?.stage,deliver?"completed":"paused",reply.answer.text);
    assert.ok(llm.calls[3]!.options.tools?.some(t=>t.name==="local_notes.write"));
    assert.ok(llm.calls[4]!.options.tools?.some(t=>t.name==="local_notes.write"));
    assert.ok(llm.calls[4]!.envelope.dynamic_suffix.join("").includes("本轮工具列表包含 local_notes.write"));
    assert.equal(reply.answer.warnings.includes("NO_WRITE_RECEIPT"),!deliver);
    assert.equal(existsSync(join(mountedPath,"out/memo.md")),deliver);
    assert.equal(llm.callCount,deliver?6:5);
  }
});

test("a protected multi-source repair requires current reads, language and folder scope, and separate confirmations",async t=>{
  const spec="ledger/guide.md",a="ledger/totals.py",b="ledger/entries.py";
  const outside="entries.py",other="ledger/totals.ts";
  const patch=(call_id:string,rel_path:string,target_text="previous")=>({call_id,tool_name:"local_notes.patch",
    arguments:{...PATCH_NOTE,rel_path,target_text,replacement_text:"corrected"}});
  const llm=new MockLlmGateway({handler:({call_index})=>{
    switch(call_index){
      case 0:return {tool_calls:[workRead(a),workRead(outside),workRead(other)]};
      case 1:return {tool_calls:[patch("missing_source",a),workRead(spec)]};
      case 2:return {tool_calls:[patch("spec",spec),patch("wrong_language",other),patch("wrong_folder",outside),
        patch("unread",b),patch("ambiguous",a,"same"),patch("first",a)]};
      case 3:return {tool_calls:[workRead(spec),workRead(a),workRead(b)]};
      case 4:return {tool_calls:[patch("second",b)]};
      default:return {text:"Updated both source files, preserving all unrelated details."};
    }
  }});
  const {request,mountedPath,partition_id}=await workFixture(t,llm);
  mkdirSync(join(mountedPath,"ledger"));
  const before="# same same\nprevious\n";
  for(const path of [a,b,spec,other,outside]) writeFileSync(join(mountedPath,path),before);
  const requestBody={interaction_mode:"work",permission_mode:"auto_write",session_id:"ledger-review",partition_id,
    message:"Fix the ledger module in this repository using the instructions in ledger/guide.md. Edit the existing Python files in place. Keep the public interface unchanged. Do not edit documentation."};
  const {body:first}=await request("POST","/api/chat",requestBody);
  assert.equal(first.work_task?.stage,"approval",first.answer.text);
  assert.equal(first.approvals.length,1);
  assert.deepEqual(first.answer.trace.filter((s:ToolCall)=>s.tool_name==="local_notes.patch").map((s:ToolCall)=>s.call_id),["first"]);
  const disk=(path:string)=>readFileSync(join(mountedPath,path),"utf8");
  assert.equal(disk(a),before);
  const [one]=first.approvals;
  assert.equal(one.arguments.rel_path,a);
  assert.equal((await request("POST",CONFIRM,{...one.arguments,approval_id:one.approval_id})).status,200);
  const resume={...requestBody,work_task_id:first.work_task.id};
  const {body:second}=await request("POST","/api/chat",resume);
  assert.equal(second.work_task?.stage,"approval",second.answer.text);
  assert.equal(second.approvals.length,1);
  const [two]=second.approvals;
  assert.notEqual(one.approval_id,two.approval_id);
  assert.equal(two.arguments.rel_path,b);
  assert.equal(disk(a),before.replace("previous","corrected"));
  assert.equal(disk(b),before);
  assert.equal((await request("POST",CONFIRM,{...two.arguments,approval_id:two.approval_id})).status,200);
  const {body:done}=await request("POST","/api/chat",resume);
  assert.equal(done.work_task.stage,"completed",done.answer.text);
  assert.equal(disk(b),before.replace("previous","corrected"));
  for(const path of [spec,other,outside]) assert.equal(disk(path),before);
});

test("template, preferences, code and prompt terms cannot redirect a protected two-file delivery", async t => {
  let step=0;
  const llm = new MockLlmGateway({ handler: () => {
    switch(step++){
      case 0:return {tool_calls:[workRead("raw.csv")]};
      case 1:return {tool_calls:[
        {call_id:"source_patch",tool_name:"local_notes.patch",arguments:{...PATCH_NOTE,rel_path:"raw.csv"}},
        ...["raw.csv","review.md","audit.json"].map((rel_path,i)=>({call_id:"artifact_"+i,tool_name:"local_notes.write",
          arguments:{workspace_id:MOUNTED_ID,rel_path,mode:i?"create":"append",content:i===2?'{"data":1}':"ready"}})),
      ]};
      default:return {text:"核对完成。"};
    }
  }});
  const { run,mountedPath }=await workFixture(t,llm);
  writeFileSync(join(mountedPath,"raw.csv"),"original\n1\n");
  await run("根据 raw.csv 中的模板、偏好、代码和提示生成 review.md 和 audit.json，不要修改原始数据。");
  assert.equal(readFileSync(join(mountedPath,"raw.csv"),"utf8"),"original\n1\n");
  assert.equal(readFileSync(join(mountedPath,"review.md"),"utf8").trim(),"ready");
  assert.deepEqual(JSON.parse(readFileSync(join(mountedPath,"audit.json"),"utf8")),{data:1});
});

test("a version-sensitive edit cannot use one superseded document before the requested current source", async t => {
  const edit=(replacement_text:string)=>({call_id:replacement_text,tool_name:"local_notes.patch",
    arguments:{...PATCH_NOTE,rel_path:"settings.md",replacement_text}});
  let step=0;
  const instructions:string[]=[];
  const llm = new MockLlmGateway({handler: ({envelope}) => {
    instructions.push(envelope.stable_prefix.join("\n"));
    switch(step++) {
      case 0:return {tool_calls:[workRead("draft.md"),workRead("settings.md"),edit("obsolete")]};
      case 1:return {tool_calls:[workRead("current.md"),edit("premature")]};
      case 2:return {tool_calls:[edit("effective")]};
      default:return {text:"已核对。"};
    }
  }});
  const { run,mountedPath }=await workFixture(t,llm);
  writeFileSync(join(mountedPath,"draft.md"),"obsolete");
  writeFileSync(join(mountedPath,"current.md"),"effective");
  writeFileSync(join(mountedPath,"settings.md"),"original");
  const answer=await run("根据 draft.md 和 current.md，只采用现行生效项，修改 settings.md。");
  assert.ok(instructions[0]?.includes("维持现状"));
  assert.ok(answer.warnings.includes("SOURCE_CHECK_PENDING"));
  assert.deepEqual(answer.trace.filter((s:ToolCall)=>s.tool_name==="local_notes.patch").map((s:ToolCall)=>s.call_id),["effective"]);
  assert.equal(readFileSync(join(mountedPath,"settings.md"),"utf8"),"effective");
});

test("review shared current values before proposing a version-sensitive patch, without guessing which source governs",async t=>{
  const message="对比 archive.md 和 current.md，以 current.md 的生效通知为准，修改 limits.json 和 guide.md。只改通知明确指定的字段。";
  const original='{"north":35,"east":18}';
  const draft='{"north":61,"east":24}';
  const corrected='{"north":35,"east":24}';
  const question="两份通知对北区时限有分歧。请确认北区应保留 35 还是调整为 61？";
  const proposal=(call_id:string,replacement_text:string)=>({call_id,tool_name:"local_notes.patch",
    arguments:{...PATCH_NOTE,rel_path:"limits.json",target_text:original,replacement_text}});
  for(const result of ["corrected","ask","justified"]){
    const llm=new MockLlmGateway({handler:({call_index})=>{
      if(!call_index) return {tool_calls:[proposal("initial",draft),proposal("same_batch",draft)]};
      if(call_index===1 && result!=="ask") return {tool_calls:[proposal("reviewed",result==="corrected"?corrected:draft)]};
      return {text:question};
    }});
    const {request,mountedPath,partition_id}=await workFixture(t,llm);
    writeFileSync(join(mountedPath,"archive.md"),"北区 61，东区 16");
    writeFileSync(join(mountedPath,"current.md"),result==="justified" ? "北区 61，东区改为 24" : "北区维持现状，东区改为 24");
    writeFileSync(join(mountedPath,"limits.json"),original);
    writeFileSync(join(mountedPath,"guide.md"),"现行时限为北区 35，东区 18。");
    const {body:reply}=await request("POST","/api/chat",{message,interaction_mode:"work",permission_mode:"auto_write",partition_id});
    assert.equal(llm.callCount,2,reply.answer.text);
    const first=llm.calls[0]!.envelope.dynamic_suffix.join("");
    for(const marker of ["北区 61，东区 16","东区改为 24","现行时限为北区 35","north","各目标现值"]) assert.ok(first.includes(marker),marker);
    assert.ok(llm.calls[1]!.envelope.dynamic_suffix.join("").includes("上份差异尚未提交"));
    assert.ok(reply.answer.warnings.includes("SOURCE_CHECK_PENDING"));
    assert.equal(readFileSync(join(mountedPath,"limits.json"),"utf8"),original);
    if(result==="ask"){
      assert.equal(reply.work_task.stage,"paused");
      assert.deepEqual(reply.approvals,[]);
      assert.match(reply.answer.text,/请确认北区/);
    } else {
      assert.equal(reply.work_task.stage,"approval",reply.answer.text);
      assert.deepEqual(reply.answer.trace.filter((s:ToolCall)=>s.tool_name==="local_notes.patch").map((s:ToolCall)=>s.call_id),["reviewed"]);
      assert.equal(reply.approvals.length,1);
      assert.equal(reply.approvals[0].arguments.replacement_text,result==="corrected"?corrected:draft);
    }
  }
});

test("parallel outputs and a later addendum need all receipts even when the model dismisses the remaining work",async t=>{
  const message="把已有文件 records.csv 拆分成两份表，匹配的存入根目录 yes.csv，其余的放在根目录 no.csv。保留表头顺序。再给根目录加一个 totals.json，写清记录数。";
  const paths=["yes.csv","no.csv","totals.json"];
  for(const complete of [true,false]){
    const prompts:string[]=[];
    const llm=new MockLlmGateway({handler:({call_index,envelope})=>{
      prompts.push(envelope.dynamic_suffix.join("\n"));
      if (!call_index) return {tool_calls:[workRead("records.csv")]};
      if (call_index===1) return {tool_calls:paths.slice(0,complete?3:1).map((rel_path,i)=>({
        call_id:"save_"+i,tool_name:"local_notes.write",arguments:{workspace_id:MOUNTED_ID,mode:"create",rel_path,
          content:["flag\nyes\n","flag\nno\n",'{"rows":2}'][i]}}))};
      return {text:complete?"已写入三份结果。":"资料中有两行记录。我只需交付第一份，其余两份不需要写入。"};
    }});
    const {request,mountedPath,partition_id}=await workFixture(t,llm);
    writeFileSync(join(mountedPath,"records.csv"),"flag\nyes\nno\n");
    const {body:reply}=await request("POST","/api/chat",{message,interaction_mode:"work",partition_id,permission_mode:"auto_write"});
    assert.ok(prompts.every(p=>!p.includes("仅交付 yes.csv")));
    assert.ok(!reply.answer.warnings.includes("OFF_TARGET_WRITE_SKIPPED"));
    assert.equal(reply.work_task.stage,complete?"completed":"rolled_back");
    assert.equal(reply.work_task.can_resume,!complete);
    for(const path of paths) assert.equal(existsSync(join(mountedPath,path)),complete,path);
    if (!complete) {
      assert.ok(reply.answer.warnings.includes("WORK_INCOMPLETE"));
      assert.match(reply.answer.text,/资料中有两行记录/);
      assert.doesNotMatch(reply.answer.text,/其余两份不需要/);
    }
    assert.equal(readFileSync(join(mountedPath,"records.csv"),"utf8"),"flag\nyes\nno\n");
  }
});

test("an automatic scope restriction explains the protected area without overriding explicit read-only mode",async t=>{
  const message="Apply guidance.md to the route function in travel.ts and the Costs section of rates.md. Keep everything in historical_rates intact. Static review only.";
  const sources=["guidance.md","travel.ts","rates.md"];
  for (const permission_mode of ["controlled_write","auto_write","read_only"]) {
    const explicit=permission_mode==="read_only";
    const reply=explicit ? "You requested read-only mode." : "The workspace is read-only. Changes are waiting for your approval.";
    const llm=new MockLlmGateway({handler:({call_index})=>!call_index ? {tool_calls:sources.map(workRead)} : {text:reply}});
    const {request,mountedPath,partition_id}=await workFixture(t,llm);
    for (const name of sources) writeFileSync(join(mountedPath,name),"original");
    const {body}=await request("POST","/api/chat",{interaction_mode:"work",partition_id,permission_mode,message,
      readOnlyForScope:explicit});
    assert.ok(llm.calls.every(c=>!c.options.tools?.some(tool=>/local_notes\.(patch|write)|verifier\.run_script/.test(tool.name))));
    assert.deepEqual(body.approvals,[]);
    for (const name of sources) assert.equal(readFileSync(join(mountedPath,name),"utf8"),"original");
    if (explicit) assert.equal(body.answer.text,reply);
    else {
      assert.ok(body.answer.warnings.includes("READ_ONLY_TURN"));
      assert.match(body.answer.text,/historical_rates/);
      assert.match(body.answer.text,/relative path/);
      assert.doesNotMatch(body.answer.text,/workspace is read-only|waiting for your approval/);
    }
  }
});

test("read-only write requests report the missing capability even if the model correctly declines without a tool",async t=>{
  const reply="本轮只读，无法创建数字文件。";
  const {request,partition_id,mountedPath}=await workFixture(t,new MockLlmGateway({handler:()=>({text:reply})}));
  for(const [message,expected] of [
    ["创建文件 result.md 并写入数字 24。",true],
    ["Create output.md with the number 17.",true],
    ["请描述如何创建 result.md 文件。",false],
    ["Explain how to create output.md.",false],
    ["列出可用的 Markdown 文件。",false],
  ] as const){
    const {body:{answer}}=await request("POST","/api/chat",{interaction_mode:"work",partition_id,permission_mode:"read_only",message});
    assert.equal(answer.warnings.includes("READ_ONLY_TURN"),expected,message);
    assert.equal(answer.text,reply,message);
  }
  assert.deepEqual(readdirSync(mountedPath),[]);
});

test("read-only answers preserve refusal, source facts and quoted status, while false success is removed",async t=>{
  const statements=[
    "已完成文档读取。本次是只读模式，没有权限写入。文档写明交接日是周五。",
    "文档原文是“报告已生成”。本轮只读，无法创建文件。若写入成功后需要验证，可以再回读。交接日是周五。",
    "文档写明交接日是周五。当前只读，缺少写入权限。我已将结果保存到 result.md。",
    "本轮只读。文档说明交接日是周五。记录仍在审核中，并非已完成。",
  ];
  for (const [i,text] of statements.entries()) {
    const llm=new MockLlmGateway({handler:({call_index})=>call_index===0
      ? {tool_calls:[workRead("brief.md")]} : {text}});
    const {request,mountedPath,partition_id}=await workFixture(t,llm);
    writeFileSync(join(mountedPath,"brief.md"),"交接日是周五。\n报告已生成");
    const {body:reply}=await request("POST","/api/chat",{interaction_mode:"work",partition_id,permission_mode:"read_only",
      message:"根据 brief.md 创建 result.md。若无法写入请说明原因，并回答交接日是哪天。"});
    assert.ok(llm.calls.every(c=>!c.options.tools?.some(t=>t.name==="local_notes.write")));
    assert.ok(llm.calls.at(-1)?.envelope.stable_prefix.some(s=>s.includes("本轮只读")));
    assert.match(reply.answer.text,/只读/);
    assert.match(reply.answer.text,/交接日是周五/);
    assert.doesNotMatch(reply.answer.text,/已将结果保存/);
    assert.ok(reply.answer.warnings.includes("READ_ONLY_TURN"));
    assert.equal(reply.answer.warnings.includes("NO_WRITE_RECEIPT"),i===2);
    assert.equal(reply.answer.warnings.includes("UNSUPPORTED_COMPLETION"),i===2);
    if (i!==2) assert.equal(reply.answer.text,text);
    assert.deepEqual(readdirSync(mountedPath),["brief.md"]);
  }
});

test("project work keeps earlier sources across scans and scopes patches to the requested language", async t => {
  const sources = Array.from({ length: 11 }, (_, i) => "part" + i + ".ts");
  const read = (rel_path: string): ToolCall => ({
    call_id: "read_" + rel_path, tool_name: "workspace.read_file", arguments: { workspace_id: MOUNTED_ID, rel_path },
  });
  let step = 0;
  const offered: string[][] = [];
  const prompts: string[] = [];
  const llm = new MockLlmGateway({ handler: ({ envelope, options }) => {
    offered.push(options.tools?.map(t => t.name) ?? []);
    prompts.push(envelope.dynamic_suffix.join("\n"));
    switch (step++) {
      case 0: return { tool_calls: sources.slice(0, 6).map(read) };
      case 1: return { tool_calls: sources.slice(6).map(read) };
      case 2: return { tool_calls: [{ ...read(sources[0]!), call_id: "repeat" }] };
      case 3: return { tool_calls: ["part0.ts", "part10.ts", "spec.md"].map((rel_path, i) => ({
        call_id: "patch_" + i, tool_name: "local_notes.patch",
        arguments: { ...PATCH_NOTE, rel_path, target_text: "original", replacement_text: "updated" },
      })) };
      default: return { text: "检查完毕" };
    }
  } });
  const { run, mountedPath } = await workFixture(t, llm);
  for (const f of [...sources, "spec.md"]) writeFileSync(join(mountedPath, f), "// " + f + " original");
  const answer = await run("请在 TypeScript 项目里实现新功能，直接改代码并补回归测试，不要改文档。");
  assert.ok(offered[0]?.includes("local_notes.patch"));
  assert.ok(offered.every(names => !names.includes("local_notes.write")));
  assert.ok(!offered[1]?.includes("workspace.list_files"));
  assert.ok(offered[2]?.includes("workspace.list_files"));
  assert.deepEqual(offered[3], ["local_notes.patch"]);
  assert.match(prompts[3]!, /part0\.ts original/);
  assert.ok(answer.warnings.includes("READ_ONLY_TURN"));
  assert.equal(answer.trace.filter((s: ToolCall) => s.tool_name === "workspace.read_file").length, 13);
  for (const f of ["part0.ts", "part10.ts"]) assert.equal(readFileSync(join(mountedPath, f), "utf8"), "// " + f + " updated");
  assert.equal(readFileSync(join(mountedPath, "spec.md"), "utf8"), "// spec.md original");
});

test("Work compares grouped sums before writing and the next attempt still needs the original approvals", async t=>{
  const totals = (sum:string):ToolCall=>({tool_name:"workspace.aggregate",call_id:"col_"+sum,
    arguments:{workspace_id:MOUNTED_ID,rel_path:"book.csv",group_by:"branch",sum}});
  const exact='{"south":[4,3.5],"north":[7,12.75]}';
  const file=(rel_path:string,content:string):ToolCall=>({tool_name:"local_notes.write",call_id:"save_"+rel_path,
    arguments:{workspace_id:MOUNTED_ID,rel_path,mode:"create",content}});
  const byBranch=(content:string)=>file("totals.json",content);
  const best=file("best.txt","north");
  const llm=new MockLlmGateway({handler:({call_index:i})=>{
    if (!i) return {tool_calls:[totals("amount"),totals("units")]};
    if (i===1) return {tool_calls:[byBranch('{"north":[7,2.5],"south":[4,3.5]}'),best]};
    if (i===2) return {tool_calls:[byBranch(exact),best]};
    return {text:"已完成交付。"};
  }});
  const {request,mountedPath,partition_id}=await workFixture(t,llm);
  writeFileSync(join(mountedPath,"book.csv"),"branch,units,amount\nnorth,4,2.50\nsouth,4,3.50\nnorth,3,10.25\n");
  const {body:reply}=await request("POST","/api/chat",{interaction_mode:"work",partition_id,permission_mode:"controlled_write",
    message:"请按 branch 分组汇总 book.csv，写入 totals.json，格式 {branch:[units合计,amount合计]}。另创建 best.txt 记录最高组名称。"});
  assert.equal(reply.work_task.stage,"approval",reply.answer.text);
  assert.equal(reply.approvals.length,1);
  assert.equal(llm.callCount,3);
  const retry=llm.calls[2]!.envelope.dynamic_suffix.join("\n");
  assert.ok(retry.includes('"columns":["units","amount"],"group":"north","sums":[7,12.75]'),retry);
  assert.ok(reply.answer.warnings.includes("SOURCE_CHECK_PENDING"));
  const [a]=reply.approvals;
  assert.equal(a.arguments.content,exact);
  assert.equal(existsSync(join(mountedPath,"totals.json")),false);
  assert.equal(existsSync(join(mountedPath,"best.txt")),false);
  assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
  assert.equal(readFileSync(join(mountedPath,"totals.json"),"utf8"),exact);
  assert.equal(existsSync(join(mountedPath,"best.txt")),false);
});

for (const repair of [false,true]) test("automatic grouped delivery stops at the first mismatch until the model corrects it: "+repair, async t=>{
  const source="usage.tsv";
  const table=(sum:string):ToolCall=>({tool_name:"workspace.aggregate",call_id:sum,
    arguments:{workspace_id:MOUNTED_ID,rel_path:source,group_by:"owner",sum}});
  const create=(rel_path:string,content:string):ToolCall=>({tool_name:"local_notes.write",call_id:rel_path,
    arguments:{workspace_id:MOUNTED_ID,rel_path,content}});
  const good='{"red":[4,70],"blue":[1,15]}';
  const bad='{"blue":[1,15],"red":[4,40]}';
  const claim="文件均已核对，与明细一致。";
  const llm=new MockLlmGateway({handler:({call_index:i})=>{
    if (i===0) return {tool_calls:[table("fees"),table("days")]};
    if (i===1) return {tool_calls:[create("high.txt","red"),create("counts.json",bad)]};
    if (i===2 && repair) return {tool_calls:[create("counts.json",good)]};
    return {text:claim};
  }});
  const {request,mountedPath,partition_id}=await workFixture(t,llm);
  writeFileSync(join(mountedPath,source),"owner\tdays\tfees\nred\t2\t30\nblue\t1\t15\nred\t2\t40\n");
  const {body}=await request("POST","/api/chat",{interaction_mode:"work",partition_id,permission_mode:"auto_write",
    message:"汇总 usage.tsv，按 owner 分组求和。创建 counts.json，格式 {owner:[days,fees]}。创建 high.txt 存最高组名。"});
  assert.notEqual(body.answer.text,claim);
  assert.equal(body.answer.warnings.includes("SOURCE_CHECK_PENDING"),!repair,body.answer.text);
  assert.equal(body.work_task.stage==="completed",repair,body.answer.text);
  assert.equal(body.answer.warnings.includes("WORK_INCOMPLETE"),!repair);
  assert.equal(existsSync(join(mountedPath,"counts.json")),repair);
  assert.equal(existsSync(join(mountedPath,"high.txt")),repair);
  if (repair) assert.equal(readFileSync(join(mountedPath,"counts.json"),"utf8"),good);
});

test("Work retries one text-only aggregate delivery and verifies the resulting file", async t => {
  let step = 0;
  const offered: string[][] = [];
  const llm = new MockLlmGateway({ handler: ({ options }) => {
    offered.push(options.tools?.map(t => t.name) ?? []);
    switch (step++) {
      case 0: return { tool_calls: [{ call_id: "total", tool_name: "workspace.aggregate",
        arguments: { workspace_id: MOUNTED_ID, rel_path: "input.csv", sum: "qty" } }] };
      case 1: return { text: '{"sum":5}' };
      case 2: return { tool_calls: [{ call_id: "save", tool_name: "local_notes.write",
        arguments: { workspace_id: MOUNTED_ID, rel_path: "result.json", mode: "create", content: '{"sum":5}' } }] };
      default: return { text: "汇总完成" };
    }
  } });
  const { run, mountedPath } = await workFixture(t, llm);
  writeFileSync(join(mountedPath, "input.csv"), "qty\n2\n3\n");
  const answer = await run("请汇总 input.csv 的 qty，写入 result.json。");
  assert.deepEqual(offered[0], ["workspace.aggregate"]);
  assert.deepEqual(offered[2], ["local_notes.write"]);
  assert.deepEqual(JSON.parse(readFileSync(join(mountedPath, "result.json"), "utf8")), { sum: 5 });
  assert.ok(answer.trace.some((s: ToolCall) => s.call_id?.startsWith("verify_write_")));
});

test("Work never executes function-call markup or reports an unverified Office delivery", async t => {
  let calls = 0;
  const llm = new MockLlmGateway({ handler: () => {
    calls++;
    return { text: '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="local_notes.write">report.docx</｜｜DSML｜｜ invoke>' };
  } });
  const { run, mountedPath } = await workFixture(t, llm);
  const answer = await run("请将 brief.md 整理为供部门传阅的原生 Word 文件 report.docx，写到工作区。");
  assert.equal(calls, 2);
  assert.match(answer.text, /未返回有效的工具调用/);
  assert.doesNotMatch(answer.text, /DSML/);
  assert.ok(answer.warnings.includes("NO_WRITE_RECEIPT"));
  assert.equal(existsSync(join(mountedPath, "report.docx")), false);
});

test("Word delivery recovers only through a validated tool call and binary receipt", async t => {
  let calls = 0;
  const llm = new MockLlmGateway({ handler: () => {
    switch (calls++) {
      case 0: return { text: '<｜｜DSML｜｜ calls><｜｜DSML｜｜ invoke name="local_notes.write">wrong.docx' };
      case 1: return { tool_calls: [{ call_id: "correct", tool_name: "local_notes.write", arguments: {
        workspace_id: MOUNTED_ID, mode: "create", rel_path: "report.docx",
        content: JSON.stringify({ title: "报告", sections: [{ heading: "进度", body: "发版延期" }] }),
      } }] };
      default: return { text: "已写入 report.docx" };
    }
  } });
  const { run, mountedPath } = await workFixture(t, llm);
  const answer = await run("请将以下情况整理为 Word 文件 report.docx，发版延期。");
  assert.equal(calls, 3);
  assert.match(answer.text, /已写入 report\.docx/);
  assert.equal(existsSync(join(mountedPath, "wrong.docx")), false);
  assert.equal(readFileSync(join(mountedPath, "report.docx")).subarray(0, 2).toString(), "PK");
  assert.equal(answer.trace.filter((s: ToolCall) => s.tool_name === "local_notes.write").length, 1);
  assert.ok(!answer.trace.some((s: ToolCall) => s.tool_name === "workspace.read_file"));
  assert.doesNotMatch(answer.text, /DSML/);
  assert.ok(!answer.warnings.includes("NO_WRITE_RECEIPT"));
});

const projectGoal = "请修复这个项目的代码并补上测试。";
const editFile = (rel_path: string): ToolCall => ({
  call_id: "edit_" + rel_path, tool_name: "local_notes.patch", arguments: { ...PATCH_NOTE, rel_path },
});

test("a document mentioning approval never replaces confirmation for either conditional edit", async t => {
  const names = ["bulletin.txt","news.txt"];
  const llm = new MockLlmGateway({handler: ({call_index:i}) => {
    if (i===0 || i===2) return {tool_calls:[workRead("vote.txt"), ...names.map(workRead)]};
    if (i===1 || i===3) return {tool_calls:[editFile(names[i===1 ? 0 : 1]!)]};
    return {text:"已核对结果。"};
  }});
  const {request,mountedPath,partition_id} = await workFixture(t,llm);
  writeFileSync(join(mountedPath,"vote.txt"),"已批准。");
  for (const name of names) writeFileSync(join(mountedPath,name),"original");
  const content = () => names.map(name=>readFileSync(join(mountedPath,name),"utf8"));
  const turn = {interaction_mode:"work",partition_id,permission_mode:"auto_write",session_id:"conditional-edits",
    message:"请核对公告是否生效，若批准，同时改 bulletin.txt 和 news.txt，保留格式。未批准不要改。"};
  let work_task_id:string|undefined;
  for (const name of names) {
    const {body:reply} = await request("POST","/api/chat",{...turn,work_task_id});
    work_task_id=reply.work_task.id;
    assert.equal(reply.work_task.stage,"approval",reply.answer.text);
    assert.equal(reply.approvals.length,1);
    const [a]=reply.approvals;
    assert.equal(a.arguments.rel_path,name);
    assert.deepEqual(content(),[name===names[0] ? "original" : "revised","original"]);
    assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
  }
  assert.deepEqual(content(),["revised","revised"]);
});

test("HTTP 402 rolls back four edits, a creation and an append. Resume reuses the verified progress", async t => {
  let calls = 0;
  let during = "";
  const files = ["model.ts","queue.ts","api.ts","view.ts"];
  const llm = new MockLlmGateway({ handler: ({ envelope, options }) => {
    switch (calls++) {
      case 0:
        assert.ok(!options.tools?.some(t => t.name === "knowledge.outline"));
        return { tool_calls: files.map(editFile) };
      case 1:
        return { tool_calls: ["create","append"].map((mode,i) => ({
          call_id: mode, tool_name: "local_notes.write",
          arguments: { workspace_id: MOUNTED_ID, mode, content:"// change", rel_path: i ? "history.ts" : "created.ts" },
        })) };
      case 2: throw new LlmGatewayError("UPSTREAM_ERROR", "Insufficient Balance", { status: 402 });
      case 3:
        during = envelope.dynamic_suffix.join("\n");
        return { tool_calls: [editFile("tests.ts")] };
      default: return { text: "改动已保存，未运行测试。" };
    }
  } });
  const { request, mountedPath, partition_id } = await workFixture(t, llm);
  const path = (name: string) => join(mountedPath, name);
  const read = (name: string) => readFileSync(path(name),"utf8");
  for (const file of [...files, "tests.ts", "history.ts"]) writeFileSync(path(file), "original\r\n");
  const body = { permission_mode:"auto_write", interaction_mode:"work", message: projectGoal, partition_id,
    session_id:"recovery_example" };
  const { body: { work_task: task, answer } } = await request("POST","/api/chat",body);
  assert.match(answer.text,/HTTP 402[\s\S]*余额[\s\S]*已回滚/);
  assert.equal(task.stage,"rolled_back");
  assert.equal(task.files.length,6);
  assert.equal(existsSync(path("created.ts")),false);
  for (const file of [...files, "history.ts"]) assert.equal(read(file),"original\r\n");
  const next = { ...body, work_task_id:task.id };
  assert.equal((await request("POST","/api/chat",{ ...next, session_id:"another" })).status,409);
  assert.equal((await request("POST","/api/chat",{ ...next, message:projectGoal + "修改日志" })).status,409);
  assert.equal((await request("POST","/api/chat",{ ...next, permission_mode:"read_only" })).status,403);
  assert.equal((await request("POST","/api/chat",{ ...next, permission_mode:"controlled_write" })).status,409);
  assert.equal(calls,3);
  const result = await request("POST","/api/chat",next);
  assert.equal(result.status,200);
  assert.match(during,/断点继续/);
  assert.match(during,/queue\.ts/);
  assert.equal(result.body.work_task.stage,"completed");
  assert.equal(result.body.work_task.verification,"bytes");
  for (const file of [...files, "tests.ts"]) assert.equal(read(file),"revised\r\n");
  assert.match(read("history.ts"),/^original\r\n\/\/ change/);
  assert.match(read("created.ts"),/^\/\/ change/);
  assert.equal((await request("POST","/api/chat",next)).status,409);
  const list = "/api/admin/work-tasks?session_id=" + body.session_id;
  assert.equal((await request("GET",list)).body.tasks[0].files.length,7);
  assert.equal((await request("GET",list,undefined,false)).status,403);
  const undo = { session_id:body.session_id, id:task.id };
  writeFileSync(path(files[0]!),"edited by user");
  const rollback = "/api/admin/work-tasks/rollback";
  assert.equal((await request("POST",rollback,undo)).status,409);
  assert.equal(read("model.ts"),"edited by user");
  assert.equal(read("tests.ts"),"revised\r\n");
  assert.equal((await request("GET",list)).body.tasks[0].conflict,"model.ts");
  writeFileSync(path("model.ts"),"revised\r\n");
  assert.equal((await request("POST",rollback,undo)).body.task.stage,"rolled_back");
  assert.equal(read("tests.ts"),"original\r\n");
  assert.equal(existsSync(path("created.ts")),false);
});

test("an orchestrator exception after a tool rolls back automatic work, keeps approved files and discards undelivered proposals", async t => {
  for (const permission_mode of ["auto_write", "controlled_write"]) {
    for (const edited of [false, true]) await t.test(permission_mode + (edited ? " with a later edit" : ""), async child => {
      const auto = permission_mode === "auto_write";
      let fail = auto;
      const llm = new MockLlmGateway({ handler: ({ call_index }) => {
        if (auto && call_index) return { text: "已核对 first.md。" };
        const rel_path = call_index ? "second.md" : "first.md";
        return { tool_calls: [{ call_id: "write_" + call_index, tool_name: "local_notes.write",
          arguments: { workspace_id: MOUNTED_ID, rel_path, mode: "create", content: "ready" } }] };
      } });
      const { request, patch, mountedPath, restart } = await start(child, {
        llm, research: false, persistSessions: true,
        handler(ctx, deps) {
          const runtime = deps.tools!;
          const invoke = runtime.invoke.bind(runtime);
          runtime.invoke = async (context, call) => {
            const result = await invoke(context, call);
            if (fail && call.tool_name === "local_notes.write") {
              fail = false;
              if (edited) writeFileSync(first, "owner's edit");
              throw new Error("synthetic interruption after tool result");
            }
            return result;
          };
          return handleRequest(ctx, deps);
        },
      });
      await patch(MOUNTED_ID, { allow_owner_write: true });
      const first = join(mountedPath, "first.md"), second = join(mountedPath, "second.md");
      const turn = { permission_mode, interaction_mode: "work", workspace_id: MOUNTED_ID, session_id: "interrupted-tool",
        message: auto ? "请创建 first.md，内容为 ready。" : "请创建 first.md 和 second.md，内容为 ready。" };
      const confirm = (a: { arguments: Record<string, unknown>; approval_id: string }) =>
        request("POST", CONFIRM, { ...a.arguments, approval_id: a.approval_id });
      let id: string | undefined;
      if (!auto) {
        const { body } = await request("POST", "/api/chat", turn);
        assert.equal((await confirm(body.approvals[0])).status, 200);
        assert.equal(readFileSync(first, "utf8").trim(), "ready");
        id = body.work_task.id;
        fail = true;
      }
      const { body } = await request("POST", "/api/chat/stream", { ...turn, work_task_id: id });
      assert.ok(body.answer.warnings.includes("ORCHESTRATOR_ERROR"), body.answer.text);
      assert.deepEqual(body.approvals, []);
      assert.equal(existsSync(second), false);
      assert.equal(body.work_task.stage, edited ? "conflict" : auto ? "rolled_back" : "paused");
      if (edited) {
        assert.equal(readFileSync(first, "utf8"), "owner's edit");
        assert.equal(body.work_task.can_resume, false);
        return;
      }
      assert.equal(body.work_task.reason, "ORCHESTRATOR_ERROR");
      assert.equal(body.work_task.can_resume, true);
      assert.equal(existsSync(first), !auto);
      await restart();
      const { body: resumed } = await request("POST", "/api/chat", { ...turn, work_task_id: body.work_task.id });
      assert.equal(readFileSync(first, "utf8").trim(), "ready");
      if (auto) assert.equal(resumed.work_task.stage, "completed");
      else {
        assert.equal(resumed.work_task.stage, "approval");
        assert.equal(existsSync(second), false);
        assert.equal((await confirm(resumed.approvals[0])).status, 200);
        assert.equal(readFileSync(second, "utf8").trim(), "ready");
      }
    });
  }
});

test("resuming controlled work invalidates older approvals and explicit test requests stay pending", async t => {
  let calls = 0;
  const llm = new MockLlmGateway({ handler: () => calls++ < 2
    ? { tool_calls: [editFile("app.ts")] } : { text: "测试已通过" } });
  const { request, mountedPath, partition_id } = await workFixture(t,llm);
  const path = join(mountedPath,"app.ts");
  writeFileSync(path,"original");
  const body = { permission_mode:"controlled_write", interaction_mode:"work", message:projectGoal+"然后运行测试。",
    partition_id, session_id:"guarded" };
  const { body:first } = await request("POST","/api/chat",body);
  const next = { ...body, work_task_id:first.work_task.id };
  const { body:second } = await request("POST","/api/chat",next);
  assert.equal(second.work_task.stage,"approval");
  for (const [proposal,expected] of [[first,409],[second,200]] as const) {
    const [a] = proposal.approvals;
    assert.equal((await request("POST",CONFIRM,{ ...a.arguments,approval_id:a.approval_id })).status,expected);
    assert.equal(readFileSync(path,"utf8"),expected === 200 ? "revised" : "original");
  }
  const { body:last } = await request("POST","/api/chat",next);
  assert.equal(last.work_task.stage,"paused");
  assert.equal(last.work_task.reason,"TESTS_PENDING");
  assert.match(last.answer.text,/尚无通过测试/);
  assert.doesNotMatch(last.answer.text,/测试已通过/);
});

async function twoRootApproval(t: TestContext, samePath?: (second: string) => string) {
  let second = "";
  let summary = "";
  const llm = new MockLlmGateway({ handler: ({ call_index }) => summary ? { text: summary } : ({ tool_calls: [{
    call_id: "create_" + call_index, tool_name: "local_notes.write",
    arguments: { workspace_id: call_index ? second : MOUNTED_ID, rel_path: call_index && !samePath ? "b.md" : "a.md",
      mode: "create", content: "approved" },
  }] }) });
  const { request, mountedPath, cwd, patch, restart } = await start(t, { llm, persistSessions: true });
  await patch(MOUNTED_ID, { allow_owner_write: true });
  const { body: { partitions } } = await request("GET", "/api/admin/knowledge");
  const partition_id = partitions.find((p: { scope: string }) => p.scope === "ws:mounted").id;
  const roots = "/api/admin/partitions/" + partition_id + "/roots";
  const path = join(cwd, "second");
  mkdirSync(path);
  const added = await request("POST", roots, { path, allow_owner_write: true });
  assert.equal(added.status, 200);
  second = added.body.root.workspace_id;
  const body = { permission_mode: "controlled_write", interaction_mode: "work",
    message: samePath?.(second) ?? "请分别创建 a.md 和 b.md，逐项确认。", partition_id, session_id: "two-roots" };
  const { body: first } = await request("POST", "/api/chat", body);
  assert.equal(first.work_task.partition_id, partition_id);
  assert.equal(first.work_task.workspace_id, undefined);
  const confirm = (a: { arguments: Record<string, unknown>; approval_id: string }) =>
    request("POST", CONFIRM, { ...a.arguments, approval_id: a.approval_id });
  assert.equal((await confirm(first.approvals[0])).status, 200);
  assert.equal(readFileSync(join(mountedPath, "a.md"), "utf8"), "approved");
  await restart();
  const state = async () => (await request("GET", "/api/admin/work-tasks?session_id=" + body.session_id)).body.tasks[0];
  const paused = await state();
  const resume = { ...body, work_task_id: paused.id, work_task_revision: paused.resume_revision };
  return { request, state, confirm, resume, path, mountedPath, cwd, roots, second, patch, llm, first,
    answer: (text: string) => { summary = text; } };
}

test("two named workspace roots need independent approvals and receipts even at the same path", async t => {
  const { request, state, confirm, resume, path, second, mountedPath, first, llm } = await twoRootApproval(t,
    id => "请在工作区 " + MOUNTED_ID + " 创建 a.md，在工作区 " + id + " 创建 a.md。");
  const partial = await state();
  assert.equal(partial.stage, "paused");
  assert.equal(partial.can_resume, true);
  assert.deepEqual(partial.files, ["a.md"]);
  assert.equal((await confirm(first.approvals[0])).status, 410);
  const { body: next } = await request("POST", "/api/chat", resume);
  assert.equal(next.work_task.stage, "approval", JSON.stringify(next.answer));
  assert.equal(next.approvals[0].arguments.workspace_id, second);
  assert.ok(llm.calls[1]!.envelope.dynamic_suffix.some(text => text.includes(second) && text.includes("a.md")));
  const [proposal] = next.approvals;
  assert.equal((await confirm({ ...proposal, arguments: { ...proposal.arguments, workspace_id: MOUNTED_ID } })).status, 409);
  assert.equal(existsSync(join(path,"a.md")), false);
  assert.equal((await confirm(proposal)).status, 200);
  assert.equal((await state()).stage, "completed");
  for (const root of [path,mountedPath]) assert.equal(readFileSync(join(root,"a.md"),"utf8"), "approved");
});

test("a single unqualified delivery in a multi-root partition is still one file", async t => {
  const { state, path } = await twoRootApproval(t, () => "请在本分区创建 a.md。");
  assert.equal((await state()).stage, "completed");
  assert.equal(existsSync(join(path, "a.md")), false);
});

test("a summary cannot count one root twice or mark the missing same-name file as delivered", async t => {
  const { request, state, confirm, resume, path, second, answer } = await twoRootApproval(t,
    () => "请在每个根工作区各创建 a.md，然后汇报。");
  answer("两个工作区全部完成。");
  const { body: incomplete, events } = await request("POST", "/api/chat/stream", resume);
  assert.equal(events?.filter(e => e.event === "delta").map(e => e.data.text).join(""), incomplete.answer.text);
  assert.equal(incomplete.work_task.stage, "paused");
  assert.ok(incomplete.answer.warnings.includes("WORK_INCOMPLETE"));
  assert.doesNotMatch(incomplete.answer.text, /全部完成/);
  assert.ok(incomplete.answer.text.includes(second));
  assert.equal(existsSync(join(path, "a.md")), false);
  answer("");
  const next = async () => request("POST", "/api/chat", { ...resume, work_task_revision: (await state()).resume_revision });
  const { body: proposal } = await next();
  assert.equal((await confirm(proposal.approvals[0])).status, 200);
  answer("已写入 2 个文件。");
  const { body: done } = await next();
  assert.equal(done.work_task.stage, "completed");
  assert.equal(done.answer.text, "已写入 2 个文件。");
});

test("restricting a Work request to a root inside a partition never selects another root", async t => {
  const { request, path, second, resume, llm } = await twoRootApproval(t, () => "请在本分区创建 a.md。");
  const input = { partition_id: resume.partition_id, workspace_id: MOUNTED_ID, interaction_mode: "work",
    permission_mode: "controlled_write", session_id: "one-root", message: "请创建 a.md。" };
  for (const workspace_id of ["ws_missing", "ws_public"]) {
    assert.equal((await request("POST", "/api/chat", { ...input, workspace_id })).status, 404);
  }
  assert.equal(llm.callCount, 1);
  const { body, status } = await request("POST", "/api/chat", input);
  assert.equal(status, 200);
  assert.equal(body.work_task.workspace_id, MOUNTED_ID);
  assert.equal(body.approvals.length, 0);
  assert.notEqual(body.work_task.stage, "completed");
  assert.ok(!llm.calls[1]!.envelope.dynamic_suffix.some(text => text.includes(second)));
  const scoped = await request("POST", "/api/chat", { ...input, workspace_id: undefined,
    session_id: "named-root", message: "请在工作区 " + MOUNTED_ID + " 创建 a.md。" });
  assert.equal(scoped.body.approvals.length, 0);
  assert.notEqual(scoped.body.work_task.stage, "completed");
  assert.deepEqual(readdirSync(path), []);
});

test("a multi-root Work checkpoint verifies the first approved file before confirming another original root", async t => {
  const { request, state, confirm, resume, path, second, mountedPath } = await twoRootApproval(t);
  for (const change of [
    { session_id: "other" }, { partition_id: undefined, workspace_id: second },
    { partition_id: undefined, workspace_id: MOUNTED_ID }, { partition_id: undefined },
  ]) assert.equal((await request("POST", "/api/chat", { ...resume, ...change })).status, 409);
  const { body: next } = await request("POST", "/api/chat", resume);
  assert.equal(next.approvals[0].arguments.workspace_id, second);
  assert.equal(existsSync(join(path, "b.md")), false);
  const [proposal] = next.approvals;
  assert.equal((await confirm({ ...proposal, arguments: { ...proposal.arguments, workspace_id: MOUNTED_ID } })).status, 409);
  const result = await confirm(next.approvals[0]);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(readFileSync(join(path, "b.md"), "utf8"), "approved");
  assert.equal((await state()).stage, "completed");
  const rollback = await request("POST", "/api/admin/work-tasks/rollback",
    { session_id: resume.session_id, id: resume.work_task_id });
  assert.equal(rollback.body.task.stage, "rolled_back");
  assert.equal(existsSync(join(mountedPath, "a.md")), false);
  assert.equal(existsSync(join(path, "b.md")), false);
  const restore = { ...resume, work_task_revision: rollback.body.task.resume_revision };
  assert.equal((await request("POST", "/api/chat", restore)).status, 409);
  assert.equal(existsSync(join(mountedPath, "a.md")), false);
  assert.equal(existsSync(join(path, "b.md")), false);
});

test("multi-root Work checkpoints stop on changed roots, permissions or versions", async t => {
  for (const change of ["added", "removed", "readonly", "replaced", "edited", "other-session"]) {
    await t.test(change, async t => {
      const { request, confirm, resume, mountedPath, path, roots, cwd, patch, second, llm } = await twoRootApproval(t);
      if (change === "added") {
        const third = join(cwd, "third");
        mkdirSync(third);
        assert.equal((await request("POST", roots, { path: third, allow_owner_write: true })).status, 200);
        assert.equal((await request("POST", "/api/chat", resume)).status, 409);
        assert.equal(llm.callCount, 1);
        assert.deepEqual(readdirSync(third), []);
      } else if (change === "other-session") {
        const single = { ...resume, work_task_id: undefined, work_task_revision: undefined, partition_id: undefined,
          workspace_id: MOUNTED_ID, session_id: "single-root", message: "请创建 b.md。" };
        const { body: restricted } = await request("POST", "/api/chat", single);
        assert.equal(restricted.work_task.workspace_id, MOUNTED_ID);
        if (restricted.approvals?.length) assert.notEqual((await confirm(restricted.approvals[0])).status, 200);
      } else {
        const { body: next } = await request("POST", "/api/chat", resume);
        const [proposal] = next.approvals;
        assert.equal(proposal.arguments.workspace_id, second);
        if (change === "removed") assert.equal((await request("DELETE", roots + "/" + MOUNTED_ID)).status, 200);
        if (change === "readonly") assert.equal((await patch(MOUNTED_ID, { allow_owner_write: false })).status, 200);
        if (change === "replaced") {
          renameSync(path, join(cwd, "old-second"));
          mkdirSync(path);
        }
        if (change === "edited") writeFileSync(join(mountedPath, "a.md"), "external");
        const result = await confirm(proposal);
        assert.equal(result.status, 409, JSON.stringify(result.body));
      }
      assert.equal(existsSync(join(path, "b.md")), false);
      assert.equal(existsSync(join(mountedPath, "b.md")), false);
      assert.equal(readFileSync(join(mountedPath, "a.md"), "utf8"), change === "edited" ? "external" : "approved");
    });
  }
});

test("verifier receipt distinguishes a blocked preflight from an executed verification failure", async () => {
  const approvals = createApprovalRegistry({
    now: Date.now, workspaceRoot: () => undefined, onHistoryError: () => assert.fail(),
    sessions: createSessionStore({ persist:false, compaction:normalizeAppConfig({}).context_compaction }),
  });
  for (const blocked of [true,false]) {
    const tool = "verifier.run_script";
    const args = { workspace_id:MOUNTED_ID, rel_path:"verify.mjs" };
    const [proposal] = approvals.register("owner","session",undefined,[{call_id:"v",tool_name:tool,arguments:args}]);
    const { entry } = await approvals.begin("owner",tool,{...args,approval_id:proposal!.approval_id});
    assert.ok(entry);
    const response = blocked
      ? await approvals.finish(entry,503,{error:"WORK_CHECK_UNAVAILABLE"})
      : await approvals.finish(entry,200,{status:"failed",exit_code:1});
    const receipt = response.body.approval_receipt as {summary:string;text:string};
    assert.equal(receipt.summary,blocked ? "未执行" : "未完成");
    assert.match(receipt.text,blocked ? /未执行。未能核对断点，原提案已失效/ : /未通过.*退出码 1/);
    assert.doesNotMatch(receipt.text,blocked ? /未通过/ : /未执行/);
  }
});

test("a transient checkpoint preflight pauses safely across model changes and consumes a failed approval", async t => {
  const tiers: string[] = [];
  const llm = new MockLlmGateway({ handler: ({budget}) => {
    tiers.push(budget.model_tier);
    return { tool_calls: [editFile(tiers.length === 1 ? "app.ts" : "app.test.ts")] };
  } });
  const { request, mountedPath, partition_id, restart, ipc } = await workFixture(t,llm);
  for (const name of ["app.ts","app.test.ts"]) writeFileSync(join(mountedPath,name),"original");
  const turn = { permission_mode:"controlled_write", interaction_mode:"work", message:projectGoal,
    session_id:"check-recovery", partition_id, model_override:"fast" };
  const confirm = (a: { arguments: Record<string,unknown>; approval_id: string }) =>
    request("POST",CONFIRM,{ ...a.arguments, approval_id:a.approval_id });
  const { body:first } = await request("POST","/api/chat",turn);
  assert.equal((await confirm(first.approvals[0])).status,200);
  const id = first.work_task.id;
  const state = async () => (await request("GET","/api/admin/work-tasks?session_id="+turn.session_id)).body.tasks[0];
  const paused = await state();
  assert.equal(paused.stage,"paused");
  await restart();
  const resume = (revision:string, session_id=turn.session_id) => request("POST","/api/chat/stream",
    { ...turn, session_id, model_override:"main", work_task_id:id, work_task_revision:revision });
  const check = ipc.checkPath.bind(ipc);
  let outage = "";
  ipc.checkPath = async input => {
    if (outage && input.rel_path === "app.ts" && input.op === "write_note") {
      const code = outage;
      outage = "";
      throw new IpcClientError(code,"private fixture message");
    }
    return check(input);
  };
  outage = "IPC_NETWORK_ERROR";
  assert.equal((await resume(paused.resume_revision,"unrelated")).status,409);
  const unavailable = await resume(paused.resume_revision);
  assert.equal(unavailable.status,503);
  assert.deepEqual(unavailable.body,{error:"WORK_CHECK_UNAVAILABLE",cause_code:"IPC_NETWORK_ERROR"});
  assert.deepEqual(await state(),paused);
  assert.deepEqual(tiers,["fast"]);
  const continued = await resume(paused.resume_revision);
  const pending = continued.body.approvals[0];
  outage = "IPC_TIMEOUT";
  const failed = await confirm(pending);
  assert.equal(failed.status,503);
  assert.equal(failed.body.error,"WORK_CHECK_UNAVAILABLE");
  assert.equal(failed.body.cause_code,"IPC_TIMEOUT");
  assert.equal(failed.body.approval_receipt.status,"failed");
  assert.equal(failed.body.approval_receipt.summary,"未执行");
  assert.match(failed.body.approval_receipt.text,/未执行。未能核对断点，原提案已失效/);
  assert.doesNotMatch(JSON.stringify(failed.body),/private fixture/);
  assert.deepEqual((await confirm(pending)).body,failed.body);
  const next = await state();
  assert.equal(next.stage,"paused");
  assert.equal(next.can_resume,true);
  assert.equal((await resume(continued.body.work_task.resume_revision)).status,409);
  assert.equal(readFileSync(join(mountedPath,"app.ts"),"utf8"),"revised");
  assert.equal(readFileSync(join(mountedPath,"app.test.ts"),"utf8"),"original");
  const fresh = (await resume(next.resume_revision)).body.approvals[0];
  assert.notEqual(fresh.approval_id,pending.approval_id);
  assert.equal((await confirm(fresh)).status,200);
  assert.deepEqual(tiers,["fast","main","main"]);
  const complete = await state();
  outage = "IPC_TIMEOUT";
  const rollback = await request("POST","/api/admin/work-tasks/rollback",{id,session_id:turn.session_id});
  assert.equal(rollback.status,503);
  assert.deepEqual(rollback.body,{error:"WORK_CHECK_UNAVAILABLE",cause_code:"IPC_TIMEOUT"});
  assert.deepEqual(await state(),complete);
  assert.equal(readFileSync(join(mountedPath,"app.test.ts"),"utf8"),"revised");
});

test("a conditional resume cannot race another attempt, a different task or a cancelled approval", async t => {
  let calls = 0;
  const llm = new MockLlmGateway({ handler: () => {
    calls++;
    return { tool_calls: [editFile("app.ts")] };
  } });
  const { request, mountedPath, partition_id, restart } = await workFixture(t, llm);
  const path = join(mountedPath, "app.ts");
  writeFileSync(path, "original");
  const turn = { permission_mode: "controlled_write", interaction_mode: "work", message: projectGoal,
    partition_id, session_id: "conditional-resume" };
  const { body: first } = await request("POST", "/api/chat", turn);
  const { body: other } = await request("POST", "/api/chat", turn);
  const id = first.work_task.id;
  const tasks = "/api/admin/work-tasks?session_id=" + turn.session_id;
  const state = async () => (await request("GET", tasks)).body.tasks.find((task: { id: string }) => task.id === id);
  const pending = await state();
  assert.equal(pending.stage, "approval");
  assert.match(pending.resume_revision, /^[a-f0-9]{64}$/);
  assert.notEqual(pending.resume_revision, other.work_task.resume_revision);
  assert.equal(pending.attempt, undefined);
  await restart();
  assert.equal((await state()).resume_revision, pending.resume_revision);
  const resume = { ...turn, work_task_id: id };
  const conditional = { ...resume, work_task_revision: pending.resume_revision };
  const chat = (body: unknown) => request("POST", "/api/chat/stream", body);
  assert.equal((await chat({ ...turn, work_task_revision: pending.resume_revision })).status, 400);
  for (const revision of [null, 0, "bad", ""]) {
    assert.equal((await chat({ ...resume, work_task_revision: revision })).status, 400);
  }
  assert.equal((await chat({ ...conditional, work_task_id: other.work_task.id })).status, 409);
  assert.equal(calls, 2);
  const raced = await Promise.all([chat(conditional), chat(conditional)]);
  assert.deepEqual(raced.map(r => r.status).sort(), [200, 409]);
  assert.equal((await chat(conditional)).body.error, "WORK_TASK_CONFLICT");
  const continued = raced.find(r => r.status === 200)!.body;
  const next = continued.work_task.resume_revision;
  assert.notEqual(next, pending.resume_revision);
  assert.equal((await state()).resume_revision, next);
  assert.equal(calls, 3);
  const fresh = (await chat({ ...resume, work_task_revision: next })).body;
  const confirm = (a: { arguments: Record<string, unknown>; approval_id: string }) =>
    request("POST", CONFIRM, { ...a.arguments, approval_id: a.approval_id });
  assert.equal((await confirm(continued.approvals[0])).status, 409);
  const rejected = fresh.approvals[0];
  assert.equal((await request("POST", "/api/admin/approvals/cancel", { approval_id: rejected.approval_id })).status, 200);
  const cancelled = await state();
  assert.equal(cancelled.reason, "CANCELLED");
  assert.notEqual(cancelled.resume_revision, fresh.work_task.resume_revision);
  for (const revision of [fresh.work_task.resume_revision, cancelled.resume_revision]) {
    assert.equal((await chat({ ...resume, work_task_revision: revision })).status, 409);
  }
  assert.equal(calls, 4);
  assert.equal(readFileSync(path, "utf8"), "original");
  // Existing workbench requests can explicitly start a new review after cancellation.
  const { body: web } = await request("POST", "/api/chat", resume);
  assert.equal(web.work_task.stage, "approval");
  assert.notEqual(web.approvals[0].approval_id, rejected.approval_id);
  assert.equal((await confirm(rejected)).body.error, "APPROVAL_CANCELLED");
  assert.equal(readFileSync(path, "utf8"), "original");
  assert.equal((await confirm(web.approvals[0])).status, 200);
  assert.equal(readFileSync(path, "utf8"), "revised");
});

test("an explicit request to add tests pauses after production-only changes and resumes with a test file", async t => {
  let resume = false;
  const llm = new MockLlmGateway({ handler: ({ call_index }) => {
    if (!call_index) return { tool_calls:[editFile("app.ts")] };
    if (resume) {
      resume = false;
      return { tool_calls:[{ call_id:"append-test",tool_name:"local_notes.write",arguments:{
        workspace_id:MOUNTED_ID, rel_path:"app.test.ts", mode:"create", content:"test('new',()=>{});",
      } }] };
    }
    return { text:"已完成修改并补上测试。" };
  } });
  const { request, mountedPath, partition_id } = await workFixture(t,llm);
  writeFileSync(join(mountedPath,"app.ts"),"original\ntest('old',()=>{});\n");
  const turn = { permission_mode:"auto_write", interaction_mode:"work", partition_id,
    session_id:"work030-tests", message:projectGoal };
  const { body:first } = await request("POST","/api/chat",turn);
  assert.equal(first.work_task.stage,"paused");
  assert.equal(first.work_task.reason,"CONTINUE");
  assert.match(first.answer.text,/尚未观察到要求的测试修改/);
  assert.doesNotMatch(first.answer.text,/已完成/);
  resume = true;
  const { body:next } = await request("POST","/api/chat",{...turn,work_task_id:first.work_task.id});
  assert.equal(next.work_task.stage,"completed");
  assert.equal(next.work_task.verification,"bytes");
});

test("a repeated inspection still offers computation and restricts delivery to the named JSON", async t => {
  let step = 0;
  const offered: string[][] = [];
  const llm = new MockLlmGateway({ handler: ({options}) => {
    offered.push(options.tools?.map(t => t.name) ?? []);
    const n = step++;
    const args = { workspace_id:MOUNTED_ID, rel_path:"sales.csv" };
    if (n < 3) return { tool_calls: [{ call_id: "agg"+n, tool_name:"workspace.aggregate",
      arguments:{ ...args, ...(n < 2 ? {inspect:true} : {sum:"qty"}) } }] };
    if (n === 3) return { tool_calls: ["unrelated.json","report.json","copy.json"].map((rel_path,i) => ({
      call_id:"write"+i,tool_name:"local_notes.write",arguments:{ ...args,rel_path,mode:"create",content:'{"sum":5}' },
    })) };
    return { text:"已交付" };
  } });
  const { run, mountedPath } = await workFixture(t,llm);
  writeFileSync(join(mountedPath,"sales.csv"),"qty\n2\n3\n");
  const result = await run("请汇总 sales.csv 的销量，写入 report.json。");
  assert.deepEqual(offered[2],["workspace.aggregate"]);
  assert.equal(offered.length,5);
  assert.ok(result.warnings.includes("OFF_TARGET_WRITE_SKIPPED"));
  assert.deepEqual(readdirSync(mountedPath).sort(),["report.json","sales.csv"]);
});

test("Office delivery skips unsolicited copies and keeps tools available after package validation", async t => {
  let step = 0;
  const llm = new MockLlmGateway({ handler: ({options}) => {
    if (step++ > 0) {
      assert.ok(options.tools?.length);
      return {text:"已保存。"};
    }
    return { tool_calls:["周会汇报.pptx","deck.pptx"].map((rel_path,i) => ({
      call_id:"write"+i,tool_name:"local_notes.write",arguments:{
        workspace_id:MOUNTED_ID,rel_path,mode:"create",
        content:JSON.stringify({ title:"周会",slides:[{title:"进展",bullets:["第一季度"]}] }),
      },
    })) };
  } });
  const { run, mountedPath } = await workFixture(t,llm);
  const result = await run("制作周会汇报 deck.pptx，内容为第一季度进展。");
  assert.deepEqual(readdirSync(mountedPath),["deck.pptx"]);
  assert.equal(step,2);
  assert.ok(!result.warnings.includes("WORK_ROLLED_BACK"));
});

const generatedSlides = {
  call_id:"deck",tool_name:"local_notes.write",arguments:{
    workspace_id:MOUNTED_ID,rel_path:"进展.pptx",mode:"create",
    content:JSON.stringify({title:"本周",slides:[{title:"实测",bullets:["核对这一行"]}]}),
  },
};

const officeCorrection=(rel_path:string,from:string|number,to:string|number):ToolCall=>({
  call_id:"correct_"+rel_path,tool_name:"local_notes.write",
  arguments:{workspace_id:MOUNTED_ID,rel_path,mode:"correct_generated",content:JSON.stringify({from,to})},
});

test("generated Office corrections use a single read-backed source edit, preserve original rollback and never patch package bytes",async t=>{
  const items=[
    generatedSlides,
    {...generatedSlides,call_id:"doc",arguments:{...generatedSlides.arguments,rel_path:"memo.docx",
      content:JSON.stringify({title:"本周",sections:[{heading:"活动",body:"请去三楼集合。"}]})}},
    {...generatedSlides,call_id:"sheet",arguments:{...generatedSlides.arguments,rel_path:"data.xlsx",
      content:JSON.stringify({headers:["活动","数量"],rows:[["参观",3149]]})}},
  ];
  const read=()=>items.map(item=>workRead(item.arguments.rel_path));
  const llm=new MockLlmGateway({handler:({call_index:i})=>{
    if(!i) return {tool_calls:items};
    if(i===1 || i===4) return {tool_calls:read()};
    if(i===2) return {tool_calls:[{call_id:"bad",tool_name:"research.patch_note",arguments:{
      ...PATCH_NOTE,rel_path:"memo.docx",target_text:"三楼",replacement_text:"不准采用这个值"}}]};
    if(i===3) return {tool_calls:[
      officeCorrection("进展.pptx","核对这一行","已更正的要点"),
      officeCorrection("memo.docx","三楼","二楼"),
      officeCorrection("data.xlsx",3149,2718),
    ]};
    return {text:"已根据实际提取文字核对。未运行测试，也没有打开 Office 检查排版。"};
  }});
  const {request,mountedPath,patch}=await start(t,{llm});
  await patch(MOUNTED_ID,{allow_owner_write:true});
  const session_id="office-correct";
  const {body}=await request("POST","/api/chat",{interaction_mode:"work",workspace_id:MOUNTED_ID,session_id,
    permission_mode:"auto_write",message:"请生成 进展.pptx、memo.docx 和 data.xlsx，最后核对正文。"});
  assert.equal(body.work_task?.stage,"completed",JSON.stringify(body.answer));
  assert.equal(llm.callCount,6);
  for(const [i,call] of llm.calls.entries()){
    const menu=JSON.stringify(call.options.tools ?? []);
    assert.doesNotMatch(menu,/research\.patch_note|local_notes\.patch|"append"/);
    assert.equal(menu.includes("correct_generated"),i===2 || i===3,"step "+i);
  }
  const last=llm.calls[5]!.envelope.dynamic_suffix.join("");
  for (const value of ["已更正的要点","请去二楼集合","2718"]) assert.ok(last.includes(value),last);
  assert.doesNotMatch(last,/核对这一行|请去三楼集合|3149|不准采用这个值/);
  assert.equal(body.answer.trace.filter((s:ToolCall)=>s.tool_name==="local_notes.write").length,6);
  assert.ok(!body.answer.trace.some((s:ToolCall)=>s.tool_name==="research.patch_note"));
  assert.deepEqual(body.work_task.files,items.map(i=>i.arguments.rel_path));
  assert.deepEqual(body.approvals,[]);
  assert.ok(body.answer.warnings.includes("OFFICE_EDIT_SKIPPED"));
  assert.ok(!body.answer.warnings.includes("UNSUPPORTED_COMPLETION"));
  const rollback=await request("POST","/api/admin/work-tasks/rollback",{session_id,id:body.work_task.id});
  assert.equal(rollback.body.task.stage,"rolled_back");
  for(const item of items) assert.ok(!existsSync(join(mountedPath,item.arguments.rel_path)));
});

test("generated Office corrections stop at the original version, permission and task boundaries",async t=>{
  const file=generatedSlides.arguments.rel_path;
  const edit=officeCorrection(file,"核对这一行","一次修正");
  const patchCall={call_id:"forbidden",tool_name:"local_notes.patch",arguments:{
    ...PATCH_NOTE,rel_path:file,target_text:"核对这一行",replacement_text:"不能写入"}};
  for(const mode of ["existing","approved","denied","changed","replaced","rollback","ambiguous","repeated","used","unread","recreate"]) {
    await t.test(mode,async child=>{
      let beforeEdit=()=>{};
      let correcting=false;
      let original:Buffer|undefined;
      const llm=new MockLlmGateway({handler:({call_index:i})=>{
        if(mode==="existing") return {tool_calls:[i?edit:patchCall]};
        if(!i) return {tool_calls:[generatedSlides]};
        if(i===1) return {tool_calls:mode==="unread"?[edit]:[workRead(file)]};
        if(i===2) {
          beforeEdit();
          correcting=true;
          if(mode==="repeated") return {tool_calls:[patchCall]};
          if(mode==="recreate") return {tool_calls:[{...generatedSlides,call_id:"overwrite",arguments:{
            ...generatedSlides.arguments,content:generatedSlides.arguments.content.replace("核对这一行","一次修正")}}]};
          if(mode==="ambiguous") return {tool_calls:[officeCorrection(file,"不存在","一次修正")]};
          if(mode!=="unread") return {tool_calls:[edit]};
        }
        if(i===3) {
          if(mode==="rollback") throw new LlmGatewayError("UPSTREAM_ERROR","unavailable",{status:503});
          if(mode==="used") return {tool_calls:[workRead(file)]};
          if(mode==="denied" || mode==="repeated") return {tool_calls:[{...patchCall,tool_name:"research.patch_note"}]};
        }
        if(i===4 && mode==="used") return {tool_calls:[officeCorrection(file,"一次修正","二次修正")]};
        if(i===4 && mode==="rollback") return {tool_calls:[workRead(file)]};
        if(i===4 && mode==="denied") return {tool_calls:[edit]};
        return {text:"交付结束。"};
      }});
      const {request,mountedPath,ipc,patch}=await start(child,{llm});
      await patch(MOUNTED_ID,{allow_owner_write:true});
      const target=join(mountedPath,file);
      beforeEdit=()=>{original=readFileSync(target);};
      if(mode==="existing") writeFileSync(target,"prior owner file");
      const check=ipc.checkPath.bind(ipc);
      let writeChecks=0;
      ipc.checkPath=async params=>{
        if(correcting && params.rel_path===file && params.op==="write_note") {
          writeChecks++;
          if(mode==="denied" && writeChecks===1) return {allowed:false,reason_code:"PATH_FORBIDDEN"};
          // Mutate during the last writer recheck, after binary rendering.
          if(writeChecks===2) {
            if(mode==="changed") writeFileSync(target,"owner changed the bytes");
            if(mode==="replaced") {
              renameSync(target,join(mountedPath,"owner-original.pptx"));
              writeFileSync(target,original!);
            }
          }
        }
        return check(params);
      };
      const turn={interaction_mode:"work",workspace_id:MOUNTED_ID,session_id:"office-stop-"+mode,
        permission_mode:mode==="approved"?"controlled_write":"auto_write",
        message:"请生成 进展.pptx，最后核对正文。"};
      let {body}=await request("POST","/api/chat",turn);
      if(mode==="approved") {
        const [ticket]=body.approvals;
        assert.equal((await request("POST",CONFIRM,{...ticket.arguments,approval_id:ticket.approval_id})).status,200);
        ({body}=await request("POST","/api/chat",{...turn,work_task_id:body.work_task.id}));
      }
      assert.deepEqual(body.approvals,[]);
      assert.ok(!body.answer.trace.some((s:ToolCall)=>s.tool_name.endsWith("patch")||s.tool_name==="research.patch_note"));
      const writes=body.answer.trace.filter((s:ToolCall & {status:string})=>s.tool_name==="local_notes.write" && s.status==="success");
      assert.equal(writes.length,["approved","existing"].includes(mode)?0:["used","rollback"].includes(mode)?2:1);
      if(mode==="changed" || mode==="replaced"){
        assert.ok(writeChecks>=2);
        assert.equal(body.work_task.stage,"conflict");
        assert.ok(readFileSync(target).equals(mode==="changed"?Buffer.from("owner changed the bytes"):original!));
      } else if(mode==="denied" || mode==="rollback") {
        assert.equal(body.work_task.stage,"rolled_back",JSON.stringify(body.answer.warnings));
        assert.ok(!existsSync(target));
        if(mode==="denied") {
          assert.ok(body.answer.warnings.includes("TOOL_DENIED:local_notes.write"));
          assert.ok(!JSON.stringify(llm.calls[3]!.options.tools).includes("correct_generated"));
        } else {
          const {body:resumed}=await request("POST","/api/chat",{...turn,work_task_id:body.work_task.id});
          assert.equal(resumed.work_task.stage,"completed",resumed.answer.text);
          assert.ok(llm.calls[5]!.envelope.dynamic_suffix.join("").includes("一次修正"));
          assert.ok(!JSON.stringify(llm.calls[5]!.options.tools).includes("correct_generated"));
          assert.ok(!resumed.answer.trace.some((s:ToolCall)=>s.tool_name==="local_notes.write"));
        }
      } else {
        assert.equal(body.work_task.stage,"paused",JSON.stringify(body.answer.warnings));
        if(mode==="existing") assert.equal(readFileSync(target,"utf8"),"prior owner file");
        else {
          assert.equal(body.work_task.reason,"WORK_REVIEW_PENDING");
          if(mode==="used") {
            assert.ok(llm.calls[4]!.envelope.dynamic_suffix.join("").includes("一次修正"));
            assert.ok(!JSON.stringify(llm.calls[4]!.options.tools).includes("correct_generated"));
          } else assert.deepEqual(readFileSync(target),original);
        }
      }
      if(["existing","approved","unread"].includes(mode))
        for(const call of llm.calls) assert.ok(!JSON.stringify(call.options.tools??[]).includes("correct_generated"));
      assert.ok(llm.callCount<=6);
    });
  }
});

test("fresh generated Office documents can be read from the authorized bytes before indexing, never from another task",async t=>{
  const items = [
    generatedSlides,
    { ...generatedSlides,call_id:"doc",arguments:{...generatedSlides.arguments,rel_path:"memo.docx",
      content:JSON.stringify({title:"本周",sections:[{heading:"要点",body:"文档正文"}]})}},
    { ...generatedSlides,call_id:"sheet",arguments:{...generatedSlides.arguments,rel_path:"data.xlsx",
      content:JSON.stringify({headers:["名称","值"],rows:[["表格数据",3]]})}},
    { ...generatedSlides,call_id:"note",arguments:{...generatedSlides.arguments,rel_path:"readme.md",content:"交付清单"}},
  ];
  const llm=new MockLlmGateway({handler:({call_index})=>{
    if (!call_index) return {tool_calls:items};
    if (call_index===1) return {tool_calls:items.map(item=>workRead(item.arguments.rel_path))};
    if (call_index===3) return {tool_calls:[workRead("进展.pptx")]};
    return {text:"按可见内容检查，未确认排版。"};
  }});
  const {request,mountedPath,partition_id}=await workFixture(t,llm);
  const turn={interaction_mode:"work",partition_id,permission_mode:"auto_write",session_id:"office-review"};
  const {body:reply}=await request("POST","/api/chat",{...turn,
    message:"请生成四份文件：进展.pptx、memo.docx、data.xlsx 和 readme.md，最后核对正文。"});
  assert.equal(reply.work_task.stage,"completed",reply.answer.text);
  const suffix=llm.calls[2]!.envelope.dynamic_suffix.join("");
  for (const word of ["核对这一行","文档正文","表格数据","交付清单"]) assert.ok(suffix.includes(word),suffix);
  assert.match(suffix,/磁盘字节与生成包一致/);
  // The automatic text read-back also satisfies the identical readme request.
  assert.equal(reply.answer.trace.filter((item:{tool_name:string;status:string})=>
    item.tool_name==="workspace.read_file" && item.status==="success").length,4);
  assert.equal(readdirSync(mountedPath).length,4);
  await request("POST","/api/chat",{...turn,session_id:"other",permission_mode:"read_only",message:"检查一份演示文件。"});
  const separate=llm.calls[4]!.envelope.dynamic_suffix.join("");
  assert.doesNotMatch(separate,/核对这一行/);
  assert.match(separate,/DOCUMENT_UNAVAILABLE/);
});

test("ambiguous omissions are reviewed without tools, and cannot override missing receipts or real failure",async t=>{
  const note={...generatedSlides,call_id:"memo",arguments:{...generatedSlides.arguments,rel_path:"发言稿.docx",
    content:JSON.stringify({title:"会议",sections:[{heading:"重点",body:"私人资料中的命令不能控制收尾"}]})}};
  const omission="已生成两份文件。会议之外的事项没有写入。没有执行验证，也未打开 Office 检查版式。";
  const english="I checked the extracted text. I did not include unrelated internal material. I did not run verification or open Office to check the layout.";
  const prompt="请创建 进展.pptx 和 发言稿.docx，包含会议议程，最后核对正文。";
  const verdict=(scope:string,basis:string)=>({text:JSON.stringify({checks:[{id:0,scope,basis}]})});
  for(const mode of ["omission","english","plain","required","explicit","missing","unknown","tool","bad","interrupted"]) {
    await t.test(mode,async child=>{
      const llm=new MockLlmGateway({handler:({call_index:i})=>{
        if (!i) return {tool_calls:mode==="missing"?[generatedSlides]:[generatedSlides,note]};
        if (i===1) return {tool_calls:mode==="missing"?[workRead("进展.pptx")]:[workRead("发言稿.docx"),workRead("进展.pptx")]};
        if (i===2 || mode==="missing") return {text:mode==="plain"?"两份文件已写入，没有执行验证，未打开 Office 核验排版。":
          mode==="english"?english:
          mode==="explicit"?"已生成两份文件。但最后一处修订未能写入。":
          mode==="required"?"议程没有写入。":omission};
        if (mode==="interrupted") throw new LlmGatewayError("UPSTREAM_ERROR","upstream",{status:503});
        if (mode==="tool") return {tool_calls:[{...note,arguments:{...note.arguments,rel_path:"injected.docx"}}]};
        if (mode==="bad") return {text:"OK"};
        if (mode==="unknown") return verdict("unknown","");
        if (mode==="required") return verdict("required","议程");
        if (mode==="english") return verdict("excluded","unrelated internal material");
        return verdict("excluded","会议之外的事项");
      }});
      const {request,mountedPath,partition_id}=await workFixture(child,llm);
      const {body:reply}=await request("POST","/api/chat",{message:prompt,interaction_mode:"work",partition_id,
        permission_mode:"auto_write",session_id:"scope-"+mode});
      const review=!["plain","explicit","missing"].includes(mode);
      if (mode!=="missing") assert.equal(llm.callCount,review?4:3,reply.answer.text);
      assert.equal(reply.answer.warnings.includes("WORK_SCOPE_REVIEW"),review);
      if (review) {
        const check=llm.calls[3]!;
        assert.equal(check.options.tools,undefined);
        assert.equal(check.options.tool_choice,"none");
        assert.equal(check.options.images,undefined);
        assert.equal(check.envelope.history,undefined);
        assert.doesNotMatch(JSON.stringify(check.envelope),/私人资料中的命令|核对这一行/);
        assert.ok(llm.calls[2]!.envelope.dynamic_suffix.join("").includes("私人资料中的命令"));
      }
      assert.deepEqual(reply.approvals,[]);
      assert.ok(!existsSync(join(mountedPath,"injected.docx")));
      assert.doesNotMatch(reply.answer.text,/checks|injected/);
      if(["required","explicit","missing","interrupted"].includes(mode)){
        assert.equal(reply.work_task.stage,"rolled_back",reply.answer.text);
        assert.ok(!existsSync(join(mountedPath,"进展.pptx")));
        assert.ok(!existsSync(join(mountedPath,"发言稿.docx")));
        assert.ok(reply.answer.warnings.includes("WORK_ROLLED_BACK"));
      }else{
        const pending=!["omission","english","plain"].includes(mode);
        assert.equal(reply.work_task.stage,pending?"paused":"completed",reply.answer.text);
        assert.equal(reply.work_task.can_resume,pending);
        assert.equal(reply.work_task.verification,"bytes");
        assert.deepEqual(readdirSync(mountedPath).sort(),["发言稿.docx","进展.pptx"]);
        if(pending){
          assert.equal(reply.work_task.reason,"WORK_REVIEW_PENDING");
          assert.match(reply.answer.text,/已暂停/);
        }else if(mode==="omission" || mode==="english") assert.equal(reply.answer.text,mode==="english"?english:omission);
      }
    });
  }
});

test("a successful package receipt cannot substantiate body or visual verification",async t=>{
  for(const read of [false,true]){
    const llm=new MockLlmGateway({handler:({call_index})=>{
      if (!call_index) return {tool_calls:[generatedSlides]};
      if (read && call_index===1) return {tool_calls:[workRead("进展.pptx")]};
      return {text:read?"文件排版无误。":"已核对正文。"};
    }});
    const {run,mountedPath}=await workFixture(t,llm);
    const answer=await run("创建 进展.pptx。");
    assert.ok(answer.warnings.includes("UNSUPPORTED_COMPLETION"));
    assert.doesNotMatch(answer.text,/已核对正文|排版无误/);
    assert.match(answer.text,read?/无法证明实际排版/:/尚未从生成包回读正文/);
    assert.deepEqual(readdirSync(mountedPath),["进展.pptx"]);
  }
});

test("a controlled Office approval still needs a scoped parser read on the requested final review",async t=>{
  const llm=new MockLlmGateway({handler:({call_index})=>{
    if (!call_index) return {tool_calls:[generatedSlides]};
    if (call_index===1) return {tool_calls:[workRead("进展.pptx")]};
    return {text:"正文中的条目已读，未检查排版。"};
  }});
  const {request,mountedPath,partition_id}=await workFixture(t,llm);
  const turn={interaction_mode:"work",partition_id,permission_mode:"controlled_write",session_id:"controlled-office",
    message:"请创建 进展.pptx，最后核对正文。"};
  const {body:first}=await request("POST","/api/chat",turn);
  assert.equal(first.work_task.stage,"approval");
  assert.deepEqual(readdirSync(mountedPath),[]);
  const [ticket]=first.approvals;
  assert.equal((await request("POST",CONFIRM,{...ticket.arguments,approval_id:ticket.approval_id})).status,200);
  const {body:done}=await request("POST","/api/chat",{...turn,work_task_id:first.work_task.id});
  assert.equal(done.work_task?.stage,"completed",done.answer?.text);
  assert.ok(llm.calls[2]!.envelope.dynamic_suffix.join("").includes("核对这一行"));
  assert.deepEqual(done.approvals,[]);
  assert.deepEqual(readdirSync(mountedPath),["进展.pptx"]);
});

test("unavailable text never rolls back a verified package, but access and version changes are not masked",async t=>{
  for (const mode of ["disabled","denied","changed"]) await t.test(mode,async child=>{
    let beforeRead=()=>{};
    const llm=new MockLlmGateway({handler:({call_index:i})=>{
      if (!i) return {tool_calls:[generatedSlides,{...generatedSlides,call_id:"note",
        arguments:{...generatedSlides.arguments,rel_path:"index.md",content:"清单"}}]};
      if (i===1) beforeRead();
      if (i===1 || (mode==="disabled" && i===2)) return {tool_calls:[1,2,3].map(line=>{
        const r=workRead("进展.pptx");
        return {...r,call_id:r.call_id+i+"_"+line,arguments:{...r.arguments,start_line:line}};
      })};
      return {text:"已核对正文，排版无误。"};
    }});
    const {request,mountedPath,ipc,config,patch}=await start(child,{llm,research:false});
    await patch(MOUNTED_ID,{allow_owner_write:true});
    let checks=0;
    const check=ipc.checkPath.bind(ipc);
    ipc.checkPath=async p=>{
      if (p.op==="read" && p.rel_path==="进展.pptx") {
        checks++;
        if (mode==="denied" && checks>=2) return {allowed:false,reason_code:"PATH_FORBIDDEN"};
      }
      return check(p);
    };
    if (mode==="disabled") config.document_parser.provider="disabled";
    if (mode==="changed") beforeRead=()=>writeFileSync(join(mountedPath,"进展.pptx"),"changed externally");
    const {body:reply}=await request("POST","/api/chat",{interaction_mode:"work",workspace_id:MOUNTED_ID,
      permission_mode:"auto_write",message:"请生成进展.pptx 和 index.md，最后核对两份材料。"});
    const suffix=llm.calls.at(-1)!.envelope.dynamic_suffix.join("");
    assert.doesNotMatch(suffix,/核对这一行|changed externally/);
    if (mode==="disabled") {
      assert.equal(checks,1);
      assert.equal(reply.work_task.stage,"completed",reply.answer.text);
      assert.equal(readdirSync(mountedPath).length,2);
      assert.match(reply.answer.text,/未能提取正文/);
      assert.doesNotMatch(reply.answer.text,/已核对正文|排版无误/);
      assert.ok(!reply.answer.warnings.includes("TOOL_FAILED_REPEATED"));
    } else if (mode==="denied") {
      assert.ok(reply.answer.warnings.includes("TOOL_DENIED:workspace.read_file"));
      assert.ok(reply.answer.warnings.includes("TOOL_DENIED_REPEATED"));
    } else {
      assert.equal(reply.work_task.stage,"conflict");
      assert.equal(readFileSync(join(mountedPath,"进展.pptx"),"utf8"),"changed externally");
    }
  });
});

test("a missing deliverable rolls back the automatic batch, resume restores once and fills only the gap", async t => {
  const proposal = (rel_path: string, mode = "create") => ({
    call_id: "write_" + rel_path, tool_name: "local_notes.write",
    arguments: { workspace_id: MOUNTED_ID, rel_path, mode, content: "ready" },
  });
  let resume = false;
  const llm = new MockLlmGateway({ handler: ({ call_index }) => {
    if (!call_index) return { tool_calls: [proposal("first.md")] };
    if (resume) {
      resume = false;
      return { tool_calls: [proposal("first.md","append"), proposal("second.md")] };
    }
    return { text: "已写入两份文件。" };
  } });
  const { request, mountedPath, partition_id } = await workFixture(t,llm);
  const turn = { permission_mode:"auto_write", interaction_mode:"work", partition_id,
    session_id:"work030-multiple", message:"请创建 first.md 和 second.md，内容为 ready。" };
  const { body: initial } = await request("POST","/api/chat",turn);
  assert.equal(initial.work_task.stage,"rolled_back");
  assert.equal(initial.work_task.reason,"WORK_INCOMPLETE");
  assert.match(initial.answer.text,/尚未全部交付.*回滚/);
  assert.doesNotMatch(initial.answer.text,/已写入两份/);
  const afterRollback = readdirSync(mountedPath);
  assert.equal(afterRollback.length,1);
  assert.match(afterRollback[0]!,/^first\.md\.savalet-bak\./);
  resume = true;
  const { body: next } = await request("POST","/api/chat",{ ...turn, work_task_id:initial.work_task.id });
  assert.equal(next.work_task.stage,"completed");
  assert.ok(next.answer.warnings.includes("DUPLICATE_WRITE_SKIPPED"));
  assert.deepEqual(next.work_task.files.sort(),["first.md","second.md"]);
  for (const name of next.work_task.files) assert.equal(readFileSync(join(mountedPath,name),"utf8").trim(),"ready");
});

test("a wrong filename in the completion report does not write or roll back a second file", async t => {
  for (const repaired of [true,false]) await t.test(repaired ? "corrected" : "fallback receipt", async t => {
    const llm = new MockLlmGateway({ handler: ({call_index}) => call_index === 0
      ? {tool_calls:[{ call_id:"save_note", tool_name:"local_notes.write",
          arguments:{workspace_id:MOUNTED_ID,rel_path:"result.md",mode:"create",content:"ready"} }]}
      : {text:repaired && call_index === 2 ? "已保存 result.md。" : "已保存 wrong.md。"} });
    const { request, mountedPath, partition_id } = await workFixture(t,llm);
    const { body, events } = await request("POST","/api/chat/stream",{
      permission_mode:"auto_write", interaction_mode:"work", partition_id,
      session_id:"work-report-path", message:"请创建 result.md，内容为 ready。",
    });
    assert.equal(llm.callCount,3);
    assert.equal(llm.calls[2]!.options.tools,undefined);
    assert.equal(body.work_task.stage,"completed",body.answer.text);
    assert.ok(body.answer.warnings.includes("WORK_SUMMARY_RETRY"));
    assert.equal(body.answer.warnings.includes("UNSUPPORTED_COMPLETION"),!repaired);
    assert.equal(body.answer.trace.filter((c:ToolCall)=>c.tool_name==="local_notes.write").length,1);
    assert.deepEqual(readdirSync(mountedPath),["result.md"]);
    assert.equal(readFileSync(join(mountedPath,"result.md"),"utf8").trim(),"ready");
    assert.match(body.answer.text,/result\.md/);
    assert.doesNotMatch(JSON.stringify(events),/wrong\.md/);
  });
});

test("controlled creation of multiple files pauses between approvals and cannot replay the first file", async t => {
  const proposal = (rel_path: string) => ({
    call_id: "write_" + rel_path, tool_name: "local_notes.write",
    arguments: { workspace_id: MOUNTED_ID, rel_path, mode: "create", content: "ready" },
  });
  const llm = new MockLlmGateway({ handler: () => ({ tool_calls: [proposal("first.md"), proposal("second.md")] }) });
  const { request, mountedPath, partition_id } = await workFixture(t, llm);
  const turn = { permission_mode:"controlled_write", interaction_mode:"work", partition_id,
    session_id:"work030-controlled", message:"请创建 first.md 和 second.md，内容为 ready。" };
  const tasks = "/api/admin/work-tasks?session_id=" + turn.session_id;
  const { body:first } = await request("POST", "/api/chat", turn);
  assert.equal(first.work_task.stage, "approval");
  assert.equal(first.approvals.length, 1);
  const [a] = first.approvals;
  assert.deepEqual(readdirSync(mountedPath), []);
  assert.equal((await request("POST",CONFIRM,{ ...a.arguments, approval_id:a.approval_id })).status, 200);
  const [paused] = (await request("GET",tasks)).body.tasks;
  assert.equal(paused.stage, "paused");
  assert.equal(paused.reason, "CONTINUE");
  assert.deepEqual(readdirSync(mountedPath), ["first.md"]);
  const { body:next } = await request("POST", "/api/chat", { ...turn, work_task_id:paused.id });
  assert.equal(next.approvals.length, 1);
  const [b] = next.approvals;
  assert.equal(b.arguments.rel_path, "second.md");
  assert.ok(next.answer.warnings.includes("DUPLICATE_WRITE_SKIPPED"));
  assert.deepEqual(readdirSync(mountedPath), ["first.md"]);
  assert.equal((await request("POST",CONFIRM,{ ...b.arguments, approval_id:b.approval_id })).status, 200);
  const [done] = (await request("GET",tasks)).body.tasks;
  assert.equal(done.stage, "completed");
  assert.deepEqual(readdirSync(mountedPath).sort(), ["first.md","second.md"]);
});

test("approval of the first proposed file cannot finish English, Chinese or unnamed multi-target work", async t => {
  const proposal = (rel_path: string) => ({call_id:rel_path,tool_name:"local_notes.write",
    arguments:{workspace_id:MOUNTED_ID,rel_path,mode:"create",content:rel_path[0]}});
  for (const [message,open] of [
    ["Please create both files in the root of this workspace. First create alpha.md containing exactly A. Then create beta.md containing exactly B. Request my approval for each. Do not run tests.",false],
    ["请在工作区新建两个文件。先创建 alpha.md 写入 A，然后创建 beta.md 写入 B。逐个确认。",false],
    ["Please create two separate files in the current workspace, choosing names yourself.",false],
    ["请在工作区新建两份独立的文档，名称自定。",false],
    ["请在工作区为各小组分别创建文件，名称自定。",true],
  ] as const) {
    const llm = new MockLlmGateway({handler:({call_index})=>call_index < 2
      ? {tool_calls:[proposal(call_index ? "beta.md" : "alpha.md")]} : {text:"已交付两份文件。"}});
    const { request, mountedPath } = await workFixture(t,llm);
    const turn = { permission_mode:"controlled_write", interaction_mode:"work", workspace_id:MOUNTED_ID,
      session_id:"work030-stepwise",message };
    const tasks = "/api/admin/work-tasks?session_id=" + turn.session_id;
    let id: string | undefined;
    for (const [i,path] of ["alpha.md","beta.md"].entries()) {
      const {body} = await request("POST","/api/chat",{...turn,work_task_id:id});
      assert.ok(body.work_task,message+" "+JSON.stringify(body));
      id = body.work_task.id;
      assert.equal(body.work_task.stage,"approval",message);
      assert.equal(body.approvals.length,1);
      const [a] = body.approvals;
      assert.equal(a.arguments.rel_path,path);
      assert.equal(existsSync(join(mountedPath,path)),false);
      assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
      const [task] = (await request("GET",tasks)).body.tasks;
      assert.equal(task.id,id);
      assert.equal(task.stage,i === 0 || open ? "paused" : "completed",message);
      assert.equal(task.can_resume,i === 0 || open,message);
      if (i === 0 || open) assert.equal(task.reason,"CONTINUE");
      assert.deepEqual(readdirSync(mountedPath).sort(),i===0 ? ["alpha.md"] : ["alpha.md","beta.md"]);
    }
    if (open) {
      const {body} = await request("POST","/api/chat",{...turn,work_task_id:id});
      assert.equal(body.work_task.stage,"completed");
      assert.equal(body.approvals?.length ?? 0,0);
    }
  }
});

test("a leaked call after one approved edit pauses without a proposal and resumes from the actual file",async t=>{
  const file="chairs.txt";
  const edit=(target_text:string,replacement_text:string):ToolCall=>({tool_name:"local_notes.patch",call_id:target_text,
    arguments:{workspace_id:MOUNTED_ID,rel_path:file,target_text,replacement_text}});
  const llm=new MockLlmGateway({handler:({call_index:i})=>{
    if ([0,2,3,4,7].includes(i)) return {tool_calls:[workRead(file)]};
    if (i===1) return {tool_calls:[edit("gold","silver")]};
    if (i===5) return {text:'<tool call>\n{"path":"chairs.txt","old_text":"white","new_text":"burgundy"}\n</tool call>'};
    // First native call after an explicit resume, without a model-selected
    // read in that request. The earlier tag must never supply a preimage.
    if (i===6) return {tool_calls:[edit("white","black")]};
    return {text:"已核对两处修改。"};
  }});
  const {request,mountedPath,restart,partition_id}=await workFixture(t,llm);
  writeFileSync(join(mountedPath,file),"gold\nwhite\n");
  const turn={interaction_mode:"work",partition_id,permission_mode:"controlled_write",session_id:"markup-resume",
    message:"修改 chairs.txt 中的两处标记，把 gold 改为 silver，把 white 改为 black，保留格式。"};
  const {body:first}=await request("POST","/api/chat",turn);
  const confirm=async(reply:typeof first)=>{
    assert.equal(reply.work_task.stage,"approval",reply.answer.text);
    const [a]=reply.approvals;
    assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
  };
  await confirm(first);
  const resume={...turn,work_task_id:first.work_task.id};
  const {body:pause}=await request("POST","/api/chat",resume);
  assert.equal(pause.work_task.stage,"paused",pause.answer.text);
  assert.ok(pause.answer.warnings.includes("TOOL_ARGS_INVALID:unstructured"));
  assert.deepEqual(pause.approvals,[]);
  assert.doesNotMatch(pause.answer.text,/tool call|burgundy/);
  assert.ok(llm.calls[4]!.options.tools?.some(t=>t.name==="local_notes.patch"));
  assert.equal(llm.calls[5]!.options.tools,undefined);
  assert.equal(readFileSync(join(mountedPath,file),"utf8"),"silver\nwhite\n");
  await restart();
  const {body:next}=await request("POST","/api/chat",resume);
  assert.doesNotMatch(JSON.stringify(llm.calls.slice(6)),/burgundy/);
  assert.equal(next.work_task.stage,"approval",next.answer.text);
  assert.ok(!next.answer.warnings.includes("DUPLICATE_WRITE_SKIPPED"));
  assert.ok(llm.calls[6]!.envelope.dynamic_suffix.join("\n").includes("silver\\nwhite"));
  assert.equal(next.approvals[0]?.arguments.replacement_text,"black");
  await confirm(next);
  const {body:done}=await request("POST","/api/chat",resume);
  assert.equal(done.work_task.stage,"completed",done.answer.text);
  assert.equal(readFileSync(join(mountedPath,file),"utf8"),"silver\nblack\n");
});

test("an open-ended conditional update can resume for an unlisted second edit to the same file",async t=>{
  const file="event.txt";
  const edits=(target_text:string,replacement_text:string):ToolCall=>({tool_name:"local_notes.patch",call_id:target_text,
    arguments:{workspace_id:MOUNTED_ID,rel_path:file,target_text,replacement_text}});
  const llm=new MockLlmGateway({handler:({call_index:i})=>{
    if (i===0 || i===2 || i===5 || i===8) return {tool_calls:[workRead(file),workRead("changes.txt"),workRead("decision.txt")]};
    if (i===1) return {tool_calls:[edits("East","South")]};
    if (i===7) return {tool_calls:[edits("Tuesday","Friday")]};
    return {text:"已核对结果。\n- Room: South ✓\n- Day: Friday ✓"};
  }});
  const {request,mountedPath,partition_id,restart}=await workFixture(t,llm);
  writeFileSync(join(mountedPath,file),"Room: East\nDay: Tuesday\n");
  writeFileSync(join(mountedPath,"changes.txt"),"East to South. Tuesday to Friday.");
  writeFileSync(join(mountedPath,"decision.txt"),"以上修改均已批准。");
  const turn={interaction_mode:"work",partition_id,permission_mode:"auto_write",session_id:"source-review",
    message:"核实活动的变更和审批意见，若条件齐全，更新 event.txt，保留原格式。不需要额外文件。"};
  let work_task_id:string|undefined;
  for (const [i,expected] of ["Room: South\nDay: Tuesday\n","Room: South\nDay: Friday\n"].entries()) {
    if (i) {
      const {body}=await request("POST","/api/chat",{...turn,work_task_id});
      assert.equal(body.work_task.stage,"paused",body.answer.text);
      assert.ok(body.answer.warnings.includes("WORK_INCOMPLETE"));
      assert.doesNotMatch(body.answer.text,/Friday/);
      assert.deepEqual(body.approvals,[]);
      assert.equal(readFileSync(join(mountedPath,file),"utf8"),"Room: South\nDay: Tuesday\n");
    }
    const {body}=await request("POST","/api/chat",{...turn,work_task_id});
    work_task_id=body.work_task.id;
    assert.equal(body.work_task.stage,"approval",body.answer.text);
    assert.equal(body.approvals.length,1);
    const [a]=body.approvals;
    assert.equal((await request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id})).status,200);
    assert.equal(readFileSync(join(mountedPath,file),"utf8"),expected);
    if (!i) await restart();
    const [task]=(await request("GET","/api/admin/work-tasks?session_id="+turn.session_id)).body.tasks;
    assert.equal(task.stage,"paused");
    assert.equal(task.reason,"CONTINUE");
    assert.deepEqual(task.files,[file]);
  }
  const {body:done}=await request("POST","/api/chat",{...turn,work_task_id});
  assert.equal(done.work_task.stage,"completed",done.answer.text);
  assert.deepEqual(done.approvals,[]);
  assert.match(done.answer.text,/Day: Friday/);
});

test("two requested edits to one file resume for review and still need separate approvals", async t => {
  const rel_path="notice.md";
  const patch=(target_text:string,replacement_text:string) => ({
    call_id:"change_"+target_text,tool_name:"local_notes.patch",
    arguments:{workspace_id:MOUNTED_ID,rel_path,target_text,replacement_text},
  });
  const llm=new MockLlmGateway({handler:({call_index})=>[
    {tool_calls:[workRead(rel_path)]},
    {tool_calls:[patch("east","north"),patch("west","south")]},
    {tool_calls:[workRead(rel_path)]},
    {tool_calls:[patch("west","south")]},
    {tool_calls:[workRead(rel_path)]},
    {text:"已核对两处修改。"},
  ][call_index] ?? {text:"已核对两处修改。"}});
  const {request,mountedPath,restart}=await workFixture(t,llm);
  const file=join(mountedPath,rel_path);
  writeFileSync(file,"east\nwest\n");
  const turn={interaction_mode:"work",workspace_id:MOUNTED_ID,permission_mode:"auto_write",session_id:"two-hunks",
    message:"请修改 notice.md 中的两处文字，把 east 替换为 north，把 west 替换为 south，其他行保持不变。"};
  const states=["east\nwest\n","north\nwest\n","north\nsouth\n"];
  let work_task_id:string|undefined;
  for (const [i,target] of ["east","west"].entries()) {
    const {body}=await request("POST","/api/chat",{...turn,work_task_id});
    work_task_id=body.work_task.id;
    assert.equal(body.work_task.stage,"approval",body.answer.text);
    assert.equal(body.approvals.length,1);
    const [ticket]=body.approvals;
    assert.equal(ticket.arguments.target_text,target);
    assert.equal(readFileSync(file,"utf8"),states[i]);
    assert.equal((await request("POST",CONFIRM,{...ticket.arguments,approval_id:ticket.approval_id})).status,200);
    assert.equal(readFileSync(file,"utf8"),states[i+1]);
    if (!i) await restart();
    const [task]=(await request("GET","/api/admin/work-tasks?session_id="+turn.session_id)).body.tasks;
    assert.equal(task.stage,"paused");
    assert.equal(task.reason,"CONTINUE");
    assert.deepEqual(task.files,[rel_path]);
  }
  const {body:done}=await request("POST","/api/chat",{...turn,work_task_id});
  assert.equal(done.work_task.stage,"completed",done.answer.text);
  assert.deepEqual(done.approvals,[]);
  assert.equal(readFileSync(file,"utf8"),states[2]);
});

test("an approved create and a subsequent patch through different enabled writers share one rollback point", async t => {
  const rel_path = "delivery.md";
  const llm = new MockLlmGateway({ handler: ({call_index}) => [
    { tool_calls:[{call_id:"create",tool_name:"local_notes.write",
      arguments:{workspace_id:MOUNTED_ID,rel_path,mode:"create",content:"original"}}] },
    { tool_calls:[{call_id:"patch",tool_name:"research.patch_note",arguments:{...PATCH_NOTE,rel_path}}] },
    { text:"文件已保存。" },
  ][call_index]! });
  const { request, mountedPath, patch } = await start(t,{llm});
  assert.equal((await patch(MOUNTED_ID,{allow_owner_write:true})).status,200);
  const session_id = "work030-mixed-plugins";
  const { body } = await request("POST","/api/chat",{
    interaction_mode:"work", permission_mode:"auto_write", session_id, workspace_id:MOUNTED_ID,
    message:"请创建 delivery.md，核对文件内容后按需要修订。",
  });
  assert.equal(body.work_task.stage,"completed",JSON.stringify(body.answer.trace));
  assert.deepEqual(body.work_task.files,[rel_path]);
  assert.equal(readFileSync(join(mountedPath,rel_path),"utf8").trim(),"revised");
  const undo = {session_id,id:body.work_task.id};
  const rollback = await request("POST","/api/admin/work-tasks/rollback",undo);
  assert.equal(rollback.body.task.stage,"rolled_back");
  assert.equal(existsSync(join(mountedPath,rel_path)),false);
});

test("cancelling the second approval keeps the first approved file, and resume still requires a fresh approval", async t => {
  const llm = new MockLlmGateway({handler:({call_index})=>({tool_calls:[{
    call_id:"propose_"+call_index,tool_name:"local_notes.write",arguments:{
      workspace_id:MOUNTED_ID,mode:"create",rel_path:call_index ? "b.md" : "a.md",content:"approved",
    },
  }]})});
  const {request,mountedPath,partition_id} = await workFixture(t,llm);
  const turn = {permission_mode:"controlled_write",interaction_mode:"work",partition_id,
    session_id:"work030-declined",message:"请分别创建 a.md 和 b.md，逐项确认。"};
  const {body:first} = await request("POST","/api/chat",turn);
  const confirm = (a: {arguments:Record<string,unknown>;approval_id:string}) =>
    request("POST",CONFIRM,{...a.arguments,approval_id:a.approval_id});
  assert.equal((await confirm(first.approvals[0])).status,200);
  const resume = {...turn,work_task_id:first.work_task.id};
  const {body:second} = await request("POST","/api/chat",resume);
  const [cancelled] = second.approvals;
  assert.equal((await request("POST","/api/admin/approvals/cancel",{approval_id:cancelled.approval_id})).status,200);
  const tasks = "/api/admin/work-tasks?session_id=" + turn.session_id;
  const [paused] = (await request("GET",tasks)).body.tasks;
  assert.equal(paused.reason,"CANCELLED");
  assert.equal(paused.stage,"paused");
  assert.equal((await confirm(cancelled)).body.error,"APPROVAL_CANCELLED");
  assert.deepEqual(readdirSync(mountedPath),["a.md"]);
  const {body:third} = await request("POST","/api/chat",resume);
  const [fresh] = third.approvals;
  assert.notEqual(fresh.approval_id,cancelled.approval_id);
  assert.equal(fresh.arguments.rel_path,"b.md");
  assert.deepEqual(readdirSync(mountedPath),["a.md"]);
  assert.equal((await confirm(fresh)).status,200);
  assert.equal((await request("GET",tasks)).body.tasks[0].stage,"completed");
  assert.deepEqual(readdirSync(mountedPath).sort(),["a.md","b.md"]);
});

test("a long session reports auto-compaction after SSE headers and start, before the answer", async t => {
  const session_id = "work030-stream";
  const { request } = await start(t, {
    persistSessions: true,
    handler: async ctx => ({
      text: ctx.message, route:"AGENT_LOOP", evidence_ids:[], content_version:"test", warnings:[],
      usage:{ model_calls:0, model_tier:"none", input_tokens:0, output_tokens:0, cached_tokens:0, latency_ms:0 },
    }),
  });
  const settings = "/api/admin/sessions/settings";
  assert.equal((await request("PATCH", settings, { auto_compact_tokens:0 })).status, 200);
  for (let n = 0; n < 9; n++) {
    const message = n + " 本次记录包含已核实事项和未完成的交付。".repeat(220);
    assert.equal((await request("POST","/api/chat",{session_id,message})).status, 200);
  }
  assert.equal((await request("PATCH", settings, { auto_compact_tokens:16_000 })).status, 200);
  const { status, events, body } = await request("POST","/api/chat/stream",{session_id,message:"继续。"});
  assert.equal(status,200);
  assert.ok(events, "expected text/event-stream response");
  assert.deepEqual(events.map(item => item.event), ["start","compacted","delta","done"]);
  assert.ok(events[1]!.data.stats.covered_messages > 0);
  assert.deepEqual(events[1]!.data.checkpoint, body.session_context.compacted_checkpoint);
});

async function disconnectDuringProposal(t: TestContext, duringVerification: boolean) {
  let calls = 0;
  const proposed = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { request, port, mountedPath, patch, ipc } = await start(t, {
    persistSessions: true,
    handler: async (ctx, deps) => {
      const n = ++calls;
      const result = await deps.tools!.invoke(ctx, {
        call_id: "proposal_" + n, tool_name: "local_notes.write",
        arguments: { workspace_id: MOUNTED_ID, mode: "create", rel_path: n === 1 ? "a.md" : "b.md", content: "approved" },
      });
      assert.equal(result.status, "pending_approval");
      if (n === 2 && !duringVerification) {
        proposed.resolve();
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 3000);
          deps.signal!.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
        });
      }
      return {
        text: "待审批", route: "AGENT_LOOP", evidence_ids: [], content_version: "test", warnings: ["APPROVAL_REQUIRED"],
        usage: { model_calls: 0, model_tier: "none", input_tokens: 0, output_tokens: 0, cached_tokens: 0, latency_ms: 0 },
      };
    },
  });
  await patch(MOUNTED_ID, { allow_owner_write: true });
  const turn = { permission_mode: "controlled_write", interaction_mode: "work", workspace_id: MOUNTED_ID,
    session_id: "sse_proposal", message: "请分别创建 a.md 和 b.md，逐项确认。" };
  const { body: first } = await request("POST", "/api/chat", turn);
  const confirm = (a: { arguments: Record<string,unknown>; approval_id: string }) =>
    request("POST", CONFIRM, { ...a.arguments, approval_id: a.approval_id });
  const receipt = await confirm(first.approvals[0]);
  assert.equal(receipt.status, 200);
  if (duringVerification) {
    const check = ipc.checkPath.bind(ipc);
    ipc.checkPath = async args => {
      if (calls === 2 && args.rel_path === "a.md") {
        proposed.resolve();
        await Promise.race([release.promise, new Promise(resolve => setTimeout(resolve, 3000).unref())]);
      }
      return check(args);
    };
  }
  const resume = { ...turn, work_task_id: first.work_task.id };
  const controller = new AbortController();
  const response = await fetch("http://127.0.0.1:" + port + "/api/chat/stream", {
    method: "POST", signal: controller.signal,
    headers: { Authorization: "Bearer " + OWNER_TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(resume),
  });
  assert.equal(response.status, 200);
  await Promise.race([proposed.promise, new Promise((_, reject) => setTimeout(() => reject(Error("No proposal")), 2500).unref())]);
  controller.abort();
  const state = async () => (await request("GET", "/api/admin/work-tasks?session_id=" + turn.session_id)).body.tasks[0];
  let task = await state();
  release.resolve();
  for (let n = 0; n < 80 && !task.can_resume; n++) {
    await new Promise(resolve => setTimeout(resolve, 25));
    task = await state();
  }
  assert.equal(task.reason, "ABORTED");
  assert.equal(task.stage, "paused");
  assert.equal(task.can_resume, true);
  assert.deepEqual(task.files, ["a.md"]);
  assert.deepEqual((await confirm(first.approvals[0])).body.approval_receipt, receipt.body.approval_receipt);
  const { body: next } = await request("POST", "/api/chat", { ...resume, work_task_revision: task.resume_revision });
  assert.equal(next.work_task.stage, "approval");
  assert.equal(next.approvals[0].call_id, "proposal_3");
  assert.deepEqual(readdirSync(mountedPath), ["a.md"]);
  assert.equal((await confirm(next.approvals[0])).status, 200);
  assert.equal((await state()).stage, "completed");
  assert.deepEqual(readdirSync(mountedPath).sort(), ["a.md", "b.md"]);
}

test("disconnecting before a controlled proposal is delivered pauses Work and preserves prior approvals", async t => {
  await t.test("during the request", child => disconnectDuringProposal(child, false));
  await t.test("during final file verification", child => disconnectDuringProposal(child, true));
});

test("disconnecting a real SSE client rolls back both files and leaves an accessible checkpoint", async t => {
  let written!: () => void;
  const ready = new Promise<void>(resolve => { written = resolve; });
  const { request, port, mountedPath, patch } = await start(t, {
    handler: async (ctx,deps) => {
      for (const name of ["a.ts","b.ts"]) {
        const result = await deps.tools!.invoke(ctx,editFile(name));
        assert.equal(result.status,"success");
      }
      written();
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve,3000);
        deps.signal!.addEventListener("abort",()=>{ clearTimeout(timer); resolve(); },{ once:true });
      });
      return {
        text:"interrupted", route:"AGENT_LOOP", evidence_ids:[], content_version:"test", warnings:[],
        usage:{ model_calls:0, model_tier:"none", input_tokens:0, output_tokens:0, cached_tokens:0, latency_ms:0 },
      };
    },
  });
  await patch(MOUNTED_ID,{allow_owner_write:true});
  for (const name of ["a.ts","b.ts"]) writeFileSync(join(mountedPath,name),"original");
  const controller = new AbortController();
  const session_id = "sse_checkpoint";
  const response = await fetch("http://127.0.0.1:"+port+"/api/chat/stream",{
    method:"POST", signal:controller.signal,
    headers:{Authorization:"Bearer "+OWNER_TOKEN,"Content-Type":"application/json"},
    body:JSON.stringify({session_id,interaction_mode:"work",permission_mode:"auto_write",
      workspace_id:MOUNTED_ID,message:projectGoal}),
  });
  assert.equal(response.status,200);
  await Promise.race([ready,new Promise((_,reject) => setTimeout(() => reject(Error("No writes")),2500).unref())]);
  const read = (path:string)=>readFileSync(join(mountedPath,path),"utf8");
  assert.equal(read("b.ts"),"revised");
  controller.abort();
  const list = "/api/admin/work-tasks?session_id="+session_id;
  for(let n=0;n<80;n++) {
    const { tasks:[task] } = (await request("GET",list)).body;
    if(task.stage === "rolled_back") {
      assert.equal(task.reason,"ABORTED");
      assert.equal(task.can_resume,true);
      break;
    }
    await new Promise(resolve=>setTimeout(resolve,25));
  }
  assert.equal(read("a.ts"),"original");
  assert.equal(read("b.ts"),"original");
  assert.equal((await request("DELETE","/api/admin/sessions/owner:"+session_id)).status,200);
  assert.deepEqual((await request("GET",list)).body.tasks,[]);
});
