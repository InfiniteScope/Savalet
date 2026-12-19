import { exactReference, orderEvidence, containsReference } from "@savalet/contracts";
import type { Evidence } from "@savalet/contracts";
import { sanitizeProtocolError } from "@savalet/llm-gateway";

/**
 * 远程 / 本机 HTTP 重排（Rerank）客户端。
 *
 * 兼容 SiliconFlow、Jina、Cohere v2、vLLM、TEI、Xinference 等标准 `/rerank` 接口；
 * 任何超时、网络异常或非预期响应均平滑降级回原始混合排序，绝不阻断检索主链路。
 */

export interface ActiveRerankTarget {
  enabled: boolean;
  provider_name: string;
  base_url: string;
  api_key: string;
  model_id: string;
}

export interface RerankProbeInput {
  base_url: string;
  api_key?: string;
  model_id: string;
  timeout_ms?: number;
}

export interface RerankProbeResult {
  ok: boolean;
  model_id: string;
  latency_ms: number;
  top_score?: number;
  error_code?: string;
  error_message?: string;
}

export interface RerankExecutionStatus {
  configured: boolean;
  enabled: boolean;
  model: string;
  status: "applied" | "disabled" | "not_needed" | "degraded";
  candidate_count: number;
  elapsed_ms?: number;
  error_code?: string;
  error_message?: string;
}

export interface RerankEvidencesOptions {
  target: ActiveRerankTarget | null;
  query: string;
  hits: readonly Evidence[];
  top_k: number;
  enabled?: boolean;
  timeout_ms?: number;
  fetch_impl?: typeof fetch;
}

export interface RerankEvidencesResult {
  hits: Evidence[];
  reranked: boolean;
  status: RerankExecutionStatus;
}

const DEFAULT_PROBE_TIMEOUT_MS = 15_000;
const DEFAULT_RERANK_TIMEOUT_MS = 20_000;
const MAX_RERANK_DOC_CHARS = 1800;
const MAX_RERANK_QUERY_CHARS = 500;

export function resolveRerankEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/reranks?$/i.test(trimmed)) return trimmed;
  return `${trimmed}/rerank`;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const { protocol, hostname, username, password } = new URL(rawUrl);
    return (protocol === "http:" || protocol === "https:") && !username && !password &&
      (hostname === "localhost" || hostname === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(hostname));
  } catch {
    return false;
  }
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function formatEvidenceForRerank(evidence: Evidence): string {
  const parts: string[] = [];
  if (typeof evidence.title === "string" && evidence.title.trim().length > 0) {
    parts.push(evidence.title.trim());
  }
  if (typeof evidence.heading === "string" && evidence.heading.trim().length > 0) {
    parts.push(`章节：${evidence.heading.trim()}`);
  }
  const body = [
    evidence.context_before ? evidence.context_before.slice(-320) : "",
    evidence.text,
    evidence.context_after ? evidence.context_after.slice(0, 320) : "",
  ]
    .filter((item) => item.trim().length > 0)
    .join("\n");
  parts.push(body);
  const combined = parts.join("\n").trim();
  return combined.length > MAX_RERANK_DOC_CHARS
    ? combined.slice(0, MAX_RERANK_DOC_CHARS)
    : combined;
}

function parseRerankResults(
  json: unknown,
  candidateCount: number,
): { ok: true; scores: Map<number, number> } | { ok: false; message: string } {
  if (!isRecord(json) || !Array.isArray(json.results)) {
    return { ok: false, message: "重排接口返回缺少 results 数组" };
  }
  if (json.results.length === 0) {
    return { ok: false, message: "重排接口未返回任何评分结果" };
  }
  const scores = new Map<number, number>();
  for (const item of json.results) {
    if (!isRecord(item)) {
      return { ok: false, message: "重排接口返回项格式异常" };
    }
    const index = item.index;
    const rawScore =
      typeof item.relevance_score === "number"
        ? item.relevance_score
        : typeof item.score === "number"
          ? item.score
          : NaN;
    if (
      typeof index !== "number" ||
      !Number.isInteger(index) ||
      index < 0 ||
      index >= candidateCount ||
      !Number.isFinite(rawScore)
    ) {
      return { ok: false, message: "重排接口返回的索引或分值不合法" };
    }
    scores.set(index, rawScore);
  }
  return { ok: true, scores };
}

function extractUpstreamErrorMessage(json: unknown, status: number): string {
  if (isRecord(json)) {
    if (typeof json.message === "string" && json.message.trim().length > 0) {
      return sanitizeProtocolError(json.message);
    }
    if (typeof json.detail === "string" && json.detail.trim().length > 0) {
      return sanitizeProtocolError(json.detail);
    }
    if (isRecord(json.error) && typeof json.error.message === "string") {
      return sanitizeProtocolError(json.error.message);
    }
  }
  return `HTTP ${status}`;
}

export async function probeRerankEndpoint(
  input: RerankProbeInput,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<RerankProbeResult> {
  const started = Date.now();
  const baseUrl = input.base_url.trim();
  const modelId = input.model_id.trim();
  if (!baseUrl) {
    return {
      ok: false,
      model_id: modelId,
      latency_ms: 0,
      error_code: "INVALID_URL",
      error_message: "重排接口地址不能为空",
    };
  }
  if (!modelId) {
    return {
      ok: false,
      model_id: modelId,
      latency_ms: 0,
      error_code: "INVALID_MODEL_ID",
      error_message: "重排模型 ID 不能为空",
    };
  }
  const apiKey = (input.api_key ?? "").trim();
  if (!apiKey && !isLoopbackUrl(baseUrl)) {
    return {
      ok: false,
      model_id: modelId,
      latency_ms: 0,
      error_code: "API_KEY_REQUIRED",
      error_message: "远程重排接口需要填写 API Key",
    };
  }

  const endpoint = resolveRerankEndpoint(baseUrl);
  const controller = new AbortController();
  const timeoutMs = Math.max(1000, input.timeout_ms ?? DEFAULT_PROBE_TIMEOUT_MS);
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    const res = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify({
        model: modelId,
        query: "Savalet 混合检索与证据引用",
        documents: [
          "Savalet 支持 FTS5 词法检索、本地向量检索与重排模型精排。",
          "明天下午预计局部多云转晴，微风。",
        ],
        top_n: 2,
      }),
      signal: controller.signal,
    });
    const latencyMs = Math.max(1, Date.now() - started);
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        ok: false,
        model_id: modelId,
        latency_ms: latencyMs,
        error_code: `HTTP_${res.status}`,
        error_message: extractUpstreamErrorMessage(json, res.status),
      };
    }
    const parsed = parseRerankResults(json, 2);
    if (!parsed.ok) {
      return {
        ok: false,
        model_id: modelId,
        latency_ms: latencyMs,
        error_code: "INVALID_RESPONSE",
        error_message: parsed.message,
      };
    }
    const topScore = Math.max(...parsed.scores.values());
    return {
      ok: true,
      model_id: modelId,
      latency_ms: latencyMs,
      top_score: topScore,
    };
  } catch (error) {
    const latencyMs = Math.max(1, Date.now() - started);
    const isTimeout = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      model_id: modelId,
      latency_ms: latencyMs,
      error_code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
      error_message: isTimeout
        ? `重排连通测试超时（>${timeoutMs}ms）`
        : sanitizeProtocolError(error instanceof Error ? error.message : "网络请求失败"),
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function rerankEvidences(
  options: RerankEvidencesOptions,
): Promise<RerankEvidencesResult> {
  const { target, query, hits, top_k } = options;
  const fetchImpl = options.fetch_impl ?? globalThis.fetch;
  const safeTopK = Math.max(1, Math.min(50, Math.floor(top_k)));
  const original = orderEvidence(query, hits);
  const reference = exactReference(query);

  if (!target || !target.base_url.trim() || !target.model_id.trim()) {
    return {
      hits: original.slice(0, safeTopK),
      reranked: false,
      status: {
        configured: false,
        enabled: false,
        model: "",
        status: "disabled",
        candidate_count: original.length,
      },
    };
  }

  const shouldRun = target.enabled && options.enabled !== false;
  if (!shouldRun) {
    return {
      hits: original.slice(0, safeTopK),
      reranked: false,
      status: {
        configured: true,
        enabled: false,
        model: target.model_id,
        status: "disabled",
        candidate_count: original.length,
      },
    };
  }

  if (original.length <= 1 || (reference && original.some(hit => containsReference(hit, reference)))) {
    return {
      hits: original.slice(0, safeTopK),
      reranked: false,
      status: {
        configured: true,
        enabled: true,
        model: target.model_id,
        status: "not_needed",
        candidate_count: original.length,
      },
    };
  }

  const started = Date.now();
  const endpoint = resolveRerankEndpoint(target.base_url);
  const timeoutMs = Math.max(1000, options.timeout_ms ?? DEFAULT_RERANK_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (target.api_key.trim().length > 0) {
      headers.Authorization = `Bearer ${target.api_key.trim()}`;
    }

    const documents = original.map((ev) => formatEvidenceForRerank(ev));
    const safeQuery = query.trim().slice(0, MAX_RERANK_QUERY_CHARS);
    const res = await fetchImpl(endpoint, {
      method: "POST",
      redirect: "error",
      headers,
      body: JSON.stringify({
        model: target.model_id,
        query: safeQuery,
        documents,
        top_n: Math.min(safeTopK, original.length),
      }),
      signal: controller.signal,
    });
    const elapsedMs = Math.max(1, Date.now() - started);
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      return {
        hits: original.slice(0, safeTopK),
        reranked: false,
        status: {
          configured: true,
          enabled: true,
          model: target.model_id,
          status: "degraded",
          candidate_count: original.length,
          elapsed_ms: elapsedMs,
          error_code: `HTTP_${res.status}`,
          error_message: `重排接口返回失败（${extractUpstreamErrorMessage(json, res.status)}），已回退原始排序`,
        },
      };
    }

    const parsed = parseRerankResults(json, original.length);
    if (!parsed.ok) {
      return {
        hits: original.slice(0, safeTopK),
        reranked: false,
        status: {
          configured: true,
          enabled: true,
          model: target.model_id,
          status: "degraded",
          candidate_count: original.length,
          elapsed_ms: elapsedMs,
          error_code: "INVALID_RESPONSE",
          error_message: `${parsed.message}，已回退原始排序`,
        },
      };
    }

    const rerankedHits: Evidence[] = [...parsed.scores.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([idx, relevanceScore]) => {
        const hit = original[idx]!;
        const prevBreakdown = hit.score_breakdown;
        return {
          ...hit,
          score: relevanceScore,
          score_breakdown: {
            fused_score: prevBreakdown?.fused_score ?? (typeof hit.score === "number" ? hit.score : 0),
            ...(prevBreakdown?.lexical_rank !== undefined
              ? { lexical_rank: prevBreakdown.lexical_rank }
              : {}),
            ...(prevBreakdown?.vector_score !== undefined
              ? { vector_score: prevBreakdown.vector_score }
              : {}),
            ...(prevBreakdown?.quality_weight !== undefined
              ? { quality_weight: prevBreakdown.quality_weight }
              : {}),
            rerank_score: relevanceScore,
          },
        };
      });

    return {
      hits: orderEvidence(query, [...rerankedHits, ...original.filter((_,i) => !parsed.scores.has(i))]).slice(0, safeTopK),
      reranked: true,
      status: {
        configured: true,
        enabled: true,
        model: target.model_id,
        status: "applied",
        candidate_count: original.length,
        elapsed_ms: elapsedMs,
      },
    };
  } catch (error) {
    const elapsedMs = Math.max(1, Date.now() - started);
    const isTimeout = error instanceof Error && error.name === "AbortError";
    return {
      hits: original.slice(0, safeTopK),
      reranked: false,
      status: {
        configured: true,
        enabled: true,
        model: target.model_id,
        status: "degraded",
        candidate_count: original.length,
        elapsed_ms: elapsedMs,
        error_code: isTimeout ? "TIMEOUT" : "NETWORK_ERROR",
        error_message: isTimeout
          ? `重排请求超时（>${timeoutMs}ms），已回退原始排序`
          : `重排服务暂时不可用（${sanitizeProtocolError(error instanceof Error ? error.message : "网络错误")}），已回退原始排序`,
      },
    };
  } finally {
    clearTimeout(timer);
  }
}
