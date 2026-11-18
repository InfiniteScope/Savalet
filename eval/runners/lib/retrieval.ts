/**
 * 共享的切片检索逻辑。
 *
 * 平铺基线（flat RAG）与 Savalet 骨架使用同一份 BM25 索引与同一套
 * `visible_scopes` 过滤，确保对照实验比较的是“路由/编排差异”，
 * 而不是两边检索质量不同带来的噪声。
 */

import type { Evidence } from "@savalet/contracts";
import type { FixtureChunk } from "./dataset.ts";
import { Bm25Index } from "./search.ts";

export interface RetrievalIndex {
  bm25: Bm25Index;
  chunksByKey: Map<string, FixtureChunk>;
}

export function buildRetrievalIndex(chunks: FixtureChunk[]): RetrievalIndex {
  const chunksByKey = new Map<string, FixtureChunk>();
  const documents = chunks.map((chunk, index) => {
    const key = `${chunk.doc_id}:${chunk.start_line}:${index}`;
    chunksByKey.set(key, chunk);
    return { key, text: chunk.index_text };
  });
  return { bm25: new Bm25Index(documents), chunksByKey };
}

export interface SearchOptions {
  topK: number;
  visibleScopes: string[];
  workspaceId?: string;
}

export interface RetrievedChunk {
  chunk: FixtureChunk;
  score: number;
  evidence: Evidence;
}

export function searchChunks(
  index: RetrievalIndex,
  query: string,
  options: SearchOptions,
): RetrievedChunk[] {
  // 多取一些候选，再按可见作用域与工作区过滤，避免 topK 截断把合法结果挤掉。
  const candidates = index.bm25.search(query, Math.max(options.topK * 8, 40));
  const results: RetrievedChunk[] = [];

  for (const hit of candidates) {
    const chunk = index.chunksByKey.get(hit.key);
    if (!chunk) continue;
    if (!options.visibleScopes.includes(chunk.visibility)) continue;
    if (options.workspaceId && chunk.workspace_id !== options.workspaceId) continue;
    results.push({
      chunk,
      score: hit.score,
      evidence: {
        ...chunk.evidence,
        score: Number(hit.score.toFixed(6)),
      },
    });
    if (results.length >= options.topK) break;
  }

  return results;
}
