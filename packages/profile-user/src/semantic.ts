import { createHash } from "node:crypto";
import { isIPv4 } from "node:net";
import type { SqliteEmbeddingEndpoint, UserProfileEntry } from "@savalet/contracts";
import { prepareEmbeddingInput, validEmbedding } from "@savalet/contracts/embedding";
import { routineTrigger } from "./experiences.ts";
import { exampleTopic } from "./interests.ts";

/** Private preferences never use the cloud model or an API key. Scope and
 * lifecycle checks happen before this module sees any candidates. */
export interface SemanticMatch {
  similarity: number;
  margin: number;
  vector: Float32Array;
}
const MAX_ROWS = 32;
const MAX_CACHE = 512;
const cache = new Map<string, Float32Array>();
const background = "一般对话、无特定要求的日常问答。";
const unrelated = "查找文件、整理资料、照原文摘录或转换格式。";

function condition(entry: UserProfileEntry): string {
  // Embed when the habit applies, avoiding unrelated words in the desired answer.
  const value = entry.value.trim();
  const cue = exampleTopic(value) ?? routineTrigger(value);
  if (cue) return cue;
  return [entry.label, value].filter(Boolean).join(" ").slice(0, 280);
}

function unit(row: number[]): Float32Array {
  const norm = Math.sqrt(row.reduce((acc, n) => acc + n * n, 0));
  if (!norm || !Number.isFinite(norm)) throw new Error("invalid vector");
  return Float32Array.from(row, n => n / norm);
}
export function similarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new Error("mixed vector dimensions");
  let score = 0;
  for (let i = 0; i < a.length; i++) score += a[i]! * b[i]!;
  return score;
}

async function encode(endpoint: SqliteEmbeddingEndpoint, input: string[], fetchImpl: typeof fetch): Promise<Float32Array[]> {
  const url = new URL(endpoint.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !(url.hostname === "localhost" || url.hostname === "[::1]" ||
        (isIPv4(url.hostname) && url.hostname.startsWith("127."))) ||
      !/\/(?:embeddings|api\/embed)\/?$/i.test(url.pathname)) throw new Error("local embedding required");
  const timeout = Math.min(1500, Math.max(50, endpoint.timeout_ms || 1200));
  const response = await fetchImpl(url, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(timeout),
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: endpoint.model, input }),
  });
  if (!response.ok || !response.body) throw new Error("embedding unavailable");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 8 * 1024 * 1024) {
      void reader.cancel().catch(() => {});
      throw new Error("oversize embedding response");
    }
    chunks.push(value);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const indexed = Array.isArray(body?.data) && body.data.some((item: { index?: number }) => item?.index !== undefined);
  const rows = body?.embeddings ?? body?.data?.slice().sort(
    (a: { index: number }, b: { index: number }) => a.index - b.index,
  ).map((item: { index?: number; embedding: unknown }, index: number) =>
    !indexed || item.index === index ? item.embedding : null);
  if (!Array.isArray(rows) || rows.length !== input.length ||
      !rows.every(row => validEmbedding(row, endpoint.dimensions ?? rows[0]?.length))) throw new Error("invalid embedding");
  return rows.map(unit);
}

export async function matchConditions(
  candidates: readonly UserProfileEntry[], query: string, endpoint: SqliteEmbeddingEndpoint,
  fetchImpl = fetch,
): Promise<Map<UserProfileEntry, SemanticMatch>> {
  const selected = candidates.slice(0, MAX_ROWS);
  const result = new Map<UserProfileEntry, SemanticMatch>();
  if (!selected.length || !query.trim() || endpoint.api_key) return result;
  const labels = selected.map(condition);
  const texts = [...new Set([background, unrelated, ...labels])];
  // Only the model identity, user and condition digest survive the call, never a query.
  const key = (text: string) => createHash("sha256").update(JSON.stringify([
    selected[0]!.user_id, endpoint.url, endpoint.model, endpoint.dimensions, text,
  ])).digest("hex");
  const vectors = new Map<string, Float32Array>();
  for (const text of texts) {
    const vector = cache.get(key(text));
    if (vector) vectors.set(text, vector);
  }
  const missing = texts.filter(text => !vectors.has(text));
  const [q, ...fresh] = await encode(endpoint, [prepareEmbeddingInput(query.slice(0, 1200), "query", endpoint.model), ...missing], fetchImpl);
  if (!q) return result;
  missing.forEach((text, i) => vectors.set(text, fresh[i]!));
  const reference = Math.max(similarity(q, vectors.get(background)!), similarity(q, vectors.get(unrelated)!));
  for (const [i, entry] of selected.entries()) {
    const vector = vectors.get(labels[i]!)!;
    const score = similarity(q, vector);
    result.set(entry, { similarity: score, margin: score - reference, vector });
  }
  for (const [text, vector] of vectors) {
    const k = key(text);
    cache.delete(k);
    cache.set(k, vector);
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value!);
  }
  return result;
}
