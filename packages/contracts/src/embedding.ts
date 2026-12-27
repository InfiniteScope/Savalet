import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { isIPv4 } from "node:net";
import { join, resolve } from "node:path";
import type { SqliteEmbeddingEndpoint } from "./sqlite-client.ts";
import type { EmbeddingPurpose, RetrievalPreferences } from "./types.ts";

type Environment = Record<string, string | undefined>;

export function embeddingSettingsPaths(cwd: string, dataDir: string, env: Environment) {
  return {
    models_path: resolve(cwd, env.SAVALET_MODELS_PATH?.trim() || join(dataDir, "models.json")),
    rag_settings_path: resolve(cwd, env.SAVALET_RAG_SETTINGS_PATH?.trim() || join(dataDir, "rag-settings.json")),
  };
}

/** Older retrieval settings predate this switch. A damaged value is not an opt-in. */
export function storedPreferenceEmbeddingEnabled(retrieval: unknown): boolean {
  if (!retrieval || typeof retrieval !== "object" || Array.isArray(retrieval)) return false;
  return !("preference_embedding_enabled" in retrieval) || retrieval.preference_embedding_enabled === true;
}

/** Offline readers only expose the allowlisted flags, never parser credentials. */
export function readRetrievalPreferences(dataDir: string, path = join(dataDir, "rag-settings.json")): RetrievalPreferences {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"))?.retrieval;
    return {
      parent_child_enabled: raw?.parent_child_enabled === true,
      preference_embedding_enabled: storedPreferenceEmbeddingEnabled(raw),
      adjacent_chunks: Number.isInteger(raw?.adjacent_chunks) ? Math.max(0, Math.min(3, raw.adjacent_chunks)) : 1,
    };
  } catch (error) {
    return { parent_child_enabled: false, preference_embedding_enabled: (error as NodeJS.ErrnoException).code === "ENOENT", adjacent_chunks: 1 };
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

interface ModelCoordinates {
  protocol: unknown;
  model_id: unknown;
  base_url: unknown;
  dimensions?: unknown;
  weights_revision?: unknown;
}

export function validWeightsRevision(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
}

/** Project only the coordinates of a loopback model. Never copy a stored key. */
function loopbackEndpoint(emb: ModelCoordinates, profile: boolean, revisions?: unknown): SqliteEmbeddingEndpoint | null {
  try {
    if (emb?.protocol !== "openai" || typeof emb.model_id !== "string" || !emb.model_id.trim() ||
        typeof emb.base_url !== "string" || (emb.dimensions !== undefined && !validDimensions(emb.dimensions))) return null;
    const parsed = new URL(emb.base_url);
    const host = parsed.hostname;
    const loopback = host === "localhost" || host === "[::1]" || (isIPv4(host) && host.startsWith("127."));
    if (!loopback || !["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password ||
        (profile && (parsed.search || parsed.hash)) ||
        [...parsed.searchParams.keys()].some(key => /^(?:api[_-]?key|key|token|access_token)$/i.test(key))) return null;
    const url = /\/api\/embed\/?$/i.test(parsed.pathname) ? parsed.href : openAiEmbeddingUrl(parsed.href);
    if (revisions !== undefined && (!revisions || typeof revisions !== "object" || Array.isArray(revisions))) return null;
    const prior = (revisions as Record<string, unknown> | undefined)?.[embeddingSpaceId("openai", emb.base_url, emb.model_id)];
    if (prior !== undefined && emb.weights_revision !== undefined && prior !== emb.weights_revision) return null;
    const revision = emb.weights_revision === undefined ? prior : emb.weights_revision;
    if (revision !== undefined && !validWeightsRevision(revision)) return null;
    return { url, model: emb.model_id.trim(), ...(emb.dimensions ? { dimensions: emb.dimensions } : {}),
      ...(revision ? { weights_revision: revision } : {}), timeout_ms: 1500 };
  } catch {
    return null;
  }
}

/** Knowledge retrieval retains its existing URL compatibility and index checks. */
export function discoverLoopbackEmbeddingEndpoint(
  dataDir: string, modelsPath = join(dataDir, "models.json"),
): SqliteEmbeddingEndpoint | null {
  try {
    const registry = JSON.parse(readFileSync(modelsPath, "utf8"));
    return loopbackEndpoint(registry?.embedding, false, registry?.embedding_revisions);
  } catch {
    return null;
  }
}

export function localSemanticEndpoint(target: ModelCoordinates): SqliteEmbeddingEndpoint | null {
  return loopbackEndpoint(target, true);
}

export const profileEmbeddingEndpoint = localSemanticEndpoint;

/** Only non-secret YAML/environment fields are needed by standalone readers. */
export function embeddingDefaults(raw: Record<string, unknown>, env: Environment) {
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const provider = text(env.SAVALET_EMBED_PROVIDER ?? raw.provider).toLowerCase();
  const dimensions = typeof raw.dimensions === "number" ? Math.floor(raw.dimensions)
    : /^-?\d+$/.test(text(raw.dimensions)) ? Number(raw.dimensions) : NaN;
  return {
    provider: provider === "hashing" || provider === "remote_openai_compat" ||
      provider === "loopback_http" || provider === "bridge" ? provider : "disabled",
    model: text(env.SAVALET_EMBED_MODEL ?? raw.model),
    base_url: text(env.SAVALET_EMBED_BASE_URL ?? raw.base_url),
    dimensions: Number.isFinite(dimensions) ? Math.max(1, Math.min(MAX_EMBEDDING_DIMENSIONS, dimensions)) : 1024,
  } as const;
}

/** An explicit change to hashing/disabled invalidates an older network model.
 * A user can still select a new model under that configuration in settings. */
export function useSavedEmbedding(provider: string, saved: { protocol: unknown; configured_provider?: unknown }): boolean {
  return provider !== "disabled" && provider !== "hashing" || saved.protocol === "local_hash" ||
    saved.protocol === "disabled" || saved.configured_provider === provider;
}

/** Mirror the live registry without forwarding credentials or using stale env snapshots. */
export function readProfileEmbeddingEndpoint(
  modelsPath: string, configured: ReturnType<typeof embeddingDefaults>,
): SqliteEmbeddingEndpoint | null {
  let revisions: unknown;
  try {
    const registry = JSON.parse(readFileSync(modelsPath, "utf8"));
    if (registry?.version !== 1 || !Array.isArray(registry.providers) || !Array.isArray(registry.llm_models)) return null;
    const saved = registry.embedding;
    revisions = registry.embedding_revisions;
    if (saved?.source === "user") {
      return useSavedEmbedding(configured.provider, saved) && validDimensions(saved.dimensions)
        ? loopbackEndpoint(saved, true, revisions) : null;
    }
    if (saved !== undefined && saved?.source !== "env_default") return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
  }
  if (configured.provider === "disabled" || configured.provider === "hashing") return null;
  return loopbackEndpoint({
    protocol: "openai", base_url: configured.base_url, model_id: configured.model, dimensions: configured.dimensions,
  }, true, revisions);
}

/** Public model coordinates only. Dimensions are compared independently in the index. */
export function embeddingSpaceId(
  protocol: "openai" | "gemini", baseUrl: string, model: string, revision?: string,
): string {
  const url = new URL(baseUrl);
  const path = url.pathname.replace(/\/+$/, "").replace(protocol === "openai" ? /\/embeddings$/ : /:batchEmbedContents$/, protocol === "openai" ? "" : ":embedContent");
  const name = protocol === "gemini" ? model.trim().replace(/^models\//, "") : model.trim();
  if (revision !== undefined && !validWeightsRevision(revision)) throw new Error("INVALID_WEIGHTS_REVISION");
  // Untouched models must keep their original space, byte for byte.
  const coordinates = [protocol, url.origin, path, url.search, name];
  return createHash("sha256").update(JSON.stringify(revision ? ["v2", ...coordinates, revision] : ["v1", ...coordinates]))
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

function unit(row: number[]): Float32Array {
  const norm = Math.sqrt(row.reduce((acc, n) => acc + n * n, 0));
  if (!norm || !Number.isFinite(norm)) throw new Error("invalid vector");
  return Float32Array.from(row, n => n / norm);
}
export function unitDot(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new Error("mixed vector dimensions");
  let score = 0;
  for (let i = 0; i < a.length; i++) score += a[i]! * b[i]!;
  return score;
}

export function localEmbeddingUrl(endpoint: SqliteEmbeddingEndpoint): URL | undefined {
  if (endpoint.weights_revision !== undefined && !validWeightsRevision(endpoint.weights_revision)) return;
  if (endpoint.api_key || !URL.canParse(endpoint.url)) return;
  const url = new URL(endpoint.url);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash ||
      !(url.hostname === "localhost" || url.hostname === "[::1]" ||
        (isIPv4(url.hostname) && url.hostname.startsWith("127."))) ||
      !/\/(?:embeddings|api\/embed)\/?$/i.test(url.pathname)) return;
  return url;
}

async function responseText(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      void reader.cancel().catch(() => {});
      throw new Error("oversize embedding response");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** A local task can share a deadline and a negotiated native width across batches.
 * Never accepts credentials, redirects or an external destination. */
export async function encodeLocalBatch(
  endpoint: SqliteEmbeddingEndpoint, input: readonly string[], fetchImpl: typeof fetch, cancel?: AbortSignal,
  task?: { deadline?: number; nativeDimensions?: number },
): Promise<Float32Array[]> {
  if (!input.length || !endpoint.model?.trim()) throw new Error("invalid local embedding request");
  const url = localEmbeddingUrl(endpoint);
  if (!url || endpoint.dimensions !== undefined && !validDimensions(endpoint.dimensions)) throw new Error("invalid local embedding endpoint");
  const now = Date.now();
  const deadline = task?.deadline ?? now + Math.min(1500, Math.max(50, endpoint.timeout_ms || 1200));
  if (task) task.deadline = deadline;
  if (deadline <= now) throw new Error("embedding deadline reached");
  const timeout = AbortSignal.timeout(deadline - now);
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
  const post = (dimensions?: number) => {
    if (Date.now() >= deadline) throw new Error("embedding deadline reached");
    signal.throwIfAborted();
    return fetchImpl(url, {
      method: "POST", redirect: "error", signal, headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: endpoint.model, input, dimensions }),
    });
  };
  let expected = task?.nativeDimensions ?? endpoint.dimensions;
  const requested = !task?.nativeDimensions && /\/embeddings\/?$/iu.test(url.pathname) ? endpoint.dimensions : undefined;
  let response = await post(requested);
  // Some OpenAI-compatible local servers only expose their native size.
  // Both attempts and any later stage of this task share one deadline.
  if (requested && (response.status === 400 || response.status === 422) &&
      !embeddingQuotaError(await responseText(response, 8192))) {
    response = await post();
    expected = undefined;
  }
  if (!response.ok) throw new Error("embedding unavailable");
  const body = JSON.parse(await responseText(response, 8 * 1024 * 1024));
  const indexed = Array.isArray(body?.data) && body.data.some((item: { index?: number }) => item?.index !== undefined);
  const rows = body?.embeddings ?? body?.data?.slice().sort(
    (a: { index: number }, b: { index: number }) => a.index - b.index,
  ).map((item: { index?: number; embedding: unknown }, index: number) =>
    !indexed || item.index === index ? item.embedding : null);
  if (!Array.isArray(rows) || rows.length !== input.length ||
      !rows.every(row => validEmbedding(row, expected ?? rows[0]?.length))) throw new Error("invalid embedding");
  if (task && requested && expected === undefined) task.nativeDimensions = rows[0]!.length;
  return rows.map(unit);
}

export function validDimensions(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_EMBEDDING_DIMENSIONS;
}

export function validEmbedding(vector: unknown, dimensions?: number): vector is number[] {
  return Array.isArray(vector) && validDimensions(vector.length) &&
    (dimensions === undefined || vector.length === dimensions) &&
    vector.every(n => typeof n === "number" && Number.isFinite(Math.fround(n)));
}
