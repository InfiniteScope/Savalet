import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createMockSavaletdClient } from "@savalet/contracts";
import { MockLlmGateway } from "@savalet/llm-gateway";
import { createOutlineService } from "./outline-service.ts";

test("createOutlineService defaults to 0-LLM deterministic outline and caches optional LLM summaries by content_hash", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "savalet-outline-svc-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ipc = createMockSavaletdClient({
    files: [
      {
        file_id: "fl_paper",
        doc_id: "doc_paper",
        workspace_id: "ws_papers",
        rel_path: "papers/attention.pdf",
        mime: "application/pdf",
        size_bytes: 5120,
        content_hash: "blake3:hash_v1",
        processing_depth: "deep-index",
        visibility: "ws:papers",
        index_state: "indexed",
        source_updated_at: "2026-12-04T00:00:00Z",
        indexed_at: "2026-12-04T00:00:00Z",
        error_message: null,
      },
    ],
    evidences: [
      {
        evidence_id: "ev_p1",
        doc_id: "doc_paper",
        source_type: "note",
        source_id: "papers/attention.pdf",
        title: "Attention Is All You Need",
        locator: { workspace_id: "ws_papers", path: "papers/attention.pdf", start_line: 1, end_line: 20 },
        text: [
          "## Page 1",
          "Abstract",
          "The dominant sequence transduction models are based on recurrent or convolutional networks.",
          "1 Introduction",
          "Recurrent models factor computation along symbol positions.",
          "2 Model Architecture",
          "The Transformer follows an encoder-decoder architecture using stacked self-attention.",
        ].join("\n"),
        content_version: "blake3:hash_v1",
        visibility: "ws:papers",
      },
    ],
  });

  const llm = new MockLlmGateway({
    handler: ({ envelope }) => {
      const suffix = envelope.dynamic_suffix.join("\n");
      const ids = [...suffix.matchAll(/\[(sec_[a-f0-9]+)\]/g)].map((m) => m[1]!);
      return {
        text: JSON.stringify({
          l0_summary: "提出完全基于自注意力机制的 Transformer 序列建模架构。",
          node_summaries: Object.fromEntries(ids.map((id, i) => [id, `第 ${i + 1} 节核心摘要。`])),
        }),
      };
    },
  });

  const cachePath = join(dir, "outline-summaries.json");
  const service = createOutlineService({
    ipc,
    cache_path: cachePath,
    get_llm: () => llm,
    get_model_label: () => "fast-mock",
  });

  // 1) 默认模式（use_llm: false）：0 模型调用，确定性出树
  const det = await service.getOutline(
    { visible_scopes: ["ws:papers"], doc_id: "doc_paper" },
    { use_llm: false },
  );
  assert.equal(llm.callCount, 0);
  assert.equal(det.summary_source, "deterministic");
  assert.equal(det.nodes.length, 3);

  // 2) 开启 LLM 摘要：仅调用 1 次 fast 模型并落盘缓存
  const enhanced = await service.getOutline(
    { visible_scopes: ["ws:papers"], doc_id: "doc_paper" },
    { use_llm: true },
  );
  assert.equal(llm.callCount, 1);
  assert.equal(enhanced.summary_source, "llm");
  assert.match(enhanced.l0_summary, /Transformer/);
  assert.equal(enhanced.nodes[0]?.summary, "第 1 节核心摘要。");

  // 3) 再次读取（哪怕新建 service 实例加载磁盘缓存）：0 次模型调用，直接命中同哈希缓存
  const reloaded = createOutlineService({
    ipc,
    cache_path: cachePath,
    get_llm: () => llm,
  });
  const cachedHit = await reloaded.getOutline(
    { visible_scopes: ["ws:papers"], doc_id: "doc_paper" },
    { use_llm: true },
  );
  assert.equal(llm.callCount, 1, "同内容哈希应直接复用磁盘缓存，不重复调用模型");
  assert.equal(cachedHit.summary_source, "llm");
});
