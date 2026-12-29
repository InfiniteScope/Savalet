import { fetchModelDirectory } from "./model-directory.ts";
import { createHash, randomBytes } from "node:crypto";
import { createSettingsFile } from "./local-state.ts";
import type { EmbeddingRuntime } from "@savalet/contracts";
import { isDeepStrictEqual } from "node:util";
import { embeddingSpaceId, useSavedEmbedding, validDimensions, validWeightsRevision } from "@savalet/contracts/embedding";
import {
  sanitizeProtocolError,
  testLlmConnection,
  type LlmConnectionTestResult,
  type LlmProtocol,
  type LlmTargetConfig,
} from "@savalet/llm-gateway";
import { configuredLlm, readEmbedApiKey, type SavaletAppConfig } from "./config.ts";
import { requestEmbeddings } from "./embedding-upstream.ts";
import { isLoopbackUrl, probeRerankEndpoint, type ActiveRerankTarget } from "./rerank.ts";

export { resolveGeminiEmbedUrl } from "./embedding-upstream.ts";

/**
 * 本地模型注册表与连通性验证门禁（LLM + Embedding）。
 *
 * - 支持任意 OpenAI 兼容、Anthropic Messages、Google Gemini 协议的模型与提供商；
 * - API Key 仅保存在本机数据目录（`<data_dir>/models.json`，权限 0600），绝不以明文返回前端，也绝不对访客暴露；
 * - 强制要求连通性测试通过（签发短时指纹令牌或即时探测）后才允许保存与启用；
 * - 支持智能双档路由（用户自由指定简单/快速模型 Fast 与复杂/深度模型 Main，并可随时开关）。
 */

export type EmbeddingProtocol = "openai" | "gemini" | "local_hash" | "disabled";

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

export const backgroundSlots = ["preference_model_id", "summary_model_id", "translation_model_id"] as const;
export type BackgroundSlot = typeof backgroundSlots[number];
export interface LlmRoutingConfig extends Partial<Record<BackgroundSlot, string | null>> {
  smart_routing_enabled: boolean;
  fast_model_id: string | null;
  main_model_id: string | null;
  default_model_id: string | null;
}

export interface StoredEmbeddingConfig {
  weights_revision?: string;
  /** An existing remote registration must not override a newly chosen offline configuration. */
  configured_provider?: SavaletAppConfig["embedding"]["provider"];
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
  background_bindings?: Partial<Record<BackgroundSlot, string>>;
  preference_epoch?: string;
  embedding: StoredEmbeddingConfig;
  /** Last explicit revision per original space. No endpoint or key in this map. */
  embedding_revisions?: Record<string, string>;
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
  weights_revision?: string;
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
  background_revision?: string;
  unavailable_background?: BackgroundSlot[];
  providers: PublicModelProvider[];
  llm_models: PublicLlmModel[];
  routing: LlmRoutingConfig;
  embedding: PublicEmbeddingConfig;
  rerank: PublicRerankConfig;
}

export interface ActiveEmbeddingTarget {
  weights_revision?: string;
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

export type UpdateRoutingInput = Partial<LlmRoutingConfig>;

export interface EmbeddingTestInput {
  mark_weights_changed?: boolean;
  expected_weights_revision?: string | null;
  protocol: EmbeddingProtocol;
  base_url?: string;
  api_key?: string;
  model_id?: string;
  dimensions?: number;
}

export interface EmbeddingTestOutput {
  weights_revision?: string;
  ok: boolean;
  changes_index?: boolean;
  protocol: EmbeddingProtocol;
  model_id: string;
  dimensions: number;
  latency_ms: number;
  error_code?: string;
  error_message?: string;
  test_token?: string;
}

export interface SaveEmbeddingInput extends EmbeddingTestInput {
  weights_revision?: string;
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
  kind?: "llm" | "embedding" | "rerank";
  provider_id?: string;
  protocol: LlmProtocol;
  base_url: string;
  api_key?: string;
}

export interface DiscoverModelsOutput {
  others?: string[];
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

/** Trusted local setup only. Never taken from an HTTP request body. */
type ProbeOptions = { local_keyless: true };

export interface ModelRegistryStore {
  isStorageCurrent?(): boolean;
  getSnapshot(): ModelRegistryPublicSnapshot;
  getVerifiedLlmModels(): PublicLlmModel[];
  testLlm(input: LlmTestInput, options?: ProbeOptions): Promise<LlmTestOutput>;
  saveLlmModel(input: SaveLlmModelInput): Promise<PublicLlmModel>;
  patchLlmModel(id: string, patch: PatchLlmModelInput): PublicLlmModel;
  deleteLlmModel(id: string): boolean;
  discoverModels(input: DiscoverModelsInput): Promise<DiscoverModelsOutput>;
  updateRouting(input: UpdateRoutingInput): LlmRoutingConfig;
  /** undefined follows the existing route, null is explicitly paused. */
  resolveBackgroundTarget(slot: BackgroundSlot): LlmTargetConfig | null | undefined;
  preferenceEpoch(): string;
  applyLocalSetup(
    chat: (SaveLlmModelInput & { test_token: string }) | undefined,
    embedding: (SaveEmbeddingInput & { test_token: string }) | undefined,
    routing: UpdateRoutingInput,
  ): { snapshot: ModelRegistryPublicSnapshot; chat_id?: string; rollback: () => void };
  testEmbedding(input: EmbeddingTestInput, options?: ProbeOptions): Promise<EmbeddingTestOutput>;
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
  if (raw === "openai" || raw === "gemini" || raw === "local_hash" || raw === "disabled") return raw;
  throw new ModelRegistryError(400, "INVALID_PROTOCOL", "未识别的向量模型类型");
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
  const elapsed = () => Math.max(1, Date.now() - startedAt);
  if (target.protocol === "disabled") return { ok: true, dimensions: 0, latency_ms: 0 };
  if (target.dimensions !== undefined && !validDimensions(target.dimensions)) {
    return { ok: false, dimensions: 0, latency_ms: elapsed(), error_code: "INVALID_DIMENSIONS",
      error_message: "向量维度应为 1 到 8192 的整数" };
  }
  if (target.protocol === "local_hash") {
    return { ok: true, dimensions: target.dimensions ?? 256, latency_ms: elapsed() };
  }
  if (!target.api_key && !isLoopbackUrl(target.base_url)) {
    return { ok: false, dimensions: 0, latency_ms: elapsed(), error_code: "API_KEY_REQUIRED",
      error_message: "远程向量接口需要填写 API Key" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EMBED_TEST_TIMEOUT_MS);
  try {
    const [vector] = await requestEmbeddings(target, "savalet embedding connectivity test", fetchImpl, controller.signal);
    return { ok: true, dimensions: vector!.length, latency_ms: elapsed() };
  } catch (error) {
    const detail = error instanceof Error ? error.message : "向量服务连接失败";
    const invalid = detail === "INVALID_EMBED_RESPONSE";
    return {
      ok: false, dimensions: 0, latency_ms: elapsed(),
      error_code: controller.signal.aborted ? "TIMEOUT" : invalid ? "INVALID_RESPONSE" : "UPSTREAM_ERROR",
      error_message: controller.signal.aborted ? `向量连接测试超时（>${EMBED_TEST_TIMEOUT_MS}ms）`
        : invalid ? "向量服务返回了无效的数值、维度或序号" : sanitizeProtocolError(detail),
    };
  } finally {
    clearTimeout(timer);
  }
}
export function embeddingRuntime(target: Pick<PublicEmbeddingConfig, "protocol" | "dimensions" | "base_url" | "model_id" | "weights_revision">): EmbeddingRuntime {
  if (target.protocol === "disabled") return { mode: "disabled" };
  if (target.protocol === "local_hash") return { mode: "hashing", dimensions: target.dimensions };
  return {
    mode: "bridge", dimensions: target.dimensions,
    space_id: embeddingSpaceId(target.protocol, target.base_url, target.model_id, target.weights_revision),
    local: isLoopbackUrl(target.base_url),
  };
}

export function configuredEmbeddingTarget(
  config: SavaletAppConfig,
  env: Record<string, string | undefined>,
): ActiveEmbeddingTarget {
  const { provider, model, base_url, dimensions } = config.embedding;
  if (provider === "disabled" || (provider !== "hashing" && (!base_url || !model))) {
    return { protocol: "disabled", model_id: "disabled", dimensions: 0, base_url: "", api_key: "" };
  }
  if (provider === "hashing") {
    return { protocol: "local_hash", base_url: "", api_key: "", model_id: "local_hash", dimensions };
  }
  return { protocol: "openai", base_url, api_key: readEmbedApiKey(config, env)?.trim() ?? "", model_id: model, dimensions };
}

function buildSeedState(
  config: SavaletAppConfig,
  env: Record<string, string | undefined>,
  nowIso: string,
): PersistedRegistryFile {
  const llm = configuredLlm(config, env);
  const providers: StoredProvider[] = [];
  const llmModels: StoredLlmModel[] = [];
  let fastId: string | null = null;
  let mainId: string | null = null;

  if (llm) {
    const providerId = "prov_env_default";
    providers.push({
      id: providerId,
      name: inferProviderNameFromUrl(llm.baseUrl, "openai"),
      protocol: "openai",
      base_url: llm.baseUrl,
      api_key: llm.apiKey,
      source: "env_default",
      created_at: nowIso,
      updated_at: nowIso,
    });
    const uniqueModelIds = [...new Set([llm.fastModel, llm.mainModel])];
    for (const modelId of uniqueModelIds) {
      const baseId = `llm_env_${slugify(modelId)}`;
      const id = llmModels.some((item) => item.id === baseId) ? `${baseId}_main` : baseId;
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
      if (modelId === llm.fastModel) fastId = id;
      if (modelId === llm.mainModel) mainId = id;
    }
  }

  const target = configuredEmbeddingTarget(config, env);
  const embedding: StoredEmbeddingConfig = {
    ...target,
    provider_name:
      target.protocol === "disabled" ? "仅关键词检索" : target.protocol === "local_hash"
        ? "本地哈希向量"
        : inferProviderNameFromUrl(config.embedding.base_url, "openai"),
    verified: target.protocol === "disabled" || target.protocol === "local_hash",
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

  const seed = buildSeedState(options.config, env, new Date(now()).toISOString());
  const defaultEmbedding = seed.embedding;
  const storage = createSettingsFile(filePath);
  let writes = 0;
  let state: PersistedRegistryFile = loadOrSeed();
  ensureValidRoutingPointers(state);
  let activePreference = preferenceIdentity(state);
  let embeddingEpoch = 0;

  function staleEmbedding(): never {
    throw new ModelRegistryError(409, "EMBEDDING_TEST_STALE", "向量设置或测试凭据已变更，请刷新设置并重新测试");
  }

  function storedRevisions(value: unknown): Record<string, string> {
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter(([key, revision]) =>
      validWeightsRevision(key) && validWeightsRevision(revision)));
  }

  function activeEmbedding(): StoredEmbeddingConfig {
    const saved = state.embedding;
    const active = useSavedEmbedding(options.config.embedding.provider, saved) ? saved : defaultEmbedding;
    if (active.protocol === "disabled" || active.protocol === "local_hash") return active;
    const revision = state.embedding_revisions?.[embeddingSpaceId(active.protocol, active.base_url, active.model_id)];
    return revision ? { ...active, weights_revision: revision } : active;
  }

  function restoredEmbedding(raw: StoredEmbeddingConfig | undefined): StoredEmbeddingConfig {
    if (raw?.source !== "user") return defaultEmbedding;
    try {
      const protocol = normalizeEmbeddingProtocol(raw.protocol);
      const local = protocol === "disabled" || protocol === "local_hash";
      if (protocol !== "disabled" && !validDimensions(raw.dimensions)) return defaultEmbedding;
      const model = local ? protocol : typeof raw.model_id === "string" ? raw.model_id.trim() : "";
      if (!model) return defaultEmbedding;
      return {
        ...(raw.configured_provider ? { configured_provider: raw.configured_provider } : {}),
        protocol, model_id: model, dimensions: protocol === "disabled" ? 0 : raw.dimensions,
        provider_name: typeof raw.provider_name === "string" ? raw.provider_name : "自定义向量模型",
        base_url: local ? "" : normalizeHttpUrl(raw.base_url, "Embedding 接口"),
        api_key: !local && typeof raw.api_key === "string" ? raw.api_key : "",
        verified: Boolean(raw.verified), last_tested_at: raw.last_tested_at ?? null,
        last_latency_ms: raw.last_latency_ms ?? null, last_error: raw.last_error ?? null,
        source: "user", updated_at: raw.updated_at ?? new Date(now()).toISOString(),
      };
    } catch {
      return defaultEmbedding;
    }
  }

  function loadOrSeed(): PersistedRegistryFile {
    try {
      const payload = storage.load();
      if (payload === undefined) return seed;
      const raw = JSON.parse(payload) as Partial<PersistedRegistryFile>;
      if (!raw || raw.version !== 1 || !Array.isArray(raw.providers) || !Array.isArray(raw.llm_models)) {
        return seed;
      }
      const savedProviders = raw.providers.filter(
        (p): p is StoredProvider =>
          Boolean(p) &&
          typeof p.id === "string" &&
          typeof p.name === "string" &&
          (p.protocol === "openai" || p.protocol === "anthropic" || p.protocol === "gemini") &&
          typeof p.base_url === "string",
      );
      const savedModels = raw.llm_models.filter(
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
      const bindings: PersistedRegistryFile["background_bindings"] = {};
      for (const slot of backgroundSlots) {
        const id = raw.routing?.[slot];
        if (typeof id !== "string" || !id) continue;
        routing[slot] = id;
        const digest = raw.background_bindings?.[slot];
        if (typeof digest === "string") bindings[slot] = digest;
      }
      const embedding = restoredEmbedding(raw.embedding);
      const revisions = storedRevisions(raw.embedding_revisions);
      if (embedding.source === "user" && (embedding.protocol === "openai" || embedding.protocol === "gemini")) {
        const key = embeddingSpaceId(embedding.protocol, embedding.base_url, embedding.model_id);
        const revision = raw.embedding?.weights_revision;
        if (revision !== undefined && (!validWeightsRevision(revision) ||
            (revisions[key] !== undefined && revision !== revisions[key]))) {
          // Inconsistent identity must not silently select legacy vectors or an environment model.
          Object.assign(embedding, { protocol: "disabled", model_id: "disabled", verified: false,
            base_url: "", api_key: "", dimensions: 0, last_error: "INVALID_WEIGHTS_REVISION" });
        } else {
          if (revision) revisions[key] = revision;
          if (revisions[key]) embedding.weights_revision = revisions[key];
        }
      }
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

      // 环境项以本次启动的配置为准，旧文件里可能残留仅凭密钥生成的模型。
      // 在设置中测试并保存过的模型与供应商标记为 user，不用环境项覆盖它们。
      const llmModels = savedModels.filter((m) => m.source !== "env_default");
      const providers = savedProviders.filter((p) => p.source !== "env_default" ||
        llmModels.some((m) => m.provider_id === p.id));
      const envProvider = seed.providers[0];
      const provider = providers.find((p) => p.id === envProvider?.id);
      const hasEnvEntries = llmModels.length !== savedModels.length;
      if (envProvider && (hasEnvEntries || !llmModels.length) &&
          (!provider || (provider.protocol === envProvider.protocol &&
            provider.base_url === envProvider.base_url && provider.api_key === envProvider.api_key))) {
        if (!provider) providers.push(envProvider);
        const envOnly = !llmModels.length;
        for (const model of seed.llm_models) {
          if (llmModels.some((m) => m.id === model.id)) continue;
          const old = savedModels.find((m) => m.id === model.id && m.model_id === model.model_id);
          const sameEndpoint = old && savedProviders.some((p) => p.id === old.provider_id &&
            p.base_url === envProvider.base_url && p.protocol === envProvider.protocol);
          llmModels.push(sameEndpoint ? { ...model, display_name: old.display_name,
            capabilities: old.capabilities, favorite: old.favorite } : model);
        }
        if (envOnly && (!hasEnvEntries || seed.llm_models.some((m) =>
          !savedModels.some((old) => old.id === m.id && old.model_id === m.model_id)))) {
          Object.assign(routing, seed.routing);
        }
      }
      return { version: 1, providers, llm_models: llmModels, routing, embedding, rerank,
        ...(Object.keys(bindings).length ? { background_bindings: bindings } : {}),
        ...(typeof raw.preference_epoch === "string" ? { preference_epoch: raw.preference_epoch } : {}),
        ...(Object.keys(revisions).length ? { embedding_revisions: revisions } : {}) };
    } catch {
      return seed;
    }
  }

  function persist(next: PersistedRegistryFile, setup = false): void {
    // Keep an invalid slot visible as paused, but forget its prior consent.
    // Editing a record back to the same service must not resume it silently.
    if (next.background_bindings) {
      const bindings = { ...next.background_bindings };
      for (const slot of backgroundSlots) {
        if (bindings[slot] && !boundModel(next, slot)) delete bindings[slot];
      }
      next = { ...next, background_bindings: bindings };
    }
    // A → B → A must not resurrect a grant for A. Cosmetic edits leave it alone.
    const nextPreference = preferenceIdentity(next);
    if (nextPreference !== activePreference) next = { ...next, preference_epoch: randomBytes(16).toString("hex") };
    if (!filePath) {
      state = next;
      activePreference = nextPreference;
      writes++;
      return;
    }
    // 调整收藏或路由时，环境变量中的密钥不应随注册表一起落盘。
    const persisted = {
      ...next,
      providers: next.providers.map((p) => p.source === "env_default" ? { ...p, api_key: "" } : p),
      embedding: next.embedding.source === "env_default" ? { ...next.embedding, api_key: "" } : next.embedding,
    };
    const encoded = `${JSON.stringify(persisted, null, 2)}\n`;
    storage.write(encoded, payload => {
      // Preserve the more specific error for a changed embedding space.
      if (!setup && payload !== undefined) {
        let latest: unknown;
        try { latest = JSON.parse(payload)?.embedding_revisions; }
        catch (error) { if (!(error instanceof SyntaxError)) throw error; }
        for (const [key, revision] of Object.entries(storedRevisions(latest))) {
          if (revision !== state.embedding_revisions?.[key]) staleEmbedding();
        }
      }
      return new ModelRegistryError(409, setup ? "LOCAL_SETUP_STALE" : "SETUP_STORAGE_CHANGED",
        "配置文件已变化，请重启后重新检查");
    });
    state = next;
    activePreference = nextPreference;
    writes++;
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

  function requireKeylessLocal(protocol: string, baseUrl: string, modelId: string, key?: string) {
    const url = new URL(baseUrl);
    if (protocol !== "openai" || key || !isLoopbackUrl(baseUrl) || url.search || url.hash || !modelId ||
        /(?:^|[-:./_])cloud(?:$|[-:./_])/i.test(modelId)) {
      throw new ModelRegistryError(400, "INVALID_LOCAL_MODEL", "只能使用免密的本机模型");
    }
  }

  function embeddingInput(input: SaveEmbeddingInput, saving: boolean, localKeyless = false): Omit<ActiveEmbeddingTarget, "dimensions"> & { dimensions?: number } {
    const protocol = normalizeEmbeddingProtocol(input.protocol);
    if (localKeyless && protocol !== "openai") throw new ModelRegistryError(400, "INVALID_LOCAL_MODEL", "本机模型协议无效");
    const marked = input.mark_weights_changed === true;
    if (marked ? (protocol !== "openai" && protocol !== "gemini") ||
          (saving ? !validWeightsRevision(input.weights_revision) : input.weights_revision !== undefined)
        : input.weights_revision !== undefined || input.expected_weights_revision !== undefined) staleEmbedding();
    if (protocol === "disabled") return {
      protocol, base_url: "", api_key: "", model_id: protocol, dimensions: 0,
    };
    if (input.dimensions !== undefined && !validDimensions(input.dimensions)) {
      throw new ModelRegistryError(400, "INVALID_DIMENSIONS", "向量维度应为 1 到 8192 的整数");
    }
    const local = protocol === "local_hash";
    const base_url = local ? "" : normalizeHttpUrl(input.base_url, "Embedding 接口");
    const model_id = local ? "local_hash" : typeof input.model_id === "string" ? input.model_id.trim() : "";
    if (!model_id) throw new ModelRegistryError(400, "INVALID_MODEL_ID", "Embedding 模型 ID 不能为空");
    const active = activeEmbedding();
    let revision: string | undefined;
    if (protocol === "openai" || protocol === "gemini") {
      const key = embeddingSpaceId(protocol, base_url, model_id);
      revision = state.embedding_revisions?.[key];
      if (marked) {
        if (active.protocol !== protocol || active.base_url.trim().replace(/\/+$/, "") !== base_url ||
            active.model_id !== model_id || input.expected_weights_revision !== (revision ?? null)) staleEmbedding();
        revision = saving ? input.weights_revision : randomBytes(16).toString("hex");
      }
    }
    if (localKeyless) requireKeylessLocal(protocol, base_url, model_id, input.api_key);
    const api_key = local || localKeyless ? "" : retrievalApiKey(input.api_key, active, base_url, protocol);
    return { protocol, base_url, api_key, model_id,
      ...(revision ? { weights_revision: revision } : {}),
      ...(input.dimensions === undefined ? {} : { dimensions: input.dimensions }) };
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
      ...(e.weights_revision ? { weights_revision: e.weights_revision } : {}),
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
      capabilities: { reasoning: model.capabilities.reasoning, vision: model.capabilities.vision },
      fetch_impl: fetchImpl,
    };
  }

  function ensureValidRoutingPointers(state: PersistedRegistryFile): void {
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

  function modelIdentity(source: PersistedRegistryFile, id: string | null | undefined): string | undefined {
    const model = source.llm_models.find(m => m.id === id && m.verified);
    const provider = model && source.providers.find(p => p.id === model.provider_id);
    return model && provider ? fingerprintOf([JSON.stringify([
      id, provider.id, provider.protocol, provider.base_url, provider.api_key, model.model_id,
    ])]) : undefined;
  }

  function boundModel(source: PersistedRegistryFile, slot: BackgroundSlot): StoredLlmModel | undefined {
    const id = source.routing[slot];
    const digest = source.background_bindings?.[slot];
    if (!id || !digest || digest !== modelIdentity(source, id)) return undefined;
    return source.llm_models.find(model => model.id === id);
  }

  function preferenceIdentity(source: PersistedRegistryFile): string | undefined {
    const { preference_model_id, smart_routing_enabled, default_model_id, fast_model_id, main_model_id } = source.routing;
    if (preference_model_id) return modelIdentity(source, boundModel(source, "preference_model_id")?.id);
    return modelIdentity(source, (smart_routing_enabled
      ? fast_model_id ?? main_model_id
      : default_model_id ?? main_model_id ?? fast_model_id) ?? source.llm_models.find(m => m.verified)?.id);
  }

  function withRouting(base: PersistedRegistryFile, input: UpdateRoutingInput, chatId?: string): PersistedRegistryFile {
    const routing = { ...base.routing };
    const bindings = { ...base.background_bindings };
    if (typeof input.smart_routing_enabled === "boolean") routing.smart_routing_enabled = input.smart_routing_enabled;
    const verify = (value: string | null, slot: boolean) => {
      if (value === null || (!slot && value === "")) return null;
      const id = value === "$chat" && chatId ? chatId : value;
      const model = base.llm_models.find(m => m.id === id);
      if (!model) throw new ModelRegistryError(404, "MODEL_NOT_FOUND", "找不到指定的模型");
      if (!model.verified || !modelIdentity(base, model.id)) {
        throw new ModelRegistryError(400, "MODEL_NOT_VERIFIED", "模型未通过连通性测试，无法启用");
      }
      return model.id;
    };
    for (const field of ["fast_model_id", "main_model_id", "default_model_id"] as const) {
      if (input[field] !== undefined) routing[field] = verify(input[field], false);
    }
    for (const slot of backgroundSlots) {
      if (input[slot] === undefined) continue;
      const id = verify(input[slot], true);
      routing[slot] = id;
      if (id) bindings[slot] = modelIdentity(base, id)!;
      else delete bindings[slot];
    }
    const next = { ...base, routing, background_bindings: bindings };
    ensureValidRoutingPointers(next);
    return next;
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
    isStorageCurrent: storage.isCurrent,
    getSnapshot(): ModelRegistryPublicSnapshot {
      ensureValidRoutingPointers(state);
      const unavailable = backgroundSlots.filter(slot => state.routing[slot] && !boundModel(state, slot));
      return {
        // Optimistic check for old confirmation dialogs. Never expose credential fingerprints.
        background_revision: fingerprintOf([JSON.stringify([
          state.routing, unavailable,
          state.llm_models.map(m => [m.id, m.provider_id, m.model_id, m.verified, m.updated_at]),
          state.providers.map(p => [p.id, p.protocol, p.base_url, p.updated_at]),
        ])]),
        ...(unavailable.length ? { unavailable_background: unavailable } : {}),
        providers: state.providers.map(toPublicProvider),
        llm_models: state.llm_models.map(toPublicModel),
        routing: { ...state.routing },
        embedding: toPublicEmbedding(activeEmbedding()),
        rerank: toPublicRerank(currentRerank()),
      };
    },

    getVerifiedLlmModels(): PublicLlmModel[] {
      return state.llm_models.filter((m) => m.verified).map(toPublicModel);
    },

    resolveBackgroundTarget(slot) {
      if (!state.routing[slot]) return undefined;
      const model = boundModel(state, slot);
      return model ? buildTargetForModel(model) : null;
    },

    preferenceEpoch() { return state.preference_epoch ?? ""; },

    async testLlm(input: LlmTestInput, probe): Promise<LlmTestOutput> {
      const protocol = normalizeProtocol(input.protocol);
      const baseUrl = normalizeHttpUrl(input.base_url, "LLM 接口");
      const modelId = typeof input.model_id === "string" ? input.model_id.trim() : "";
      if (!modelId) {
        throw new ModelRegistryError(400, "INVALID_MODEL_ID", "模型 ID 不能为空");
      }
      if (probe?.local_keyless) requireKeylessLocal(protocol, baseUrl, modelId, input.api_key);
      const apiKey = probe?.local_keyless ? "" : resolveApiKey(input.api_key, input.provider_id, protocol, baseUrl);
      const result = await testLlmConnection({
        protocol,
        baseUrl,
        ...(probe?.local_keyless && { timeout_ms: 90_000 }),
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
      // Selecting a different service in a single model's editor must not
      // rewrite the endpoint and credentials of its former siblings.
      const previousProvider = findProvider(existingModel?.provider_id);
      const existingProvider =
        findProvider(input.provider_id) ??
        (previousProvider?.protocol === protocol && previousProvider.base_url === baseUrl ? previousProvider : undefined) ??
        state.providers.find(
          (p) =>
            p.protocol === protocol &&
            p.base_url === baseUrl &&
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
          if (previousProvider && previousProvider.id !== provider.id &&
              !state.llm_models.some(m => m.provider_id === previousProvider.id)) {
            state.providers = state.providers.filter(p => p.id !== previousProvider.id);
          }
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
        ensureValidRoutingPointers(state);
        persist(state);
        return toPublicModel(saved);
      } catch (error) {
        state = backupState;
        throw error;
      }
    },

    patchLlmModel(id: string, patch: PatchLlmModelInput): PublicLlmModel {
      const original = state.llm_models.find((m) => m.id === id);
      if (!original) {
        throw new ModelRegistryError(404, "MODEL_NOT_FOUND", "找不到指定的模型");
      }
      const model = { ...original };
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
      persist({ ...state, llm_models: state.llm_models.map(m => m === original ? model : m) });
      return toPublicModel(model);
    },

    deleteLlmModel(id: string): boolean {
      const removed = state.llm_models.find(m => m.id === id);
      if (!removed) return false;
      const llm_models = state.llm_models.filter(m => m !== removed);
      // 清理没有任何模型引用的孤立提供商
      const providers = llm_models.some(m => m.provider_id === removed.provider_id)
        ? state.providers : state.providers.filter(p => p.id !== removed.provider_id);
      const next = { ...state, providers, llm_models, routing: { ...state.routing } };
      ensureValidRoutingPointers(next);
      persist(next);
      return true;
    },

    async discoverModels(input: DiscoverModelsInput): Promise<DiscoverModelsOutput> {
      const kind = input.kind ?? "llm";
      const protocol = normalizeProtocol(input.protocol);
      if (!["llm", "embedding", "rerank"].includes(kind) ||
          (kind === "embedding" && protocol === "anthropic") || (kind === "rerank" && protocol !== "openai")) {
        throw new ModelRegistryError(400, "INVALID_DIRECTORY", "不支持此类模型目录");
      }
      const base_url = normalizeHttpUrl(input.base_url, "模型目录");
      const api_key = kind === "llm" ? resolveApiKey(input.api_key, input.provider_id, protocol, base_url)
        : kind === "embedding" ? retrievalApiKey(input.api_key, activeEmbedding(), base_url, protocol as EmbeddingProtocol)
        : retrievalApiKey(input.api_key, currentRerank(), base_url);
      return fetchModelDirectory(fetchImpl, { kind, protocol, base_url, api_key });
    },

    updateRouting(input) {
      persist(withRouting(state, input));
      return { ...state.routing };
    },

    applyLocalSetup(chat, embedding, routing) {
      // Only cached, single-use probe tickets. No network or intermediate save here.
      const previous = state;
      const next = structuredClone(state);
      const stamp = new Date(now()).toISOString();
      let chatId: string | undefined;
      if (chat) {
        const baseUrl = normalizeHttpUrl(chat.base_url, "LLM");
        const modelId = chat.model_id.trim();
        requireKeylessLocal(chat.protocol, baseUrl, modelId, chat.api_key);
        const ticket = chat.protocol === "openai" && !chat.api_key && !chat.id && !chat.provider_id &&
          consumeTicket(chat.test_token, "llm", fingerprintOf(["openai", baseUrl, "", modelId]));
        if (!ticket) throw new ModelRegistryError(409, "MODEL_TEST_STALE", "请重新测试本机模型");
        let provider = next.providers.find(p => p.source === "user" && p.protocol === "openai" &&
          p.base_url === baseUrl && !p.api_key);
        if (!provider) {
          provider = { id: `prov_local_${randomBytes(8).toString("hex")}`,
            name: chat.provider_name?.trim().slice(0, 64) || "Ollama", protocol: "openai", base_url: baseUrl,
            api_key: "", source: "user", created_at: stamp, updated_at: stamp };
          next.providers.push(provider);
        }
        const found = next.llm_models.find(m => m.provider_id === provider.id && m.model_id === modelId);
        if (found) {
          chatId = found.id;
          Object.assign(found, { verified: true, last_tested_at: stamp, last_latency_ms: ticket.latency_ms,
            last_error: null, updated_at: stamp });
        } else {
          chatId = `llm_local_${randomBytes(8).toString("hex")}`;
          next.llm_models.push({ id: chatId, provider_id: provider.id, model_id: modelId,
            display_name: chat.display_name?.trim().slice(0, 80) || modelId,
            capabilities: { ...inferCapabilities(modelId), ...chat.capabilities },
            favorite: Boolean(chat.favorite), source: "user", verified: true, last_tested_at: stamp,
            last_latency_ms: ticket.latency_ms, last_error: null, created_at: stamp, updated_at: stamp });
        }
        next.routing.fast_model_id ??= chatId;
        next.routing.main_model_id ??= chatId;
        next.routing.default_model_id ??= chatId;
      }
      if (embedding) {
        if (embedding.protocol !== "openai" || embedding.mark_weights_changed || embedding.api_key) staleEmbedding();
        const target = embeddingInput(embedding, true, true);
        const fp = fingerprintOf(["openai", target.base_url, "", target.model_id, target.weights_revision ?? "", "current"]);
        const ticket = consumeTicket(embedding.test_token, "embedding", fp);
        if (!ticket?.dimensions || (target.dimensions !== undefined && target.dimensions !== ticket.dimensions)) staleEmbedding();
        next.embedding = { ...target, dimensions: ticket.dimensions, configured_provider: options.config.embedding.provider,
          provider_name: embedding.provider_name?.trim().slice(0, 64) || "Ollama", verified: true,
          last_tested_at: stamp, last_latency_ms: ticket.latency_ms, last_error: null, source: "user", updated_at: stamp };
      }
      const applied = withRouting(next, routing, chatId);
      const invalidate = () => {
        if (!embedding) return;
        embeddingEpoch++;
        for (const [token, old] of tickets) if (old.kind === "embedding") tickets.delete(token);
      };
      persist(applied, true);
      invalidate();
      const committed = writes;
      return { snapshot: this.getSnapshot(), ...(chatId ? { chat_id: chatId } : {}), rollback() {
        if (writes !== committed) {
          throw new ModelRegistryError(409, "LOCAL_SETUP_STALE", "配置已变更，请先刷新");
        }
        persist(previous, true);
        invalidate();
      } };
    },

    async testEmbedding(input: EmbeddingTestInput, settings): Promise<EmbeddingTestOutput> {
      const epoch = embeddingEpoch;
      const target = embeddingInput(input, false, settings?.local_keyless);
      const { protocol, base_url: baseUrl, model_id: modelId, api_key: apiKey } = target;
      const probe = await runEmbeddingProbe(target, fetchImpl);
      if (epoch !== embeddingEpoch) staleEmbedding();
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

      const fp = fingerprintOf([protocol, baseUrl, apiKey, modelId, target.weights_revision ?? "",
        input.mark_weights_changed ? "new" : "current"]);
      const testToken = issueTicket("embedding", fp, probe.latency_ms, probe.dimensions);
      return {
        ok: true,
        ...(target.weights_revision ? { weights_revision: target.weights_revision } : {}),
        changes_index: !isDeepStrictEqual(embeddingRuntime(activeEmbedding()),
          embeddingRuntime({ ...target, dimensions: probe.dimensions })),
        protocol,
        model_id: modelId,
        dimensions: probe.dimensions,
        latency_ms: probe.latency_ms,
        test_token: testToken,
      };
    },

    async saveEmbedding(input: SaveEmbeddingInput): Promise<PublicEmbeddingConfig> {
      const epoch = embeddingEpoch;
      const target = embeddingInput(input, true);
      const { protocol, base_url: baseUrl, model_id: modelId, api_key: apiKey } = target;
      const fp = fingerprintOf([protocol, baseUrl, apiKey, modelId, target.weights_revision ?? "",
        input.mark_weights_changed ? "new" : "current"]);
      const ticket = consumeTicket(input.test_token, "embedding", fp);
      if ((input.mark_weights_changed || input.test_token !== undefined) && !ticket) staleEmbedding();
      let dimensions: number;
      let latencyMs: number;
      if (ticket?.dimensions !== undefined) {
        if (input.dimensions !== undefined && ticket.dimensions !== input.dimensions) {
          throw new ModelRegistryError(409, "EMBEDDING_TEST_STALE", "向量维度已修改，请重新测试");
        }
        dimensions = ticket.dimensions;
        latencyMs = ticket.latency_ms;
      } else {
        const probe = await runEmbeddingProbe(target, fetchImpl);
        if (epoch !== embeddingEpoch) staleEmbedding();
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
      const embedding: StoredEmbeddingConfig = {
        ...(target.weights_revision ? { weights_revision: target.weights_revision } : {}),
        configured_provider: options.config.embedding.provider,
        protocol,
        provider_name:
          typeof input.provider_name === "string" && input.provider_name.trim().length > 0
            ? input.provider_name.trim().slice(0, 64)
            : protocol === "disabled" ? "仅关键词检索" : protocol === "local_hash"
              ? "本地哈希向量"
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
      const revisions = target.weights_revision && (protocol === "openai" || protocol === "gemini")
        ? { ...state.embedding_revisions, [embeddingSpaceId(protocol, baseUrl, modelId)]: target.weights_revision }
        : state.embedding_revisions;
      persist({ ...state, embedding, ...(revisions ? { embedding_revisions: revisions } : {}) });
      embeddingEpoch++;
      for (const [token, old] of tickets) if (old.kind === "embedding") tickets.delete(token);
      return toPublicEmbedding(embedding);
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
        const rerank = { ...existing, enabled: input.enabled, updated_at: nowIso };
        persist({ ...state, rerank });
        return toPublicRerank(rerank);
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

      const rerank = {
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
      persist({ ...state, rerank });
      return toPublicRerank(rerank);
    },

    clearRerank(): PublicRerankConfig {
      const rerank = {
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
      persist({ ...state, rerank });
      return toPublicRerank(rerank);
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
      ensureValidRoutingPointers(state);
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
      const active = activeEmbedding();
      return {
        ...(active.weights_revision ? { weights_revision: active.weights_revision } : {}),
        protocol: active.protocol,
        base_url: active.base_url,
        api_key: active.api_key,
        model_id: active.model_id,
        dimensions: active.dimensions,
      };
    },

    getRoutingSummary() {
      ensureValidRoutingPointers(state);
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
