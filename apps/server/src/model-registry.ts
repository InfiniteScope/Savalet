import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  sanitizeProtocolError,
  testLlmConnection,
  type LlmConnectionTestResult,
  type LlmProtocol,
  type LlmTargetConfig,
} from "@savalet/llm-gateway";
import { readEmbedApiKey, type SavaletAppConfig } from "./config.ts";
import { isLoopbackUrl, probeRerankEndpoint, type ActiveRerankTarget } from "./rerank.ts";

/**
 * 本地模型注册表与连通性验证门禁（LLM + Embedding）。
 *
 * - 支持任意 OpenAI 兼容、Anthropic Messages、Google Gemini 协议的模型与提供商；
 * - API Key 仅保存在本机数据目录（`<data_dir>/models.json`，权限 0600），绝不以明文返回前端，也绝不对访客暴露；
 * - 强制要求连通性测试通过（签发短时指纹令牌或即时探测）后才允许保存与启用；
 * - 支持智能双档路由（用户自由指定简单/快速模型 Fast 与复杂/深度模型 Main，并可随时开关）。
 */

export type EmbeddingProtocol = "openai" | "gemini" | "local_hash";

export interface ModelCapabilities {
  reasoning: boolean;
  vision: boolean;
  tools: boolean;
}

export interface StoredProvider {
  id: string;
  name: string;
  protocol: LlmProtocol;
  base_url: string;
  api_key: string;
  source: "env_default" | "user";
  created_at: string;
  updated_at: string;
}

export interface StoredLlmModel {
  id: string;
  provider_id: string;
  model_id: string;
  display_name: string;
  capabilities: ModelCapabilities;
  favorite: boolean;
  verified: boolean;
  last_tested_at: string | null;
  last_latency_ms: number | null;
  last_error: string | null;
  source: "env_default" | "user";
  created_at: string;
  updated_at: string;
}

export interface LlmRoutingConfig {
  smart_routing_enabled: boolean;
  fast_model_id: string | null;
  main_model_id: string | null;
  default_model_id: string | null;
}

export interface StoredEmbeddingConfig {
  protocol: EmbeddingProtocol;
  provider_name: string;
  base_url: string;
  api_key: string;
  model_id: string;
  dimensions: number;
  verified: boolean;
  last_tested_at: string | null;
  last_latency_ms: number | null;
  last_error: string | null;
  source: "env_default" | "user";
  updated_at: string;
}

export interface StoredRerankConfig {
  enabled: boolean;
  provider_name: string;
  base_url: string;
  api_key: string;
  model_id: string;
  verified: boolean;
  last_tested_at: string | null;
  last_latency_ms: number | null;
  last_error: string | null;
  updated_at: string;
}

interface PersistedRegistryFile {
  version: 1;
  providers: StoredProvider[];
  llm_models: StoredLlmModel[];
  routing: LlmRoutingConfig;
  embedding: StoredEmbeddingConfig;
  rerank?: StoredRerankConfig;
}

// ---------- 安全对外投影（脱敏密钥） ----------

export interface PublicModelProvider {
  id: string;
  name: string;
  protocol: LlmProtocol;
  base_url: string;
  has_api_key: boolean;
  api_key_masked: string;
  source: "env_default" | "user";
  created_at: string;
  updated_at: string;
}

export interface PublicLlmModel {
  id: string;
  provider_id: string;
  provider_name: string;
  protocol: LlmProtocol;
  base_url: string;
  model_id: string;
  display_name: string;
  capabilities: ModelCapabilities;
  favorite: boolean;
  verified: boolean;
  last_tested_at: string | null;
  last_latency_ms: number | null;
  last_error: string | null;
  source: "env_default" | "user";
}

export interface PublicEmbeddingConfig {
  protocol: EmbeddingProtocol;
  provider_name: string;
  base_url: string;
  has_api_key: boolean;
  api_key_masked: string;
  model_id: string;
  dimensions: number;
  verified: boolean;
  last_tested_at: string | null;
  last_latency_ms: number | null;
  last_error: string | null;
  source: "env_default" | "user";
  updated_at: string;
}

export interface PublicRerankConfig {
  enabled: boolean;
  provider_name: string;
  base_url: string;
  has_api_key: boolean;
  api_key_masked: string;
  model_id: string;
  verified: boolean;
  last_tested_at: string | null;
  last_latency_ms: number | null;
  last_error: string | null;
  updated_at: string;
}

export interface ModelRegistryPublicSnapshot {
  providers: PublicModelProvider[];
  llm_models: PublicLlmModel[];
  routing: LlmRoutingConfig;
  embedding: PublicEmbeddingConfig;
  rerank: PublicRerankConfig;
}

export interface ActiveEmbeddingTarget {
  protocol: EmbeddingProtocol;
  base_url: string;
  api_key: string;
  model_id: string;
  dimensions: number;
}

// ---------- 请求载荷与测试结果 ----------

export interface LlmTestInput {
  provider_id?: string;
  protocol: LlmProtocol;
  base_url: string;
  api_key?: string;
  model_id: string;
}

export interface LlmTestOutput extends LlmConnectionTestResult {
  test_token?: string;
}

export interface SaveLlmModelInput {
  id?: string;
  provider_id?: string;
  provider_name: string;
  protocol: LlmProtocol;
  base_url: string;
  api_key?: string;
  model_id: string;
  display_name?: string;
  capabilities?: Partial<ModelCapabilities>;
  favorite?: boolean;
  test_token?: string;
}

export interface PatchLlmModelInput {
  display_name?: string;
  capabilities?: Partial<ModelCapabilities>;
  favorite?: boolean;
}

export interface UpdateRoutingInput {
  smart_routing_enabled?: boolean;
  fast_model_id?: string | null;
  main_model_id?: string | null;
  default_model_id?: string | null;
}

export interface EmbeddingTestInput {
  protocol: EmbeddingProtocol;
  base_url?: string;
  api_key?: string;
  model_id?: string;
  dimensions?: number;
}

export interface EmbeddingTestOutput {
  ok: boolean;
  protocol: EmbeddingProtocol;
  model_id: string;
  dimensions: number;
  latency_ms: number;
  error_code?: string;
  error_message?: string;
  test_token?: string;
}

export interface SaveEmbeddingInput extends EmbeddingTestInput {
  provider_name?: string;
  test_token?: string;
}

export interface RerankTestInput {
  base_url: string;
  api_key?: string;
  model_id: string;
}

export interface RerankTestOutput {
  ok: boolean;
  model_id: string;
  latency_ms: number;
  top_score?: number;
  error_code?: string;
  error_message?: string;
  test_token?: string;
}

export interface SaveRerankInput {
  enabled?: boolean;
  provider_name?: string;
  base_url?: string;
  api_key?: string;
  model_id?: string;
  test_token?: string;
}

export interface DiscoverModelsInput {
  provider_id?: string;
  protocol: LlmProtocol;
  base_url: string;
  api_key?: string;
}

export interface DiscoverModelsOutput {
  models: string[];
  warning?: string;
}

export class ModelRegistryError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ModelRegistryError";
    this.status = status;
    this.code = code;
  }
}

export interface ModelRegistryStoreOptions {
  file_path?: string;
  config: SavaletAppConfig;
  env?: Record<string, string | undefined>;
  fetch_impl?: typeof fetch;
  now?: () => number;
}

export interface ModelRegistryStore {
  getSnapshot(): ModelRegistryPublicSnapshot;
  getVerifiedLlmModels(): PublicLlmModel[];
  testLlm(input: LlmTestInput): Promise<LlmTestOutput>;
  saveLlmModel(input: SaveLlmModelInput): Promise<PublicLlmModel>;
  patchLlmModel(id: string, patch: PatchLlmModelInput): PublicLlmModel;
  deleteLlmModel(id: string): boolean;
  discoverModels(input: DiscoverModelsInput): Promise<DiscoverModelsOutput>;
  updateRouting(input: UpdateRoutingInput): LlmRoutingConfig;
  testEmbedding(input: EmbeddingTestInput): Promise<EmbeddingTestOutput>;
  saveEmbedding(input: SaveEmbeddingInput): Promise<PublicEmbeddingConfig>;
  testRerank(input: RerankTestInput): Promise<RerankTestOutput>;
  saveRerank(input: SaveRerankInput): Promise<PublicRerankConfig>;
  clearRerank(): PublicRerankConfig;
  resolveLlmTarget(tier: "fast" | "main", override?: string | null): LlmTargetConfig | null;
  resolvePinnedLlmTarget(override: string): LlmTargetConfig | null;
  getActiveEmbeddingTarget(): ActiveEmbeddingTarget;
  getActiveRerankTarget(): ActiveRerankTarget | null;
  getRoutingSummary(): {
    smart_routing_enabled: boolean;
    fast_model: string;
    main_model: string;
    configured: boolean;
  };
}

interface VerifiedTicket {
  kind: "llm" | "embedding" | "rerank";
  fingerprint: string;
  latency_ms: number;
  dimensions?: number;
  expires_at: number;
}

const TICKET_TTL_MS = 10 * 60_000;
const EMBED_TEST_TIMEOUT_MS = 15_000;
const DISCOVER_TIMEOUT_MS = 8_000;

export function maskSecretKey(secret: string): string {
  const trimmed = secret.trim();
  if (trimmed.length === 0) return "";
  if (trimmed.length <= 8) return "••••";
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function normalizeProtocol(raw: unknown): LlmProtocol {
  if (raw === "anthropic" || raw === "gemini" || raw === "openai") return raw;
  throw new ModelRegistryError(400, "INVALID_PROTOCOL", "协议仅支持 openai、anthropic 或 gemini");
}

function normalizeEmbeddingProtocol(raw: unknown): EmbeddingProtocol {
  if (raw === "openai" || raw === "gemini" || raw === "local_hash") return raw;
  throw new ModelRegistryError(400, "INVALID_PROTOCOL", "Embedding 协议仅支持 openai、gemini 或 local_hash");
}

function normalizeHttpUrl(raw: unknown, label: string): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new ModelRegistryError(400, "INVALID_URL", `${label} 地址不能为空`);
  }
  const trimmed = raw.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ModelRegistryError(400, "INVALID_URL", `${label} 不是合法的 HTTP/HTTPS URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ModelRegistryError(400, "INVALID_URL", `${label} 只允许 http/https 协议`);
  }
  if (parsed.username || parsed.password) {
    throw new ModelRegistryError(400, "INVALID_URL", `${label} 地址中不能包含账号和密码`);
  }
  return trimmed;
}

function slugify(value: string): string {
  const cleaned = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 32);
  return cleaned || "custom";
}

function inferProviderNameFromUrl(baseUrl: string, protocol: LlmProtocol): string {
  const lower = baseUrl.toLowerCase();
  if (lower.includes("deepseek")) return "DeepSeek";
  if (lower.includes("anthropic")) return "Anthropic";
  if (lower.includes("generativelanguage.googleapis.com") || lower.includes("gemini")) return "Google Gemini";
  if (lower.includes("moonshot")) return "Moonshot Kimi";
  if (lower.includes("bigmodel.cn")) return "智谱 GLM";
  if (lower.includes("openai.com")) return "OpenAI";
  if (lower.includes("openrouter.ai")) return "OpenRouter";
  if (lower.includes("siliconflow")) return "SiliconFlow";
  if (lower.includes("11434")) return "Ollama 本地";
  if (protocol === "anthropic") return "Anthropic 兼容";
  if (protocol === "gemini") return "Gemini 兼容";
  return "OpenAI 兼容";
}

function inferCapabilities(modelId: string): ModelCapabilities {
  const lower = modelId.toLowerCase();
  const reasoning =
    /(reasoner|thinking|r1|o1|o3|o4|deepseek-v4|deepseek-flash|claude-3-7|claude-sonnet-4|claude-opus-4|gemini-2\.5|gemini-3|kimi-k2|kimi-k3)/i.test(
      lower,
    );
  const vision = /(vision|vl|4o|gpt-4\.1|gpt-5|claude|gemini|flash|kimi-k2\.5|kimi-k2\.6|kimi-k3)/i.test(
    lower,
  );
  return { reasoning, vision, tools: true };
}

function fingerprintOf(parts: readonly string[]): string {
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}

function resolveOpenAiEmbeddingsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  return trimmed.endsWith("/embeddings") ? trimmed : `${trimmed}/embeddings`;
}

export function resolveGeminiEmbedUrl(
  baseUrl: string,
  modelId: string,
  batch = false,
): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  const cleanModel = modelId.trim().replace(/^models\//, "");
  const encoded = encodeURIComponent(cleanModel);
  const suffix = batch ? ":batchEmbedContents" : ":embedContent";
  if (trimmed.includes(":embedContent") || trimmed.includes(":batchEmbedContents")) {
    return trimmed;
  }
  if (/\/v1(beta|alpha)?$/i.test(trimmed)) {
    return `${trimmed}/models/${encoded}${suffix}`;
  }
  return `${trimmed}/v1beta/models/${encoded}${suffix}`;
}

export async function runEmbeddingProbe(
  target: {
    protocol: EmbeddingProtocol;
    base_url: string;
    api_key: string;
    model_id: string;
    dimensions?: number;
  },
  fetchImpl: typeof fetch,
): Promise<{ ok: boolean; dimensions: number; latency_ms: number; error_code?: string; error_message?: string }> {
  const startedAt = Date.now();
  if (target.protocol === "local_hash") {
    return {
      ok: true,
      dimensions: target.dimensions && target.dimensions > 0 ? Math.floor(target.dimensions) : 256,
      latency_ms: 1,
    };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EMBED_TEST_TIMEOUT_MS);
  try {
    if (target.protocol === "gemini") {
      const url = resolveGeminiEmbedUrl(target.base_url, target.model_id, false);
      const body: Record<string, unknown> = {
        content: { parts: [{ text: "savalet embedding connectivity test" }] },
      };
      if (target.dimensions && target.dimensions > 0) {
        body.outputDimensionality = Math.floor(target.dimensions);
      }
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json",
      };
      if (target.api_key.length > 0) headers["x-goog-api-key"] = target.api_key;

      const res = await fetchImpl(url, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
      if (!res.ok || !json) {
        const msg =
          json && typeof json.error === "object" && json.error !== null && "message" in json.error
            ? sanitizeProtocolError(String((json.error as Record<string, unknown>).message ?? ""))
            : `HTTP ${res.status}`;
        return {
          ok: false,
          dimensions: 0,
          latency_ms: Math.max(1, Date.now() - startedAt),
          error_code: "UPSTREAM_ERROR",
          error_message: msg,
        };
      }
      const embeddingObj = json.embedding as Record<string, unknown> | undefined;
      const values = Array.isArray(embeddingObj?.values) ? embeddingObj.values : null;
      if (!values || values.length === 0 || typeof values[0] !== "number") {
        return {
          ok: false,
          dimensions: 0,
          latency_ms: Math.max(1, Date.now() - startedAt),
          error_code: "INVALID_RESPONSE",
          error_message: "Gemini Embedding 响应缺少有效的向量数组",
        };
      }
      return {
        ok: true,
        dimensions: values.length,
        latency_ms: Math.max(1, Date.now() - startedAt),
      };
    }

    // OpenAI-compatible embeddings
    const url = resolveOpenAiEmbeddingsUrl(target.base_url);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (target.api_key.length > 0) {
      headers.Authorization = `Bearer ${target.api_key}`;
    }
    const postProbe = async (includeDimensions: boolean): Promise<{
      res: Response;
      json: Record<string, unknown> | null;
    }> => {
      const payload: Record<string, unknown> = {
        model: target.model_id,
        input: "savalet embedding connectivity test",
      };
      if (includeDimensions && target.dimensions && target.dimensions > 0) {
        payload.dimensions = Math.floor(target.dimensions);
      }
      const response = await fetchImpl(url, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const parsed = (await response.json().catch(() => null)) as Record<string, unknown> | null;
      return { res: response, json: parsed };
    };

    let { res, json } = await postProbe(Boolean(target.dimensions && target.dimensions > 0));
    if (
      !res.ok &&
      target.dimensions &&
      target.dimensions > 0 &&
      (res.status === 400 || res.status === 422)
    ) {
      const retry = await postProbe(false);
      if (retry.res.ok && retry.json) {
        res = retry.res;
        json = retry.json;
      }
    }
    if (!res.ok || !json) {
      const msg =
        json && typeof json.error === "object" && json.error !== null && "message" in json.error
          ? sanitizeProtocolError(String((json.error as Record<string, unknown>).message ?? ""))
          : `HTTP ${res.status}`;
      return {
        ok: false,
        dimensions: 0,
        latency_ms: Math.max(1, Date.now() - startedAt),
        error_code: "UPSTREAM_ERROR",
        error_message: msg,
      };
    }
    const rows = Array.isArray(json.data) ? json.data : [];
    const firstRow = rows[0] as Record<string, unknown> | undefined;
    const vec = Array.isArray(firstRow?.embedding) ? firstRow.embedding : null;
    if (!vec || vec.length === 0 || typeof vec[0] !== "number") {
      return {
        ok: false,
        dimensions: 0,
        latency_ms: Math.max(1, Date.now() - startedAt),
        error_code: "INVALID_RESPONSE",
        error_message: "Embedding 响应缺少有效的 data[0].embedding 向量",
      };
    }
    return {
      ok: true,
      dimensions: vec.length,
      latency_ms: Math.max(1, Date.now() - startedAt),
    };
  } catch (error) {
    const isAbort = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      dimensions: 0,
      latency_ms: Math.max(1, Date.now() - startedAt),
      error_code: isAbort ? "TIMEOUT" : "UPSTREAM_ERROR",
      error_message: isAbort
        ? `Embedding 连接测试超时（>${EMBED_TEST_TIMEOUT_MS}ms）`
        : sanitizeProtocolError(error instanceof Error ? error.message : String(error)),
    };
  } finally {
    clearTimeout(timer);
  }
}

/** YAML 的 hashing 由 Rust 处理，disabled 仅用词法检索，两者都不需要上游凭据。 */
export function configuredEmbeddingTarget(
  config: SavaletAppConfig,
  env: Record<string, string | undefined>,
): ActiveEmbeddingTarget {
  const { provider, model, base_url, dimensions } = config.embedding;
  if (provider === "hashing" || provider === "disabled") {
    return { protocol: "local_hash", base_url: "", api_key: "", model_id: "local_hash", dimensions };
  }
  return { protocol: "openai", base_url, api_key: readEmbedApiKey(config, env)?.trim() ?? "", model_id: model, dimensions };
}

function buildSeedState(
  config: SavaletAppConfig,
  env: Record<string, string | undefined>,
  nowIso: string,
): PersistedRegistryFile {
  const llmKey = (env[config.llm.api_key_env] ?? env.SAVALET_LLM_API_KEY ?? "").trim();
  const providers: StoredProvider[] = [];
  const llmModels: StoredLlmModel[] = [];
  let fastId: string | null = null;
  let mainId: string | null = null;

  if (llmKey.length > 0) {
    const providerId = "prov_env_default";
    providers.push({
      id: providerId,
      name: inferProviderNameFromUrl(config.llm.base_url, "openai"),
      protocol: "openai",
      base_url: config.llm.base_url,
      api_key: llmKey,
      source: "env_default",
      created_at: nowIso,
      updated_at: nowIso,
    });
    const uniqueModelIds = [...new Set([config.llm.fast_model, config.llm.main_model].filter(Boolean))];
    for (const modelId of uniqueModelIds) {
      const id = `llm_env_${slugify(modelId)}`;
      llmModels.push({
        id,
        provider_id: providerId,
        model_id: modelId,
        display_name: modelId,
        capabilities: inferCapabilities(modelId),
        favorite: false,
        verified: true,
        last_tested_at: null,
        last_latency_ms: null,
        last_error: null,
        source: "env_default",
        created_at: nowIso,
        updated_at: nowIso,
      });
      if (modelId === config.llm.fast_model) fastId = id;
      if (modelId === config.llm.main_model) mainId = id;
    }
  }

  const target = configuredEmbeddingTarget(config, env);
  const embedding: StoredEmbeddingConfig = {
    ...target,
    provider_name:
      target.protocol === "local_hash"
        ? (config.embedding.provider === "hashing" ? "本地哈希向量" : "仅词法检索")
        : inferProviderNameFromUrl(config.embedding.base_url, "openai"),
    verified: target.protocol === "local_hash" || target.api_key.length > 0,
    last_tested_at: null,
    last_latency_ms: null,
    last_error: null,
    source: "env_default",
    updated_at: nowIso,
  };

  const rerank: StoredRerankConfig = {
    enabled: false,
    provider_name: "",
    base_url: "",
    api_key: "",
    model_id: "",
    verified: false,
    last_tested_at: null,
    last_latency_ms: null,
    last_error: null,
    updated_at: nowIso,
  };

  return {
    version: 1,
    providers,
    llm_models: llmModels,
    routing: {
      smart_routing_enabled: true,
      fast_model_id: fastId,
      main_model_id: mainId ?? fastId,
      default_model_id: mainId ?? fastId,
    },
    embedding,
    rerank,
  };
}

export function createModelRegistryStore(
  options: ModelRegistryStoreOptions,
): ModelRegistryStore {
  const now = options.now ?? (() => Date.now());
  const env = options.env ?? process.env;
  const fetchImpl = options.fetch_impl ?? globalThis.fetch;
  const filePath = options.file_path;
  const tickets = new Map<string, VerifiedTicket>();

  let state: PersistedRegistryFile = loadOrSeed();

  function loadOrSeed(): PersistedRegistryFile {
    const seed = buildSeedState(options.config, env, new Date(now()).toISOString());
    if (!filePath || !existsSync(filePath)) return seed;
    try {
      const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<PersistedRegistryFile>;
      if (!raw || raw.version !== 1 || !Array.isArray(raw.providers) || !Array.isArray(raw.llm_models)) {
        return seed;
      }
      const providers = raw.providers.filter(
        (p): p is StoredProvider =>
          Boolean(p) &&
          typeof p.id === "string" &&
          typeof p.name === "string" &&
          (p.protocol === "openai" || p.protocol === "anthropic" || p.protocol === "gemini") &&
          typeof p.base_url === "string",
      );
      const llmModels = raw.llm_models.filter(
        (m): m is StoredLlmModel =>
          Boolean(m) &&
          typeof m.id === "string" &&
          typeof m.provider_id === "string" &&
          typeof m.model_id === "string",
      );
      const routing: LlmRoutingConfig = {
        smart_routing_enabled:
          typeof raw.routing?.smart_routing_enabled === "boolean"
            ? raw.routing.smart_routing_enabled
            : true,
        fast_model_id: typeof raw.routing?.fast_model_id === "string" ? raw.routing.fast_model_id : null,
        main_model_id: typeof raw.routing?.main_model_id === "string" ? raw.routing.main_model_id : null,
        default_model_id:
          typeof raw.routing?.default_model_id === "string" ? raw.routing.default_model_id : null,
      };
      const embedding: StoredEmbeddingConfig =
        raw.embedding && typeof raw.embedding.model_id === "string" &&
        (raw.embedding.source === "user" || seed.embedding.protocol !== "local_hash")
          ? {
              protocol:
                raw.embedding.protocol === "gemini" || raw.embedding.protocol === "local_hash"
                  ? raw.embedding.protocol
                  : "openai",
              provider_name: raw.embedding.provider_name || "自定义 Embedding",
              base_url: raw.embedding.base_url || "",
              api_key: typeof raw.embedding.api_key === "string" ? raw.embedding.api_key : "",
              model_id: raw.embedding.model_id,
              dimensions:
                typeof raw.embedding.dimensions === "number" && raw.embedding.dimensions > 0
                  ? Math.floor(raw.embedding.dimensions)
                  : options.config.embedding.dimensions,
              verified: Boolean(raw.embedding.verified),
              last_tested_at: raw.embedding.last_tested_at ?? null,
              last_latency_ms: raw.embedding.last_latency_ms ?? null,
              last_error: raw.embedding.last_error ?? null,
              source: raw.embedding.source === "user" ? "user" : "env_default",
              updated_at: raw.embedding.updated_at ?? new Date(now()).toISOString(),
            }
          : seed.embedding;

      const rerank: StoredRerankConfig =
        raw.rerank && typeof raw.rerank.model_id === "string"
          ? {
              enabled: Boolean(raw.rerank.enabled),
              provider_name: raw.rerank.provider_name || "",
              base_url: typeof raw.rerank.base_url === "string" ? raw.rerank.base_url : "",
              api_key: typeof raw.rerank.api_key === "string" ? raw.rerank.api_key : "",
              model_id: raw.rerank.model_id,
              verified: Boolean(raw.rerank.verified),
              last_tested_at: raw.rerank.last_tested_at ?? null,
              last_latency_ms: raw.rerank.last_latency_ms ?? null,
              last_error: raw.rerank.last_error ?? null,
              updated_at: raw.rerank.updated_at ?? new Date(now()).toISOString(),
            }
          : seed.rerank!;

      // 若磁盘文件没有任何模型但环境里配置了默认 Key，补入 env 默认种子，避免开箱为空。
      if (llmModels.length === 0 && seed.llm_models.length > 0) {
        return {
          version: 1,
          providers: [...seed.providers, ...providers],
          llm_models: seed.llm_models,
          routing: seed.routing,
          embedding,
          rerank,
        };
      }
      return { version: 1, providers, llm_models: llmModels, routing, embedding, rerank };
    } catch {
      return seed;
    }
  }

  function persist(): void {
    if (!filePath) return;
    mkdirSync(dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, filePath);
  }

  function pruneTickets(): void {
    const t = now();
    for (const [token, ticket] of tickets.entries()) {
      if (ticket.expires_at <= t) tickets.delete(token);
    }
  }

  function issueTicket(
    kind: "llm" | "embedding" | "rerank",
    fingerprint: string,
    latencyMs: number,
    dimensions?: number,
  ): string {
    pruneTickets();
    const token = `vt_${randomBytes(18).toString("base64url")}`;
    tickets.set(token, {
      kind,
      fingerprint,
      latency_ms: latencyMs,
      ...(dimensions !== undefined ? { dimensions } : {}),
      expires_at: now() + TICKET_TTL_MS,
    });
    return token;
  }

  function consumeTicket(
    token: string | undefined,
    kind: "llm" | "embedding" | "rerank",
    fingerprint: string,
  ): VerifiedTicket | null {
    if (!token) return null;
    pruneTickets();
    const ticket = tickets.get(token);
    if (!ticket || ticket.kind !== kind || ticket.fingerprint !== fingerprint) return null;
    tickets.delete(token);
    return ticket;
  }

  function findProvider(id: string | undefined): StoredProvider | undefined {
    if (!id) return undefined;
    return state.providers.find((p) => p.id === id);
  }

  function urlOriginOf(url: string): string {
    try {
      return new URL(url).origin.toLowerCase();
    } catch {
      return url.trim().toLowerCase();
    }
  }

  function resolveApiKey(
    explicitKey: string | undefined,
    providerId: string | undefined,
    targetProtocol?: LlmProtocol,
    targetBaseUrl?: string,
  ): string {
    if (typeof explicitKey === "string" && explicitKey.trim().length > 0) {
      return explicitKey.trim();
    }
    const existing = findProvider(providerId);
    if (!existing || !existing.api_key) return "";
    if (targetProtocol && existing.protocol !== targetProtocol) {
      throw new ModelRegistryError(
        400,
        "API_KEY_REQUIRED_ON_ORIGIN_CHANGE",
        "修改模型协议时必须重新提供 API Key，防止旧密钥发往不兼容端点",
      );
    }
    if (targetBaseUrl && urlOriginOf(existing.base_url) !== urlOriginOf(targetBaseUrl)) {
      throw new ModelRegistryError(
        400,
        "API_KEY_REQUIRED_ON_ORIGIN_CHANGE",
        "修改模型接口域名/端口时必须重新提供 API Key，防止旧密钥泄露至新地址",
      );
    }
    return existing.api_key;
  }

  function retrievalApiKey(
    explicit: string | undefined,
    existing: StoredEmbeddingConfig | StoredRerankConfig,
    baseUrl: string,
    protocol?: EmbeddingProtocol,
  ): string {
    if (typeof explicit === "string" && explicit.trim()) return explicit.trim();
    if (!existing.api_key) return "";
    if (urlOriginOf(existing.base_url) === urlOriginOf(baseUrl) &&
        (!("protocol" in existing) || protocol === existing.protocol)) return existing.api_key;
    // A local service may be keyless. Never pass a previous service's key to it.
    if (isLoopbackUrl(baseUrl)) return "";
    throw new ModelRegistryError(
      400, "API_KEY_REQUIRED_ON_ORIGIN_CHANGE",
      "服务地址或协议已更改，请填写新服务的 API Key",
    );
  }

  function toPublicProvider(p: StoredProvider): PublicModelProvider {
    return {
      id: p.id,
      name: p.name,
      protocol: p.protocol,
      base_url: p.base_url,
      has_api_key: p.api_key.length > 0,
      api_key_masked: maskSecretKey(p.api_key),
      source: p.source,
      created_at: p.created_at,
      updated_at: p.updated_at,
    };
  }

  function toPublicModel(m: StoredLlmModel): PublicLlmModel {
    const provider = findProvider(m.provider_id);
    return {
      id: m.id,
      provider_id: m.provider_id,
      provider_name: provider?.name ?? "自定义提供商",
      protocol: provider?.protocol ?? "openai",
      base_url: provider?.base_url ?? "",
      model_id: m.model_id,
      display_name: m.display_name,
      capabilities: { ...m.capabilities },
      favorite: m.favorite,
      verified: m.verified,
      last_tested_at: m.last_tested_at,
      last_latency_ms: m.last_latency_ms,
      last_error: m.last_error,
      source: m.source,
    };
  }

  function toPublicEmbedding(e: StoredEmbeddingConfig): PublicEmbeddingConfig {
    return {
      protocol: e.protocol,
      provider_name: e.provider_name,
      base_url: e.base_url,
      has_api_key: e.api_key.length > 0,
      api_key_masked: maskSecretKey(e.api_key),
      model_id: e.model_id,
      dimensions: e.dimensions,
      verified: e.verified,
      last_tested_at: e.last_tested_at,
      last_latency_ms: e.last_latency_ms,
      last_error: e.last_error,
      source: e.source,
      updated_at: e.updated_at,
    };
  }

  function buildTargetForModel(model: StoredLlmModel): LlmTargetConfig | null {
    if (!model.verified) return null;
    const provider = findProvider(model.provider_id);
    if (!provider) return null;
    return {
      protocol: provider.protocol,
      baseUrl: provider.base_url,
      ...(provider.api_key.length > 0 ? { apiKey: provider.api_key } : {}),
      model: model.model_id,
      capabilities: { reasoning: model.capabilities.reasoning },
      fetch_impl: fetchImpl,
    };
  }

  function ensureValidRoutingPointers(): void {
    const verifiedIds = new Set(state.llm_models.filter((m) => m.verified).map((m) => m.id));
    const first = state.llm_models.find((m) => m.verified)?.id ?? null;
    if (state.routing.fast_model_id && !verifiedIds.has(state.routing.fast_model_id)) {
      state.routing.fast_model_id = first;
    }
    if (state.routing.main_model_id && !verifiedIds.has(state.routing.main_model_id)) {
      state.routing.main_model_id = first;
    }
    if (state.routing.default_model_id && !verifiedIds.has(state.routing.default_model_id)) {
      state.routing.default_model_id = state.routing.main_model_id ?? first;
    }
  }

  function currentRerank(): StoredRerankConfig {
    if (!state.rerank) {
      state.rerank = {
        enabled: false,
        provider_name: "",
        base_url: "",
        api_key: "",
        model_id: "",
        verified: false,
        last_tested_at: null,
        last_latency_ms: null,
        last_error: null,
        updated_at: new Date(now()).toISOString(),
      };
    }
    return state.rerank;
  }

  function toPublicRerank(r: StoredRerankConfig): PublicRerankConfig {
    return {
      enabled: r.enabled,
      provider_name: r.provider_name,
      base_url: r.base_url,
      has_api_key: r.api_key.length > 0,
      api_key_masked: maskSecretKey(r.api_key),
      model_id: r.model_id,
      verified: r.verified,
      last_tested_at: r.last_tested_at,
      last_latency_ms: r.last_latency_ms,
      last_error: r.last_error,
      updated_at: r.updated_at,
    };
  }

  return {
    getSnapshot(): ModelRegistryPublicSnapshot {
      ensureValidRoutingPointers();
      return {
        providers: state.providers.map(toPublicProvider),
        llm_models: state.llm_models.map(toPublicModel),
        routing: { ...state.routing },
        embedding: toPublicEmbedding(state.embedding),
        rerank: toPublicRerank(currentRerank()),
      };
    },

    getVerifiedLlmModels(): PublicLlmModel[] {
      return state.llm_models.filter((m) => m.verified).map(toPublicModel);
    },

    async testLlm(input: LlmTestInput): Promise<LlmTestOutput> {
      const protocol = normalizeProtocol(input.protocol);
      const baseUrl = normalizeHttpUrl(input.base_url, "LLM 接口");
      const modelId = typeof input.model_id === "string" ? input.model_id.trim() : "";
      if (!modelId) {
        throw new ModelRegistryError(400, "INVALID_MODEL_ID", "模型 ID 不能为空");
      }
      const apiKey = resolveApiKey(input.api_key, input.provider_id, protocol, baseUrl);
      const result = await testLlmConnection({
        protocol,
        baseUrl,
        ...(apiKey.length > 0 ? { apiKey } : {}),
        model: modelId,
        fetch_impl: fetchImpl,
      });

      if (!result.ok) {
        return result;
      }
      const fp = fingerprintOf([protocol, baseUrl, apiKey, modelId]);
      const testToken = issueTicket("llm", fp, result.latency_ms);
      return { ...result, test_token: testToken };
    },

    async saveLlmModel(input: SaveLlmModelInput): Promise<PublicLlmModel> {
      const protocol = normalizeProtocol(input.protocol);
      const baseUrl = normalizeHttpUrl(input.base_url, "LLM 接口");
      const modelId = typeof input.model_id === "string" ? input.model_id.trim() : "";
      if (!modelId) {
        throw new ModelRegistryError(400, "INVALID_MODEL_ID", "模型 ID 不能为空");
      }
      const providerName =
        typeof input.provider_name === "string" && input.provider_name.trim().length > 0
          ? input.provider_name.trim().slice(0, 64)
          : inferProviderNameFromUrl(baseUrl, protocol);
      const displayName =
        typeof input.display_name === "string" && input.display_name.trim().length > 0
          ? input.display_name.trim().slice(0, 80)
          : modelId;

      const existingModel = input.id ? state.llm_models.find((m) => m.id === input.id) : undefined;
      const existingProvider =
        findProvider(input.provider_id ?? existingModel?.provider_id) ??
        state.providers.find(
          (p) =>
            p.protocol === protocol &&
            p.base_url.toLowerCase() === baseUrl.toLowerCase() &&
            p.name.toLowerCase() === providerName.toLowerCase(),
        );
      const apiKey = resolveApiKey(input.api_key, existingProvider?.id, protocol, baseUrl);

      // 硬性门禁：必须有与当前完全一致的 test_token，或现场实测连通成功，否则坚决不放行。
      const fp = fingerprintOf([protocol, baseUrl, apiKey, modelId]);
      const ticket = consumeTicket(input.test_token, "llm", fp);
      let latencyMs: number;
      if (ticket) {
        latencyMs = ticket.latency_ms;
      } else {
        const liveProbe = await testLlmConnection({
          protocol,
          baseUrl,
          ...(apiKey.length > 0 ? { apiKey } : {}),
          model: modelId,
          fetch_impl: fetchImpl,
        });
        if (!liveProbe.ok) {
          throw new ModelRegistryError(
            400,
            "MODEL_TEST_FAILED",
            `模型连通性测试未通过，无法保存：${liveProbe.error_message ?? liveProbe.error_code ?? "连接失败"}`,
          );
        }
        latencyMs = liveProbe.latency_ms;
      }

      const nowIso = new Date(now()).toISOString();
      const backupState = structuredClone(state);
      try {
        let provider: StoredProvider;
        let providerEndpointChanged = false;
        if (existingProvider) {
          providerEndpointChanged =
            existingProvider.protocol !== protocol ||
            existingProvider.base_url.toLowerCase() !== baseUrl.toLowerCase();
          existingProvider.name = providerName;
          existingProvider.protocol = protocol;
          existingProvider.base_url = baseUrl;
          if (apiKey.length > 0) existingProvider.api_key = apiKey;
          existingProvider.source = "user";
          existingProvider.updated_at = nowIso;
          provider = existingProvider;
        } else {
          provider = {
            id: `prov_${slugify(providerName)}_${randomBytes(3).toString("hex")}`,
            name: providerName,
            protocol,
            base_url: baseUrl,
            api_key: apiKey,
            source: "user",
            created_at: nowIso,
            updated_at: nowIso,
          };
          state.providers.push(provider);
        }

        const defaults = inferCapabilities(modelId);
        const capabilities: ModelCapabilities = {
          reasoning: input.capabilities?.reasoning ?? existingModel?.capabilities.reasoning ?? defaults.reasoning,
          vision: input.capabilities?.vision ?? existingModel?.capabilities.vision ?? defaults.vision,
          tools: input.capabilities?.tools ?? existingModel?.capabilities.tools ?? defaults.tools,
        };

        let saved: StoredLlmModel;
        if (existingModel) {
          existingModel.provider_id = provider.id;
          existingModel.model_id = modelId;
          existingModel.display_name = displayName;
          existingModel.capabilities = capabilities;
          if (typeof input.favorite === "boolean") existingModel.favorite = input.favorite;
          existingModel.verified = true;
          existingModel.last_tested_at = nowIso;
          existingModel.last_latency_ms = latencyMs;
          existingModel.last_error = null;
          existingModel.source = "user";
          existingModel.updated_at = nowIso;
          saved = existingModel;
        } else {
          // 若同一提供商下已有同 model_id，直接更新避免重复条目。
          const dup = state.llm_models.find(
            (m) => m.provider_id === provider.id && m.model_id === modelId,
          );
          if (dup) {
            dup.display_name = displayName;
            dup.capabilities = capabilities;
            if (typeof input.favorite === "boolean") dup.favorite = input.favorite;
            dup.verified = true;
            dup.last_tested_at = nowIso;
            dup.last_latency_ms = latencyMs;
            dup.last_error = null;
            dup.source = "user";
            dup.updated_at = nowIso;
            saved = dup;
          } else {
            saved = {
              id: `llm_${slugify(modelId)}_${randomBytes(3).toString("hex")}`,
              provider_id: provider.id,
              model_id: modelId,
              display_name: displayName,
              capabilities,
              favorite: Boolean(input.favorite),
              verified: true,
              last_tested_at: nowIso,
              last_latency_ms: latencyMs,
              last_error: null,
              source: "user",
              created_at: nowIso,
              updated_at: nowIso,
            };
            state.llm_models.push(saved);
          }
        }

        // 若共享供应商的协议或端点地址被修改，吊销同供应商下其他兄弟模型的已验证标记。
        if (providerEndpointChanged) {
          for (const sibling of state.llm_models) {
            if (sibling.provider_id === provider.id && sibling.id !== saved.id) {
              sibling.verified = false;
              sibling.last_error = "供应商接口地址已变更，需重新测试连通性";
              sibling.updated_at = nowIso;
            }
          }
        }

        // 若尚无 Fast/Main/Default 绑定，自动指向刚验证通过的模型。
        if (!state.routing.fast_model_id) state.routing.fast_model_id = saved.id;
        if (!state.routing.main_model_id) state.routing.main_model_id = saved.id;
        if (!state.routing.default_model_id) state.routing.default_model_id = saved.id;
        ensureValidRoutingPointers();
        persist();
        return toPublicModel(saved);
      } catch (error) {
        state = backupState;
        throw error;
      }
    },

    patchLlmModel(id: string, patch: PatchLlmModelInput): PublicLlmModel {
      const model = state.llm_models.find((m) => m.id === id);
      if (!model) {
        throw new ModelRegistryError(404, "MODEL_NOT_FOUND", "找不到指定的模型");
      }
      if (typeof patch.display_name === "string" && patch.display_name.trim().length > 0) {
        model.display_name = patch.display_name.trim().slice(0, 80);
      }
      if (typeof patch.favorite === "boolean") {
        model.favorite = patch.favorite;
      }
      if (patch.capabilities) {
        model.capabilities = {
          reasoning: patch.capabilities.reasoning ?? model.capabilities.reasoning,
          vision: patch.capabilities.vision ?? model.capabilities.vision,
          tools: patch.capabilities.tools ?? model.capabilities.tools,
        };
      }
      model.updated_at = new Date(now()).toISOString();
      persist();
      return toPublicModel(model);
    },

    deleteLlmModel(id: string): boolean {
      const idx = state.llm_models.findIndex((m) => m.id === id);
      if (idx < 0) return false;
      const [removed] = state.llm_models.splice(idx, 1);
      // 清理没有任何模型引用的孤立提供商
      if (removed) {
        const stillUsed = state.llm_models.some((m) => m.provider_id === removed.provider_id);
        if (!stillUsed) {
          state.providers = state.providers.filter((p) => p.id !== removed.provider_id);
        }
      }
      ensureValidRoutingPointers();
      persist();
      return true;
    },

    async discoverModels(input: DiscoverModelsInput): Promise<DiscoverModelsOutput> {
      const protocol = normalizeProtocol(input.protocol);
      const baseUrl = normalizeHttpUrl(input.base_url, "LLM 接口");
      const apiKey = resolveApiKey(input.api_key, input.provider_id, protocol, baseUrl);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), DISCOVER_TIMEOUT_MS);

      try {
        let endpoint: string;
        const headers: Record<string, string> = { Accept: "application/json" };
        if (protocol === "gemini") {
          endpoint = /\/v1(beta|alpha)?$/i.test(baseUrl)
            ? `${baseUrl}/models`
            : `${baseUrl}/v1beta/models`;
          if (apiKey.length > 0) headers["x-goog-api-key"] = apiKey;
        } else if (protocol === "anthropic") {
          endpoint = baseUrl.endsWith("/v1") ? `${baseUrl}/models` : `${baseUrl}/v1/models`;
          headers["anthropic-version"] = "2023-06-01";
          if (apiKey.length > 0) headers["x-api-key"] = apiKey;
        } else {
          const clean = baseUrl.replace(/\/chat\/completions$/i, "");
          endpoint = `${clean}/models`;
          if (apiKey.length > 0) headers.Authorization = `Bearer ${apiKey}`;
        }

        const res = await fetchImpl(endpoint, { method: "GET", headers, signal: controller.signal, redirect: "error" });
        if (!res.ok) {
          return {
            models: [],
            warning: `该提供商暂不支持自动拉取模型列表（HTTP ${res.status}），可直接手动填写模型 ID`,
          };
        }
        const json = (await res.json().catch(() => null)) as Record<string, unknown> | null;
        if (!json) return { models: [], warning: "未解析到模型列表，请手动填写模型 ID" };

        const ids: string[] = [];
        if (Array.isArray(json.data)) {
          for (const item of json.data) {
            if (typeof item === "object" && item !== null && typeof (item as Record<string, unknown>).id === "string") {
              ids.push(String((item as Record<string, unknown>).id));
            }
          }
        } else if (Array.isArray(json.models)) {
          for (const item of json.models) {
            if (typeof item === "object" && item !== null && typeof (item as Record<string, unknown>).name === "string") {
              ids.push(String((item as Record<string, unknown>).name).replace(/^models\//, ""));
            }
          }
        }
        const uniqueSorted = [...new Set(ids.filter((x) => x.trim().length > 0))].sort();
        return { models: uniqueSorted };
      } catch (error) {
        return {
          models: [],
          warning: sanitizeProtocolError(
            error instanceof Error ? error.message : "自动拉取模型列表失败，请手动输入模型 ID",
          ),
        };
      } finally {
        clearTimeout(timer);
      }
    },

    updateRouting(input: UpdateRoutingInput): LlmRoutingConfig {
      const checkVerified = (modelId: string | null | undefined, label: string): string | null | undefined => {
        if (modelId === undefined) return undefined;
        if (modelId === null || modelId === "") return null;
        const found = state.llm_models.find((m) => m.id === modelId);
        if (!found) {
          throw new ModelRegistryError(404, "MODEL_NOT_FOUND", `${label} 对应的模型不存在`);
        }
        if (!found.verified) {
          throw new ModelRegistryError(400, "MODEL_NOT_VERIFIED", `${label} 尚未通过连通性测试，无法启用`);
        }
        return found.id;
      };

      const nextFast = checkVerified(input.fast_model_id, "简单/快速模型");
      const nextMain = checkVerified(input.main_model_id, "复杂/深度模型");
      const nextDefault = checkVerified(input.default_model_id, "默认模型");

      if (typeof input.smart_routing_enabled === "boolean") {
        state.routing.smart_routing_enabled = input.smart_routing_enabled;
      }
      if (nextFast !== undefined) state.routing.fast_model_id = nextFast;
      if (nextMain !== undefined) state.routing.main_model_id = nextMain;
      if (nextDefault !== undefined) state.routing.default_model_id = nextDefault;

      ensureValidRoutingPointers();
      persist();
      return { ...state.routing };
    },

    async testEmbedding(input: EmbeddingTestInput): Promise<EmbeddingTestOutput> {
      const protocol = normalizeEmbeddingProtocol(input.protocol);
      if (protocol === "local_hash") {
        const dims =
          typeof input.dimensions === "number" && input.dimensions > 0
            ? Math.floor(input.dimensions)
            : 256;
        const fp = fingerprintOf([protocol, "", "", "local_hash"]);
        return {
          ok: true,
          protocol,
          model_id: "local_hash",
          dimensions: dims,
          latency_ms: 1,
          test_token: issueTicket("embedding", fp, 1, dims),
        };
      }

      const baseUrl = normalizeHttpUrl(input.base_url, "Embedding 接口");
      const modelId = typeof input.model_id === "string" ? input.model_id.trim() : "";
      if (!modelId) {
        throw new ModelRegistryError(400, "INVALID_MODEL_ID", "Embedding 模型 ID 不能为空");
      }
      const apiKey = retrievalApiKey(input.api_key, state.embedding, baseUrl, protocol);
      const requestedDim =
        typeof input.dimensions === "number" && Number.isFinite(input.dimensions) && input.dimensions > 0
          ? Math.floor(input.dimensions)
          : undefined;

      const probe = await runEmbeddingProbe(
        {
          protocol,
          base_url: baseUrl,
          api_key: apiKey,
          model_id: modelId,
          ...(requestedDim !== undefined ? { dimensions: requestedDim } : {}),
        },
        fetchImpl,
      );

      if (!probe.ok) {
        return {
          ok: false,
          protocol,
          model_id: modelId,
          dimensions: 0,
          latency_ms: probe.latency_ms,
          ...(probe.error_code ? { error_code: probe.error_code } : {}),
          ...(probe.error_message ? { error_message: probe.error_message } : {}),
        };
      }

      const fp = fingerprintOf([protocol, baseUrl, apiKey, modelId]);
      const testToken = issueTicket("embedding", fp, probe.latency_ms, probe.dimensions);
      return {
        ok: true,
        protocol,
        model_id: modelId,
        dimensions: probe.dimensions,
        latency_ms: probe.latency_ms,
        test_token: testToken,
      };
    },

    async saveEmbedding(input: SaveEmbeddingInput): Promise<PublicEmbeddingConfig> {
      const protocol = normalizeEmbeddingProtocol(input.protocol);
      const baseUrl =
        protocol === "local_hash" ? "" : normalizeHttpUrl(input.base_url, "Embedding 接口");
      const modelId =
        protocol === "local_hash"
          ? "local_hash"
          : typeof input.model_id === "string"
            ? input.model_id.trim()
            : "";
      if (!modelId) {
        throw new ModelRegistryError(400, "INVALID_MODEL_ID", "Embedding 模型 ID 不能为空");
      }
      const apiKey = protocol === "local_hash" ? "" : retrievalApiKey(input.api_key, state.embedding, baseUrl, protocol);
      const fp = fingerprintOf([protocol, baseUrl, apiKey, modelId]);
      const ticket = consumeTicket(input.test_token, "embedding", fp);
      let dimensions: number;
      let latencyMs: number;
      if (ticket) {
        dimensions = ticket.dimensions ?? (input.dimensions || 1024);
        latencyMs = ticket.latency_ms;
      } else {
        const probe = await runEmbeddingProbe(
          {
            protocol,
            base_url: baseUrl,
            api_key: apiKey,
            model_id: modelId,
            ...(typeof input.dimensions === "number" && input.dimensions > 0
              ? { dimensions: Math.floor(input.dimensions) }
              : {}),
          },
          fetchImpl,
        );
        if (!probe.ok) {
          throw new ModelRegistryError(
            400,
            "EMBEDDING_TEST_FAILED",
            `Embedding 连通性测试未通过，无法保存：${probe.error_message ?? probe.error_code ?? "连接失败"}`,
          );
        }
        dimensions = probe.dimensions;
        latencyMs = probe.latency_ms;
      }

      const nowIso = new Date(now()).toISOString();
      state.embedding = {
        protocol,
        provider_name:
          typeof input.provider_name === "string" && input.provider_name.trim().length > 0
            ? input.provider_name.trim().slice(0, 64)
            : protocol === "local_hash"
              ? "本地离线词法回退"
              : inferProviderNameFromUrl(baseUrl, protocol === "gemini" ? "gemini" : "openai"),
        base_url: baseUrl,
        api_key: apiKey,
        model_id: modelId,
        dimensions,
        verified: true,
        last_tested_at: nowIso,
        last_latency_ms: latencyMs,
        last_error: null,
        source: "user",
        updated_at: nowIso,
      };
      persist();
      return toPublicEmbedding(state.embedding);
    },

    async testRerank(input: RerankTestInput): Promise<RerankTestOutput> {
      const baseUrl = normalizeHttpUrl(input.base_url, "Rerank 重排接口");
      const modelId = typeof input.model_id === "string" ? input.model_id.trim() : "";
      if (!modelId) {
        throw new ModelRegistryError(400, "INVALID_MODEL_ID", "重排模型 ID 不能为空");
      }
      const existing = currentRerank();
      const apiKey = retrievalApiKey(input.api_key, existing, baseUrl);
      const probe = await probeRerankEndpoint(
        {
          base_url: baseUrl,
          ...(apiKey.length > 0 ? { api_key: apiKey } : {}),
          model_id: modelId,
        },
        fetchImpl,
      );
      if (!probe.ok) {
        return {
          ok: false,
          model_id: modelId,
          latency_ms: probe.latency_ms,
          ...(probe.error_code ? { error_code: probe.error_code } : {}),
          ...(probe.error_message ? { error_message: probe.error_message } : {}),
        };
      }
      const fp = fingerprintOf(["rerank", baseUrl, apiKey, modelId]);
      return {
        ok: true,
        model_id: modelId,
        latency_ms: probe.latency_ms,
        ...(probe.top_score !== undefined ? { top_score: probe.top_score } : {}),
        test_token: issueTicket("rerank", fp, probe.latency_ms),
      };
    },

    async saveRerank(input: SaveRerankInput): Promise<PublicRerankConfig> {
      const existing = currentRerank();
      const nowIso = new Date(now()).toISOString();

      // 仅切换启停开关且不修改端点/模型时，允许直接更新已验证的 Rerank 状态。
      if (
        typeof input.enabled === "boolean" &&
        input.base_url === undefined &&
        input.model_id === undefined &&
        input.api_key === undefined
      ) {
        if (input.enabled && (!existing.verified || !existing.base_url || !existing.model_id)) {
          throw new ModelRegistryError(
            400,
            "RERANK_NOT_VERIFIED",
            "重排模型尚未通过连通性测试，无法启用",
          );
        }
        existing.enabled = input.enabled;
        existing.updated_at = nowIso;
        persist();
        return toPublicRerank(existing);
      }

      const baseUrl = normalizeHttpUrl(input.base_url ?? existing.base_url, "Rerank 重排接口");
      const modelId =
        typeof input.model_id === "string" ? input.model_id.trim() : existing.model_id.trim();
      if (!modelId) {
        throw new ModelRegistryError(400, "INVALID_MODEL_ID", "重排模型 ID 不能为空");
      }
      const apiKey = retrievalApiKey(input.api_key, existing, baseUrl);
      // 硬门禁：必须持有当前参数对应的 test_token 或实时连通通过才允许保存。
      const fp = fingerprintOf(["rerank", baseUrl, apiKey, modelId]);
      const ticket = consumeTicket(input.test_token, "rerank", fp);
      let latencyMs: number;
      if (ticket) {
        latencyMs = ticket.latency_ms;
      } else {
        const probe = await probeRerankEndpoint(
          {
            base_url: baseUrl,
            ...(apiKey.length > 0 ? { api_key: apiKey } : {}),
            model_id: modelId,
          },
          fetchImpl,
        );
        if (!probe.ok) {
          throw new ModelRegistryError(
            400,
            "RERANK_TEST_FAILED",
            `重排模型连通性测试未通过，无法保存：${probe.error_message ?? probe.error_code ?? "连接失败"}`,
          );
        }
        latencyMs = probe.latency_ms;
      }

      state.rerank = {
        enabled: input.enabled ?? true,
        provider_name:
          typeof input.provider_name === "string" && input.provider_name.trim().length > 0
            ? input.provider_name.trim().slice(0, 64)
            : inferProviderNameFromUrl(baseUrl, "openai"),
        base_url: baseUrl,
        api_key: apiKey,
        model_id: modelId,
        verified: true,
        last_tested_at: nowIso,
        last_latency_ms: latencyMs,
        last_error: null,
        updated_at: nowIso,
      };
      persist();
      return toPublicRerank(state.rerank);
    },

    clearRerank(): PublicRerankConfig {
      state.rerank = {
        enabled: false,
        provider_name: "",
        base_url: "",
        api_key: "",
        model_id: "",
        verified: false,
        last_tested_at: null,
        last_latency_ms: null,
        last_error: null,
        updated_at: new Date(now()).toISOString(),
      };
      persist();
      return toPublicRerank(state.rerank);
    },

    getActiveRerankTarget(): ActiveRerankTarget | null {
      const r = currentRerank();
      if (!r.verified || !r.base_url.trim() || !r.model_id.trim()) return null;
      return {
        enabled: r.enabled,
        provider_name: r.provider_name,
        base_url: r.base_url,
        api_key: r.api_key,
        model_id: r.model_id,
      };
    },

    resolvePinnedLlmTarget(override: string): LlmTargetConfig | null {
      const trimmed = override.trim();
      if (!trimmed) return null;
      const byId = state.llm_models.find((m) => m.verified && m.id === trimmed);
      if (byId) return buildTargetForModel(byId);
      const byModelId = state.llm_models.find((m) => m.verified && m.model_id === trimmed);
      if (byModelId) return buildTargetForModel(byModelId);
      return null;
    },

    resolveLlmTarget(tier: "fast" | "main", override?: string | null): LlmTargetConfig | null {
      ensureValidRoutingPointers();
      if (override && override !== "auto") {
        if (override === "fast" || override === "main") {
          const targetId =
            override === "main"
              ? state.routing.main_model_id ?? state.routing.fast_model_id
              : state.routing.fast_model_id ?? state.routing.main_model_id;
          const m = state.llm_models.find((item) => item.verified && item.id === targetId);
          return m ? buildTargetForModel(m) : null;
        }
        return this.resolvePinnedLlmTarget(override);
      }

      // 智能路由开启时按 fast/main 路由；关闭时固定走 default_model_id
      const chosenId = state.routing.smart_routing_enabled
        ? tier === "main"
          ? state.routing.main_model_id ?? state.routing.fast_model_id
          : state.routing.fast_model_id ?? state.routing.main_model_id
        : state.routing.default_model_id ?? state.routing.main_model_id ?? state.routing.fast_model_id;
      const model =
        state.llm_models.find((item) => item.verified && item.id === chosenId) ??
        state.llm_models.find((item) => item.verified);
      return model ? buildTargetForModel(model) : null;
    },

    getActiveEmbeddingTarget(): ActiveEmbeddingTarget {
      return {
        protocol: state.embedding.protocol,
        base_url: state.embedding.base_url,
        api_key: state.embedding.api_key,
        model_id: state.embedding.model_id,
        dimensions: state.embedding.dimensions,
      };
    },

    getRoutingSummary() {
      ensureValidRoutingPointers();
      const fast = state.llm_models.find((m) => m.verified && m.id === state.routing.fast_model_id);
      const main = state.llm_models.find((m) => m.verified && m.id === state.routing.main_model_id);
      const anyVerified = state.llm_models.find((m) => m.verified);
      return {
        smart_routing_enabled: state.routing.smart_routing_enabled,
        fast_model: fast?.model_id ?? anyVerified?.model_id ?? options.config.llm.fast_model,
        main_model: main?.model_id ?? anyVerified?.model_id ?? options.config.llm.main_model,
        configured: Boolean(anyVerified),
      };
    },
  };
}
