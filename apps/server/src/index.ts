/**
 * Savalet 统一 HTTP + SSE 交付端。
 *
 * 本模块只做协议适配与运行时装配；身份、限流、路径与画像权限
 * 分别由服务端上下文构造、`policy-core` 与 Rust `savaletd` 负责。
 */

export type { DesktopBridgeClient } from "./desktop-bridge.ts";

export {
  ConfigError,
  findConfigPath,
  loadAppConfig,
  loadDotEnvFiles,
  normalizeAppConfig,
  parseConfigYaml,
  readEmbedApiKey,
  readMinerUApiKey,
  readOwnerToken,
  noteScopeForWorkspace,
  ownerVisibleScopes,
  workspaceRoot,
  type DocumentParserConfig,
  type DocumentParserProvider,
  type EmbeddingConfig,
  type GuestRateLimitConfig,
  type IpcConfig,
  type LlmConfig,
  type LoadedAppConfig,
  type LoadAppConfigOptions,
  type LocalAdminConfig,
  type McpConfig,
  type PluginSwitch,
  type SavaletAppConfig,
  type ServerConfig,
  type StorageConfig,
  type WebConsoleConfig,
  type WebToolsConfig,
  type WorkspaceConfig,
  type CookieSecureMode,
  type ContextCompactionConfig,
  type DeploymentConfig,
} from "./config.ts";

export {
  OWNER_USER_ID,
  PUBLIC_GUEST_SCOPE,
  PUBLIC_GUEST_SCOPES,
  activeScopeFor,
  buildGuestContext,
  buildOwnerContext,
  clientIp,
  guestViewer,
  hashClientKey,
  isDirectLoopback,
  isLoopbackAddress,
  normalizeSessionId,
  ownerViewer,
  readMessage,
  sanitizePageUrl,
  socketIsLoopback,
  type ChatInputLike,
} from "./context.ts";

export {
  OWNER_SESSION_COOKIE,
  buildSessionCookie,
  clearSessionCookie,
  deriveSessionSecret,
  isHttpsRequest,
  isSameOriginStateChange,
  isSessionRevoked,
  issueSessionCookie,
  parseCookieHeader,
  readSessionToken,
  revokeSession,
  verifySessionCookie,
  type IssueSessionOptions,
  type IssuedSession,
  type OwnerSessionPayload,
  type SessionCookieAttributes,
} from "./auth.ts";

export {
  APP_SERVER_NAME,
  APP_SERVER_VERSION,
  createSavaletServer,
  type AppRequestHandler,
  type FolderPickResult,
  type SavaletServer,
  type SavaletServerOptions,
} from "./server.ts";

export {
  ApprovalCapturingRuntime,
  ReadOnlyToolRuntime,
  createDefaultAppServices,
  createIpcClient,
  createLlmGateway,
  createModelOverrideGateway,
  createOrchestratorDeps,
  createPluginRuntime,
  confirmCliPatch,
  type AppServices,
  type ChatModelOverride,
  type ChatPermissionMode,
  type PendingApproval,
  type PluginRuntime,
  type PluginRuntimeOptions,
} from "./runtime.ts";

export {
  createAgentTelemetryStore,
  normalizeAgentClientName,
  type AgentTelemetryClientStat,
  type AgentTelemetryEvent,
  type AgentTelemetryRange,
  type AgentTelemetryRecordInput,
  type AgentTelemetryStatus,
  type AgentTelemetryStore,
  type AgentTelemetryStoreOptions,
  type AgentTelemetrySummary,
  type AgentTelemetryToolStat,
  type AgentTelemetryTransport,
} from "./telemetry.ts";

export {
  createAttachmentStore,
  formatAttachmentsForPrompt,
  type AttachmentStore,
  type AttachmentStoreOptions,
  type StoredAttachment,
  type StoredAttachmentWithText,
} from "./attachments.ts";

export {
  ModelRegistryError,
  createModelRegistryStore,
  embeddingRuntime,
  maskSecretKey,
  resolveGeminiEmbedUrl,
  runEmbeddingProbe,
  type ActiveEmbeddingTarget,
  type DiscoverModelsInput,
  type DiscoverModelsOutput,
  type EmbeddingProtocol,
  type EmbeddingTestInput,
  type EmbeddingTestOutput,
  type LlmRoutingConfig,
  type LlmTestInput,
  type LlmTestOutput,
  type ModelCapabilities,
  type ModelRegistryPublicSnapshot,
  type ModelRegistryStore,
  type ModelRegistryStoreOptions,
  type PatchLlmModelInput,
  type PublicEmbeddingConfig,
  type PublicLlmModel,
  type PublicModelProvider,
  type PublicRerankConfig,
  type RerankTestInput,
  type RerankTestOutput,
  type SaveEmbeddingInput,
  type SaveLlmModelInput,
  type SaveRerankInput,
  type UpdateRoutingInput,
} from "./model-registry.ts";

export {
  DEFAULT_RAG_CHUNKING,
  DEFAULT_RAG_RETRIEVAL,
  createRagSettingsStore,
  normalizeChunkingSettings,
  normalizePartitionRagOverrides,
  normalizeRetrievalSettings,
  type PublicDocumentParserSettings,
  type PublicRagSettingsSnapshot,
  type RagChunkingSettings,
  type RagRetrievalSettings,
  type RagSettingsStore,
  type RagSettingsStoreOptions,
  type StoredDocumentParserSettings,
  type UpdateRagSettingsInput,
} from "./rag-settings.ts";

export {
  probeRerankEndpoint,
  rerankEvidences,
  resolveRerankEndpoint,
  type ActiveRerankTarget,
  type RerankEvidencesOptions,
  type RerankEvidencesResult,
  type RerankExecutionStatus,
  type RerankProbeInput,
  type RerankProbeResult,
} from "./rerank.ts";

export {
  createEmbeddingBridgeServer,
  type EmbedBridgeOptions,
  type EmbedBridgeServer,
} from "./embed-bridge.ts";

export {
  decodeTextBuffer,
  htmlToMarkdown,
  parseDocumentBuffer,
  parserFingerprint,
  type DocumentParseResult,
  type ParseDocumentOptions,
} from "./doc-parser.ts";

export {
  KnowledgeOrgError,
  createKnowledgeOrgStore,
  type CreateGroupInput,
  type CreatePartitionInput,
  type KnowledgeOrgStore,
  type KnowledgeOrgStoreOptions,
  type UpdateGroupInput,
  type UpdatePartitionInput,
} from "./knowledge-org.ts";

export {
  createSavaletLogger,
  type LogEntry,
  type LogLevel,
  type LogQuery,
  type LogQueryResult,
  type LogRecordInput,
  type LogSource,
  type SavaletLogger,
  type SavaletLoggerOptions,
} from "./logger.ts";

export {
  COMPACT_THRESHOLD_PRESETS,
  DEFAULT_AUTO_COMPACT_TOKENS,
  MAX_AUTO_COMPACT_TOKENS,
  MIN_AUTO_COMPACT_TOKENS,
  SessionStoreError,
  buildCompactEvidenceRefs,
  clampAutoCompactTokens,
  createSessionStore,
  type CompactSessionResult,
  type CompactionCheckpoint,
  type PersistedMessage,
  type PersistedSession,
  type SessionContextStats,
  type SessionProjection,
  type SessionSettings,
  type SessionStore,
  type SessionStoreOptions,
  type SessionSummaryItem,
} from "./sessions.ts";

export {
  DEFAULT_HARNESS_INSTRUCTIONS,
  DEFAULT_HARNESS_ORCHESTRATION,
  DEFAULT_HARNESS_SAFETY,
  createHarnessSettingsStore,
  normalizeHarnessInstructions,
  normalizeHarnessOrchestration,
  normalizeHarnessSafety,
  type CitationDensity,
  type DefaultPermissionMode,
  type HarnessInstructionsSettings,
  type HarnessOrchestrationSettings,
  type HarnessSafetySettings,
  type HarnessSettingsPatch,
  type HarnessSettingsSnapshot,
  type HarnessSettingsStore,
  type HarnessSettingsStoreOptions,
  type OutputLanguagePref,
  type ReasoningEffort,
  type ResponseTone,
} from "./harness-settings.ts";

export {
  collectStorageOverview,
  pruneOldLogFiles,
  type StorageCategoryId,
  type StorageCategoryStat,
  type StorageOverviewSnapshot,
} from "./storage-stats.ts";

export {
  CONTEXT_PACK_DOMAINS,
  CONTEXT_PACK_SCHEMA_VERSION,
  ContextPackError,
  compileContextPack,
  discoverLoopbackEmbeddingEndpoint,
  validateContextPackTargetDir,
  writeContextPackToDir,
  type CompileContextPackOptions,
  type CompiledContextPack,
  type ContextPackFile,
  type ContextPackScope,
  type ContextPackStats,
  type WriteContextPackResult,
} from "./context-pack.ts";

export {
  createOutlineService,
  type GetOutlineOptions,
  type OutlineService,
  type OutlineServiceOptions,
} from "./outline-service.ts";

export {
  SUPPORTED_LOCAL_AGENT_IDS,
  applyLocalAgentInstall,
  detectLocalAgents,
  previewLocalAgentInstall,
  renderInstalledSkillMarkdown,
  type AgentInstallApplyResult,
  type AgentInstallComponentState,
  type AgentInstallPreview,
  type AgentInstallRequest,
  type AppliedFileChange,
  type DetectedLocalAgent,
  type LocalAgentDescriptor,
  type LocalAgentId,
  type LocalAgentInstallerOptions,
  type PlannedFileAction,
  type PlannedFileChange,
} from "./agent-installer.ts";

export { buildContextBrief, ContextBriefError } from "@savalet/app-mcp-server";
export { createUserProfileService } from "@savalet/profile-user";
export { createCorpusProfileService } from "@savalet/profile-corpus";
export { redactText } from "@savalet/policy-core";

import { join, resolve } from "node:path";
import { loadAppConfig, type LoadAppConfigOptions } from "./config.ts";
import { createSavaletLogger, type SavaletLogger } from "./logger.ts";
import { createIpcClient, type AppServices } from "./runtime.ts";
import { createSavaletServer, type SavaletServer } from "./server.ts";
import type { ModelRegistryStore } from "./model-registry.ts";
import type { RagSettingsStore } from "./rag-settings.ts";

export interface StartServerOptions extends LoadAppConfigOptions {
  history_host?: (clients: readonly string[]) => void;
  services?: AppServices;
  savalet_logger?: SavaletLogger;
  model_registry?: ModelRegistryStore;
  rag_settings?: RagSettingsStore;
}

/** 装配应用服务，供启动器在监听时处理本机端口回退。 */
export async function createServerFromConfig(
  options: StartServerOptions = {},
): Promise<{ server: SavaletServer; source_path: string | null; log_file: string | null }> {
  const loaded = loadAppConfig(options);
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const logDir =
    typeof env.SAVALET_LOG_DIR === "string" && env.SAVALET_LOG_DIR.trim().length > 0
      ? resolve(cwd, env.SAVALET_LOG_DIR.trim())
      : join(resolve(cwd, loaded.config.storage.data_dir), "logs");
  const sessionsDir =
    typeof env.SAVALET_SESSIONS_DIR === "string" && env.SAVALET_SESSIONS_DIR.trim().length > 0
      ? resolve(cwd, env.SAVALET_SESSIONS_DIR.trim())
      : join(resolve(cwd, loaded.config.storage.data_dir), "sessions");
  const telemetryPath =
    typeof env.SAVALET_TELEMETRY_PATH === "string" && env.SAVALET_TELEMETRY_PATH.trim().length > 0
      ? resolve(cwd, env.SAVALET_TELEMETRY_PATH.trim())
      : join(resolve(cwd, loaded.config.storage.data_dir), "agent-telemetry.jsonl");
  const modelsPath =
    typeof env.SAVALET_MODELS_PATH === "string" && env.SAVALET_MODELS_PATH.trim().length > 0
      ? resolve(cwd, env.SAVALET_MODELS_PATH.trim())
      : join(resolve(cwd, loaded.config.storage.data_dir), "models.json");
  const ragSettingsPath =
    typeof env.SAVALET_RAG_SETTINGS_PATH === "string" &&
    env.SAVALET_RAG_SETTINGS_PATH.trim().length > 0
      ? resolve(cwd, env.SAVALET_RAG_SETTINGS_PATH.trim())
      : join(resolve(cwd, loaded.config.storage.data_dir), "rag-settings.json");
  const harnessSettingsPath =
    typeof env.SAVALET_HARNESS_SETTINGS_PATH === "string" &&
    env.SAVALET_HARNESS_SETTINGS_PATH.trim().length > 0
      ? resolve(cwd, env.SAVALET_HARNESS_SETTINGS_PATH.trim())
      : join(resolve(cwd, loaded.config.storage.data_dir), "harness-settings.json");
  const knowledgeOrgPath =
    typeof env.SAVALET_KNOWLEDGE_ORG_PATH === "string" &&
    env.SAVALET_KNOWLEDGE_ORG_PATH.trim().length > 0
      ? resolve(cwd, env.SAVALET_KNOWLEDGE_ORG_PATH.trim())
      : join(resolve(cwd, loaded.config.storage.data_dir), "knowledge-org.json");
  const atlasDir = join(resolve(cwd, loaded.config.storage.data_dir), "knowledge-atlas");
  const annotationsDbPath = join(resolve(cwd, loaded.config.storage.data_dir), "annotations.sqlite");
  const outlineCachePath = join(resolve(cwd, loaded.config.storage.data_dir), "outline-summaries.json");
  const savaletLogger =
    options.savalet_logger ??
    createSavaletLogger({
      log_dir: logDir,
      persist: true,
      mirror_console: true,
    });
  const ipc = createIpcClient(loaded.config, env);
  const server = await createSavaletServer({
    history_host: options.history_host,
    config: loaded.config,
    ipc,
    ...(options.env ? { env: options.env } : {}),
    ...(options.cwd ? { cwd: options.cwd } : {}),
    ...(options.services ? { services: options.services } : {}),
    ...(options.model_registry ? { model_registry: options.model_registry } : {}),
    ...(options.rag_settings ? { rag_settings: options.rag_settings } : {}),
    savalet_logger: savaletLogger,
    sessions_dir: sessionsDir,
    telemetry_path: telemetryPath,
    models_path: modelsPath,
    rag_settings_path: ragSettingsPath,
    harness_settings_path: harnessSettingsPath,
    knowledge_org_path: knowledgeOrgPath,
    atlas_dir: atlasDir,
    annotations_db_path: annotationsDbPath,
    outline_cache_path: outlineCachePath,
    config_path: loaded.source_path,
  });
  return {
    server,
    source_path: loaded.source_path,
    log_file: savaletLogger.currentLogFile(),
  };
}

/** CLI `serve` 与生产入口共用的启动函数。 */
export async function startServerFromConfig(options: StartServerOptions = {}) {
  const started = await createServerFromConfig(options);
  await started.server.listen();
  return started;
}
