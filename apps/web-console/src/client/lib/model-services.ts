import type { DiscoverModelsResult, EmbeddingTestResult, LlmProtocol, PublicEmbeddingConfig } from "./types.ts";
import { ApiError } from "./api.ts";

export type Kind = "llm" | "embedding" | "rerank";
export interface Provider {
  provider_name: string;
  base_url: string;
  protocol: LlmProtocol | "local_hash" | "disabled";
}

// Only service endpoints are shipped. A provider can expose multiple types of model.
export const providers: Array<Provider & { kinds: Kind[] }> = [
  { provider_name: "DeepSeek", protocol: "openai", base_url: "https://api.deepseek.com", kinds: ["llm"] },
  { provider_name: "OpenCode Go 订阅", protocol: "openai", base_url: "https://opencode.ai/inference/go/openai/v1", kinds: ["llm"] },
  { provider_name: "OpenAI", protocol: "openai", base_url: "https://api.openai.com/v1", kinds: ["llm", "embedding"] },
  { provider_name: "Google Gemini", protocol: "gemini", base_url: "https://generativelanguage.googleapis.com", kinds: ["llm", "embedding"] },
  { provider_name: "Anthropic", protocol: "anthropic", base_url: "https://api.anthropic.com", kinds: ["llm"] },
  { provider_name: "通义千问 · 百炼", protocol: "openai", base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1", kinds: ["llm", "embedding"] },
  { provider_name: "Kimi 国内 API", protocol: "openai", base_url: "https://api.moonshot.cn/v1", kinds: ["llm"] },
  { provider_name: "智谱 GLM", protocol: "openai", base_url: "https://open.bigmodel.cn/api/paas/v4", kinds: ["llm", "embedding"] },
  { provider_name: "SiliconFlow", protocol: "openai", base_url: "https://api.siliconflow.cn/v1", kinds: ["llm", "embedding", "rerank"] },
  { provider_name: "OpenRouter", protocol: "openai", base_url: "https://openrouter.ai/api/v1", kinds: ["llm"] },
  { provider_name: "Jina AI", protocol: "openai", base_url: "https://api.jina.ai/v1", kinds: ["embedding", "rerank"] },
  { provider_name: "Cohere", protocol: "openai", base_url: "https://api.cohere.com/v2", kinds: ["rerank"] },
  { provider_name: "Ollama 本地", protocol: "openai", base_url: "http://127.0.0.1:11434/v1", kinds: ["llm", "embedding"] },
  { provider_name: "本地重排服务", protocol: "openai", base_url: "http://127.0.0.1:9997/v1", kinds: ["rerank"] },
  { provider_name: "本地哈希", protocol: "local_hash", base_url: "", kinds: ["embedding"] },
  { provider_name: "仅关键词检索", protocol: "disabled", base_url: "", kinds: ["embedding"] },
];

export function serviceOrigin(address: string): string | null {
  try {
    const url = new URL(address);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url.origin : null;
  } catch {
    return null;
  }
}

export function sameService(previous: string, next: string): boolean {
  const origin = serviceOrigin(next);
  return origin !== null && origin === serviceOrigin(previous);
}

type EmbeddingTarget = Pick<PublicEmbeddingConfig, "protocol" | "model_id" | "base_url" | "weights_revision">;

// Key reuse checks the origin. A new revision must also match the full endpoint and model.
export function sameEmbeddingTarget(previous: EmbeddingTarget, next: EmbeddingTarget): boolean {
  const endpoint = (url: string) => url.trim().replace(/\/+$/, "");
  return (previous.protocol === "openai" || previous.protocol === "gemini")
    && previous.protocol === next.protocol && !!next.model_id.trim()
    && next.model_id.trim() === previous.model_id.trim()
    && !!serviceOrigin(next.base_url) && endpoint(previous.base_url) === endpoint(next.base_url);
}

export function verifiedRevision(saved: EmbeddingTarget, test: EmbeddingTestResult): string | undefined {
  const revision = test.weights_revision;
  if (test.ok === true && typeof test.test_token === "string" && test.test_token.trim()
    && test.changes_index === true && test.protocol === saved.protocol && test.dimensions > 0
    && test.model_id === saved.model_id && typeof revision === "string"
    && /^[a-f0-9]{32}$/.test(revision) && revision !== saved.weights_revision) return revision;
}

export function findService(kind: Kind, baseUrl: string, protocol: Provider["protocol"]) {
  const url = baseUrl.trim().replace(/\/+$/, "").replace(/\/(?:embeddings|rerank|chat\/completions)$/i, "");
  return providers.find(p => p.kinds.includes(kind) && p.base_url === url && p.protocol === protocol);
}

// null is a new form. A blank URL is meaningful for custom endpoints while
// being edited, as well as for the two local retrieval modes.
export function serviceSelection(kind: Kind, baseUrl: string | null, protocol: Provider["protocol"]) {
  return baseUrl === null ? "" : findService(kind, baseUrl, protocol)?.provider_name ?? "custom";
}

export function singleModel(result: DiscoverModelsResult): string | undefined {
  return result.models.length === 1 && !result.others?.length ? result.models[0] : undefined;
}

// Keep provider IDs and saved names stable across language changes. Only label known presets.
const providerLabels = new Map([
  ["OpenCode Go 订阅", "OpenCode Go subscription"],
  ["Kimi 国内 API", "Kimi API (China)"],
  ["通义千问 · 百炼", "Qwen · Model Studio"],
  ["智谱 GLM", "Zhipu GLM"],
  ["Ollama 本地", "Ollama (local)"],
  ["本地重排服务", "Local reranker"],
  ["本地哈希", "Local hashing"],
  ["本地哈希向量", "Local hashing"],
  ["仅关键词检索", "Keyword search only"],
  ["自定义提供商", "Custom provider"],
  ["自定义向量模型", "Custom embedding model"],
  ["OpenAI 兼容", "OpenAI-compatible"],
  ["Anthropic 兼容", "Anthropic-compatible"],
  ["Gemini 兼容", "Gemini-compatible"],
]);

export function providerLabel(name: string, en: boolean): string {
  return en ? providerLabels.get(name) ?? name : name;
}

export function providerKeyHint(baseUrl: string, protocol: LlmProtocol, en: boolean): string | undefined {
  switch (findService("llm", baseUrl, protocol)?.provider_name) {
    case "OpenCode Go 订阅":
      return en
        ? "Use a Console key from a workspace subscribed to Go. Go is for coding agents. Requests include a random temporary ID. Check plan limits and model data policies."
        : "请使用已订阅 Go 的 OpenCode 工作区 API Key。Go 面向编程 Agent，请求会附随机临时标识。请核对套餐限额和数据政策。";
    case "Kimi 国内 API":
      return en
        ? "Use a Kimi Open Platform API key for China. Chat subscriptions and coding plan keys are separate."
        : "请使用 Kimi 开放平台国内 API Key。聊天会员、编程套餐与开放平台的额度分开。";
    case "DeepSeek":
      return en
        ? "Use a DeepSeek Platform API key. Testing and using a model may incur charges."
        : "请使用 DeepSeek 开放平台 API Key。测试连接和调用模型可能产生费用。";
  }
}

// The directory API currently returns warning text without a machine-readable reason.
export function directoryWarning(message: string, en: boolean): string {
  if (!en || !/\p{Script=Han}/u.test(message)) return message;
  if (message.includes("访问权限")) return "Check the API key and model access permissions.";
  if (message.includes("超时")) return "The model list timed out. Retry or enter a model ID.";
  if (message.includes("部分目录")) return "Showing a partial list. You can also enter a model ID.";
  const status = message.match(/HTTP \d{3}/)?.[0];
  if (status) return `No model list returned (${status}). Enter a model ID manually.`;
  return "Could not load the full list. Check the service URL and API key or enter a model ID.";
}

const errorLabels = new Map([
  ["API_KEY_REQUIRED", "Enter an API key for this service."],
  ["API_KEY_REQUIRED_ON_ORIGIN_CHANGE", "The service address or protocol changed. Enter the API key for the new service."],
  ["INVALID_DIMENSIONS", "Enter a whole number from 1 to 8192 for the vector dimensions."],
  ["INVALID_URL", "Enter an HTTP or HTTPS service URL without a username or password."],
  ["INVALID_MODEL_ID", "Enter a model ID."],
  ["MODEL_NOT_FOUND", "Model not found. Reopen settings and select another model."],
  ["MODEL_NOT_VERIFIED", "Test the connection before enabling this model."],
  ["RERANK_NOT_VERIFIED", "Test the reranker before enabling it."],
  ["EMBEDDING_TEST_STALE", "The embedding settings or test have changed. Refresh and test again."],
  ["TIMEOUT", "The request timed out. Try again."],
  ["INVALID_RESPONSE", "The service returned an invalid response. Check the model and protocol."],
  ["NETWORK_ERROR", "Could not connect. Check the service URL and try again."],
  ["UPSTREAM_ERROR", "The model request failed. Check the service URL, model ID and API key."],
]);

export function modelDiagnostic(en: boolean, result: { error_code?: string; error_message?: string }): string {
  const { error_code: code, error_message: message } = result;
  if (!en) return message || code || "请求失败";
  if (message && !/\p{Script=Han}/u.test(message)) return message;
  return code ? errorLabels.get(code) ?? `Request failed (${code}).` : "Request failed. Try again.";
}

export function settingsConflict(en: boolean, error: unknown): string | undefined {
  if (error instanceof ApiError && error.code === "SETUP_STORAGE_CHANGED") {
    return en ? "Settings changed outside this instance. Restart Savalet and review them again."
      : "配置文件已在其他位置更改，请重启当前 Savalet 再确认。";
  }
}

export function modelError(en: boolean, error: unknown, fallback: string): string {
  const conflict = settingsConflict(en, error);
  if (conflict) return conflict;
  if (error instanceof ApiError) {
    if (!en) return error.detail || `${fallback}（HTTP ${error.status} · ${error.code}）`;
    if (error.detail && !/\p{Script=Han}/u.test(error.detail)) return error.detail;
    return errorLabels.get(error.code) ?? `${fallback} (HTTP ${error.status} · ${error.code})`;
  }
  return error instanceof Error && (!en || !/\p{Script=Han}/u.test(error.message)) ? error.message : fallback;
}
