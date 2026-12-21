import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMockSavaletdClient, type FileRecord, type RequestContext, type UserProfileEntry } from "@savalet/contracts";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { createCorpusProfileService } from "@savalet/profile-corpus";
import { createUserProfileService } from "@savalet/profile-user";
import {
  CONTEXT_PACK_SCHEMA_VERSION,
  ContextPackError,
  compileContextPack,
  validateContextPackTargetDir,
  writeContextPackToDir,
} from "./context-pack.ts";

test("compileContextPack builds PROFILE.md, MAP.md, digests and combined markdown with redaction", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-ctxpack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const profileService = createUserProfileService({
    storage_path: join(dir, "user-profile.json"),
  });
  const ownerCtx = {
    request_id: "req_1",
    session_id: "ses_1",
    message: "set pref",
    received_at: "2026-12-03T10:00:00Z",
    viewer: { role: "owner" as const, user_id: "owner", visible_scopes: ["global", "ws:notes", "blog-public"] },
    location: { kind: "local" as const },
  };
  await profileService.upsertEntry(ownerCtx, {
    user_id: "owner",
    scope: "global",
    category: "communication",
    key: "answer_style",
    value: "先给结论，再给步骤；禁止泄露 sk-1234567890abcdef123456",
    origin: "explicit",
    source_session_id: "ses_1",
    excerpt: "先给结论",
  });
  await profileService.upsertEntry(ownerCtx, {
    user_id: "owner",
    scope: "domain:ai_agent",
    category: "workflow",
    key: "rag_pref",
    value: "优先使用 FTS5 与本地向量混合召回",
    origin: "explicit",
    source_session_id: "ses_1",
    excerpt: "混合召回",
  });
  await profileService.upsertEntry(ownerCtx, {
    user_id: "owner",
    scope: "global",
    category: "interest",
    key: "draft_only_item",
    value: "未确认草稿不应默认导出",
    origin: "inferred",
    source_session_id: "ses_1",
    excerpt: "草稿",
  });

  const ipc = createMockSavaletdClient({
    files: [
      {
        file_id: "f1",
        doc_id: "doc_1",
        workspace_id: "ws_notes",
        rel_path: "papers/claude-code.md",
        mime: "text/markdown",
        size_bytes: 1024,
        content_hash: "blake3:111",
        processing_depth: "deep-index",
        visibility: "ws:notes",
        index_state: "indexed",
        source_updated_at: "2026-12-03T09:00:00Z",
        indexed_at: "2026-12-03T09:05:00Z",
        error_message: null,
      },
    ],
    changes: [],
    evidences: [],
  });

  const pack = await compileContextPack({
    ipc,
    allowed_scopes: ["global", "ws:notes"],
    groups: [
      {
        id: "grp_papers",
        name: "科研论文",
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ],
    partitions: [
      {
        id: "pt_notes",
        name: "Harness 论文",
        description: "Agent Harness 架构设计论文集",
        scope: "ws:notes",
        group_id: "grp_papers",
        roots: [
          {
            workspace_id: "ws_notes",
            name: "Notes",
            path: "D:/Private/Notes",
            allow_owner_write: true,
            added_at: "2026-12-01T00:00:00Z",
          },
        ],
        created_at: "2026-12-01T00:00:00Z",
        updated_at: "2026-12-01T00:00:00Z",
      },
    ],
    profile_user: profileService,
    include_drafts: false,
    source_mode: "sqlite_readonly",
  });

  assert.equal(pack.schema_version, CONTEXT_PACK_SCHEMA_VERSION);
  assert.equal(pack.stats.partitions_count, 1);
  assert.equal(pack.stats.documents_count, 1);
  assert.equal(pack.stats.profile_entries_count, 2);
  assert.ok(pack.files.some((f) => f.rel_path === "PROFILE.md"));
  assert.ok(pack.files.some((f) => f.rel_path === "MAP.md"));
  assert.ok(pack.files.some((f) => f.rel_path === "MANIFEST.json"));
  assert.ok(pack.files.some((f) => f.rel_path.startsWith("digests/")));

  const profileFile = pack.files.find((f) => f.rel_path === "PROFILE.md")!;
  assert.match(profileFile.content, /先给结论/);
  assert.match(profileFile.content, /混合召回/);
  assert.doesNotMatch(profileFile.content, /sk-1234567890abcdef123456/, "密钥必须脱敏");
  assert.doesNotMatch(profileFile.content, /未确认草稿不应默认导出/, "默认不应包含 draft");

  const mapFile = pack.files.find((f) => f.rel_path === "MAP.md")!;
  assert.match(mapFile.content, /科研论文/);
  assert.match(mapFile.content, /papers\/claude-code\.md/);
  assert.doesNotMatch(mapFile.content, /D:\/Private\/Notes/, "绝不泄露宿主机绝对路径");

  // Write to directory non-destructively (unrelated file must survive!)
  const exportDir = join(dir, "mirror");
  writeContextPackToDir(pack, exportDir);
  writeFileSync(join(exportDir, "USER_KEEP.txt"), "keep me", "utf8");
  writeContextPackToDir(pack, exportDir);
  assert.equal(readFileSync(join(exportDir, "USER_KEEP.txt"), "utf8"), "keep me");
  assert.equal(existsSync(join(exportDir, "PROFILE.md")), true);
  assert.equal(existsSync(join(exportDir, "MANIFEST.json")), true);
});

test("a single profile snapshot separates workspace keys and omits expired, unconfirmed and inferred statistics", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-profile-pack-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const user = createUserProfileService({ storage_path: join(dir, "profile.json") });
  const entry = (scope: string, value: string, extra: Partial<UserProfileEntry> = {}): UserProfileEntry => ({
    entry_id: value, scope, value, key: "output_order", category: "communication", user_id: "owner",
    origin: "explicit", status: "active", visibility: "owner-private", updated_at: "2026-10-01", ...extra,
  } as UserProfileEntry);
  let reads = 0;
  user.listEntries = async () => {
    reads += 1;
    return [
      entry("global", "用中文回复"), entry("ws:a", "先给公式"), entry("ws:b", "先解释图例"),
      entry("domain:robotics", "先列出传感器约束"), entry("domain:writing", "先给提纲", { status: "draft" }),
      entry("domain:ai_agent", "过期兴趣", { category: "interest", key: "interest_recent_old" }),
      entry("domain:ai_agent", "长期深耕的核心方向是工业控制", { origin: "inferred" }),
      entry("ws:hidden", "未授权范围"), entry("global", "其他人", { user_id: "another" }),
    ];
  };
  const options = {
    ipc: createMockSavaletdClient(), profile_user: user, allowed_scopes: ["global", "ws:a", "ws:b"],
    now: () => new Date("2026-12-01T00:00:00Z"),
  };
  const all = await compileContextPack(options);
  assert.equal(reads, 1);
  assert.equal(all.stats.profile_entries_count, 4);
  assert.match(all.combined_markdown, /【工作区 a】先给公式/);
  assert.match(all.combined_markdown, /【工作区 b】先解释图例/);
  assert.match(all.combined_markdown, /【robotics】先列出传感器约束/);
  assert.doesNotMatch(all.combined_markdown, /先给提纲|过期兴趣|长期深耕|未授权范围|其他人|output_order/);
  const focused = await compileContextPack({ ...options, domain: "writing", include_drafts: true });
  assert.equal(focused.stats.profile_entries_count, 2);
  assert.match(focused.combined_markdown, /待确认，暂不采用 .*先给提纲/);
  assert.doesNotMatch(focused.combined_markdown, /传感器|公式|图例/);
  let catalogCalls = 0;
  const unavailable = async (): Promise<never> => { catalogCalls++; throw new Error("unexpected catalog access"); };
  const profileOnly = { ...options, ipc: { ...options.ipc, catalogSummary: unavailable, listCatalog: unavailable }, profile_only: true };
  const brief = await compileContextPack(profileOnly);
  assert.deepEqual(brief.files.map(file => file.rel_path), ["PROFILE.md", "MANIFEST.json"]);
  assert.equal(brief.stats.profile_entries_count, 2);
  assert.equal(brief.stats.groups_count, 0);
  assert.equal(brief.stats.documents_count, 0);
  assert.match(brief.combined_markdown, /传感器/);
  assert.doesNotMatch(brief.combined_markdown, /公式|图例|工作区|知识库地图/);
  const later = await compileContextPack({ ...profileOnly, now: () => new Date("2026-12-02") });
  assert.equal(brief.preview_hash, later.preview_hash);
  assert.notEqual(brief.preview_hash, (await compileContextPack({ ...profileOnly, domain: "global" })).preview_hash);
  assert.equal(catalogCalls, 0);
  await assert.rejects(compileContextPack({ ...profileOnly, partition_id: "pt_a" }), /不能同时选择/);
  user.listEntries = async () => { throw new Error("sensitive path"); };
  await assert.rejects(compileContextPack(options), (error: unknown) =>
    error instanceof ContextPackError && error.code === "PROFILE_UNAVAILABLE" && !error.message.includes("sensitive"));
});

test("context pack verifies cached summaries, balances roots and distinguishes indexed documents from files", async (t) => {
  const data_dir = mkdtempSync(join(tmpdir(), "savalet-ctxpack-cache-"));
  t.after(() => rmSync(data_dir, { recursive: true, force: true }));
  const now = "2026-12-01T00:00:00Z";
  const scope = "ws:papers";
  const ctx: RequestContext = {
    request_id: "test", session_id: "test", message: "preview", received_at: now,
    viewer: { role: "owner", user_id: "owner", visible_scopes: [scope] }, location: { kind: "local" },
  };
  const files: FileRecord[] = Array.from({ length: 221 }, (_, i) => ({
    file_id: "f" + i, doc_id: "d" + i, workspace_id: i < 220 ? "ws_a" : "ws_b",
    rel_path: i < 220 ? "paper/" + i + ".md" : "notes/last.md",
    mime: "text/markdown", size_bytes: 120, content_hash: "hash" + i, processing_depth: "deep-index",
    visibility: scope, index_state: i < 210 ? "indexed" : "pending",
    source_updated_at: now, indexed_at: null, error_message: null,
  }));
  const roots = ["ws_a", "ws_b"].map(id => ({
    workspace_id: id, path: "C:/private/" + id, name: id, allow_owner_write: false, added_at: now,
  }));
  const partition = {
    id: "pt_papers", name: "Papers", scope, group_id: null, roots, created_at: now, updated_at: now,
  };
  const ipc = createMockSavaletdClient({ files, evidences: [], changes: [] });
  const compiler = createCorpusProfileService({ ipc, data_dir });
  const current = await compiler.getOrCompile(ctx, partition.id, scope);
  assert.equal(current?.state, "fresh");
  const llm = new MockLlmGateway({ handler: () => { throw new Error("no model during preview"); } });
  const reader = createCorpusProfileService({ ipc, llm, data_dir });
  const options = { ipc, profile_corpus: reader, allowed_scopes: [scope], max_docs_per_partition: 10 };
  const compile = () => compileContextPack({ ...options, partitions: [partition] });
  const pack = await compile();
  const digest = pack.files.find(f => f.rel_path.startsWith("digests/"))!.content;
  assert.match(digest, /编目文件 221 个，已索引 210/);
  assert.match(digest, /目录 paper/);
  assert.match(digest, /文件示例（10 \/ 221）/);
  assert.match(pack.combined_markdown, /摘要：共 221 个文件/);
  assert.match(pack.combined_markdown, /ws_b\/notes\/last.md/);
  assert.doesNotMatch(pack.combined_markdown, /C:\/private/);
  assert.equal((await compileContextPack(options)).stats.partitions_count, 2);
  const partitions = [
    { ...partition, roots: [roots[0]!] },
    { ...partition, id: "pt_notes", name: "Notes", roots: [roots[1]!] },
  ];
  const subset = { ...options, partitions, partition_id: "pt_notes" };
  const notes = await compileContextPack(subset);
  assert.equal(notes.partition_id, "pt_notes");
  assert.equal(notes.stats.partitions_count, 1);
  assert.equal(notes.stats.documents_count, 1);
  assert.match(notes.combined_markdown, /last\.md/);
  assert.doesNotMatch(notes.files.map(f => f.content).join(""), /Papers|paper\/|共 221 个文件/);
  await assert.rejects(compileContextPack({ ...subset, allowed_scopes: ["ws:other"] }), /分区不可用/);
  await assert.rejects(compileContextPack({ ...subset, partition_id: "pt_missing" }), /分区不可用/);

  files[175]!.content_hash = "changed";
  assert.doesNotMatch((await compile()).combined_markdown, /摘要：共 221/);
  await compiler.getOrCompile(ctx, "ws_a", scope);
  const one = await compileContextPack({ ...options, partitions: [{ ...partition, roots: roots.slice(0, 1) }] });
  assert.match(one.combined_markdown, /摘要：共 220 个文件/);
  assert.doesNotMatch(one.combined_markdown, /ws_b|last.md/);
  delete ipc.catalogSummary;
  const legacy = await compile();
  assert.doesNotMatch(legacy.combined_markdown, /摘要：共 221/);
  assert.match(legacy.combined_markdown, /已索引 210/);
  assert.match(legacy.combined_markdown, /ws_b\/notes\/last.md/);
  const list = ipc.listCatalog;
  ipc.listCatalog = async params => {
    if (params.workspace_id === "ws_a") throw new Error("offline");
    return list(params);
  };
  const partial = await compile();
  assert.match(partial.combined_markdown, /1 个目录暂时无法读取/);
  assert.match(partial.combined_markdown, /ws_b\/notes\/last.md/);
  assert.equal(llm.callCount, 0);
});

test("a pack refresh preflights every destination, preserves user notes and blocks linked or public roots", async (t) => {
  const dir = mkdtempSync(join(realpathSync.native(tmpdir()), "savalet-pack-guard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const scope = "ws:private";
  const workspace = "ws_private";
  const options = {
    allowed_scopes: [scope], ipc: createMockSavaletdClient(),
    partitions: [{
      id: "p1", scope, name: "Research", group_id: null, created_at: "", updated_at: "",
      roots: [{ workspace_id: workspace, path: dir, name: "notes", added_at: "", allow_owner_write: true }],
    }],
  };
  const pack = await compileContextPack({ ...options, now: () => new Date("2026-09-01T00:00:00Z") });
  const newer = await compileContextPack({ ...options, include_drafts: true, now: () => new Date("2026-09-02T00:00:00Z") });
  const changed = (error: unknown) => error instanceof ContextPackError && error.status === 409;
  const blocked = (error: unknown) => error instanceof ContextPackError && error.code === "FORBIDDEN_TARGET_DIR";
  const write = (target: string) => writeContextPackToDir(pack, target);
  const profile = "PROFILE.md", map = "MAP.md", sentinel = "留给我自己的笔记";
  for (const [name, file] of [["conflict", map], ["unmanaged", profile], ["foreign-manifest", "MANIFEST.json"]]) {
    const target = join(dir, name);
    mkdirSync(target);
    writeFileSync(join(target, file), sentinel);
    assert.throws(() => write(target), changed);
    assert.deepEqual(readdirSync(target), [file]);
    assert.equal(readFileSync(join(target, file), "utf8"), sentinel);
  }
  const refresh = join(dir, "refresh");
  write(refresh);
  writeContextPackToDir(newer, refresh);
  const previous = readFileSync(join(refresh, profile), "utf8");
  assert.match(previous, /包含待确认草稿/);
  assert.match(readFileSync(join(refresh, "MANIFEST.json"), "utf8"), /2026-09-02/);
  const digest = pack.files.find(file => file.rel_path.startsWith("digests/"))!.rel_path;
  const smaller = await compileContextPack({ ...options, partitions: [] });
  assert.throws(() => writeContextPackToDir(smaller, refresh), changed);
  assert.ok(existsSync(join(refresh, digest)));
  writeFileSync(join(refresh, digest), sentinel);
  assert.throws(() => write(refresh), changed);
  assert.equal(readFileSync(join(refresh, digest), "utf8"), sentinel);
  assert.equal(readFileSync(join(refresh, profile), "utf8"), previous);

  const outside = join(dir, "separate"), linked = join(dir, "linked");
  mkdirSync(outside);
  mkdirSync(linked);
  symlinkSync(outside, join(linked, "digests"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => write(linked), blocked);
  assert.throws(() => write(join(linked, "digests", "subdir")), blocked);
  assert.deepEqual(readdirSync(outside), []);
  assert.deepEqual(readdirSync(linked), ["digests"]);
  const hard = join(dir, "hard");
  mkdirSync(hard);
  writeFileSync(join(outside, "private.md"), sentinel);
  linkSync(join(outside, "private.md"), join(hard, profile));
  assert.throws(() => write(hard), changed);
  assert.equal(readFileSync(join(outside, "private.md"), "utf8"), sentinel);

  const blog = join(dir, "blog");
  const location = { cwd: dir, workspaces: [{ id: "blog", path: "./blog", visibility: "blog-public:news" }] };
  assert.throws(() => writeContextPackToDir(pack, join(blog, "export"), location), blocked);
  assert.throws(() => writeContextPackToDir(pack, dir, location), blocked);
  assert.equal(existsSync(blog), false);
  for (const rel_path of ["custom.md", "../notes.md", "digests/../MAP.md", "digests/con.md", "digests/x.json", profile]) {
    assert.throws(() => writeContextPackToDir({
      files: [...pack.files, { rel_path, content: "x", bytes: 1 }],
    }, join(dir, "invalid")), (e: unknown) => e instanceof ContextPackError && e.code === "INVALID_PACK_PATH");
    assert.equal(existsSync(join(dir, "invalid")), false);
  }
});

test("validateContextPackTargetDir blocks filesystem roots and home root", () => {
  assert.throws(
    () => validateContextPackTargetDir(homedir()),
    (err: unknown) => err instanceof ContextPackError && err.code === "FORBIDDEN_TARGET_DIR",
  );
  assert.throws(
    () => validateContextPackTargetDir(process.platform === "win32" ? "C:\\" : "/"),
    (err: unknown) => err instanceof ContextPackError && err.code === "FORBIDDEN_TARGET_DIR",
  );
});

test("server exposes owner-only /api/admin/context-pack/preview and /export endpoints", async (t) => {
  const { createSavaletServer } = await import("./server.ts");
  const { normalizeAppConfig } = await import("./config.ts");

  const dir = mkdtempSync(join(tmpdir(), "savalet-ctxpack-http-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ipc = createMockSavaletdClient({
    files: [
      {
        file_id: "f1",
        doc_id: "doc_http_1",
        workspace_id: "ws_notes",
        rel_path: "guides/mcp-offline.md",
        mime: "text/markdown",
        size_bytes: 256,
        content_hash: "blake3:222",
        processing_depth: "deep-index",
        visibility: "ws:notes",
        index_state: "indexed",
        source_updated_at: "2026-12-03T12:00:00Z",
        indexed_at: "2026-12-03T12:01:00Z",
        error_message: null,
      },
    ],
    changes: [],
    evidences: [],
  });

  const config = normalizeAppConfig(
    {
      deployment: { mode: "server" },
      server: { host: "127.0.0.1", port: 0 },
      storage: { data_dir: join(dir, "data"), sqlite_path: join(dir, "data/savalet.sqlite") },
      workspaces: [
        {
          id: "ws_notes",
          name: "Notes",
          path: join(dir, "notes"),
          visibility: "ws:notes",
          allow_owner_write: true,
        },
      ],
      local_admin: { enabled: true },
    },
    { SAVALET_OWNER_TOKEN: "test-owner-token-123456" },
  );

  const server = await createSavaletServer({
    config,
    ipc,
    cwd: dir,
    env: { SAVALET_OWNER_TOKEN: "test-owner-token-123456" },
    config_path: null,
    knowledge_org_path: join(dir, "data/knowledge-org.json"),
    sessions_dir: join(dir, "data/sessions"),
    harness_settings_path: join(dir, "data/harness-settings.json"),
  });
  const addr = await server.listen(0, "127.0.0.1");
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  t.after(() => server.close());

  // Unauthenticated guest MUST be blocked
  const deniedRes = await fetch(`${baseUrl}/api/admin/context-pack/preview`);
  assert.ok(deniedRes.status === 401 || deniedRes.status === 403);

  // Authenticated owner gets preview
  const authHeaders = {
    Authorization: "Bearer test-owner-token-123456",
    "Content-Type": "application/json",
  };
  const previewRes = await fetch(`${baseUrl}/api/admin/context-pack/preview`, {
    headers: authHeaders,
  });
  const previewText = await previewRes.text();
  assert.equal(previewRes.status, 200, previewText);
  const preview = JSON.parse(previewText) as {
    can_export: boolean;
    preview_hash: string;
    stats: { documents_count: number };
    combined_markdown: string;
  };
  assert.equal(preview.can_export, true);
  const remotePreview = await fetch(`${baseUrl}/api/admin/context-pack/preview`, {
    headers: { ...authHeaders, "X-Forwarded-For": "127.0.0.1" },
  });
  assert.equal((await remotePreview.json()).can_export, false);
  assert.equal(preview.stats.documents_count, 1);
  assert.match(preview.combined_markdown, /guides\/mcp-offline\.md/);
  const packUrl = `${baseUrl}/api/admin/context-pack`;
  const getPreview = (query: string) => fetch(`${packUrl}/preview?${query}`, { headers: authHeaders });
  const profile = await (await getPreview("profile_only=1&domain=writing")).json();
  assert.equal(profile.profile_only, true, JSON.stringify(profile));
  assert.equal(profile.domain_filter, "writing");
  assert.equal(profile.stats.documents_count, 0);
  assert.doesNotMatch(profile.combined_markdown, /guides|知识库地图/);
  assert.match(preview.preview_hash, /^[a-f0-9]{64}$/);
  assert.equal((await getPreview("profile_only=typo")).status, 400);
  assert.equal((await getPreview("partition_id=pt_unknown")).status, 404);
  assert.equal((await getPreview("partition_id=pt_unknown&profile_only=1")).status, 400);

  // Export to isolated temp subdirectory
  const outDir = join(dir, "exported-pack");
  const write = (selection: Record<string, unknown>) => fetch(`${packUrl}/export`, {
    method: "POST", headers: authHeaders, body: JSON.stringify({ target_dir: outDir, ...selection }),
  });
  assert.equal((await write({ profile_only: "true" })).status, 400);
  assert.equal((await write({ partition_id: "pt_unknown" })).status, 404);
  const stale = await write({ preview_hash: profile.preview_hash });
  assert.equal(stale.status, 409);
  assert.match(await stale.text(), /CONTEXT_PACK_CHANGED/);
  assert.equal(existsSync(outDir), false);
  const proxied = await fetch(`${baseUrl}/api/admin/context-pack/export`, {
    method: "POST", headers: { ...authHeaders, "X-Forwarded-For": "127.0.0.1" },
    body: JSON.stringify({ target_dir: outDir }),
  });
  assert.equal(proxied.status, 403);
  assert.equal(existsSync(outDir), false);
  const exportRes = await write({ preview_hash: preview.preview_hash });
  assert.equal(exportRes.status, 200);
  assert.equal(existsSync(join(outDir, "PROFILE.md")), true);
  assert.equal(existsSync(join(outDir, "MAP.md")), true);
  assert.equal(existsSync(join(outDir, "MANIFEST.json")), true);
  assert.equal((await write({ profile_only: true })).status, 409);
  writeFileSync(join(outDir, "PROFILE.md"), "my notes");
  const repeat = await fetch(`${baseUrl}/api/admin/context-pack/export`, {
    method: "POST", headers: authHeaders, body: JSON.stringify({ target_dir: outDir }),
  });
  assert.equal(repeat.status, 409);
  assert.match(await repeat.text(), /CONTEXT_PACK_CONFLICT/);
  assert.equal(readFileSync(join(outDir, "PROFILE.md"), "utf8"), "my notes");
});
