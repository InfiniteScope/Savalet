import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { storedPreferenceEmbeddingEnabled } from "@savalet/contracts/embedding";
import { dirname } from "node:path";
import type {
  ChunkingConfig,
  IndexConfigureParams,
  KnowledgePartition,
  PartitionRagOverrides,
  SearchMode,
  WorkspaceIndexOverride,
} from "@savalet/contracts";
import type { DocumentParserConfig, DocumentParserProvider, SavaletAppConfig, WorkspaceConfig } from "./config.ts";
import { maskSecretKey } from "./model-registry.ts";

/**
 * 全局 RAG 检索、分块与文档解析设置持久化存储（`<data_dir>/rag-settings.json`）。
 *
 * 设计原则：
 * - 所有数值均经过严格边界钳位，避免异常值拖垮检索或造成无限分块；
 * - 检索参数即时生效，分块参数通过 `index.configure` 热同步给 `savaletd` 并仅作用于新增或全量重扫文档；
 * - 文档解析配置热生效到 `embed-bridge` 的 `/parse` 路由，MinerU 密钥仅落盘本机、前端仅见脱敏掩码。
 */

export interface RagRetrievalSettings {
  parent_child_enabled: boolean;
  preference_embedding_enabled: boolean;
  top_k: number;
  adjacent_chunks: number;
  search_mode: SearchMode;
  rrf_vector_weight: number;
  vector_min_score: number;
  max_chunks_per_doc: number;
  rerank_enabled: boolean;
  /** 分层文档大纲是否默认启用快模型补全 L1 章节一句话摘要（默认关闭，0-LLM 毫秒确定性出树）。 */
  outline_llm_summary_enabled: boolean;
}

export interface RagChunkingSettings {
  smart_chunk: boolean;
  chunk_size_chars: number;
  chunk_overlap_chars: number;
  chunk_separator: string;
  max_lines_per_chunk: number;
}

export interface StoredDocumentParserSettings {
  provider: DocumentParserProvider;
  timeout_ms: number;
  max_file_mb: number;
  mineru_local_url: string;
  mineru_api_host: string;
  mineru_api_key: string;
}

export interface PublicDocumentParserSettings {
  provider: DocumentParserProvider;
  timeout_ms: number;
  max_file_mb: number;
  mineru_local_url: string;
  mineru_api_host: string;
  has_mineru_api_key: boolean;
  mineru_api_key_masked: string;
}

export interface PublicRagSettingsSnapshot {
  retrieval: RagRetrievalSettings;
  chunking: RagChunkingSettings;
  document_parser: PublicDocumentParserSettings;
  updated_at: string;
}

export interface UpdateRagSettingsInput {
  retrieval?: Partial<RagRetrievalSettings>;
  chunking?: Partial<RagChunkingSettings>;
  document_parser?: Partial<StoredDocumentParserSettings>;
}

interface PersistedRagSettingsFile {
  version: 1;
  retrieval: RagRetrievalSettings;
  chunking: RagChunkingSettings;
  document_parser: StoredDocumentParserSettings;
  updated_at: string;
}

export const DEFAULT_RAG_RETRIEVAL: Readonly<RagRetrievalSettings> = Object.freeze({
  top_k: 6,
  adjacent_chunks: 1,
  parent_child_enabled: false,
  preference_embedding_enabled: true,
  search_mode: "hybrid",
  rrf_vector_weight: 1.0,
  vector_min_score: 0.38,
  max_chunks_per_doc: 3,
  rerank_enabled: true,
  outline_llm_summary_enabled: false,
});

export const DEFAULT_RAG_CHUNKING: Readonly<RagChunkingSettings> = Object.freeze({
  smart_chunk: true,
  chunk_size_chars: 1200,
  chunk_overlap_chars: 160,
  chunk_separator: "",
  max_lines_per_chunk: 120,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function clampFloat(value: unknown, fallback: number, min: number, max: number, digits = 2): number {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : NaN;
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.min(max, Math.max(min, n));
  const factor = 10 ** digits;
  return Math.round(clamped * factor) / factor;
}

function normalizeSearchMode(value: unknown, fallback: SearchMode): SearchMode {
  if (value === "hybrid" || value === "lexical" || value === "vector") return value;
  return fallback;
}

function normalizeParserProvider(
  value: unknown,
  fallback: DocumentParserProvider,
): DocumentParserProvider {
  if (
    value === "builtin" ||
    value === "mineru-local" ||
    value === "mineru-cloud" ||
    value === "disabled"
  ) {
    return value;
  }
  return fallback;
}

function normalizeOptionalHttpUrl(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (trimmed.length === 0) return "";
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || parsed.username || parsed.password) return fallback;
    return trimmed.replace(/\/+$/, "");
  } catch {
    return fallback;
  }
}

export function validParserAddresses(parser: { mineru_api_host?: unknown; mineru_local_url?: unknown }): boolean {
  return [parser.mineru_api_host, parser.mineru_local_url].every(value =>
    value === undefined || (typeof value === "string" && (!value.trim() || !!normalizeOptionalHttpUrl(value, ""))));
}

export function normalizeRetrievalSettings(
  raw: unknown,
  base: RagRetrievalSettings = { ...DEFAULT_RAG_RETRIEVAL },
): RagRetrievalSettings {
  const rec = isRecord(raw) ? raw : {};
  return {
    top_k: clampInt(rec.top_k, base.top_k, 1, 30),
    adjacent_chunks: clampInt(rec.adjacent_chunks, base.adjacent_chunks, 0, 3),
    parent_child_enabled: typeof rec.parent_child_enabled === "boolean" ? rec.parent_child_enabled : base.parent_child_enabled,
    preference_embedding_enabled: typeof rec.preference_embedding_enabled === "boolean" ? rec.preference_embedding_enabled : base.preference_embedding_enabled,
    search_mode: normalizeSearchMode(rec.search_mode, base.search_mode),
    rrf_vector_weight: clampFloat(rec.rrf_vector_weight, base.rrf_vector_weight, 0.1, 5.0, 2),
    vector_min_score: clampFloat(rec.vector_min_score, base.vector_min_score, 0.0, 0.9, 2),
    max_chunks_per_doc: clampInt(rec.max_chunks_per_doc, base.max_chunks_per_doc, 0, 10),
    rerank_enabled: typeof rec.rerank_enabled === "boolean" ? rec.rerank_enabled : base.rerank_enabled,
    outline_llm_summary_enabled:
      typeof rec.outline_llm_summary_enabled === "boolean"
        ? rec.outline_llm_summary_enabled
        : base.outline_llm_summary_enabled,
  };
}

export function normalizeChunkingSettings(
  raw: unknown,
  base: RagChunkingSettings = { ...DEFAULT_RAG_CHUNKING },
): RagChunkingSettings {
  const rec = isRecord(raw) ? raw : {};
  const size = clampInt(rec.chunk_size_chars, base.chunk_size_chars, 200, 6000);
  const maxOverlap = Math.min(Math.floor(size / 2), 1200);
  const overlap = clampInt(rec.chunk_overlap_chars, Math.min(base.chunk_overlap_chars, maxOverlap), 0, maxOverlap);
  const maxLines = clampInt(rec.max_lines_per_chunk, base.max_lines_per_chunk, 10, 500);
  const separator =
    typeof rec.chunk_separator === "string"
      ? rec.chunk_separator.slice(0, 64)
      : base.chunk_separator;
  return {
    smart_chunk: typeof rec.smart_chunk === "boolean" ? rec.smart_chunk : base.smart_chunk,
    chunk_size_chars: size,
    chunk_overlap_chars: overlap,
    chunk_separator: separator,
    max_lines_per_chunk: maxLines,
  };
}

export function normalizePartitionRagOverrides(raw: unknown): PartitionRagOverrides | undefined {
  if (!isRecord(raw)) return undefined;
  const out: PartitionRagOverrides = {};
  if (typeof raw.include_in_default_search === "boolean") {
    out.include_in_default_search = raw.include_in_default_search;
  }
  if (typeof raw.embed_enabled === "boolean") {
    out.embed_enabled = raw.embed_enabled;
  }
  if (raw.top_k !== undefined && raw.top_k !== null) {
    out.top_k = clampInt(raw.top_k, DEFAULT_RAG_RETRIEVAL.top_k, 1, 30);
  }
  if (raw.adjacent_chunks !== undefined && raw.adjacent_chunks !== null) {
    out.adjacent_chunks = clampInt(raw.adjacent_chunks, DEFAULT_RAG_RETRIEVAL.adjacent_chunks, 0, 3);
  }
  if (raw.search_mode === "hybrid" || raw.search_mode === "lexical" || raw.search_mode === "vector") {
    out.search_mode = raw.search_mode;
  }
  if (raw.rrf_vector_weight !== undefined && raw.rrf_vector_weight !== null) {
    out.rrf_vector_weight = clampFloat(
      raw.rrf_vector_weight,
      DEFAULT_RAG_RETRIEVAL.rrf_vector_weight,
      0.1,
      5.0,
      2,
    );
  }
  if (raw.vector_min_score !== undefined && raw.vector_min_score !== null) {
    out.vector_min_score = clampFloat(
      raw.vector_min_score,
      DEFAULT_RAG_RETRIEVAL.vector_min_score,
      0.0,
      0.9,
      2,
    );
  }
  if (raw.max_chunks_per_doc !== undefined && raw.max_chunks_per_doc !== null) {
    out.max_chunks_per_doc = clampInt(
      raw.max_chunks_per_doc,
      DEFAULT_RAG_RETRIEVAL.max_chunks_per_doc,
      0,
      10,
    );
  }
  if (typeof raw.rerank_enabled === "boolean") {
    out.rerank_enabled = raw.rerank_enabled;
  }
  if (typeof raw.smart_chunk === "boolean") {
    out.smart_chunk = raw.smart_chunk;
  }
  if (raw.chunk_size_chars !== undefined && raw.chunk_size_chars !== null) {
    out.chunk_size_chars = clampInt(
      raw.chunk_size_chars,
      DEFAULT_RAG_CHUNKING.chunk_size_chars,
      200,
      6000,
    );
  }
  if (raw.chunk_overlap_chars !== undefined && raw.chunk_overlap_chars !== null) {
    const cap = Math.min(Math.floor((out.chunk_size_chars ?? DEFAULT_RAG_CHUNKING.chunk_size_chars) / 2), 1200);
    out.chunk_overlap_chars = clampInt(raw.chunk_overlap_chars, DEFAULT_RAG_CHUNKING.chunk_overlap_chars, 0, cap);
  }
  if (typeof raw.chunk_separator === "string") {
    out.chunk_separator = raw.chunk_separator.slice(0, 64);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface RagSettingsStoreOptions {
  file_path?: string;
  config: SavaletAppConfig;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

export interface RagSettingsStore {
  getPublicSnapshot(): PublicRagSettingsSnapshot;
  update(input: UpdateRagSettingsInput): PublicRagSettingsSnapshot;
  reset(): PublicRagSettingsSnapshot;
  resolveRetrieval(
    partitionOverrides?: PartitionRagOverrides,
    requestOverrides?: Partial<RagRetrievalSettings>,
  ): RagRetrievalSettings;
  resolveChunking(partitionOverrides?: PartitionRagOverrides): ChunkingConfig;
  getEffectiveDocumentParserConfig(): { config: DocumentParserConfig; env: Record<string, string | undefined> };
  buildIndexConfigureParams(
    workspaces: readonly WorkspaceConfig[],
    partitions: readonly KnowledgePartition[],
  ): IndexConfigureParams;
}

function atomicWriteSecretJson(filePath: string, payload: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  try {
    writeFileSync(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, filePath);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}

export function createRagSettingsStore(options: RagSettingsStoreOptions): RagSettingsStore {
  const env = options.env ?? process.env;
  const now = options.now ?? Date.now;
  const filePath = options.file_path;

  const defaultDocParser = (): StoredDocumentParserSettings => ({
    provider: options.config.document_parser.provider,
    timeout_ms: options.config.document_parser.timeout_ms,
    max_file_mb: options.config.document_parser.max_file_mb,
    mineru_local_url: options.config.document_parser.mineru_local_url,
    mineru_api_host: options.config.document_parser.mineru_api_host,
    mineru_api_key: "",
  });

  let state: PersistedRagSettingsFile = {
    version: 1,
    retrieval: { ...DEFAULT_RAG_RETRIEVAL },
    chunking: { ...DEFAULT_RAG_CHUNKING },
    document_parser: defaultDocParser(),
    updated_at: new Date(now()).toISOString(),
  };

  if (filePath) {
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
      state.retrieval.preference_embedding_enabled = storedPreferenceEmbeddingEnabled(isRecord(parsed) ? parsed.retrieval : undefined);
      if (isRecord(parsed)) {
        const dpRaw = isRecord(parsed.document_parser) ? parsed.document_parser : {};
        const dpBase = defaultDocParser();
        const savedHost = normalizeOptionalHttpUrl(dpRaw.mineru_api_host, "");
        state = {
          version: 1,
          retrieval: normalizeRetrievalSettings(parsed.retrieval, state.retrieval),
          chunking: normalizeChunkingSettings(parsed.chunking, state.chunking),
          document_parser: {
            provider: normalizeParserProvider(dpRaw.provider, dpBase.provider),
            timeout_ms: clampInt(dpRaw.timeout_ms, dpBase.timeout_ms, 5_000, 600_000),
            max_file_mb: clampInt(dpRaw.max_file_mb, dpBase.max_file_mb, 4, 256),
            mineru_local_url: normalizeOptionalHttpUrl(
              dpRaw.mineru_local_url,
              dpBase.mineru_local_url,
            ),
            mineru_api_host: savedHost || dpBase.mineru_api_host,
            // A malformed host must never redirect its credential to the fallback service.
            mineru_api_key:
              savedHost && typeof dpRaw.mineru_api_key === "string" ? dpRaw.mineru_api_key.trim() : "",
          },
          updated_at:
            typeof parsed.updated_at === "string" ? parsed.updated_at : new Date(now()).toISOString(),
        };
      }
    } catch (error) {
      // 首次使用保留默认值。无法确认已保存的开关时，只按规则匹配画像。
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") state.retrieval.preference_embedding_enabled = false;
    }
  }

  function persist(candidate: PersistedRagSettingsFile): PublicRagSettingsSnapshot {
    if (filePath) atomicWriteSecretJson(filePath, candidate);
    state = candidate;
    return getPublicSnapshot();
  }

  function sameHost(a: string, b: string): boolean {
    return new URL(a).origin === new URL(b).origin;
  }

  function effectiveMinerUKey(): string {
    if (state.document_parser.mineru_api_key.length > 0) {
      return state.document_parser.mineru_api_key;
    }
    if (!sameHost(state.document_parser.mineru_api_host, options.config.document_parser.mineru_api_host)) return "";
    const envName = options.config.document_parser.mineru_api_key_env;
    return (env[envName] ?? env.SAVALET_MINERU_API_KEY ?? "").trim();
  }

  function getPublicSnapshot(): PublicRagSettingsSnapshot {
    const key = effectiveMinerUKey();
    return {
      retrieval: { ...state.retrieval },
      chunking: { ...state.chunking },
      document_parser: {
        provider: state.document_parser.provider,
        timeout_ms: state.document_parser.timeout_ms,
        max_file_mb: state.document_parser.max_file_mb,
        mineru_local_url: state.document_parser.mineru_local_url,
        mineru_api_host: state.document_parser.mineru_api_host,
        has_mineru_api_key: key.length > 0,
        mineru_api_key_masked: maskSecretKey(key),
      },
      updated_at: state.updated_at,
    };
  }

  return {
    getPublicSnapshot,

    update(input: UpdateRagSettingsInput): PublicRagSettingsSnapshot {
      const next = { ...state, updated_at: new Date(now()).toISOString() };
      if (input.retrieval) {
        next.retrieval = normalizeRetrievalSettings(input.retrieval, state.retrieval);
      }
      if (input.chunking) {
        next.chunking = normalizeChunkingSettings(input.chunking, state.chunking);
      }
      if (input.document_parser) {
        const dp = input.document_parser;
        if (!validParserAddresses(dp)) throw new TypeError("无效的 MinerU 服务地址");
        const host = normalizeOptionalHttpUrl(dp.mineru_api_host, state.document_parser.mineru_api_host) || "https://mineru.net";
        next.document_parser = {
          provider: normalizeParserProvider(dp.provider, state.document_parser.provider),
          timeout_ms: clampInt(dp.timeout_ms, state.document_parser.timeout_ms, 5_000, 600_000),
          max_file_mb: clampInt(dp.max_file_mb, state.document_parser.max_file_mb, 4, 256),
          mineru_local_url:
            dp.mineru_local_url !== undefined
              ? normalizeOptionalHttpUrl(dp.mineru_local_url, state.document_parser.mineru_local_url)
              : state.document_parser.mineru_local_url,
          mineru_api_host: host,
          mineru_api_key:
            typeof dp.mineru_api_key === "string" && dp.mineru_api_key.trim().length > 0
              ? dp.mineru_api_key.trim()
              : sameHost(host, state.document_parser.mineru_api_host) ? state.document_parser.mineru_api_key : "",
        };
      }
      return persist(next);
    },

    reset(): PublicRagSettingsSnapshot {
      const parser = defaultDocParser();
      return persist({
        version: 1,
        retrieval: { ...DEFAULT_RAG_RETRIEVAL },
        chunking: { ...DEFAULT_RAG_CHUNKING },
        document_parser: {
          ...parser,
          mineru_api_key: sameHost(parser.mineru_api_host, state.document_parser.mineru_api_host)
            ? state.document_parser.mineru_api_key : "",
        },
        updated_at: new Date(now()).toISOString(),
      });
    },

    resolveRetrieval(
      partitionOverrides?: PartitionRagOverrides,
      requestOverrides?: Partial<RagRetrievalSettings>,
    ): RagRetrievalSettings {
      const withPartition = partitionOverrides
        ? normalizeRetrievalSettings(partitionOverrides, state.retrieval)
        : { ...state.retrieval };
      const effective = requestOverrides
        ? normalizeRetrievalSettings(requestOverrides, withPartition)
        : withPartition;
      if (partitionOverrides?.embed_enabled === false) effective.search_mode = "lexical";
      return effective;
    },

    resolveChunking(partitionOverrides?: PartitionRagOverrides): ChunkingConfig {
      if (!partitionOverrides) return { ...state.chunking };
      const hasChunkField =
        partitionOverrides.smart_chunk !== undefined ||
        partitionOverrides.chunk_size_chars !== undefined ||
        partitionOverrides.chunk_overlap_chars !== undefined ||
        partitionOverrides.chunk_separator !== undefined;
      if (!hasChunkField) return { ...state.chunking };
      return normalizeChunkingSettings(partitionOverrides, state.chunking);
    },

    getEffectiveDocumentParserConfig() {
      const mergedConfig: DocumentParserConfig = {
        ...options.config.document_parser,
        provider: state.document_parser.provider,
        timeout_ms: state.document_parser.timeout_ms,
        max_file_mb: state.document_parser.max_file_mb,
        mineru_local_url: state.document_parser.mineru_local_url,
        mineru_api_host: state.document_parser.mineru_api_host,
      };
      const key = effectiveMinerUKey();
      // Override both lookup paths even when a different service has no key.
      const mergedEnv = {
        ...env,
        [options.config.document_parser.mineru_api_key_env]: key,
        SAVALET_MINERU_API_KEY: key,
      };
      return { config: mergedConfig, env: mergedEnv };
    },

    buildIndexConfigureParams(
      workspaces: readonly WorkspaceConfig[],
      partitions: readonly KnowledgePartition[],
    ): IndexConfigureParams {
      const overrides: WorkspaceIndexOverride[] = [];
      const partitionByWs = new Map<string, KnowledgePartition>();
      for (const pt of partitions) {
        for (const root of pt.roots) {
          partitionByWs.set(root.workspace_id, pt);
        }
      }
      for (const ws of workspaces) {
        const pt = partitionByWs.get(ws.id);
        const ptOverrides = pt?.rag_overrides;
        const hasChunkOverride = Boolean(
          ptOverrides &&
            (ptOverrides.smart_chunk !== undefined ||
              ptOverrides.chunk_size_chars !== undefined ||
              ptOverrides.chunk_overlap_chars !== undefined ||
              ptOverrides.chunk_separator !== undefined),
        );
        const embedEnabled =
          typeof ptOverrides?.embed_enabled === "boolean"
            ? ptOverrides.embed_enabled
            : typeof ws.embed_enabled === "boolean"
              ? ws.embed_enabled
              : true;
        overrides.push({
          workspace_id: ws.id,
          embed_enabled: embedEnabled,
          chunking: hasChunkOverride
            ? normalizeChunkingSettings(ptOverrides, state.chunking)
            : null,
        });
      }
      return {
        chunking: { ...state.chunking },
        workspace_overrides: overrides,
      };
    },
  };
}
