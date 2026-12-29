import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  createMockSavaletdClient,
  type ChangeRecord,
  type Evidence,
  type FileRecord,
  type RequestContext,
} from "@savalet/contracts";
import { MockLlmGateway } from "@savalet/llm-gateway";
import {
  computeCorpusSnapshot,
  corpusManualOverridePath,
  createCorpusProfileService,
} from "./index.ts";

const FILES: FileRecord[] = [
  {
    file_id: "fl_a",
    doc_id: "d_a",
    workspace_id: "ws_blog",
    rel_path: "content/blog/a.md",
    mime: "text/markdown",
    size_bytes: 120,
    content_hash: "blake3:a",
    processing_depth: "deep-index",
    visibility: "blog-public",
    index_state: "indexed",
    source_updated_at: "2026-10-01T00:00:00Z",
    indexed_at: "2026-11-18T00:00:00Z",
    error_message: null,
  },
  {
    file_id: "fl_b",
    doc_id: "d_b",
    workspace_id: "ws_blog",
    rel_path: "content/blog/b.md",
    mime: "text/markdown",
    size_bytes: 240,
    content_hash: "blake3:b",
    processing_depth: "deep-index",
    visibility: "blog-public",
    index_state: "indexed",
    source_updated_at: "2026-10-02T00:00:00Z",
    indexed_at: "2026-11-18T00:00:00Z",
    error_message: null,
  },
  {
    file_id: "fl_private",
    doc_id: "d_private",
    workspace_id: "ws_notes",
    rel_path: "notes/private.md",
    mime: "text/markdown",
    size_bytes: 10,
    content_hash: "blake3:private",
    processing_depth: "deep-index",
    visibility: "owner-private",
    index_state: "indexed",
    source_updated_at: "2026-10-03T00:00:00Z",
    indexed_at: "2026-11-18T00:00:00Z",
    error_message: null,
  },
];

const EVIDENCES: Evidence[] = [
  {
    evidence_id: "ev_a",
    doc_id: "d_a",
    source_type: "article",
    source_id: "a",
    title: "Tarjan",
    locator: { workspace_id: "ws_blog", path: "content/blog/a.md", start_line: 1, end_line: 20 },
    text: "Tarjan 使用 dfn 与 low 数组求强连通分量。",
    content_version: "blake3:a",
    visibility: "blog-public",
  },
  {
    evidence_id: "ev_b",
    doc_id: "d_b",
    source_type: "article",
    source_id: "b",
    title: "回溯",
    locator: { workspace_id: "ws_blog", path: "content/blog/b.md", start_line: 1, end_line: 20 },
    text: "回溯可以看成深度为 k+1 的树。",
    content_version: "blake3:b",
    visibility: "blog-public",
  },
];

const CHANGES: ChangeRecord[] = [
  {
    change_id: "chg_a",
    workspace_id: "ws_blog",
    file_id: "fl_a",
    rel_path: "content/blog/a.md",
    change_type: "modified",
    old_hash: null,
    new_hash: "blake3:a",
    source_time: "2026-10-01T00:00:00Z",
    detected_at: "2026-11-18T00:00:00Z",
    visibility: "blog-public",
  },
];

function guestCtx(): RequestContext {
  return {
    request_id: "req_corpus",
    session_id: "ses_corpus",
    message: "这个博客整体写什么？",
    received_at: "2026-11-18T10:00:00Z",
    viewer: { role: "guest", user_id: "anon", visible_scopes: ["blog-public"] },
    location: { kind: "web", page_url: "https://infinitescope.site/" },
  };
}

function makeIpc() {
  return createMockSavaletdClient({ files: FILES, evidences: EVIDENCES, changes: CHANGES });
}

test("simultaneous authorized readers share one compilation for the current snapshot", { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-corpus-parallel-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ipc = makeIpc();
  const summary = ipc.catalogSummary!, list = ipc.listCatalog, slice = ipc.sliceDocument;
  const gate = Promise.withResolvers<void>();
  const callers = 8;
  let snapshots = 0, membershipChecks = 0, catalogs = 0, slices = 0;
  ipc.catalogSummary = async params => {
    if (!params.include_snapshot) membershipChecks++;
    else if (++snapshots === callers) gate.resolve();
    await gate.promise;
    return summary(params);
  };
  ipc.listCatalog = params => { catalogs++; return list(params); };
  ipc.sliceDocument = params => { slices++; return slice(params); };
  const llm = new MockLlmGateway({ handler: () => ({ text: JSON.stringify({ summary: "协作笔记" }) }) });
  const service = createCorpusProfileService({ ipc, llm, data_dir: dir });
  const profiles = await Promise.all(Array.from({ length: callers }, (_, i) =>
    service.getOrCompile({ ...guestCtx(), request_id: "request_" + i }, "ws_blog", "blog-public")));
  for (const profile of profiles) assert.equal(profile?.summary, "协作笔记");
  assert.deepEqual({ calls: llm.callCount, catalogs, slices }, { calls: 1, catalogs: 1, slices: 2 });
  assert.equal(snapshots, callers + 1, "check each read plus one final snapshot");
  assert.equal(membershipChecks, 1, "one shared membership check before sending any sample");
});

test("in-flight profiles do not authorize readers, block exports or overwrite newer snapshots", { timeout: 5000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-corpus-flight-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = FILES.map(file => ({ ...file }));
  const ipc = createMockSavaletdClient({ files, changes: [], evidences: EVIDENCES });
  const started = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  let first = true;
  const llm = new MockLlmGateway({ handler: async () => {
    if (first) {
      first = false;
      started.resolve();
      await proceed.promise;
      return { text: JSON.stringify({ summary: "旧内容" }) };
    }
    return { text: JSON.stringify({ summary: "新内容" }) };
  } });
  const service = createCorpusProfileService({ ipc, llm, data_dir: dir });
  const stale = service.getOrCompile(guestCtx(), "ws_blog", "blog-public");
  await started.promise;
  try {
    const denied = guestCtx();
    denied.viewer.visible_scopes = ["owner-private"];
    assert.equal(await service.getOrCompile(denied, "ws_blog", "blog-public"), null);
    assert.equal(await service.readCurrent(guestCtx(), "ws_blog", "blog-public", ["ws_blog"]), null);
    files[0]!.content_hash = "changed-during-generation";
    const updated = await service.getOrCompile(guestCtx(), "ws_blog", "blog-public");
    assert.equal(updated?.summary, "新内容");
  } finally {
    proceed.resolve();
  }
  assert.equal((await stale)?.state, "stale");
  const current = await service.readCurrent(guestCtx(), "ws_blog", "blog-public", ["ws_blog"]);
  assert.equal(current?.summary, "新内容");
  assert.equal(llm.callCount, 2);
});

test("a failed generation releases its snapshot so the next reader can retry", async t => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-corpus-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let online = false;
  const llm = new MockLlmGateway({ handler: () => {
    if (!online) throw new Error("unavailable");
    return { text: JSON.stringify({ summary: "恢复后的内容" }) };
  } });
  const service = createCorpusProfileService({ ipc: makeIpc(), llm, data_dir: dir });
  const resolve = () => service.getOrCompile(guestCtx(), "ws_blog", "blog-public");
  assert.equal((await resolve())?.state, "stale");
  online = true;
  assert.equal((await resolve())?.summary, "恢复后的内容");
  assert.equal((await resolve())?.state, "fresh");
  assert.equal(llm.callCount, 2);
});

test("corpus observations need sampled text, not a filename or an invented citation", async t => {
  const dataDir = await mkdtemp(join(tmpdir(), "savalet-corpus-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const files = [
    { ...FILES[0]!, rel_path: "花圃/春季记录.md" },
    { ...FILES[1]!, rel_path: "花圃/夏季记录.md", index_state: "pending" as const },
  ];
  const ipc = createMockSavaletdClient({ files, evidences: [
    { ...EVIDENCES[0]!, title: "春季记录", text: "三月 播种\n四月 移栽" },
  ] });
  const originalSlice = ipc.sliceDocument;
  ipc.sliceDocument = async params => {
    if (params.doc_id === "d_b") throw new Error("no extract");
    return originalSlice(params);
  };
  const llm = new MockLlmGateway({ handler: () => ({ text: JSON.stringify({
    summary: "花圃的季节记录",
    themes: [
      { name: "四季花圃", evidence_doc_ids: ["d_a", "d_b"] },
      { name: "开源", evidence_doc_ids: ["d_unknown"] },
    ],
    style_observations: [
      { claim: "按月列出活动", evidence_doc_ids: ["d_a", "d_b"] },
      { claim: "擅长编程", evidence_doc_ids: ["d_b"] },
      { claim: "用户偏好写博客", evidence_doc_ids: [] },
    ],
  }) }) });
  const service = createCorpusProfileService({ ipc, llm, data_dir: dataDir });
  const profile = await service.getOrCompile(guestCtx(), "ws_blog", "blog-public");
  assert.deepEqual(profile?.themes.map(t => t.name), ["四季花圃"]);
  assert.deepEqual(profile?.style_observations, [{ claim: "按月列出活动", evidence_doc_ids: ["d_a"] }]);
  const prompt = llm.calls[0]!.envelope.stable_prefix.join("\n");
  assert.match(prompt, /不要推断收藏者/);
  assert.doesNotMatch(prompt, /工程风格|至少提炼|正文\/代码/);
});

test("corpus profile uses fingerprint cache and makes zero extra model calls", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "savalet-corpus-"));
  try {
    const llm = new MockLlmGateway({
      replies: [
        {
          text: JSON.stringify({
            summary: "个人技术博客，聚焦算法与源码阅读。",
            themes: [
              { name: "算法竞赛", evidence_doc_ids: ["d_a", "d_b"], confidence: 0.92 },
            ],
            style_observations: [
              { claim: "先给全局地图再逐段拆解", evidence_doc_ids: ["d_a"] },
            ],
            representative_doc_ids: ["d_a"],
          }),
        },
      ],
    });
    const service = createCorpusProfileService({ ipc: makeIpc(), llm, data_dir: dataDir });

    const first = await service.getOrCompile(guestCtx(), "ws_blog", "blog-public");
    assert.ok(first);
    assert.equal(llm.callCount, 1);
    assert.equal(first?.state, "fresh");
    assert.equal(first?.summary, "个人技术博客，聚焦算法与源码阅读。");
    assert.equal(first?.themes[0]?.name, "算法竞赛");
    assert.equal(first?.source_snapshot.startsWith("sha256:"), true);

    const second = await service.getOrCompile(guestCtx(), "ws_blog", "blog-public");
    assert.equal(llm.callCount, 1, "指纹未变时不得再次调用模型");
    assert.equal(second?.profile_version, first?.profile_version);

    // 新实例只依赖持久化缓存，同样不得调用模型。
    const freshLlm = new MockLlmGateway({
      handler: () => {
        throw new Error("缓存命中时不应调用模型");
      },
    });
    const freshService = createCorpusProfileService({
      ipc: makeIpc(),
      llm: freshLlm,
      data_dir: dataDir,
    });
    const cached = await freshService.getOrCompile(guestCtx(), "ws_blog", "blog-public");
    assert.equal(freshLlm.callCount, 0);
    assert.equal(cached?.source_snapshot, first?.source_snapshot);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("large profiles fingerprint unseen files and verify cache hits without listing or generating", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "savalet-corpus-large-"));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const files = Array.from({ length: 5501 }, (_, i) => ({
    ...FILES[0]!, doc_id: "d_" + i, file_id: "f_" + i, rel_path: String(i).padStart(5, "0") + ".md",
  }));
  const ipc = createMockSavaletdClient({ files, evidences: [], changes: [] });
  const list = ipc.listCatalog;
  const seen = new Set<string>();
  let pages = 0;
  ipc.listCatalog = async (params) => {
    pages++;
    const page = await list(params);
    for (const file of page.files) seen.add(file.doc_id);
    return page;
  };
  const profile = createCorpusProfileService({ ipc, data_dir: dataDir });
  const fresh = await profile.getOrCompile(guestCtx(), "ws_blog", "blog-public");
  assert.equal(fresh?.state, "fresh");
  assert.equal(fresh?.source_snapshot, computeCorpusSnapshot(files));
  assert.match(fresh!.summary, /5501.*5000/);
  assert.ok(seen.has("d_0") && seen.has("d_5500"));
  assert.equal(seen.size, 5000);
  assert.equal(pages, 10);
  const llm = new MockLlmGateway({ handler: () => { throw new Error("unexpected generation"); } });
  const reader = createCorpusProfileService({ ipc, data_dir: dataDir, llm });
  const read = () => reader.readCurrent(guestCtx(), "ws_blog", "blog-public", ["ws_blog"]);
  assert.deepEqual(await read(), fresh);
  assert.equal(await reader.readCurrent(guestCtx(), "ws_blog", "blog-public", ["ws_elsewhere"]), null);
  files.find(file => !seen.has(file.doc_id))!.content_hash = "blake3:changed";
  assert.equal(await read(), null);
  assert.equal(pages, 10);
  assert.equal(llm.callCount, 0);
  const updated = await profile.getOrCompile(guestCtx(), "ws_blog", "blog-public");
  assert.notEqual(updated?.source_snapshot, fresh?.source_snapshot);
  assert.equal(updated?.source_snapshot, computeCorpusSnapshot(files));
  delete ipc.catalogSummary;
  assert.equal(await read(), null);
  assert.equal((await profile.getOrCompile(guestCtx(), "ws_blog", "blog-public"))?.state, "stale");
});

test("a scope change or catalog edit during generation prevents a verified export", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-corpus-stale-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = FILES.map(file => ({ ...file }));
  const ipc = createMockSavaletdClient({ files, changes: [], evidences: EVIDENCES });
  const llm = new MockLlmGateway({ handler() {
    files[0]!.content_hash = "new hash";
    return { text: JSON.stringify({ summary: "outdated" }) };
  } });
  const service = createCorpusProfileService({ ipc, data_dir: dir, llm });
  const profile = await service.getOrCompile(guestCtx(), "pt_blog", "blog-public");
  assert.equal(profile?.state, "stale");
  assert.equal(await service.readCurrent(guestCtx(), "pt_blog", "blog-public", ["ws_blog"]), null);
  const verified = await service.getOrCompile(guestCtx(), "pt_blog", "blog-public");
  assert.equal(verified?.state, "fresh");
  assert.equal(await service.readCurrent(guestCtx(), "pt_blog", "blog-public", ["ws_new"]), null);
  const ctx = guestCtx();
  ctx.viewer.visible_scopes = ["owner-private", "blog-public"];
  assert.equal(await service.readCurrent(ctx, "ws_notes", "owner-private", ["ws_notes"]), null);
});

test("content hash change invalidates cache and recompiles with the model", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "savalet-corpus-"));
  try {
    const files = FILES.map((file) => ({ ...file }));
    const ipc = createMockSavaletdClient({ files, evidences: EVIDENCES, changes: CHANGES });
    const llm = new MockLlmGateway({
      replies: [
        {
          text: JSON.stringify({
            summary: "第一次编译",
            themes: [{ name: "算法", evidence_doc_ids: ["d_a"], confidence: 0.9 }],
            style_observations: [],
            representative_doc_ids: ["d_a"],
          }),
        },
        {
          text: JSON.stringify({
            summary: "第二次编译",
            themes: [{ name: "算法与回溯", evidence_doc_ids: ["d_a", "d_b"], confidence: 0.9 }],
            style_observations: [],
            representative_doc_ids: ["d_a", "d_b"],
          }),
        },
      ],
    });
    const service = createCorpusProfileService({ ipc, llm, data_dir: dataDir });
    const first = await service.getOrCompile(guestCtx(), "ws_blog", "blog-public");
    assert.equal(first?.summary, "第一次编译");
    assert.equal(llm.callCount, 1);

    const target = files.find((file) => file.doc_id === "d_a");
    assert.ok(target);
    target.content_hash = "blake3:changed";

    const second = await service.getOrCompile(guestCtx(), "ws_blog", "blog-public");
    assert.equal(llm.callCount, 2, "内容哈希变化后必须重新编译");
    assert.equal(second?.summary, "第二次编译");
    assert.notEqual(second?.source_snapshot, first?.source_snapshot);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("corpus profile rejects out-of-scope workspaces and lint reports stale/missing docs", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "savalet-corpus-"));
  try {
    const service = createCorpusProfileService({ ipc: makeIpc(), data_dir: dataDir });
    const privateProfile = await service.getOrCompile(guestCtx(), "ws_notes", "ws:notes");
    assert.equal(privateProfile, null, "公开访客不能编译私人工作区画像");

    const profile = await service.getOrCompile(guestCtx(), "ws_blog", "blog-public");
    assert.ok(profile);
    const noIssues = service.lint(profile!, FILES.filter((file) => file.visibility === "blog-public"));
    assert.deepEqual(noIssues, []);

    const changed = FILES.filter((file) => file.visibility === "blog-public").map((file, index) =>
      index === 0 ? { ...file, content_hash: "blake3:changed" } : file,
    );
    const stale = service.lint(profile!, changed);
    assert.ok(stale.some((issue) => issue.code === "STALE_PROFILE"));

    const missing = service.lint(profile!, changed.slice(0, 1));
    assert.ok(
      missing.some(
        (issue) => issue.code === "MISSING_EVIDENCE_DOC" && issue.doc_id === "d_b",
      ),
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("LIBRARY.md keeps manual override and snapshot ignores file order", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "savalet-corpus-"));
  try {
    const service = createCorpusProfileService({ ipc: makeIpc(), data_dir: dataDir });
    const profile = await service.getOrCompile(guestCtx(), "ws_blog", "blog-public");
    assert.ok(profile);

    const overridePath = corpusManualOverridePath(dataDir, "ws_blog", "blog-public");
    await mkdir(dirname(overridePath), { recursive: true });
    await writeFile(overridePath, "人工补充：优先阅读 Tarjan 一篇。", "utf8");

    const rendered = service.renderLibraryMarkdown(
      profile!,
      FILES.filter((file) => file.visibility === "blog-public"),
      CHANGES,
    );
    assert.match(rendered, /# LIBRARY: ws_blog/);
    assert.match(rendered, /<!-- savalet:manual-override:start -->/);
    assert.match(rendered, /人工补充：优先阅读 Tarjan 一篇。/);
    assert.match(rendered, /content\/blog\/a\.md/);
    assert.doesNotMatch(rendered, /private\.md/);

    const explicit = service.renderLibraryMarkdown(
      profile!,
      FILES,
      CHANGES,
      { manual_override: "显式覆盖内容" },
    );
    assert.match(explicit, /显式覆盖内容/);
    assert.doesNotMatch(explicit, /人工补充：优先阅读 Tarjan 一篇。/);
    assert.doesNotMatch(explicit, /private\.md/, "渲染时必须按画像作用域过滤文件");

    const publicFiles = FILES.filter((file) => file.visibility === "blog-public");
    assert.equal(
      computeCorpusSnapshot(publicFiles),
      computeCorpusSnapshot([...publicFiles].reverse()),
      "快照必须与文件顺序无关",
    );
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("multi-root partition (pt_*) compiles unified CorpusProfile across multiple workspaces sharing one scope", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "savalet-corpus-pt-"));
  try {
    const partitionFiles: FileRecord[] = [
      {
        file_id: "fl_inf_1",
        doc_id: "d_inf_1",
        workspace_id: "ws_infblog_root1",
        rel_path: "posts/main.md",
        mime: "text/markdown",
        size_bytes: 180,
        content_hash: "blake3:inf1",
        processing_depth: "deep-index",
        visibility: "ws:infblog",
        index_state: "indexed",
        source_updated_at: "2026-10-01T00:00:00Z",
        indexed_at: "2026-11-22T00:00:00Z",
        error_message: null,
      },
      {
        file_id: "fl_inf_2",
        doc_id: "d_inf_2",
        workspace_id: "ws_infblog_staging",
        rel_path: "drafts/next-post.md",
        mime: "text/markdown",
        size_bytes: 200,
        content_hash: "blake3:inf2",
        processing_depth: "deep-index",
        visibility: "ws:infblog",
        index_state: "indexed",
        source_updated_at: "2026-10-02T00:00:00Z",
        indexed_at: "2026-11-22T00:00:00Z",
        error_message: null,
      },
    ];
    const partitionEvidences: Evidence[] = [
      {
        evidence_id: "ev_inf_1",
        doc_id: "d_inf_1",
        source_type: "article",
        source_id: "main",
        title: "InfBlog 主站结构",
        locator: { workspace_id: "ws_infblog_root1", path: "posts/main.md", start_line: 1, end_line: 20 },
        text: "InfBlog 主站正文与归档结构。",
        content_version: "blake3:inf1",
        visibility: "ws:infblog",
      },
      {
        evidence_id: "ev_inf_2",
        doc_id: "d_inf_2",
        source_type: "article",
        source_id: "next-post",
        title: "博客暂存草稿",
        locator: { workspace_id: "ws_infblog_staging", path: "drafts/next-post.md", start_line: 1, end_line: 20 },
        text: "个人博客暂存处中的新文章大纲。",
        content_version: "blake3:inf2",
        visibility: "ws:infblog",
      },
    ];
    const ownerCtx: RequestContext = {
      request_id: "req_pt",
      session_id: "ses_pt",
      message: "总结 InfBlog 分区内容",
      received_at: "2026-11-22T10:00:00Z",
      viewer: { role: "owner", user_id: "owner", visible_scopes: ["ws:infblog", "global"] },
      location: { kind: "local", workspace_id: "pt_infblog" },
    };
    const ipc = createMockSavaletdClient({
      files: partitionFiles,
      evidences: partitionEvidences,
      changes: [],
    });
    const llm = new MockLlmGateway({
      replies: [
        {
          text: JSON.stringify({
            summary: "InfBlog 分区汇总主站与暂存草稿两个目录。",
            themes: [{ name: "个人博客", evidence_doc_ids: ["d_inf_1", "d_inf_2"], confidence: 0.9 }],
            style_observations: [],
            representative_doc_ids: ["d_inf_1", "d_inf_2"],
          }),
        },
        {
          text: JSON.stringify({
            summary: "InfBlog 分区新增暂存稿件后的增量归纳。",
            themes: [{ name: "个人博客", evidence_doc_ids: ["d_inf_1", "d_inf_2", "d_inf_3"], confidence: 0.95 }],
            style_observations: [],
            representative_doc_ids: ["d_inf_1", "d_inf_3"],
          }),
        },
      ],
    });
    const service = createCorpusProfileService({ ipc, llm, data_dir: dataDir });
    const first = await service.getOrCompile(ownerCtx, "pt_infblog", "ws:infblog");
    assert.ok(first);
    assert.equal(llm.callCount, 1);
    assert.deepEqual(first!.representative_doc_ids, ["d_inf_1", "d_inf_2"]);

    // 向第二个本机目录追加新文件，必须触发统一快照变化并重新编译
    partitionFiles.push({
      file_id: "fl_inf_3",
      doc_id: "d_inf_3",
      workspace_id: "ws_infblog_staging",
      rel_path: "drafts/added.md",
      mime: "text/markdown",
      size_bytes: 160,
      content_hash: "blake3:inf3",
      processing_depth: "deep-index",
      visibility: "ws:infblog",
      index_state: "indexed",
      source_updated_at: "2026-11-22T00:00:00Z",
      indexed_at: "2026-11-22T00:00:00Z",
      error_message: null,
    });
    const second = await service.getOrCompile(ownerCtx, "pt_infblog", "ws:infblog");
    assert.ok(second);
    assert.equal(llm.callCount, 2, "同分区任意目录新增文件后必须触发重新编译");
    assert.notEqual(second!.source_snapshot, first!.source_snapshot);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("freezing during sampling or generation discards the entire in-flight summary", async t => {
  const data_dir = await mkdtemp(join(tmpdir(), "corpus-frozen-"));
  t.after(() => rm(data_dir, { recursive: true, force: true }));
  for (const phase of ["before-slice", "after-slice", "model"]) {
    const ipc = createMockSavaletdClient({ files: FILES, changes: [], evidences: EVIDENCES });
    const freeze = () => ipc.setWorkspaceActivity!({ workspace_id: "ws_blog", frozen: true });
    const slice = ipc.sliceDocument;
    if (phase !== "model") ipc.sliceDocument = async args => {
      if (phase === "before-slice") await freeze();
      const r = await slice(args);
      if (phase === "after-slice") await freeze();
      return r;
    };
    const llm = new MockLlmGateway({ handler: async () => {
      await freeze();
      return { text: JSON.stringify({ summary: "obsolete" }) };
    } });
    const service = createCorpusProfileService({ ipc, llm, data_dir });
    assert.equal(await service.getOrCompile(guestCtx(), "pt_blog", "blog-public"), null);
    assert.equal(llm.callCount, phase === "model" ? 1 : 0);
    assert.equal(await service.readCurrent(guestCtx(), "pt_blog", "blog-public", ["ws_blog"]), null);
  }
});
