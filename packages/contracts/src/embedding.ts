import type { EmbeddingPurpose } from "./types.ts";

export const MAX_EMBEDDING_DIMENSIONS = 8192;

// Keep the same query preprocessing in the daemon bridge and the read-only adapter.
// A short document or a retried single item is still a document.
const QWEN_QUERY_PREFIX = "Instruct: Given a web search query, retrieve relevant passages that answer the query\nQuery: ";

export function prepareEmbeddingInput(text: string, purpose: EmbeddingPurpose, model: string): string {
  const clipped = text.trim().slice(0, 1800).replace(/[\uD800-\uDBFF]$/, "");
  if (purpose !== "query" || !/(?:^|\/)qwen3-embedding(?:$|[:-])/i.test(model.trim())) return clipped;
  return clipped.startsWith(QWEN_QUERY_PREFIX) ? clipped : QWEN_QUERY_PREFIX + clipped;
}

export function validDimensions(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_EMBEDDING_DIMENSIONS;
}

export function validEmbedding(vector: unknown, dimensions?: number): vector is number[] {
  return Array.isArray(vector) && validDimensions(vector.length) &&
    (dimensions === undefined || vector.length === dimensions) &&
    vector.every(n => typeof n === "number" && Number.isFinite(Math.fround(n)));
}
