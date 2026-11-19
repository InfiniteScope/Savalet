import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  Answer,
  SavaletdClient,
  SecurityCheckPathParams,
  UserProfileEntry,
  UserProfileExport,
} from "@savalet/contracts";
import { createMockSavaletdClient } from "@savalet/contracts";
import {
  createOrchestratorDeps,
  createPluginRuntime,
  normalizeAppConfig,
  type SavaletAppConfig,
} from "@savalet/app-server";
import { executeApprovedNoteWrite } from "@savalet/plugin-local-notes";
import {
  APP_CLI_NAME,
  CliError,
  CLI_VERSION,
  createHttpAdminProfileClient,
  parseCliArgs,
  runCli,
  type AdminProfileClient,
  type CliIo,
  type CliRuntime,
} from "./index.ts";

function answer(text = "CLI 回答", route: Answer["route"] = "DIRECT_QUERY"): Answer {
  return {
    text,
    route,
    evidence_ids: [],
    content_version: "test",
    warnings: [],
    usage: {
      model_calls: 0,
      model_tier: "none",
      input_tokens: 0,
      output_tokens: 0,
      cached_tokens: 0,
      latency_ms: 1,
    },
  };
}

function makeConfig(notesRoot: string): SavaletAppConfig {
  return normalizeAppConfig(
    {
      server: { host: "127.0.0.1", port: 8787 },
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
          visibility: "ws:notes",
          allow_owner_write: true,
        },
      ],
      plugins: {
        "blog-public": { enabled: true },
        "local-notes": { enabled: true },
      },
      local_admin: { enabled: true },
    },
    { SAVALET_OWNER_TOKEN: "token" },
  );
}

function makeIo(confirmAnswer = false): CliIo & { outLines: string[]; errLines: string[] } {
  const outLines: string[] = [];
  const errLines: string[] = [];
  return {
    outLines,
    errLines,
    out: (line) => outLines.push(line),
    err: (line) => errLines.push(line),
    confirm: async () => confirmAnswer,
  };
}

function makeAdmin(overrides: Partial<AdminProfileClient> = {}): AdminProfileClient & {
  calls: string[];
} {
  const calls: string[] = [];
  const entry: UserProfileEntry = {
    entry_id: "up_1",
    user_id: "owner",
    scope: "ws:notes",
    category: "communication",
    key: "style",
    value: "简洁条目",
    status: "draft",
    origin: "inferred",
    confidence: 0.7,
    evidence: { source_session_id: "ses_1", excerpt: "用简洁条目" },
    created_at: "2026-11-18T00:00:00Z",
    updated_at: "2026-11-18T00:00:00Z",
    visibility: "owner-private",
  };
  const exportData: UserProfileExport = {
    schema_version: "savalet.user_profile.v1",
    exported_at: "2026-11-18T00:00:00Z",
    user_id: "owner",
    scope_filter: ["ws:notes"],
    include_drafts: true,
    entries: [entry],
    markdown_snippet: "# 用户画像\n\n- 简洁条目\n",
  };
  return {
    calls,
    async list(filter) {
      calls.push(`list:${filter.status ?? "all"}:${filter.scope ?? "all"}`);
      return [entry];
    },
    async confirm(id) {
      calls.push(`confirm:${id}`);
      return { ...entry, status: "active" };
    },
    async reject(id) {
      calls.push(`reject:${id}`);
      return { ...entry, status: "rejected" };
    },
    async exportProfile(options) {
      calls.push(`export:${options.scope_filter?.join(",") ?? "all"}:${options.include_drafts}`);
      return exportData;
    },
    ...overrides,
  };
}

async function makeRuntime(
  options: {
    notesRoot: string;
    ipc?: SavaletdClient;
    handler?: CliRuntime["handle"];
    admin?: AdminProfileClient;
    io?: CliIo & { outLines: string[]; errLines: string[] };
    serve?: () => Promise<void>;
    noteWriter?: typeof executeApprovedNoteWrite;
  },
): Promise<CliRuntime & { outLines: string[]; errLines: string[] }> {
  const io = options.io ?? makeIo();
  const config = makeConfig(options.notesRoot);
  const ipc = options.ipc ?? createMockSavaletdClient();
  const pluginRuntime = await createPluginRuntime(config, ipc, {});
  const deps = createOrchestratorDeps(config, ipc, pluginRuntime);
  return {
    config,
    ipc,
    plugin_runtime: pluginRuntime,
    deps,
    admin: options.admin ?? makeAdmin(),
    io,
    handle: options.handler ?? (async () => answer()),
    note_writer: options.noteWriter ?? executeApprovedNoteWrite,
    serve: options.serve ?? (async () => {}),
    cwd: options.notesRoot,
    outLines: io.outLines,
    errLines: io.errLines,
  };
}

test("CLI parses scan, ask and profile arguments", () => {
  const scan = parseCliArgs(["scan", "--workspace", "ws_notes", "--full", "--config", "x.yaml"]);
  assert.equal(scan.command, "scan");
  assert.equal(scan.values.workspace, "ws_notes");
  assert.equal(scan.values.full, true);
  assert.equal(scan.config_path, "x.yaml");

  const ask = parseCliArgs(["ask", "最近", "更新了哪些文章？", "--workspace", "ws_notes"]);
  assert.equal(ask.command, "ask");
  assert.deepEqual(ask.positionals.slice(1), ["最近", "更新了哪些文章？"]);

  const profile = parseCliArgs(["profile", "list", "--status", "draft", "--scope", "ws:notes"]);
  assert.equal(profile.command, "profile");
  assert.equal(profile.positionals[1], "list");
  assert.equal(profile.values.status, "draft");

  assert.throws(() => parseCliArgs(["scan", "--unknown"]), (error: unknown) => {
    assert.ok(error instanceof CliError);
    assert.equal(error.exit_code, 2);
    return true;
  });
});

test("CLI version and help do not require a running server", async () => {
  const helpIo = makeIo();
  const runtime = await makeRuntime({ notesRoot: mkdtempSync(join(tmpdir(), "savalet-cli-")), io: helpIo });
  assert.equal(await runCli(["--version"], undefined), 0);
  assert.equal(await runCli(["--help"], runtime), 0);
  assert.match(helpIo.outLines.join("\n"), /savalet scan/);
  assert.match(helpIo.outLines.join("\n"), /SAVALET_OWNER_TOKEN/);
  assert.equal(await runCli(["--version"], runtime), 0);
  assert.match(helpIo.outLines.join("\n"), new RegExp(`${APP_CLI_NAME} ${CLI_VERSION}`));
});

test("scan calls IPC for configured workspaces and reports counts", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-cli-"));
  t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
  const scanned: string[] = [];
  const ipc: SavaletdClient = {
    ...createMockSavaletdClient(),
    async scanWorkspace(params) {
      scanned.push(`${params.workspace_id}:${params.mode}`);
      return { scanned_files: 3, changes_count: 1, dirty_dirs: ["notes/"] };
    },
  };
  const runtime = await makeRuntime({ notesRoot, ipc });
  const code = await runCli(["scan", "--workspace", "ws_notes", "--full"], runtime);
  assert.equal(code, 0);
  assert.deepEqual(scanned, ["ws_notes:full"]);
  assert.match(runtime.outLines.join("\n"), /已扫描 ws_notes：3 个文件，1 个变更/);

  const unknown = await runCli(["scan", "--workspace", "ws_missing"], runtime);
  assert.equal(unknown, 2);
  assert.match(runtime.errLines.join("\n"), /未知工作区/);
});

test("ask builds an owner context and prints route, usage and answer", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-cli-"));
  t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
  let captured: { role: string; scopes: string[]; workspace?: string } | undefined;
  const runtime = await makeRuntime({
    notesRoot,
    handler: async (ctx) => {
      captured = {
        role: ctx.viewer.role,
        scopes: ctx.viewer.visible_scopes,
        ...(ctx.location.workspace_id ? { workspace: ctx.location.workspace_id } : {}),
      };
      return answer("Tarjan 使用 dfn/low。", "LOCAL_RAG");
    },
  });
  const code = await runCli(["ask", "Tarjan 是什么？", "--workspace", "ws_notes"], runtime);
  assert.equal(code, 0);
  assert.deepEqual(captured?.role, "owner");
  assert.ok(captured?.scopes.includes("ws:notes"));
  assert.equal(captured?.workspace, "ws_notes");
  assert.match(runtime.outLines.join("\n"), /路由：LOCAL_RAG/);
  assert.match(runtime.outLines.join("\n"), /Tarjan 使用 dfn\/low/);
});

test("ask declines unconfirmed note writes and never touches disk", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-cli-"));
  t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
  const io = makeIo(false);
  const runtime = await makeRuntime({
    notesRoot,
    io,
    handler: async (ctx, deps) => {
      const result = await deps.tools.invoke(ctx, {
        call_id: "call_note",
        tool_name: "local_notes.write",
        arguments: {
          workspace_id: "ws_notes",
          scope: "ws:notes",
          rel_path: "notes/declined.md",
          content: "不应落盘",
        },
      });
      assert.equal(result.status, "pending_approval");
      return { ...answer("需要确认"), warnings: ["APPROVAL_REQUIRED"] };
    },
  });
  const code = await runCli(["ask", "记一条笔记"], runtime);
  assert.equal(code, 0);
  assert.match(runtime.outLines.join("\n"), /已取消写入/);
  assert.throws(() => readFileSync(join(notesRoot, "notes/declined.md")));
});

test("ask writes a note only after explicit confirmation and checkPath", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-cli-"));
  t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
  const calls: SecurityCheckPathParams[] = [];
  const base = createMockSavaletdClient();
  const ipc: SavaletdClient = {
    ...base,
    async checkPath(params) {
      calls.push(params);
      return base.checkPath(params);
    },
  };
  const io = makeIo(true);
  const runtime = await makeRuntime({
    notesRoot,
    ipc,
    io,
    handler: async (ctx, deps) => {
      const result = await deps.tools.invoke(ctx, {
        call_id: "call_note",
        tool_name: "local_notes.write",
        arguments: {
          workspace_id: "ws_notes",
          scope: "ws:notes",
          rel_path: "notes/approved.md",
          content: "# 已确认\n",
          mode: "create",
        },
      });
      assert.equal(result.status, "pending_approval");
      return { ...answer("需要确认"), warnings: ["APPROVAL_REQUIRED"] };
    },
  });
  const code = await runCli(["ask", "记一条笔记"], runtime);
  assert.equal(code, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.op, "write_note");
  assert.equal(readFileSync(join(notesRoot, "notes/approved.md"), "utf8"), "# 已确认\n");
  assert.match(runtime.outLines.join("\n"), /已写入 notes\/approved\.md/);
});

test("profile list, confirm, reject and export call the admin client", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-cli-"));
  t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
  const admin = makeAdmin();
  const runtime = await makeRuntime({ notesRoot, admin });

  assert.equal(await runCli(["profile", "list", "--status", "draft"], runtime), 0);
  assert.match(runtime.outLines.join("\n"), /\[draft\] ws:notes/);
  assert.equal(await runCli(["profile", "confirm", "--id", "up_1"], runtime), 0);
  assert.match(runtime.outLines.join("\n"), /已确认 up_1/);
  assert.equal(await runCli(["profile", "reject", "--id", "up_1"], runtime), 0);
  assert.match(runtime.outLines.join("\n"), /已驳回 up_1/);
  assert.equal(await runCli(["profile", "export", "--format", "md"], runtime), 0);
  assert.match(runtime.outLines.join("\n"), /# 用户画像/);
  assert.deepEqual(admin.calls, [
    "list:draft:all",
    "confirm:up_1",
    "reject:up_1",
    "export:all:true",
  ]);

  const missingId = await runCli(["profile", "confirm"], runtime);
  assert.equal(missingId, 2);
});

test("profile export rejects scopes outside owner visibility", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-cli-"));
  t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
  const runtime = await makeRuntime({ notesRoot });
  const code = await runCli(["profile", "export", "--scope", "ws:secret"], runtime);
  assert.equal(code, 2);
  assert.match(runtime.errLines.join("\n"), /超出当前主人可见范围/);
});

test("profile commands surface missing owner token as a clear error", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-cli-"));
  t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
  const runtime = await makeRuntime({
    notesRoot,
    admin: {
      async list() {
        throw new CliError("AUTH_REQUIRED", "缺少主人 Token：请设置环境变量 SAVALET_OWNER_TOKEN");
      },
      async confirm() {
        throw new CliError("AUTH_REQUIRED", "缺少主人 Token");
      },
      async reject() {
        throw new CliError("AUTH_REQUIRED", "缺少主人 Token");
      },
      async exportProfile() {
        throw new CliError("AUTH_REQUIRED", "缺少主人 Token");
      },
    },
  });
  const code = await runCli(["profile", "list"], runtime);
  assert.equal(code, 1);
  assert.match(runtime.errLines.join("\n"), /SAVALET_OWNER_TOKEN/);
});

test("serve delegates to the injected server launcher", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-cli-"));
  t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
  let served = false;
  const runtime = await makeRuntime({
    notesRoot,
    serve: async () => {
      served = true;
    },
  });
  assert.equal(await runCli(["serve"], runtime), 0);
  assert.equal(served, true);
});

test("admin HTTP client refuses non-loopback hosts and sends bearer token", async () => {
  assert.throws(
    () =>
      createHttpAdminProfileClient({
        base_url: "https://remote.example.com:8787",
        token: "token",
      }),
    /回环地址/,
  );

  let capturedUrl = "";
  let capturedAuth = "";
  const client = createHttpAdminProfileClient({
    base_url: "http://127.0.0.1:8787",
    token: "secret-token",
    fetch_impl: (async (input, init) => {
      capturedUrl = String(input);
      capturedAuth = String((init?.headers as Record<string, string> | undefined)?.Authorization);
      return new Response(JSON.stringify({ entries: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }) as typeof fetch,
  });
  const entries = await client.list({ status: "draft" });
  assert.deepEqual(entries, []);
  assert.match(capturedUrl, /\/api\/admin\/profile\?status=draft/);
  assert.equal(capturedAuth, "Bearer secret-token");

  const noToken = createHttpAdminProfileClient({
    base_url: "http://127.0.0.1:8787",
    token: null,
  });
  await assert.rejects(() => noToken.list({}), /SAVALET_OWNER_TOKEN/);
});

test("default CLI runtime builds plugin tools and applies config", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-cli-"));
  t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
  const runtime = await makeRuntime({ notesRoot });
  assert.equal(runtime.plugin_runtime.tools.has("blog.search"), true);
  assert.equal(runtime.plugin_runtime.tools.has("local_notes.write"), true);
  assert.equal(runtime.config.workspaces.length, 2);
  assert.equal(
    runtime.config.workspaces.find((workspace) => workspace.id === "ws_notes")
      ?.allow_owner_write,
    true,
  );
});
