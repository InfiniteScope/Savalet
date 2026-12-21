import type { DiscoverModelsResult, LlmProtocol } from "./types.ts";

export type Kind = "llm" | "embedding" | "rerank";
export interface Provider {
  provider_name: string;
  base_url: string;
  protocol: LlmProtocol | "local_hash" | "disabled";
}

// Only service endpoints are shipped. A provider can expose multiple types of model.
export const providers: Array<Provider & { kinds: Kind[] }> = [
  { provider_name: "DeepSeek", protocol: "openai", base_url: "https://api.deepseek.com", kinds: ["llm"] },
  { provider_name: "OpenAI", protocol: "openai", base_url: "https://api.openai.com/v1", kinds: ["llm", "embedding"] },
  { provider_name: "Google Gemini", protocol: "gemini", base_url: "https://generativelanguage.googleapis.com", kinds: ["llm", "embedding"] },
  { provider_name: "Anthropic", protocol: "anthropic", base_url: "https://api.anthropic.com", kinds: ["llm"] },
  { provider_name: "通义千问 · 百炼", protocol: "openai", base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1", kinds: ["llm", "embedding"] },
  { provider_name: "Moonshot Kimi", protocol: "openai", base_url: "https://api.moonshot.cn/v1", kinds: ["llm"] },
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
