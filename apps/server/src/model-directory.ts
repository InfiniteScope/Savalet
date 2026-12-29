import type { DiscoverModelsInput, DiscoverModelsOutput } from "./model-registry.ts";

type Kind = NonNullable<DiscoverModelsInput["kind"]>;
type Row = Record<string, unknown>;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PAGES = 12;

// Prefer server-declared tasks. Many OpenAI-compatible gateways only publish IDs.
// Keep the rest of the catalog selectable, including private and fine-tuned models.
function matches(row: Row, id: string, kind: Kind): boolean {
  const methods = row.supportedGenerationMethods ?? row.endpoints;
  if (Array.isArray(methods) && methods.length) {
    const pattern = { llm: /generateContent|chat|^generate$|^messages$/i,
      embedding: /embed/i, rerank: /rerank/i }[kind];
    return methods.some(m => typeof m === "string" && pattern.test(m));
  }
  const types = [row.type, row.task, row.model_type, row.pipeline_tag].filter(v => typeof v === "string").join(" ");
  const category = (value: string): Kind | "other" | undefined => {
    if (/re[-_]?rank|ranker|cross[-_]encoder/i.test(value)) return "rerank";
    if (/embed|feature-extraction|(?:^|[\s/_-])(?:bge|e5|gte|nomic|vector|m3e)(?:[-_/:.]|$)/i.test(value)) return "embedding";
    if (/image[-_]generation|text[-_]to[-_](image|video|speech)|whisper|dall-e|^tts-|moderation|^imagen-|^veo-|^gpt-image|transcri(be|ption)|audio|realtime/i.test(value)) return "other";
    if (/^llm$|text[-_]generation|^chat$|^language$/i.test(value)) return "llm";
    return undefined;
  };
  const architecture = row.architecture as Row | undefined;
  const outputs = row.output_modalities ?? architecture?.output_modalities;
  if (Array.isArray(outputs) && outputs.length) {
    if (outputs.includes("embeddings") || outputs.includes("embedding")) return kind === "embedding";
    if (!outputs.includes("text") && kind === "llm") return false;
  }
  return (category(types) ?? category(id) ?? "llm") === kind;
}

async function readPage(response: Response, budget: { bytes: number }): Promise<Row> {
  if (!response.body || Number(response.headers.get("content-length")) > budget.bytes) throw new Error("size");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let json = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    budget.bytes -= value.byteLength;
    if (budget.bytes < 0) { await reader.cancel(); throw new Error("size"); }
    json += decoder.decode(value, { stream: true });
  }
  return JSON.parse(json + decoder.decode()) as Row;
}

export async function fetchModelDirectory(
  fetchImpl: typeof fetch, input: Pick<DiscoverModelsInput, "base_url" | "protocol"> & { kind: Kind; api_key: string },
): Promise<DiscoverModelsOutput> {
  const { protocol, api_key: key, kind } = input;
  const endpoint = new URL(input.base_url);
  const headers: Record<string, string> = { Accept: "application/json" };
  const base = endpoint.pathname.replace(/\/+$/, "").replace(/\/(?:chat\/completions|embeddings|reranks?|models)$/i, "");
  const cohere = kind === "rerank" && endpoint.hostname === "api.cohere.com";
  if (protocol === "gemini") {
    endpoint.pathname = (/\/v1(beta|alpha)?$/i.test(base) ? base : base + "/v1beta") + "/models";
    if (key) headers["x-goog-api-key"] = key;
  } else if (protocol === "anthropic") {
    endpoint.pathname = (base.endsWith("/v1") ? base : base + "/v1") + "/models";
    headers["anthropic-version"] = "2023-06-01";
    if (key) headers["x-api-key"] = key;
  } else {
    endpoint.pathname = cohere ? "/v1/models" : base + "/models";
    if (kind === "llm" && endpoint.origin === "https://opencode.ai" && base === "/inference/go/openai/v1") {
      // Go's inference list is plan-scoped and sits outside the OpenAI adapter.
      endpoint.pathname = "/inference/go/v1/models";
      headers["user-agent"] = "Savalet";
    }
    if (cohere) endpoint.searchParams.set("endpoint", "rerank");
    if (key) headers.Authorization = "Bearer " + key;
  }

  const signal = AbortSignal.timeout(10_000);
  const seen = new Set<string>();
  const entries = new Map<string, { matched: boolean; time: number }>();
  const budget = { bytes: MAX_BYTES };
  let warning = "";
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await fetchImpl(endpoint.href, { method: "GET", headers, signal, redirect: "error" });
      if (!res.ok) {
        await res.body?.cancel();
        warning = res.status === 401 || res.status === 403
          ? "无法读取目录，请检查密钥和模型访问权限。"
          : "服务商未返回目录（HTTP " + res.status + "），可手动填写模型 ID。";
        break;
      }
      const json = await readPage(res, budget);
      const rows = json.data ?? json.models;
      if (!Array.isArray(rows)) throw new Error("format");
      for (const raw of rows) {
        if (!raw || typeof raw !== "object") continue;
        const row = raw as Row;
        const name = row.id ?? row.name;
        if (typeof name !== "string") continue;
        // The direct Jina APIs accept the unqualified ID. Aggregators need the full name.
        const rawId = name.trim().replace(/^models\//, "");
        const id = endpoint.hostname === "api.jina.ai" && kind !== "llm"
          ? rawId.replace(/^jina-ai\//, "") : rawId;
        if (!id || id.length > 512 || entries.has(id) || /[\x00-\x1f]/.test(id) || (key && id === key)) continue;
        const time = typeof row.created === "number" ? row.created * 1000 : Date.parse(String(row.created_at ?? ""));
        entries.set(id, { matched: cohere || matches(row, id, kind), time: Number.isFinite(time) ? time : 0 });
      }
      // Only copy opaque cursor values. Never follow a provider-supplied URL with credentials.
      const cursor = protocol === "gemini" ? json.nextPageToken : cohere ? json.next_page_token
        : json.has_more ? json.last_id : undefined;
      if (!cursor) break;
      if (typeof cursor !== "string" || cursor.length > 4096 || seen.has(cursor) || page === MAX_PAGES - 1) {
        warning = "已显示部分目录，也可以手动填写模型 ID。";
        break;
      }
      seen.add(cursor);
      endpoint.searchParams.set(protocol === "gemini" ? "pageToken" : cohere ? "page_token" : "after_id", cursor);
    }
  } catch {
    warning = signal.aborted ? "读取目录超时，请重试或输入模型 ID。" : "无法读取完整目录，请检查地址或手动输入模型 ID。";
  }
  const models: string[] = [], others: string[] = [];
  for (const [id, info] of [...entries].sort((a, b) => b[1].time - a[1].time)) {
    (info.matched ? models : others).push(id);
  }
  return { models, ...(others.length ? { others } : {}), ...(warning ? { warning } : {}) };
}
