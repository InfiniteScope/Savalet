import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  applyCachedOutlineSummaries,
  buildDocumentOutline,
  createMockSavaletdClient,
  createResilientSavaletdClient,
  createSqliteReadonlySavaletdClient,
  resolveDocumentOutline,
  formatOutlineMarkdown,
} from "./index.ts";

test("buildDocumentOutline extracts Markdown hierarchy while ignoring fenced code blocks", () => {
  const md = [
    "---",
    "title: 测试文档",
    "---",
    "# 系统设计",
    "本文概述本地知识库的分层检索架构。",
    "## 1. 数据面",
    "Rust 守护进程负责安全路径检查与索引。",
    "```bash",
    "# 这只是代码注释，不是章节标题",
    "echo hello",
    "```",
    "### 1.1 混合检索",
    "通过 FTS5 与余弦相似度 RRF 融合。",
    "## 2. 控制面",
    "TypeScript 编排层负责权限、路由与终审。",
  ].join("\n");

  const outline = buildDocumentOutline({
    doc_id: "doc_md",
    file_id: "fl_md",
    workspace_id: "ws_notes",
    rel_path: "notes/arch.md",
    mime: "text/markdown",
    visibility: "ws:notes",
    content_hash: "blake3:md1",
    text: md,
  });

  assert.equal(outline.source_kind, "markdown");
  assert.equal(outline.summary_source, "deterministic");
  assert.equal(outline.nodes.length, 4);
  assert.deepEqual(
    outline.nodes.map((n) => [n.level, n.title, n.start_line, n.end_line]),
    [
      [1, "系统设计", 4, 15],
      [2, "1. 数据面", 6, 13],
      [3, "1.1 混合检索", 12, 13],
      [2, "2. 控制面", 14, 15],
    ],
  );
  assert.equal(outline.nodes[2]?.heading_path, "系统设计 > 1. 数据面 > 1.1 混合检索");
  assert.ok(!outline.nodes.some((n) => n.title.includes("代码注释")));
  const rendered = formatOutlineMarkdown(outline);
  assert.match(rendered, /L6-L13/);
  assert.match(rendered, /0-LLM 结构解析/);
});

test("buildDocumentOutline extracts academic paper sections from PDF text and falls back to Page markers", () => {
  const paper = [
    "## Page 1",
    "Harness Engineering for Autonomous Agents",
    "Abstract",
    "We study lightweight context harnesses that minimize token overhead while preserving accuracy.",
    "1 Introduction",
    "Modern coding agents struggle with noisy flat retrieval over long research PDFs.",
    "## Page 2",
    "2 Methodology",
    "Our layered outline guides agents from overview to exact line slices.",
    "2.1 Outline Tree Construction",
    "Deterministic parsing detects headings without burning LLM tokens.",
    "References",
    "[1] Vaswani et al., 2017.",
  ].join("\n");

  const outline = buildDocumentOutline({
    doc_id: "doc_paper",
    file_id: "fl_paper",
    workspace_id: "ws_papers",
    rel_path: "Harness-Paper/harness.pdf",
    mime: "application/pdf",
    visibility: "ws:papers",
    content_hash: "blake3:pdf1",
    text: paper,
  });

  assert.equal(outline.source_kind, "paper");
  assert.deepEqual(
    outline.nodes.map((n) => [n.level, n.title]),
    [
      [1, "Abstract"],
      [1, "1 Introduction"],
      [1, "2 Methodology"],
      [2, "2.1 Outline Tree Construction"],
      [1, "References"],
    ],
  );
  assert.match(outline.l0_summary, /lightweight context harnesses/);

  // 无语义章节的扫描/幻灯片 PDF 自动退回到 Page 1..N 分页大纲
  const slides = [
    "## Page 1",
    "Slide deck cover",
    "## Page 2",
    "Architecture diagram notes",
  ].join("\n");
  const slideOutline = buildDocumentOutline({
    doc_id: "doc_slides",
    file_id: "fl_slides",
    workspace_id: "ws_papers",
    rel_path: "slides/demo.pdf",
    mime: "application/pdf",
    visibility: "ws:papers",
    content_hash: "blake3:slides1",
    text: slides,
  });
  assert.deepEqual(
    slideOutline.nodes.map((n) => n.title),
    ["Page 1", "Page 2"],
  );
});

test("buildDocumentOutline extracts code symbols and merges valid cached LLM summaries only on matching hash", () => {
  const code = [
    "export interface QueryOptions {",
    "  topK: number;",
    "}",
    "",
    "export async function runHybridSearch(query: string) {",
    "  return [query];",
    "}",
  ].join("\n");

  const base = buildDocumentOutline({
    doc_id: "doc_code",
    file_id: "fl_code",
    workspace_id: "ws_repo",
    rel_path: "src/search.ts",
    mime: "text/typescript",
    visibility: "ws:repo",
    content_hash: "blake3:v1",
    text: code,
  });

  assert.equal(base.source_kind, "code");
  assert.deepEqual(
    base.nodes.map((n) => n.title),
    ["interface QueryOptions", "function runHybridSearch"],
  );

  // 哈希一致时合并快模型摘要
  const enhanced = applyCachedOutlineSummaries(base, {
    doc_id: "doc_code",
    content_hash: "blake3:v1",
    l0_summary: "封装混合检索入口与查询参数类型定义。",
    node_summaries: {
      [base.nodes[1]!.node_id]: "执行词法与向量融合检索的核心异步入口。",
    },
    updated_at: "2026-12-04T00:00:00Z",
  });
  assert.equal(enhanced.summary_source, "llm");
  assert.equal(enhanced.l0_summary, "封装混合检索入口与查询参数类型定义。");
  assert.equal(enhanced.nodes[1]?.summary, "执行词法与向量融合检索的核心异步入口。");
  assert.equal(enhanced.nodes[1]?.summary_source, "llm");

  // 源文档哈希变更后旧摘要自动失效
  const staleIgnored = applyCachedOutlineSummaries(base, {
    doc_id: "doc_code",
    content_hash: "blake3:old_hash",
    l0_summary: "过期摘要",
    node_summaries: {},
    updated_at: "2026-12-01T00:00:00Z",
  });
  assert.equal(staleIgnored.summary_source, "deterministic");
  assert.notEqual(staleIgnored.l0_summary, "过期摘要");
});

test("createSqliteReadonlySavaletdClient.getOutline enforces visible_scopes and loads cached LLM summaries offline", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-outline-sqlite-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sqlitePath = join(dir, "savalet.sqlite");
  const db = new DatabaseSync(sqlitePath);
  db.exec(`
    CREATE TABLE files (
      file_id TEXT PRIMARY KEY,
      doc_id TEXT NOT NULL,
      workspace_id TEXT NOT NULL,
      rel_path TEXT NOT NULL,
      mime TEXT NOT NULL,
      size_bytes INTEGER NOT NULL,
      content_hash TEXT NOT NULL,
      processing_depth TEXT NOT NULL,
      visibility TEXT NOT NULL,
      index_state TEXT NOT NULL,
      source_updated_at TEXT,
      indexed_at TEXT,
      error_message TEXT
    );
    CREATE TABLE parsed_documents (
      file_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      parser_fingerprint TEXT NOT NULL,
      text TEXT NOT NULL,
      PRIMARY KEY (file_id, content_hash)
    );
  `);

  const text = "# 第一章 背景\n问题说明。\n# 第二章 方法\n核心算法推导。";
  db.prepare(
    `INSERT INTO files VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    "fl_1",
    "doc_private_1",
    "ws_notes",
    "papers/method.md",
    "text/markdown",
    120,
    "blake3:abc",
    "deep-index",
    "ws:notes",
    "indexed",
    "2026-12-04T00:00:00Z",
    "2026-12-04T00:00:00Z",
    null,
  );
  db.prepare(`INSERT INTO parsed_documents VALUES (?, ?, ?, ?)`).run(
    "fl_1",
    "doc_private_1" ? "blake3:abc" : "",
    "builtin",
    text,
  );
  db.close();

  // 写入离线 LLM 摘要缓存
  writeFileSync(
    join(dir, "outline-summaries.json"),
    JSON.stringify({
      version: 1,
      entries: {
        "doc_private_1::blake3:abc": {
          doc_id: "doc_private_1",
          content_hash: "blake3:abc",
          l0_summary: "论文阐述了背景与核心算法推导方法。",
          node_summaries: {
            "第二章 方法": "详细介绍核心优化公式与求解步骤。",
          },
          updated_at: "2026-12-04T00:00:00Z",
        },
      },
    }),
    "utf8",
  );

  const client = createSqliteReadonlySavaletdClient({ sqlite_path: sqlitePath });

  // 越权作用域（仅 blog-public）必须拒绝
  await assert.rejects(
    () => client.getOutline!({ visible_scopes: ["blog-public"], doc_id: "doc_private_1" }),
    /SCOPE_FORBIDDEN|无权访问/,
  );

  // 允许作用域离线获取大纲并自动合并缓存的 LLM 摘要
  const res = await client.getOutline!({
    visible_scopes: ["ws:notes"],
    doc_id: "doc_private_1",
  });
  assert.equal(res.outline.summary_source, "llm");
  assert.equal(res.outline.l0_summary, "论文阐述了背景与核心算法推导方法。");
  assert.equal(res.outline.nodes.length, 2);
  assert.equal(res.outline.nodes[1]?.summary, "详细介绍核心优化公式与求解步骤。");
});

test("outline pagination cancellation stops before another page through the local adapter", async () => {
  const ipc = createMockSavaletdClient({ files: [] });
  delete ipc.getOutline;
  const controller = new AbortController();
  let lookups = 0, slices = 0;
  ipc.listCatalog = async params => {
    assert.equal("signal" in params, false);
    lookups++;
    controller.abort();
    return { files: [], total: 0 };
  };
  ipc.sliceDocument = async () => { slices++; throw new Error("unreachable"); };
  const client = createResilientSavaletdClient({
    http_client: ipc, sqlite_path: join(tmpdir(), "unused-outline.sqlite"),
  });
  const params = { workspace_id: "stage", visible_scopes: ["ws:stage"], doc_id: "d_schedule" };
  await assert.rejects(resolveDocumentOutline(client, params, controller.signal), { name: "AbortError" });
  assert.deepEqual({ lookups, slices }, { lookups: 1, slices: 0 });
  assert.equal(client.lastMode(), "none");
});

test("outline fallback checks scope and version on every slice and reports the unread suffix", async () => {
  const client = createMockSavaletdClient({ files: [] });
  delete client.getOutline;
  const params = { workspace_id: "stage", visible_scopes: ["ws:stage"], doc_id: "d_schedule" };
  let mode = "stable";
  client.sliceDocument = async ({ doc_id, start_line, end_line, workspace_id }) => {
    assert.equal(workspace_id, params.workspace_id);
    const second = start_line === 201;
    return {
      evidence: {
        doc_id, title: "Schedule", source_id: "f_schedule", evidence_id: "ev_schedule",
        content_version: second && mode === "changed" ? "v2" : "v1",
        visibility: "ws:stage", source_type: "note",
        locator: { workspace_id: second && mode === "other" ? "other" : workspace_id, path: "schedule.txt", start_line, end_line },
        text: Array(200).fill("sound check").join("\n"),
      },
      truncated: true, next_cursor: "line:" + (end_line! + 1),
    };
  };
  const result = await resolveDocumentOutline(client, params);
  assert.equal(result.outline.next_line, 2401);
  mode = "changed";
  await assert.rejects(resolveDocumentOutline(client, params), { code: "INDEX_STALE" });
  mode = "other";
  await assert.rejects(resolveDocumentOutline(client, params), { code: "SCOPE_FORBIDDEN" });
});
