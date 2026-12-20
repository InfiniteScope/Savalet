import assert from "node:assert/strict";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, parse, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import {
  createMockSavaletdClient, type RequestContext, type SecurityCheckPathParams, type ToolCall, type ToolResult, type WorkspaceRegisterParams,
} from "@savalet/contracts";
import { LlmGatewayError, MockLlmGateway } from "@savalet/llm-gateway";
import { ToolRuntime } from "@savalet/tool-runtime";
import { createSavaletServer, normalizeAppConfig, parseConfigYaml, type SavaletServerOptions } from "./index.ts";
import { createWorkspaceTools } from "./workspace-tools.ts";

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
  const server = await createSavaletServer({
    config, ipc, cwd, config_path: localYaml, env: { SAVALET_OWNER_TOKEN: OWNER_TOKEN },
    knowledge_org_path: join(cwd, "data", "knowledge-org.json"),
    ...(options.persistSessions ? { sessions_dir: join(cwd, "sessions") } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.handler ? { handler: options.handler } : {}),
    ...(options.llm ? { llm: options.llm } : {}),
  });
  t.after(async () => {
    await server.close();
    rmSync(cwd, { recursive: true, force: true });
  });
  const { port } = await server.listen(0, "127.0.0.1");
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
    cwd, mountedPath, localYaml, config, server, ipc, live, changes, request, root, port,
    patch: (id: string, value: unknown, owner = true) => request("PATCH", `${WORKSPACES}/${id}`, value, owner),
    persisted: () => normalizeAppConfig(parseConfigYaml(readFileSync(localYaml, "utf8"))).workspaces,
  };
}

const PATCH_NOTE = {
  workspace_id: MOUNTED_ID, scope: "ws:mounted", rel_path: "research.md",
  target_text: "original", replacement_text: "revised",
};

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
      const guidance = async (owner: boolean, partitionId?: string) => {
        const before = llm.calls.length;
        const response = await request("POST", "/api/chat", { message, partition_id: partitionId }, owner);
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
  assert.equal((await run("secret.csv")).status,"denied");
  assert.equal((await run("../b.csv")).status,"denied");
  assert.equal((await run("b.csv",{...ctx,viewer:{...ctx.viewer,role:"guest"}})).status,"denied");
  assert.equal((await run("b.csv",{...ctx,location:{kind:"local",workspace_id:"another"}})).status,"denied");
  assert.equal((await run("b.csv",{...ctx,viewer:{...ctx.viewer,visible_scopes:[]}})).status,"denied");
});

async function workFixture(t: TestContext, llm: MockLlmGateway) {
  const { request, mountedPath, patch } = await start(t, { llm, research: false });
  await patch(MOUNTED_ID, { allow_owner_write: true });
  const { body: { partitions } } = await request("GET", "/api/admin/knowledge-org");
  const partition_id = partitions.find((p: { scope: string }) => p.scope === "ws:mounted").id;
  const run = async (message: string) => (await request("POST", "/api/chat", {
    interaction_mode: "work", partition_id, permission_mode: "auto_write", message,
  })).body.answer;
  return { run, mountedPath, request, partition_id };
}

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
