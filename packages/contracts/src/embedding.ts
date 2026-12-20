import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join } from "node:path";
import type { SqliteEmbeddingEndpoint } from "./sqlite-client.ts";
import type { EmbeddingPurpose, RetrievalPreferences } from "./types.ts";

/** Offline readers only expose the allowlisted flags, never parser credentials. */
export function readRetrievalPreferences(dataDir: string): RetrievalPreferences {
  try {
    const raw = JSON.parse(readFileSync(join(dataDir, "rag-settings.json"), "utf8"))?.retrieval;
    return {
      parent_child_enabled: raw?.parent_child_enabled === true,
      preference_embedding_enabled: raw?.preference_embedding_enabled !== false,
      adjacent_chunks: Number.isInteger(raw?.adjacent_chunks) ? Math.max(0, Math.min(3, raw.adjacent_chunks)) : 1,
    };
  } catch {
    return { parent_child_enabled: false, preference_embedding_enabled: true, adjacent_chunks: 1 };
  }
}

export const MAX_EMBEDDING_DIMENSIONS = 8192;

export function embeddingQuotaError(detail: string): boolean {
  return /(insufficient|quota|balance|credit|billing|欠费|余额|额度|rate.?limit)/i.test(detail);
}

export function openAiEmbeddingUrl(base: string): string {
  const url = new URL(base);
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/embeddings") ? path : `${path}/embeddings`;
  return url.href;
}

/** CLI and MCP may use a saved local endpoint while the daemon is down. Never copy a stored key. */
export function discoverLoopbackEmbeddingEndpoint(dataDir: string): SqliteEmbeddingEndpoint | null {
  try {
    const emb = JSON.parse(readFileSync(join(dataDir, "models.json"), "utf8"))?.embedding;
    if (emb?.protocol !== "openai" || typeof emb.model_id !== "string" || !emb.model_id.trim() ||
        typeof emb.base_url !== "string" || (emb.dimensions !== undefined && !validDimensions(emb.dimensions))) return null;
    const parsed = new URL(emb.base_url);
    const host = parsed.hostname;
    const loopback = host === "localhost" || host === "[::1]" || (isIPv4(host) && host.startsWith("127."));
    if (!loopback || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password ||
        [...parsed.searchParams.keys()].some(key => /^(?:api[_-]?key|key|token|access_token)$/i.test(key))) return null;
    const url = /\/api\/embed\/?$/i.test(parsed.pathname) ? parsed.href : openAiEmbeddingUrl(parsed.href);
    return { url, model: emb.model_id.trim(), ...(emb.dimensions ? { dimensions: emb.dimensions } : {}), timeout_ms: 1500 };
  } catch {
    return null;
  }
}

/** Public model coordinates only. Dimensions are compared independently in the index. */
export function embeddingSpaceId(protocol: "openai" | "gemini", baseUrl: string, model: string): string {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, "").replace(protocol === "openai" ? /\/embeddings$/ : /:batchEmbedContents$/, protocol === "openai" ? "" : ":embedContent");
  const name = protocol === "gemini" ? model.trim().replace(/^models\//, "") : model.trim();
  return createHash("sha256").update(JSON.stringify(["v1", protocol, url.origin, path, url.search, name]))
    .digest("hex").slice(0, 32);
}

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
