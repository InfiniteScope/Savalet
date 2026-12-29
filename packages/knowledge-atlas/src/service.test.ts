import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMockSavaletdClient, type Evidence, type FileRecord } from "@savalet/contracts";
import { MockLlmGateway, type LlmGateway } from "@savalet/llm-gateway";
import { createKnowledgeAtlasService, type AtlasPartitionContext } from "./index.ts";
import { buildFeatureFromSlice } from "./extract.ts";
import { buildDeterministicSemanticDomains, buildStructureDomains } from "./taxonomy.ts";

function makeFile(overrides: Partial<FileRecord> & { doc_id: string; rel_path: string }): FileRecord {
  const docId = overrides.doc_id;
  return {
    file_id: overrides.file_id ?? `f_${docId}`,
    doc_id: docId,
    workspace_id: overrides.workspace_id ?? "ws_notes",
    rel_path: overrides.rel_path,
    mime: overrides.mime ?? "text/markdown",
    size_bytes: overrides.size_bytes ?? 512,
    content_hash: overrides.content_hash ?? `hash_${docId}`,
    processing_depth: overrides.processing_depth ?? "deep-index",
    visibility: overrides.visibility ?? "ws:notes",
    index_state: overrides.index_state ?? "indexed",
    source_updated_at: overrides.source_updated_at ?? "2026-11-20T08:00:00.000Z",
    indexed_at: overrides.indexed_at ?? "2026-11-20T08:05:00.000Z",
    error_message: null,
  };
}

function sampleFixture() {
  const files: FileRecord[] = [
    makeFile({
      doc_id: "d_blog_rag",
      workspace_id: "ws_blog",
      visibility: "blog-public",
      rel_path: "posts/hybrid-rag-design.md",
    }),
    makeFile({
      doc_id: "d_blog_tarjan",
      workspace_id: "ws_blog",
      visibility: "blog-public",
      rel_path: "posts/tarjan-scc.md",
    }),
    makeFile({
      doc_id: "d_priv_mcp",
      workspace_id: "ws_notes",
      visibility: "ws:notes",
      rel_path: "architecture/mcp-protocol.md",
    }),
    makeFile({
      doc_id: "d_priv_sec",
      workspace_id: "ws_notes",
      visibility: "ws:notes",
      rel_path: "security/csp-and-ssrf.md",
    }),
  ];

  const documents: Record<string, string> = {
    d_blog_rag: "---\ntitle: 混合检索 RAG 实践\ntags: [rag, search, rust]\ncategories: [人工智能]\n---\n# 混合检索 RAG 实践\n探讨 FTS5 与向量 RRF 融合检索。",
    d_blog_tarjan: "---\ntitle: Tarjan 强连通分量笔记\ntags: [algorithm, graph]\ncategories: [算法笔记]\n---\n# Tarjan 强连通分量\n讲解有向图 Tarjan 算法核心思想。",
    d_priv_mcp: "---\ntitle: 私有 MCP 接入协议设计\ntags: [mcp, agent, rag]\n---\n# 私有 MCP 协议设计\n记录内部 Agent Harness 与上下文打包约定。",
    d_priv_sec: "---\ntitle: CSP 与 SSRF 私有安全清单\ntags: [security, csp, rust]\n---\n# 安全护栏清单\n内部密钥隔离与安全测试记录。",
  };

  const partitions: AtlasPartitionContext[] = [
    { id: "pt_blog", name: "公开博客", scope: "blog-public", workspace_ids: ["ws_blog"] },
    { id: "pt_notes", name: "私有笔记", scope: "ws:notes", workspace_ids: ["ws_notes"] },
  ];

  const evidences: Evidence[] = files.map((file) => ({
    evidence_id: `ev_${file.doc_id}`,
    doc_id: file.doc_id,
    source_type: file.visibility === "blog-public" ? "article" : "note",
    source_id: file.workspace_id,
    title: file.rel_path,
    locator: { workspace_id: file.workspace_id, path: file.rel_path, start_line: 1, end_line: 20 },
    text: documents[file.doc_id] ?? "",
    content_version: file.content_hash,
    visibility: file.visibility,
  }));

  return { files, evidences, partitions };
}

test("a large folder tree keeps every document, including names matching the overflow group", () => {
  const docs = Array.from({ length: 15 }, (_, i) => Array.from({ length: 11 }, (_, j) => {
    const dir = i === 0 ? "其他子目录" : `folder-${i}`;
    const rel_path = `${dir}/${j === 0 ? "其他子目录" : j}/note.md`;
    return buildFeatureFromSlice(makeFile({ doc_id: `doc-${i}-${j}`, rel_path }), "p", "P", null);
  })).flat();
  for (const single of [true, false]) {
    const domains = buildStructureDomains(docs, single);
    const topics = domains.flatMap(d => d.topics);
    assert.ok(domains.length <= 13 && domains.every(d => d.topics.length <= 9));
    assert.equal(new Set(domains.map(d => d.id)).size, domains.length);
    assert.equal(new Set(topics.map(t => t.id)).size, topics.length);
    assert.deepEqual(topics.flatMap(t => t.doc_ids).sort(), docs.map(d => d.doc_id).sort());
  }
});

test("automatic domains use the library's own evidence rather than guessed fields of expertise", () => {
  const make = (doc_id: string, rel_path: string, text: string | null = null) =>
    buildFeatureFromSlice(makeFile({ doc_id, rel_path }), "home", "家庭资料", text);
  const domains = buildDeterministicSemanticDomains([
    make("recipe", "菜谱/主题餐设计.md", "---\ncategory: 婚宴\n---\n安全指南"),
    make("child", "育儿/儿童安全指南.pdf"),
    make("flower", "花盆设计.md", "# 花盆设计\n#园艺"),
    make("tree", "tree.md", "# tree\n#园艺"),
    make("trip", "旅行计划-住宿.pdf"),
    make("drive", "旅行计划-行车.pdf"),
    make("bill", "水费单.pdf"),
    make("code", "src/main.py", "---\ntags: [python]\n---\n# 数据处理"),
  ]);
  const byDocument = (id: string) => domains.find((d) => d.topics.some((t) => t.doc_ids.includes(id)))?.label;
  assert.equal(byDocument("recipe"), "婚宴");
  assert.equal(byDocument("child"), "育儿");
  assert.equal(byDocument("flower"), "园艺");
  assert.equal(byDocument("tree"), "园艺");
  assert.equal(byDocument("trip"), "旅行计划");
  assert.equal(byDocument("drive"), "旅行计划");
  assert.equal(byDocument("bill"), "家庭资料");
  assert.equal(byDocument("code"), "python");
  assert.doesNotMatch(JSON.stringify(domains), /React|SSRF|论文与报告|核心源码|图论/);
});

test("an old deterministic cache cannot restore preset domains or erase manual labels", async () => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-atlas-migrate-"));
  try {
    const files = [makeFile({ doc_id: "d_child", rel_path: "育儿/儿童安全指南.pdf" })];
    const service = createKnowledgeAtlasService({
      ipc: createMockSavaletdClient({ files }),
      getPartitions: () => [{ id: "home", name: "家庭", scope: "ws:notes", workspace_ids: ["ws_notes"] }],
      data_dir: dir,
    });
    const options = { visible_scopes: ["ws:notes"] };
    const graph = await service.refreshOwnerAtlas({ ...options, strategy: "full", sync_public: false });
    const domain = graph.nodes.find((n) => n.kind === "domain")!;
    assert.equal(domain.label, "育儿");
    await service.patchOwnerNode({ ...options, node_id: domain.id, patch: { custom_label: "亲子活动", pinned: true } });
    const path = join(dir, "owner-all.semantic.json");
    const cache = JSON.parse(await readFile(path, "utf8"));
    delete cache.heuristic_revision;
    Object.assign(cache.domains[0], { id: "domain:security", label: "安全边界与合规", summary: "SSRF" });
    await writeFile(path, JSON.stringify(cache));
    const restored = await service.getOwnerAtlas(options);
    assert.equal(restored.stats.visible_docs, 1);
    assert.ok(restored.nodes.some((n) => n.label === "亲子活动" && n.pinned));
    assert.doesNotMatch(JSON.stringify(restored), /安全边界与合规|SSRF/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("selecting a partition applies the atlas budget after scoping, including workspaces sharing a scope", async t => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-atlas-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = Array.from({ length: 4001 }, (_, i) => makeFile({ doc_id: "n" + i, rel_path: i + ".md" }));
  files.push(makeFile({ doc_id: "late", workspace_id: "ws_extra", rel_path: "later/file.md" }));
  files.push(makeFile({ doc_id: "blocked", workspace_id: "ws_extra", rel_path: "blocked.md", visibility: "private" }));
  const ipc = createMockSavaletdClient({ files });
  const service = createKnowledgeAtlasService({
    ipc, data_dir: dir,
    getPartitions: () => [
      { id: "notes", name: "Notes", scope: "ws:notes", workspace_ids: ["ws_notes"] },
      { id: "extra", name: "Extra", scope: "ws:notes", workspace_ids: ["ws_extra"] },
    ],
  });
  const scope = { visible_scopes: ["ws:notes"], mode: "structure" } as const;
  const graph = await service.getOwnerAtlas({ ...scope, partition_id: "extra" });
  assert.deepEqual(graph.partitions.map(p => p.doc_count), [4001, 1]);
  assert.deepEqual(graph.nodes.filter(n => n.kind === "document").map(n => n.doc_id), ["late"]);
  const large = await service.getOwnerAtlas({ ...scope, partition_id: "notes" });
  assert.equal(large.stats.total_docs, 4000);
  assert.equal(large.stats.visible_docs, 4000);
  assert.ok(large.nodes.every(n => n.doc_id !== "late" && n.doc_id !== "blocked"));
  await assert.rejects(service.getOwnerAtlas({ ...scope, partition_id: "gone" }), /partition unavailable/);
  const legacy = createKnowledgeAtlasService({
    ipc: { ...createMockSavaletdClient({ files: files.slice(-2) }), catalogSummary: undefined },
    data_dir: join(dir, "legacy"), getPartitions: () => [],
  });
  const oldGraph = await legacy.getOwnerAtlas(scope);
  assert.deepEqual(oldGraph.nodes.filter(n => n.doc_id).map(n => n.doc_id), ["late"]);
});

test("deterministic fallback supports semantic, structure, hybrid and single-partition views", async () => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-atlas-"));
  try {
    const { files, evidences, partitions } = sampleFixture();
    const ipc = createMockSavaletdClient({ files, evidences });
    const service = createKnowledgeAtlasService({
      ipc,
      getPartitions: () => partitions,
      data_dir: dir,
      now: () => Date.parse("2026-11-26T00:00:00.000Z"),
    });

    const semantic = await service.getOwnerAtlas({
      visible_scopes: ["blog-public", "ws:notes"],
      mode: "semantic",
    });
    assert.equal(semantic.mode, "semantic");
    assert.equal(semantic.readonly, false);
    assert.equal(semantic.sync.compiler, "deterministic_semantic");
    assert.equal(semantic.sync.degraded, true);
    assert.equal(semantic.stats.total_docs, 4);
    assert.equal(semantic.stats.visible_docs, 4);
    assert.ok(semantic.stats.domains >= 2);
    assert.ok(semantic.nodes.some((n) => n.kind === "tag"));

    const structure = await service.getOwnerAtlas({
      visible_scopes: ["blog-public", "ws:notes"],
      mode: "structure",
    });
    assert.equal(structure.sync.compiler, "structure");
    const structDomains = structure.nodes.filter((n) => n.kind === "domain").map((n) => n.label);
    assert.ok(structDomains.includes("公开博客"));
    assert.ok(structDomains.includes("私有笔记"));

    const hybrid = await service.getOwnerAtlas({
      visible_scopes: ["blog-public", "ws:notes"],
      mode: "hybrid",
    });
    assert.equal(hybrid.mode, "hybrid");
    assert.equal(hybrid.stats.visible_docs, 4);

    // 单分区聚合只包含该分区的文档
    const single = await service.getOwnerAtlas({
      visible_scopes: ["blog-public", "ws:notes"],
      mode: "semantic",
      partition_id: "pt_notes",
    });
    assert.equal(single.partition_id, "pt_notes");
    assert.equal(single.partition_name, "私有笔记");
    assert.equal(single.stats.visible_docs, 2);
    assert.ok(single.nodes.every((n) => n.doc_id !== "d_blog_rag"));

    service.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("LLM full compile, delta-only incremental update, and override survival across recompile", async () => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-atlas-llm-"));
  try {
    const { files, evidences, partitions } = sampleFixture();
    const mutableFiles = [...files];
    const mutableEvidences = [...evidences];
    const ipc = createMockSavaletdClient({ files: mutableFiles, evidences: mutableEvidences });

    let calls = 0;
    const prompts: string[] = [];
    let fullVersion = 1;
    const llm: LlmGateway = {
      async generate(envelope, budget) {
        calls += 1;
        prompts.push(envelope.dynamic_suffix.join("\n"));
        // 增量请求
        if (envelope.stable_prefix.join("").includes("增量主题归类器")) {
          assert.equal(budget.model_tier, "fast");
          return {
            text: JSON.stringify({
              assignments: [
                {
                  doc_id: "d_new_eval",
                  domain_id: "domain:a",
                  new_topic_label: "评测体系",
                  tags: ["eval", "rag"],
                },
              ],
            }),
            usage: { model_calls: 1, model_tier: "fast", input_tokens: 100, output_tokens: 40, cached_tokens: 0, latency_ms: 10 },
          };
        }

        // 全量请求（两次全量刻意给不同标签名，验证 Jaccard 锚点迁移人工重命名与钉选）
        const aiLabel = fullVersion === 1 ? "AI 与检索架构" : "智能检索与系统";
        return {
          text: JSON.stringify({
            domains: [
              {
                label: aiLabel,
                summary: "RAG、MCP 与安全工程",
                topics: [
                  {
                    label: fullVersion === 1 ? "检索与协议" : "上下文检索协议",
                    summary: "混合检索与 MCP 接入",
                    doc_ids: ["d_blog_rag", "d_priv_mcp"],
                    tags: ["rag", "mcp"],
                  },
                  {
                    label: "安全与护栏",
                    summary: "CSP 与 SSRF 防线",
                    doc_ids: ["d_priv_sec"],
                    tags: ["security"],
                  },
                ],
              },
              {
                label: "算法专题",
                summary: "图论算法笔记",
                topics: [
                  {
                    label: "图论算法",
                    summary: "Tarjan 强连通分量",
                    doc_ids: ["d_blog_tarjan"],
                    tags: ["algorithm"],
                  },
                ],
              },
            ],
          }),
          usage: { model_calls: 1, model_tier: "main", input_tokens: 200, output_tokens: 120, cached_tokens: 0, latency_ms: 20 },
        };
      },
    };

    const service = createKnowledgeAtlasService({
      ipc,
      llm,
      getPartitions: () => partitions,
      data_dir: dir,
      now: () => Date.parse("2026-11-26T00:00:00.000Z"),
    });

    const compiled = await service.refreshOwnerAtlas({
      visible_scopes: ["blog-public", "ws:notes"],
      strategy: "full",
      sync_public: false,
    });
    assert.equal(compiled.sync.compiler, "llm_semantic");
    assert.equal(compiled.sync.degraded, false);
    assert.equal(calls, 1);

    // 主人重命名并钉选一个 L2 专题节点
    const topicNode = compiled.nodes.find((n) => n.kind === "topic" && n.label === "检索与协议");
    assert.ok(topicNode);
    const patched = await service.patchOwnerNode({
      visible_scopes: ["blog-public", "ws:notes"],
      node_id: topicNode.id,
      patch: { custom_label: "我的核心 RAG 专题", pinned: true },
    });
    const patchedNode = patched.graph.nodes.find((n) => n.id === topicNode.id);
    assert.equal(patchedNode?.label, "我的核心 RAG 专题");
    assert.equal(patchedNode?.pinned, true);
    assert.equal(patchedNode?.renamed, true);
    assert.equal(patched.synced_to_public, false, "含私有文档的全局专题绝不可同步到公开 overrides");

    // 新增 1 篇文档，验证增量更新只送新增文档且使用 fast 档
    mutableFiles.push(
      makeFile({
        doc_id: "d_new_eval",
        workspace_id: "ws_notes",
        visibility: "ws:notes",
        rel_path: "eval/rag-benchmark.md",
      }),
    );
    mutableEvidences.push({
      evidence_id: "ev_d_new_eval",
      doc_id: "d_new_eval",
      source_type: "note",
      source_id: "ws_notes",
      title: "RAG 基准评测",
      locator: { workspace_id: "ws_notes", path: "eval/rag-benchmark.md", start_line: 1, end_line: 10 },
      text: "# RAG 基准评测\n记录延迟与召回率指标。",
      content_version: "hash_d_new_eval",
      visibility: "ws:notes",
    });

    const inc = await service.refreshOwnerAtlas({
      visible_scopes: ["blog-public", "ws:notes"],
      strategy: "incremental",
      sync_public: false,
    });
    assert.equal(calls, 2);
    assert.ok(prompts[1]?.includes("d_new_eval"));
    assert.ok(!prompts[1]?.includes("d_blog_tarjan"), "增量归类不应重送未变动存量文档");
    assert.equal(inc.stats.visible_docs, 5);

    // 触发全量重归纳（模型返回了全新的专题名称），验证人工重命名与钉选经锚点文档无损迁回！
    fullVersion = 2;
    const recompiled = await service.refreshOwnerAtlas({
      visible_scopes: ["blog-public", "ws:notes"],
      strategy: "full",
      sync_public: false,
    });
    const migrated = recompiled.nodes.find((n) => n.kind === "topic" && n.label === "我的核心 RAG 专题");
    assert.ok(migrated, "全量重编译后人工重命名应通过锚点文档无损迁回");
    assert.equal(migrated?.pinned, true);

    service.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("public /atlas strictly isolates blog-public and never triggers LLM on guest requests", async () => {
  const dir = await mkdtemp(join(tmpdir(), "savalet-atlas-pub-"));
  try {
    const { files, evidences, partitions } = sampleFixture();
    const ipc = createMockSavaletdClient({ files, evidences });

    let llmCalls = 0;
    const llm: LlmGateway = {
      async generate() {
        llmCalls += 1;
        return {
          text: JSON.stringify({
            domains: [
              {
                label: "公开精选",
                summary: "公开博客主题",
                topics: [
                  {
                    label: "技术文章",
                    summary: "公开文章",
                    doc_ids: ["d_blog_rag", "d_blog_tarjan"],
                    tags: ["blog"],
                  },
                ],
              },
            ],
          }),
          usage: { model_calls: 1, model_tier: "fast", input_tokens: 50, output_tokens: 50, cached_tokens: 0, latency_ms: 5 },
        };
      },
    };

    const service = createKnowledgeAtlasService({
      ipc,
      llm,
      getPartitions: () => partitions,
      data_dir: dir,
    });

    // 访客直接访问未编译的公开图谱：0 LLM 调用、0 私有数据泄露
    const guestFirst = await service.getPublicAtlas({ mode: "semantic" });
    assert.equal(llmCalls, 0, "访客请求绝不可触发在线 LLM 编译");
    assert.equal(guestFirst.audience, "public");
    assert.equal(guestFirst.readonly, true);
    assert.equal(guestFirst.stats.visible_docs, 2);
    const serialized = JSON.stringify(guestFirst);
    assert.ok(!serialized.includes("d_priv_mcp"), "绝不可包含私有文档 ID");
    assert.ok(!serialized.includes("d_priv_sec"), "绝不可包含私有文档 ID");
    assert.ok(!serialized.includes("私有笔记"), "绝不可包含私有分区名称");

    // 主人在公开分区上刷新并策展钉选，访客随后读取到公开策展结果（仍 0 私有泄露）
    await service.refreshOwnerAtlas({
      visible_scopes: ["blog-public", "ws:notes"],
      partition_id: "pt_blog",
      strategy: "full",
      sync_public: true,
    });
    assert.ok(llmCalls >= 1);

    const ownerBlog = await service.getOwnerAtlas({
      visible_scopes: ["blog-public", "ws:notes"],
      partition_id: "pt_blog",
      trigger_auto_sync: false,
    });
    const pubDoc = ownerBlog.nodes.find((n) => n.doc_id === "d_blog_rag");
    assert.ok(pubDoc);
    const curated = await service.patchOwnerNode({
      visible_scopes: ["blog-public", "ws:notes"],
      partition_id: "pt_blog",
      node_id: pubDoc.id,
      patch: { pinned: true },
    });
    assert.equal(curated.synced_to_public, true);

    const callsBeforeGuest = llmCalls;
    const guestCurated = await service.getPublicAtlas({ mode: "semantic" });
    assert.equal(llmCalls, callsBeforeGuest, "访客读取缓存仍 0 次 LLM 调用");
    assert.equal(guestCurated.sync.compiler, "llm_semantic");
    assert.equal(
      guestCurated.nodes.find((n) => n.doc_id === "d_blog_rag")?.pinned,
      true,
      "主人在公开分区的钉选应同步展现在公开图谱上",
    );

    service.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a frozen member cannot leak labels from a mixed semantic cache or trigger a paid refresh", async t => {
  const dir = await mkdtemp(join(tmpdir(), "atlas-frozen-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ipc = createMockSavaletdClient({ files: [
    makeFile({ doc_id: "shown", rel_path: "shelf/book.md" }),
    makeFile({ doc_id: "hidden", workspace_id: "other", rel_path: "shelf/unreleased.md" }),
  ] });
  const options = { visible_scopes: ["ws:notes"] };
  const deps = { ipc, data_dir: dir, getPartitions: () => [] };
  const first = createKnowledgeAtlasService(deps);
  await first.refreshOwnerAtlas({ ...options, strategy: "full", sync_public: false });
  first.dispose();
  const path = join(dir, "owner-all.semantic.json");
  const cache = JSON.parse(await readFile(path, "utf8"));
  cache.compiler = "llm_semantic";
  cache.domains[0].summary = "unreleased findings";
  cache.domains[0].label = "mixed-secret";
  await writeFile(path, JSON.stringify(cache));
  const llm = new MockLlmGateway();
  const service = createKnowledgeAtlasService({ ...deps, llm });
  t.after(() => service.dispose());
  assert.match(JSON.stringify(await service.getOwnerAtlas(options)), /mixed-secret/);
  await ipc.setWorkspaceActivity!({ workspace_id: "other", frozen: true });
  for (const mode of ["semantic", "hybrid", "structure"] as const) {
    const graph = await service.getOwnerAtlas({ ...options, mode });
    assert.equal(graph.stats.visible_docs, 1);
    assert.equal(graph.sync.compiling, false);
    assert.doesNotMatch(JSON.stringify(graph), /mixed-secret|unreleased/);
  }
  await ipc.setWorkspaceActivity!({ workspace_id: "other", frozen: false });
  assert.match(JSON.stringify(await service.getOwnerAtlas(options)), /mixed-secret/);
  assert.equal(llm.callCount, 0);
});
