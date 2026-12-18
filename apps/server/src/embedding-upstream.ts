import { validEmbedding } from "@savalet/contracts/embedding";
import { sanitizeProtocolError } from "@savalet/llm-gateway";

interface EmbeddingConnection {
  protocol: "openai" | "gemini" | "local_hash";
  base_url: string;
  api_key: string;
  model_id: string;
  dimensions?: number;
}

export function resolveGeminiEmbedUrl(baseUrl: string, modelId: string, batch = false): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  const encoded = encodeURIComponent(modelId.trim().replace(/^models\//, ""));
  const suffix = batch ? ":batchEmbedContents" : ":embedContent";
  if (/:(?:embedContent|batchEmbedContents)$/.test(trimmed)) {
    return trimmed.replace(/:(?:embedContent|batchEmbedContents)$/, suffix);
  }
  const root = /\/v1(beta|alpha)?$/i.test(trimmed) ? trimmed : `${trimmed}/v1beta`;
  return `${root}/models/${encoded}${suffix}`;
}

export class EmbeddingHttpError extends Error {
  readonly status: number;
  readonly quota: boolean;

  constructor(status: number, detail: string) {
    super(detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`);
    this.status = status;
    this.quota = status === 402 || status === 429 ||
      /(insufficient|quota|balance|credit|billing|欠费|余额|额度|rate.?limit)/i.test(detail);
  }
}

function invalid(): never {
  throw new Error("INVALID_EMBED_RESPONSE");
}

/** Probes and inference must validate the same response, including every value and row index. */
export async function requestEmbeddings(
  target: EmbeddingConnection,
  input: string | string[],
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<number[][]> {
  if (target.protocol === "local_hash") throw new Error("EMBED_LOCAL_HASH_ONLY");
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json" };
  const post = async (url: string, payload: unknown) => {
    signal.throwIfAborted();
    const response = await fetchImpl(url, {
      method: "POST", redirect: "error", headers, body: JSON.stringify(payload), signal,
    });
    const data = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok) {
      const message = (data?.error as { message?: unknown } | undefined)?.message;
      const detail = typeof message === "string" ? message : "";
      throw new EmbeddingHttpError(response.status, sanitizeProtocolError(
        target.api_key ? detail.replaceAll(target.api_key, "<redacted-secret>") : detail,
      ));
    }
    if (!data) invalid();
    return data;
  };
  const texts = Array.isArray(input) ? input : [input];
  if (target.protocol === "gemini") {
    const model = target.model_id.trim().replace(/^models\//, "");
    if (target.api_key) headers["x-goog-api-key"] = target.api_key;
    const url = resolveGeminiEmbedUrl(target.base_url, model, texts.length > 1);
    const item = (text: string) => ({
      content: { parts: [{ text }] },
      ...(target.dimensions ? { outputDimensionality: target.dimensions } : {}),
    });
    const data = await post(url, texts.length === 1
      ? item(texts[0]!)
      : { requests: texts.map(text => ({ model: `models/${model}`, ...item(text) })) });
    const rows = texts.length === 1 ? [data.embedding] : data.embeddings;
    if (!Array.isArray(rows) || rows.length !== texts.length) invalid();
    const vectors: number[][] = [];
    for (const row of rows) {
      const values = row?.values;
      if (!validEmbedding(values, vectors[0]?.length)) invalid();
      vectors.push(values);
    }
    return vectors;
  }

  if (target.api_key) headers.Authorization = `Bearer ${target.api_key}`;
  const base = target.base_url.trim().replace(/\/+$/, "");
  const url = base.endsWith("/embeddings") ? base : `${base}/embeddings`;
  const payload = { model: target.model_id, input };
  let data: Record<string, unknown>;
  try {
    data = await post(url, { ...payload, ...(target.dimensions ? { dimensions: target.dimensions } : {}) });
  } catch (error) {
    // Some OpenAI-compatible providers accept only their native dimensions.
    if (!target.dimensions || !(error instanceof EmbeddingHttpError) || error.quota ||
        ![400, 422].includes(error.status)) throw error;
    data = await post(url, payload);
  }

  const rows = data.data;
  if (!Array.isArray(rows) || rows.length !== texts.length) invalid();
  const vectors = new Array<number[]>(rows.length);
  let dim: number | undefined;
  for (const [fallback, row] of rows.entries()) {
    const index = row?.index === undefined ? fallback : row.index;
    const values = row?.embedding;
    if (!Number.isInteger(index) || index < 0 || index >= rows.length || vectors[index] ||
        !validEmbedding(values, dim)) invalid();
    dim = values.length;
    vectors[index] = values;
  }
  return vectors;
}

/** One deadline for the entire batch. Only a rejected batch format warrants individual calls. */
export async function embedWithFallback(
  target: EmbeddingConnection,
  input: string | string[],
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<number[][]> {
  const run = (texts: string | string[]) => requestEmbeddings(target, texts, fetchImpl, signal);
  try {
    return await run(input);
  } catch (error) {
    if (!Array.isArray(input) || !input.length || !(error instanceof EmbeddingHttpError) || error.quota ||
        !([400, 405, 415, 422, 501].includes(error.status) ||
          (target.protocol === "gemini" && error.status === 404))) throw error;
  }
  // First verify the endpoint actually accepts one item. Keep remaining work bounded and ordered.
  const first = (await run(input[0]!))[0]!;
  const vectors = [first];
  let cursor = 1;
  await Promise.all(Array.from({ length: Math.min(4, input.length - 1) }, async () => {
    while (cursor < input.length) {
      const index = cursor++;
      const [vector] = await run(input[index]!);
      if (!vector || vector.length !== first.length) invalid();
      vectors[index] = vector;
    }
  }));
  return vectors;
}
