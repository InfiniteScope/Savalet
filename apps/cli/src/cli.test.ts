import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
  createCorpusProfileService,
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
import {
  INTEGRATE_SKILL_PATH,
  INTEGRATE_TARGETS,
  checkIntegrationFiles,
  cliInvocation,
  integrationPaths,
  normalizeMcpHttpEndpoint,
} from "./integrate.ts";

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
  const deps = createOrchestratorDeps(ipc, pluginRuntime);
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

test("CLI integrate emits valid MCP snippets for every supported harness", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-cli-"));
  t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
  const runtime = await makeRuntime({ notesRoot });
  const entry = fileURLToPath(new URL("../../mcp-server/src/main.ts", import.meta.url));

  for (const target of INTEGRATE_TARGETS) {
    runtime.outLines.length = 0;
    runtime.errLines.length = 0;
    const code = await runCli(["integrate", target, "--format", "json"], runtime);
    assert.equal(code, 0);
    const output = JSON.parse(runtime.outLines.join("\n")) as {
      skill_path: string;
      transport: string;
      snippets: Array<{ target: string; config: string; config_format: string }>;
    };
    assert.equal(output.skill_path, integrationPaths(import.meta.url).skill);
    assert.equal(output.transport, "stdio");
    assert.equal(output.snippets.length, 1);
    const snippet = output.snippets[0]!;
    assert.equal(snippet.target, target);
    assert.ok(snippet.config.includes(JSON.stringify(process.execPath)));
    assert.ok(snippet.config.includes(JSON.stringify(entry)));
    if (snippet.config_format === "json") {
      const config = JSON.parse(snippet.config);
      const service = config.mcpServers?.savalet ?? config.mcp.servers.savalet;
      if (target !== "opencode") {
        assert.equal(service.command, process.execPath);
        assert.deepEqual(service.args, [entry]);
      }
    } else {
      assert.ok(snippet.config.includes(JSON.stringify([entry])));
    }
    if (target === "zcode") {
      const zcode = JSON.parse(snippet.config);
      assert.equal(zcode.mcp.servers.savalet.command, process.execPath);
      assert.equal(zcode.mcpServers, undefined);
    }
    if (target === "copilot-cli") {
      const service = JSON.parse(snippet.config).mcpServers.savalet;
      assert.equal(service.type, "local");
      assert.deepEqual(service.tools, ["*"]);
    }
    if (target === "opencode") {
      const mcp = JSON.parse(snippet.config).mcp;
      assert.deepEqual(mcp.servers.savalet.command, [process.execPath, entry]);
      assert.equal(mcp.savalet, undefined);
    }
    if (target === "deepseek-harness") {
      assert.match(snippet.config, /dsh-mcp-client/);
      assert.match(snippet.config, /transport: stdio/);
      assert.doesNotMatch(snippet.config, /customSkillDirs/);
    }
    assert.ok(!snippet.config.includes(".env.local"));
    assert.ok(!/sk-[A-Za-z0-9]{12,}/.test(snippet.config));
  }

  runtime.outLines.length = 0;
  assert.equal(await runCli(["integrate", "all", "--format", "json"], runtime), 0);
  const all = JSON.parse(runtime.outLines.join("\n")) as { snippets: unknown[] };
  assert.equal(all.snippets.length, INTEGRATE_TARGETS.length);

  // 缺省 target 等价于 all；text 格式包含每个 Harness 的配置块与技能提示。
  runtime.outLines.length = 0;
  assert.equal(await runCli(["integrate"], runtime), 0);
  const text = runtime.outLines.join("\n");
  assert.match(text, /OpenCode -> opencode\.json/);
  assert.match(text, /Codex -> ~\/\.codex\/config\.toml/);
  assert.ok(text.includes(join(INTEGRATE_SKILL_PATH)));
  assert.match(text, /授权失败时不会改读本地索引/);
  assert.doesNotMatch(text, /自动复用|savalet-mcp\.cmd|SAVALET_OWNER_TOKEN/);
});

test("CLI integrate resolves paths relative to the module and reports missing resources independently", t => {
  const root = mkdtempSync(join(tmpdir(), "Savalet 展览 O'Brien "));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = integrationPaths(pathToFileURL(join(root, "apps/cli/src/integrate.ts")).href);
  const packed = integrationPaths(pathToFileURL(join(root, "scripts/chunk-xyz.mjs")).href);
  assert.equal(source.mcp, join(root, "apps/mcp-server/src/main.ts"));
  assert.equal(packed.mcp, join(root, "apps/mcp-server/src/main.mjs"));
  assert.equal(packed.cli, join(root, "apps/cli/src/main.mjs"));
  assert.equal(packed.skill, join(root, "skills/savalet-context/SKILL.md"));
  assert.deepEqual(integrationPaths(pathToFileURL(packed.cli).href), packed);
  assert.throws(() => checkIntegrationFiles("stdio", packed), /MCP 文件不可用/);
  assert.throws(() => checkIntegrationFiles("cli-skill", packed), /技能文件不可用/);
  assert.doesNotThrow(() => checkIntegrationFiles("http", packed));
  assert.doesNotThrow(() => checkIntegrationFiles("stdio", { ...packed, mcp: fileURLToPath(import.meta.url) }));
  assert.equal(cliInvocation("Node 文件", "O'Brien", "win32"), "& 'Node 文件' 'O''Brien'");
  assert.equal(cliInvocation("Node 文件", "O'Brien", "linux"), "'Node 文件' 'O'\"'\"'Brien'");
});

test("CLI integrate HTTP mode uses the /mcp endpoint and token placeholder only", async (t) => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-cli-"));
  t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
  const runtime = await makeRuntime({ notesRoot });

  const code = await runCli(
    ["integrate", "claude-code", "--transport", "http", "--url", "http://127.0.0.1:8787", "--format", "json"],
    runtime,
  );
  assert.equal(code, 0);
  const output = JSON.parse(runtime.outLines.join("\n")) as {
    snippets: Array<{ config: string; notes: string[] }>;
  };
  const snippet = output.snippets[0]!;
  const config = JSON.parse(snippet.config) as {
    mcpServers: { savalet: { type: string; url: string; headers: Record<string, string> } };
  };
  assert.equal(config.mcpServers.savalet.type, "http");
  assert.equal(config.mcpServers.savalet.url, "http://127.0.0.1:8787/mcp");
  assert.equal(
    config.mcpServers.savalet.headers.Authorization,
    "Bearer ${SAVALET_OWNER_TOKEN}",
  );

  runtime.outLines.length = 0;
  const codex = await runCli(
    ["integrate", "codex", "--transport", "http", "--url", "https://savalet.example.com"],
    runtime,
  );
  assert.equal(codex, 0);
  const codexText = runtime.outLines.join("\n");
  assert.match(codexText, /https:\/\/savalet\.example\.com\/mcp/);
  assert.match(codexText, /bearer_token_env_var = "SAVALET_OWNER_TOKEN"/);
  assert.ok(!codexText.includes("Bearer "));

  for (const client of ["opencode", "deepseek-harness"]) {
    runtime.outLines.length = 0;
    const code = await runCli(["integrate", client, "--transport", "http",
      "--url", "https://example.com", "--format", "json"], runtime);
    assert.equal(code, 0);
    const snippet = JSON.parse(runtime.outLines.join("\n")).snippets[0];
    if (client === "opencode") {
      const remote = JSON.parse(snippet.config).mcp.servers.savalet;
      assert.equal(remote.oauth, false);
      assert.equal(remote.headers.Authorization, "Bearer {env:SAVALET_OWNER_TOKEN}");
    } else {
      assert.match(snippet.config, /transport: streamable-http/);
      assert.match(snippet.config, /process.env.SAVALET_OWNER_TOKEN/);
    }
  }

  for (const target of ["gemini-cli", "qwen-code", "qoder", "codebuddy", "codebuddy-ide"]) {
    runtime.outLines.length = 0;
    const code = await runCli(["integrate", target, "--transport", "http",
      "--url", "https://example.com", "--format", "json"], runtime);
    assert.equal(code, 0);
    const { config } = JSON.parse(runtime.outLines.join("\n")).snippets[0];
    const spec = JSON.parse(config).mcpServers.savalet;
    if (target === "gemini-cli" || target === "qwen-code") {
      assert.equal(spec.httpUrl, "https://example.com/mcp");
      assert.equal(spec.url, undefined);
    } else {
      assert.equal(spec.type, target === "codebuddy-ide" ? "streamableHttp" : "http");
      assert.equal(spec.url, "https://example.com/mcp");
    }
  }

  const missingUrl = await runCli(["integrate", "opencode", "--transport", "http"], runtime);
  assert.equal(missingUrl, 2);
  assert.match(runtime.errLines.join("\n"), /需要 --url/);

  const badTarget = await runCli(["integrate", "unknown-harness"], runtime);
  assert.equal(badTarget, 2);
  assert.match(runtime.errLines.join("\n"), /未知接入目标/);

  const badTransport = await runCli(["integrate", "opencode", "--transport", "socket"], runtime);
  assert.equal(badTransport, 2);
});

test("integrate URL normalization rejects credentials and appends /mcp once", () => {
  assert.equal(
    normalizeMcpHttpEndpoint("http://127.0.0.1:8787"),
    "http://127.0.0.1:8787/mcp",
  );
  assert.equal(
    normalizeMcpHttpEndpoint("https://example.com/base/"),
    "https://example.com/base/mcp",
  );
  assert.equal(
    normalizeMcpHttpEndpoint("https://example.com/mcp"),
    "https://example.com/mcp",
  );
  assert.throws(() => normalizeMcpHttpEndpoint("ftp://example.com"), /http\/https/);
  assert.throws(() => normalizeMcpHttpEndpoint("http://user:pass@example.com"), /用户名或密码/);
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

test("savalet brief, slice, export-pack and integrate cli-skill work offline without a running daemon", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-cli-offline-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ipc = createMockSavaletdClient({
    files: [
      {
        file_id: "f1",
        doc_id: "doc_offline_1",
        workspace_id: "ws_notes",
        rel_path: "research/agent-harness.md",
        mime: "text/markdown",
        size_bytes: 320,
        content_hash: "blake3:aaa111",
        processing_depth: "deep-index",
        visibility: "ws:notes",
        index_state: "indexed",
        source_updated_at: "2026-12-03T10:00:00Z",
        indexed_at: "2026-12-03T10:01:00Z",
        error_message: null,
      },
    ],
    changes: [],
    evidences: [
      {
        evidence_id: "ev_offline_1",
        doc_id: "doc_offline_1",
        source_type: "note",
        source_id: "research/agent-harness.md",
        title: "Agent Harness 设计要点",
        locator: {
          workspace_id: "ws_notes",
          path: "research/agent-harness.md",
          start_line: 1,
          end_line: 4,
        },
        text: "第1行：离线直读 SQLite 模式\n第2行：免启动后台守护进程\n第3行：按预算裁剪上下文\n第4行：安全边界不降级",
        content_version: "blake3:aaa111",
        visibility: "ws:notes",
        score: 0.92,
      },
    ],
  });

  const runtime = await makeRuntime({ notesRoot: dir, ipc });
  const briefIo = makeIo();
  const briefCode = await runCli(
    ["brief", "离线直读", "--top-k", "3", "--no-profile", "--format", "json"],
    { ...runtime, io: briefIo },
  );
  assert.equal(briefCode, 0);
  const briefJson = JSON.parse(briefIo.outLines.join("\n")) as {
    evidences: Array<{ doc_id: string }>;
    rendered_markdown: string;
  };
  assert.equal(briefJson.evidences[0]?.doc_id, "doc_offline_1");
  assert.match(briefJson.rendered_markdown, /Agent Harness 设计要点/);

  const misplaced = makeIo();
  assert.equal(await runCli(["ask", "topic", "--source-path", "guide.md", "--lang", "en"],
    { ...runtime, io: misplaced }), 2);
  assert.match(misplaced.errLines.join(" "), /only available with savalet brief/);

  for (const path of ["research/agent-harness.md", "other/agent-harness.md", "../agent-harness.md"]) {
    const io = makeIo();
    const code = await runCli(["brief", "离线直读", "--source-path", path, "--no-profile", "--format", "json"],
      { ...runtime, io });
    if (path.startsWith("..")) {
      assert.equal(code, 2);
      assert.match(io.errLines.join(" "), /source_path/);
    } else {
      assert.equal(code, 0);
      assert.equal(JSON.parse(io.outLines.join("\n")).evidences.length, path.startsWith("research/") ? 1 : 0);
    }
  }

  const sliceIo = makeIo();
  const sliceCode = await runCli(
    ["slice", "doc_offline_1", "--start", "1", "--end", "3"],
    { ...runtime, io: sliceIo },
  );
  assert.equal(sliceCode, 0);
  assert.match(sliceIo.outLines.join("\n"), /免启动后台守护进程/);

  const outDir = join(dir, "pack-out");
  const packIo = makeIo();
  const packCode = await runCli(
    ["export-pack", "--out", outDir],
    { ...runtime, io: packIo },
  );
  assert.equal(packCode, 0);
  assert.match(packIo.outLines.join("\n"), /已导出静态上下文镜像/);
  assert.match(readFileSync(join(outDir, "MAP.md"), "utf8"), /research\/agent-harness\.md/);
  assert.match(readFileSync(join(outDir, "PROFILE.md"), "utf8"), /Savalet 用户偏好画像/);

  const exportPack = (args: string[], io = makeIo()) => runCli(["export-pack", ...args], { ...runtime, io });
  const profileDir = join(dir, "preferences");
  for (let i = 0; i < 2; i += 1) {
    const io = makeIo();
    assert.equal(await exportPack(["--profile-only", "--out", profileDir], io), 0, io.errLines.join("\n"));
  }
  assert.throws(() => readFileSync(join(profileDir, "MAP.md")), { code: "ENOENT" });
  assert.doesNotMatch(readFileSync(join(profileDir, "PROFILE.md"), "utf8"), /agent-harness/);
  const partitionIo = makeIo();
  const corpus = createCorpusProfileService({ ipc, data_dir: join(dir, runtime.config.storage.data_dir) });
  await corpus.getOrCompile({
    request_id: "cli", session_id: "preview", message: "test", received_at: new Date().toISOString(),
    viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:notes"] }, location: { kind: "local" },
  }, "ws_notes", "ws:notes");
  assert.equal(await exportPack(["--partition", "ws:notes", "--format", "json"], partitionIo), 0);
  const selected = JSON.parse(partitionIo.outLines.join("\n"));
  assert.equal(selected.stats.partitions_count, 1);
  assert.match(selected.combined_markdown, /agent-harness/);
  assert.match(selected.combined_markdown, /摘要：共 1 个文件/);
  assert.equal(await exportPack(["--profile-only", "--partition", "ws:notes"]), 2);
  assert.equal(await exportPack(["--partition", "pt_missing", "--out", join(dir, "missing")]), 2);
  assert.throws(() => readFileSync(join(dir, "missing", "MANIFEST.json")), { code: "ENOENT" });

  const intIo = makeIo();
  const intCode = await runCli(
    ["integrate", "antigravity", "--transport", "cli-skill", "--format", "json"],
    { ...runtime, io: intIo },
  );
  assert.equal(intCode, 0);
  const intJson = JSON.parse(intIo.outLines.join("\n")) as {
    transport: string;
    snippets: Array<{ target: string; config: string }>;
  };
  assert.equal(intJson.transport, "cli-skill");
  assert.equal(intJson.snippets[0]?.target, "antigravity");
  assert.match(intJson.snippets[0]?.config ?? "", /main\.ts' brief/);

  // 分层大纲与离线知识批注闭环
  const outlineIo = makeIo();
  const outlineCode = await runCli(
    ["outline", "doc_offline_1", "--format", "md"],
    { ...runtime, io: outlineIo },
  );
  assert.equal(outlineCode, 0);
  assert.match(outlineIo.outLines.join("\n"), /文档大纲/);

  const annIo = makeIo();
  const annCode = await runCli(
    [
      "annotate",
      "doc_offline_1",
      "--title",
      "离线批注踩坑",
      "--body",
      "WAL 模式下可并发安全只读。",
      "--kind",
      "pitfall",
      "--lines",
      "1-3",
      "--agent",
      "antigravity",
    ],
    { ...runtime, io: annIo },
  );
  assert.equal(annCode, 0);
  assert.match(annIo.outLines.join("\n"), /待审草稿/);

  const listAnnIo = makeIo();
  const listAnnCode = await runCli(
    ["annotations", "--status", "draft", "--doc", "doc_offline_1"],
    { ...runtime, io: listAnnIo },
  );
  assert.equal(listAnnCode, 0);
  assert.match(listAnnIo.outLines.join("\n"), /离线批注踩坑/);
});

test("ask previews and confirms an exact local patch with the research plugin disabled",async t=>{
  const notesRoot=mkdtempSync(join(tmpdir(),"savalet-cli-"));
  t.after(()=>rmSync(notesRoot,{recursive:true,force:true}));
  const file=join(notesRoot,"task.ts");
  writeFileSync(file,"const n = 1;\n");
  for (const accept of [false,true]) {
    const runtime=await makeRuntime({
      notesRoot,io:makeIo(accept),ipc:createMockSavaletdClient(),
      handler:async(ctx,deps)=>{
        const result=await deps.tools.invoke(ctx,{call_id:"edit",tool_name:"local_notes.patch",arguments:{
          workspace_id:"ws_notes",rel_path:"task.ts",target_text:"n = 1",replacement_text:"n = 2",
        }});
        assert.equal(result.status,"pending_approval");
        return {...answer("需要确认"),warnings:["APPROVAL_REQUIRED"]};
      },
    });
    assert.equal(await runCli(["ask","修改 task.ts"],runtime),0);
    assert.match(runtime.outLines.join("\n"),/n = 2/);
    assert.equal(readFileSync(file,"utf8"), accept?"const n = 2;\n":"const n = 1;\n");
  }
});

test("scan skips frozen folders, keeps manual ones and explains an explicit frozen target", async t => {
  const notesRoot = mkdtempSync(join(tmpdir(), "savalet-cli-scan-"));
  t.after(() => rmSync(notesRoot, { recursive: true, force: true }));
  const ipc = createMockSavaletdClient({ workspaces: [
    { workspace_id: "ws_notes", frozen: false, auto_update: false },
    { workspace_id: "ws_blog_public", frozen: true, auto_update: true },
  ] });
  const scanned: string[] = [];
  const scan = ipc.scanWorkspace;
  ipc.scanWorkspace = params => { scanned.push(params.workspace_id); return scan(params); };
  const runtime = await makeRuntime({ notesRoot, ipc });
  assert.equal(await runCli(["scan"], runtime), 0);
  assert.match(runtime.outLines.join("\n"), /跳过已冻结/);
  assert.equal(await runCli(["scan", "--workspace", "ws_blog_public"], runtime), 1);
  assert.match(runtime.errLines.join("\n"), /先解冻/);
  assert.deepEqual(scanned, ["ws_notes"]);
});
