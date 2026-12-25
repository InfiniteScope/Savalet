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

// Scope the query and the latency budget to a single lookup. Identical query
// encodings are reused between stages. Instruction-aware models may need a
// different prompt for each stage but never get a second timeout budget.
// Only reusable, owner-specific descriptors go into the global vector cache.
const tasks = new WeakMap<SqliteEmbeddingEndpoint, {
  digest?: string; vector?: Float32Array; deadline?: number; failed?: boolean;
}>();

export function forProfileTask(endpoint?: SqliteEmbeddingEndpoint | null): SqliteEmbeddingEndpoint | null {
  if (!endpoint || endpoint.api_key) return null;
  const task = { ...endpoint };
  tasks.set(task, {});
  return task;
}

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
  let timeout = Math.min(1500, Math.max(50, endpoint.timeout_ms || 1200));
  const task = tasks.get(endpoint);
  if (task) {
    task.deadline ??= Date.now() + timeout;
    timeout = task.deadline - Date.now();
    if (timeout < 1) throw new Error("embedding deadline reached");
  }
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

/** Score approved descriptors against the query and the same neutral baselines
 * for both the scenario and the preference retrieval stages. */
export async function scoreProfileTargets(
  labels: readonly string[], prompt: string, userId: string, endpoint: SqliteEmbeddingEndpoint, fetchImpl = fetch,
): Promise<SemanticMatch[]> {
  const task = tasks.get(endpoint);
  if (!labels.length || !prompt.trim() || endpoint.api_key || task?.failed) return [];
  const texts = [...new Set([background, unrelated, ...labels])];
  // A catalog larger than the entire cache could never finish warming.
  // Retain deterministic lexical routing instead of re-encoding in a loop.
  if (texts.length > MAX_CACHE || (!userId && texts.length > MAX_ROWS + 2)) return [];
  const key = (text: string) => createHash("sha256").update(JSON.stringify([
    userId, endpoint.url, endpoint.model, endpoint.dimensions, text,
  ])).digest("hex");
  const vectors = new Map<string, Float32Array>();
  if (userId) for (const text of texts) {
    const vector = cache.get(key(text));
    if (vector) vectors.set(text, vector);
  }
  // Warm large catalogs incrementally. Never pick a winner from a partial set.
  const missing = texts.filter(text => !vectors.has(text)).slice(0, MAX_ROWS + 2);
  const digest = key(prompt);
  let q = task?.digest === digest ? task.vector : undefined;
  if (!q || missing.length) {
    try {
      const fresh = await encode(endpoint, q ? missing : [prompt, ...missing], fetchImpl);
      q ??= fresh.shift();
      if (!q) return [];
      if (task) {
        task.digest = digest;
        task.vector = q;
      }
      missing.forEach((text, i) => vectors.set(text, fresh[i]!));
    } catch (error) {
      if (task) task.failed = true;
      throw error;
    }
  }
  if (userId) for (const [text, vector] of vectors) {
    const k = key(text);
    cache.delete(k);
    cache.set(k, vector);
    if (cache.size > MAX_CACHE) cache.delete(cache.keys().next().value!);
  }
  if (vectors.size !== texts.length) return [];
  const reference = Math.max(similarity(q, vectors.get(background)!), similarity(q, vectors.get(unrelated)!));
  return labels.map(label => {
    const vector = vectors.get(label)!;
    const score = similarity(q, vector);
    return { similarity: score, margin: score - reference, vector };
  });
}

export async function matchConditions(
  candidates: readonly UserProfileEntry[], query: string, endpoint: SqliteEmbeddingEndpoint,
  fetchImpl = fetch,
): Promise<Map<UserProfileEntry, SemanticMatch>> {
  // scoreProfileTargets batches missing descriptors, not the first 32 entries.
  // A partial catalog cannot establish a lead over competing conditions.
  const selected = candidates;
  const result = new Map<UserProfileEntry, SemanticMatch>();
  if (!selected.length || !query.trim()) return result;
  const prompt = prepareEmbeddingInput(query.slice(0, 1200), "query", endpoint.model);
  const matches = await scoreProfileTargets(selected.map(condition), prompt, selected[0]!.user_id, endpoint, fetchImpl);
  matches.forEach((match, i) => result.set(selected[i]!, match));
  return result;
}
