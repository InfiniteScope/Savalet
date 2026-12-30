/**
 * Savalet 控制面共享契约（TypeScript 侧）。
 *
 * 严格对齐 `docs/init/interface-contracts.md` 与 Rust `crates/savalet-protocol`，
 * 仅包含类型定义、IPC 客户端接口与零业务逻辑的契约校验辅助函数。
 */

export const IPC_PROTOCOL_VERSION = "v1" as const;

export type ViewerRole = "guest" | "owner";
export type LocationKind = "web" | "local";
export type ModelTier = "none" | "fast" | "main";
export type ReasoningEffort = "auto" | "low" | "medium" | "high";
export type RouteKind =
  | "DIRECT_QUERY"
  | "LOCAL_RAG"
  | "CORPUS_PROFILE"
  | "WEB_SEARCH"
  | "AGENT_LOOP";

export type PlannerKind = "rule" | "model";

export type ProcessingDepth =
  | "catalog-only"
  | "metadata"
  | "deep-index"
  | "code-aware"
  | "manifest-only";

export type IndexState = "pending" | "indexed" | "skipped" | "failed" | "deleted";

export type EvidenceSourceType = "article" | "code" | "note" | "profile" | "web";

export type ChangeType = "added" | "modified" | "renamed" | "deleted";

export type ProfileState = "fresh" | "stale" | "building";

export const USER_PROFILE_CATEGORIES = [
  "terminology",
  "domain_context",
  "communication",
  "coding_style",
  "interest",
  "workflow",
  "constraint",
] as const;

export type UserProfileCategory = (typeof USER_PROFILE_CATEGORIES)[number];

export type UserProfileStatus = "active" | "draft" | "rejected";
export type UserProfileOrigin = "explicit" | "inferred";

export type PolicyReasonCode =
  | "ALLOWED"
  | "AUTH_REQUIRED"
  | "SCOPE_FORBIDDEN"
  | "ACTION_FORBIDDEN"
  | "PATH_FORBIDDEN"
  | "PATH_NOT_FOUND"
  | "RATE_LIMITED"
  | "APPROVAL_REQUIRED"
  | "POLICY_ERROR";

export type ToolStatus =
  | "success"
  | "denied"
  | "failed"
  | "cancelled"
  | "pending_approval";

export type SearchMode = "hybrid" | "lexical" | "vector";
export type EmbeddingPurpose = "document" | "query";
export type ScanMode = "incremental" | "full";
export type PathOperation = "read" | "write_note";

// ---------- 1. 请求上下文与预算 ----------

export interface ViewerIdentity {
  role: ViewerRole;
  user_id: string;
  visible_scopes: string[];
}

export interface RequestLocation {
  kind: LocationKind;
  page_url?: string;
  workspace_id?: string;
  workspace_path?: string;
}

/** 经观测遮蔽后的单条历史对话投影（不含旧轮大段原文切片，仅保留紧凑引用指针）。 */
export interface ConversationHistoryTurn {
  role: "user" | "assistant";
  content: string;
  evidence_refs?: string[];
  created_at?: string;
}

export interface SessionWindow {
  recent_turns: number;
  summary?: string;
  attachments_context?: string;
  /** 检查点之后按时间正序保留的最近原文尾窗轮次。 */
  recent_messages?: ConversationHistoryTurn[];
  /** 当前活跃上下文的估算 Token 数。 */
  estimated_tokens?: number;
  /** 当前生效的自动压缩阈值（默认 64000）。 */
  auto_compact_threshold?: number;
}

export type InteractionMode = "chat" | "work";

export interface RequestContext {
  request_id: string;
  session_id: string;
  message: string;
  received_at: string;
  viewer: ViewerIdentity;
  location: RequestLocation;
  session_window?: SessionWindow;
  interaction_mode?: InteractionMode;
  /**
   * 仅限知识库内回答（严格取证模式）：
   * - 公开访客遵循站点默认值，可按轮次收紧，不得放宽；始终仅可见公开资料。
   * - 本地主人默认为 false（知识库优先，0 命中且非强本地指代时可平滑回退到模型通用知识并明确标注来源）；
   * - 本地主人显式设为 true 时，本地 0 命中即停止，不调用模型生成回答。
   */
  strict_grounding?: boolean;
}

export interface ExecutionBudget {
  model_tier: ModelTier;
  max_steps: number;
  max_input_tokens: number;
  max_output_tokens: number;
  timeout_ms: number;
}

export interface RouteDecision {
  route: RouteKind;
  reason: string;
  planner: PlannerKind;
  needs_web: boolean;
  budget: ExecutionBudget;
}

// ---------- 2. 文件清单、证据、画像与变化 ----------

export interface FileRecord {
  file_id: string;
  doc_id: string;
  workspace_id: string;
  rel_path: string;
  mime: string;
  size_bytes: number;
  content_hash: string;
  processing_depth: ProcessingDepth;
  visibility: string;
  index_state: IndexState;
  source_updated_at: string | null;
  indexed_at: string | null;
  error_message: string | null;
}

export interface EvidenceLocator {
  workspace_id?: string | null;
  path?: string | null;
  start_line?: number | null;
  end_line?: number | null;
  url?: string | null;
}

export interface ScoreBreakdown {
  fused_score: number;
  lexical_rank?: number;
  vector_score?: number;
  rerank_score?: number;
  quality_weight?: number;
}

export interface Evidence {
  evidence_id: string;
  doc_id: string;
  source_type: EvidenceSourceType;
  source_id: string;
  title: string;
  locator: EvidenceLocator;
  text: string;
  content_version: string;
  visibility: string;
  score?: number | null;
  heading?: string;
  context_before?: string;
  context_after?: string;
  context_start_line?: number;
  context_end_line?: number;
  score_breakdown?: ScoreBreakdown;
}

export interface CorpusTheme {
  name: string;
  evidence_doc_ids: string[];
  confidence: number;
}

export interface StyleObservation {
  claim: string;
  evidence_doc_ids: string[];
}

export interface CorpusProfile {
  scope: string;
  workspace_id: string;
  profile_version: string;
  source_snapshot: string;
  state: ProfileState;
  summary: string;
  themes: CorpusTheme[];
  style_observations: StyleObservation[];
  representative_doc_ids: string[];
  generated_at: string;
  generator_model: string;
  visibility: string;
}

export interface ChangeRecord {
  change_id: string;
  workspace_id: string;
  file_id: string;
  rel_path: string;
  change_type: ChangeType;
  old_hash: string | null;
  new_hash: string | null;
  source_time: string | null;
  detected_at: string;
  visibility: string;
}

export interface UserProfileEvidence {
  source_session_id: string;
  excerpt: string;
}

export interface UserProfileEntryMeta {
  alias_from?: string;
  alias_to?: string;
  dimension?: string;
}

export interface UserProfileEntry {
  entry_id: string;
  user_id: string;
  scope: string;
  category: UserProfileCategory;
  key: string;
  /** 可选：人类可读展示标题（例如 `周报 → 每周进度记录` 或手动偏好的短名称）。 */
  label?: string;
  value: string;
  status: UserProfileStatus;
  origin: UserProfileOrigin;
  confidence: number;
  evidence: UserProfileEvidence;
  /** 跨轮/跨会话累计命中次数（默认 1）。 */
  observation_count?: number;
  /** 观察到该偏好的去重会话 ID 列表（最多保留最近 12 条）。 */
  session_ids?: string[];
  /** 最近一次被观察/强化的 ISO 时间戳。 */
  last_seen_at?: string;
  /** 手动钉选标记：永远锁定在提示词注入预算顶部，不受时间衰减影响。 */
  pinned?: boolean;
  /** 规范化语义指纹，用于跨键去重与永久忽略墓碑匹配。 */
  fingerprint?: string;
  /** 若本条目是对既有偏好的演进/反转建议，记录被替代条目的 entry_id。 */
  supersedes_entry_id?: string;
  /** 被驳回/永久忽略的时间戳。 */
  rejected_at?: string;
  /** 结构化元信息（术语映射或互斥维度标记）。 */
  meta?: UserProfileEntryMeta;
  created_at: string;
  updated_at: string;
  visibility: "owner-private";
}

export interface RejectedProfileTombstone {
  fingerprint: string;
  scope: string;
  category: UserProfileCategory;
  key: string;
  normalized_tokens: string[];
  rejected_at: string;
  entry_id?: string;
  source_value?: string;
}

/** Admin HTTP only. The core persists the owner profile as one opaque document. */
export interface ProfileScenario {
  scope: string;
  label: string;
  keywords: string[];
  custom: boolean;
  /** Owner review only. Never part of the task context or an export. */
  suggestion?: { conversations: number; documents: number; drafts: number };
}

export type ScenarioChange =
  | { action: "create"; label: string; keywords?: string[] }
  | { action: "update"; scope: string; label: string; keywords?: string[] }
  | { action: "accept"; scope: string; label?: string; keywords?: string[] }
  | { action: "dismiss"; scope: string }
  | { action: "delete"; scope: string };

export interface UserProfileExport {
  schema_version: "savalet.user_profile.v1";
  exported_at: string;
  user_id: string;
  scope_filter: string[];
  include_drafts: boolean;
  entries: UserProfileEntry[];
  markdown_snippet: string;
}

// ---------- 3. 工具、权限与回答 ----------

export interface ToolCall {
  call_id: string;
  tool_name: string;
  arguments: Record<string, unknown>;
  /** Reason why the model's tool arguments could not be parsed. */
  arguments_parse_error?: string;
}

export interface PolicyDecision {
  allowed: boolean;
  reason_code: PolicyReasonCode;
  policy_version: string;
  approval_prompt?: string;
}

export interface ToolResult {
  call_id: string;
  status: ToolStatus;
  content: Record<string, unknown>;
  evidence_ids: string[];
  truncated: boolean;
  next_cursor?: string;
}

export interface AnswerUsage {
  model_calls: number;
  model_tier: ModelTier;
  input_tokens: number;
  output_tokens: number;
  cached_tokens: number;
  latency_ms: number;
}

export interface EvidenceSummary {
  evidence_id: string;
  doc_id: string;
  source_type: EvidenceSourceType;
  title: string;
  excerpt: string;
  locator: EvidenceLocator;
  visibility: string;
  score?: number;
}

export interface TraceStep {
  call_id: string;
  tool_name: string;
  label: string;
  summary: string;
  status: "running" | ToolStatus;
  duration_ms?: number;
  result_summary?: string;
  preview?: string;
}

export type ExecutionTraceEvent =
  | { type: "route"; route: RouteKind; reason: string; model_tier: ModelTier }
  | { type: "thinking_delta"; text: string }
  | { type: "thinking_done"; text: string; duration_ms: number }
  | {
      type: "tool_start";
      call_id: string;
      tool_name: string;
      label: string;
      summary: string;
    }
  | {
      type: "tool_end";
      call_id: string;
      tool_name: string;
      label: string;
      status: ToolStatus;
      duration_ms: number;
      result_summary: string;
      preview?: string;
    }
  | { type: "text_delta"; text: string };

export interface EvidenceCalibration {
  level: "strong" | "weak" | "none";
  top_score?: number;
  matched_docs: number;
  reason: string;
}

export interface Answer {
  text: string;
  route: RouteKind;
  interaction_mode?: InteractionMode;
  escalated_to_work?: boolean;
  escalation_reason?: string;
  evidence_ids: string[];
  /** 可选：经终审校验且脱敏后的证据摘要，供 WebUI 悬停预览与证据抽屉使用。 */
  evidences?: EvidenceSummary[];
  calibration?: EvidenceCalibration;
  /** 可选：模型思考过程（如 DeepSeek reasoning_content），脱敏后供前端折叠展示。 */
  reasoning?: string;
  /** 可选：本次回答执行的检索/工具步骤轨迹，供前端时间线展示。 */
  trace?: TraceStep[];
  content_version: string;
  warnings: string[];
  usage: AnswerUsage;
}

export interface PluginHookSpec {
  event: string;
  matcher: string;
  priority: number;
}

export interface PluginManifest {
  id: string;
  version: string;
  provides: {
    routes: RouteKind[];
    tools: string[];
  };
  requires: {
    services: string[];
  };
  hooks: PluginHookSpec[];
}

// ---------- 4. Rust savaletd Local IPC v1 接口 ----------

export interface HealthResult {
  version: string;
  workspaces_ready: number;
  index_queue_depth: number;
}

/** Process-local activity counters. Chunk counts describe the current batch only. */
export interface IndexActivity {
  jobs: Array<{
    id: number;
    started_at: string;
    finished_at?: string;
    files_done: number;
    files_total: number;
    embedding: boolean;
    chunks_done: number;
    chunks_total: number;
    issue?: "failed_files" | "incomplete_vectors";
  }>;
}

export interface WorkspaceScanParams {
  workspace_id: string;
  mode: ScanMode;
  /** Omit for a deliberate manual scan. Background scans respect auto_update. */
  background?: boolean;
}

/** A freeze suspends, but never overwrites, auto_update. */
export interface WorkspaceActivity {
  workspace_id: string;
  frozen: boolean;
  auto_update: boolean;
}

export interface WorkspaceActivityParams { workspace_id?: string }
export interface WorkspaceActivityResult { workspaces: WorkspaceActivity[] }
export interface WorkspaceSetActivityParams {
  workspace_id: string;
  frozen?: boolean;
  auto_update?: boolean;
}

export interface WorkspaceScanResult {
  scanned_files: number;
  changes_count: number;
  dirty_dirs: string[];
}

export interface CatalogFilters {
  processing_depth?: ProcessingDepth;
  index_state?: IndexState;
  path_prefix?: string;
  /** Literal substring of the relative path, before counting or pagination. */
  name_contains?: string;
  extension?: string;
}

export interface CatalogSetExcludedParams {
  visible_scopes: string[];
  workspace_id: string;
  file_id: string;
  doc_id: string;
  rel_path: string;
  excluded: boolean;
}

export interface CatalogSetExcludedResult {
  excluded: boolean;
  in_catalog: boolean;
}

export interface CatalogListParams {
  visible_scopes: string[];
  workspace_id?: string;
  filters?: CatalogFilters;
  limit: number;
  offset: number;
}

export interface CatalogListResult {
  files: FileRecord[];
  total: number;
}

export type CatalogOriginalParams = {
  workspace_id: string;
  visible_scopes: string[];
  verify_hash?: string;
} & ({ doc_id: string; path?: never } | { path: string; doc_id?: never });
export interface CatalogOriginalResult {
  file: FileRecord;
  bytes_base64: string | null;
}

export interface CatalogSummaryParams {
  visible_scopes: string[];
  workspace_id?: string;
  include_snapshot?: boolean;
}

export interface CatalogCount {
  workspace_id: string;
  visibility: string;
  file_count: number;
  indexed_count: number;
}

export interface CatalogSummary {
  workspaces: CatalogCount[];
  source_snapshot?: string;
}

export interface ChangesRecentParams {
  visible_scopes: string[];
  workspace_id?: string;
  since?: string;
  until?: string;
  change_type?: ChangeType;
  extension?: string;
  include_total?: boolean;
  limit: number;
}

export interface ChangesRecentResult {
  changes: ChangeRecord[];
  pending_count: number;
  total?: number;
  file_count?: number;
}

export interface ChunkingConfig {
  smart_chunk: boolean;
  chunk_size_chars: number;
  chunk_overlap_chars: number;
  chunk_separator: string;
  max_lines_per_chunk?: number;
}

export interface SearchDiagnostics {
  effective_mode: SearchMode;
  lexical_hits: number;
  vector_hits: number;
  vector_available: boolean;
  elapsed_ms: number;
}

/** Trusted local defaults shared by Chat, Work, MCP and CLI. Not tool arguments. */
export interface RetrievalPreferences {
  parent_child_enabled?: boolean;
  preference_embedding_enabled?: boolean;
  adjacent_chunks?: number;
}

export interface IndexSearchParams {
  /** Exact relative index key or basename within the authorized partition. */
  source_path?: string;
  /** Rank sections and their constituent passages alongside global hits. Off by default. */
  parent_child_enabled?: boolean;
  visible_scopes: string[];
  workspace_id?: string;
  query: string;
  mode: SearchMode;
  top_k: number;
  adjacent_chunks?: number;
  rrf_vector_weight?: number;
  vector_min_score?: number;
  max_chunks_per_doc?: number;
  include_diagnostics?: boolean;
}

export interface IndexSearchResult {
  hits: Evidence[];
  diagnostics?: SearchDiagnostics;
}

export interface WorkspaceIndexOverride {
  workspace_id: string;
  embed_enabled?: boolean | null;
  chunking?: ChunkingConfig | null;
}

/** Launcher supplied model coordinates. IPC never carries a key or a new network address. */
export type EmbeddingRuntime =
  | { mode: "disabled" }
  | { mode: "hashing"; dimensions: number }
  | { mode: "bridge"; dimensions: number; space_id: string; local: boolean };

export interface EmbeddingStatusParams {
  visible_scopes: string[];
  workspace_id?: string;
}

export interface WorkspaceVectorCounts {
  workspace_id: string;
  visibility: string;
  compatible: number;
  unmarked: number;
  different: number;
}

export interface EmbeddingStatus {
  /** Absent when an independently started bridge has not supplied its identity yet. */
  runtime?: EmbeddingRuntime;
  workspaces: WorkspaceVectorCounts[];
}

export interface IndexConfigureParams {
  chunking?: ChunkingConfig;
  workspace_overrides?: WorkspaceIndexOverride[];
  embedding?: EmbeddingRuntime;
}

export interface IndexConfigureResult {
  ok: boolean;
  applied_workspaces: number;
  embedding?: EmbeddingRuntime;
}

export interface IndexSliceParams {
  visible_scopes: string[];
  workspace_id?: string;
  doc_id: string;
  start_line: number;
  end_line: number;
}

export interface IndexSliceResult {
  evidence: Evidence;
  total_lines?: number;
  truncated: boolean;
  next_cursor?: string;
}

export interface SecurityCheckPathParams {
  visible_scopes: string[];
  workspace_id: string;
  rel_path: string;
  op: PathOperation;
}

export interface SecurityCheckPathResult {
  allowed: boolean;
  resolved_rel_path?: string;
  reason_code: PolicyReasonCode;
}

export interface WorkspaceRegisterParams {
  workspace_id: string;
  root_path: string;
  visibility: string;
  default_depth: ProcessingDepth;
  allow_owner_write: boolean;
}

export interface WorkspaceRegisterResult {
  workspace_id: string;
  scanned_files: number;
  changes_count: number;
}

export interface WorkspaceUnregisterParams {
  workspace_id: string;
}

export interface WorkspaceUnregisterResult {
  workspace_id: string;
  removed_files: number;
}

export interface WorkspaceListDirParams {
  visible_scopes: string[];
  workspace_id: string;
  rel_dir?: string;
  limit?: number;
}

export interface WorkspaceListDirResult {
  workspace_id: string;
  rel_dir: string;
  entries: Array<{ rel_path: string; name: string; kind: "file" | "dir"; size_bytes: number }>;
  truncated: boolean;
}

export interface FilesystemErrorDetail {
  stage: string;
  syscall?: string;
  code?: string;
  errno?: number;
  message?: string;
}

export interface SavaletdClient {
  health(): Promise<HealthResult>;
  /** Live IPC only. An offline catalog has no authoritative activity information. */
  indexActivity?(): Promise<IndexActivity>;
  scanWorkspace(params: WorkspaceScanParams): Promise<WorkspaceScanResult>;
  workspaceActivity?(params: WorkspaceActivityParams): Promise<WorkspaceActivityResult>;
  setWorkspaceActivity?(params: WorkspaceSetActivityParams): Promise<WorkspaceActivity>;
  registerWorkspace?(params: WorkspaceRegisterParams): Promise<WorkspaceRegisterResult>;
  unregisterWorkspace?(params: WorkspaceUnregisterParams): Promise<WorkspaceUnregisterResult>;
  configureIndex?(params: IndexConfigureParams): Promise<IndexConfigureResult>;
  embeddingStatus?(params: EmbeddingStatusParams): Promise<EmbeddingStatus>;
  setCatalogExcluded?(params: CatalogSetExcludedParams): Promise<CatalogSetExcludedResult>;
  listCatalog(params: CatalogListParams, signal?: AbortSignal): Promise<CatalogListResult>;
  /** Only the live daemon can resolve and authorize original bytes. */
  readOriginal?(params: CatalogOriginalParams, signal?: AbortSignal): Promise<CatalogOriginalResult>;
  catalogSummary?(params: CatalogSummaryParams): Promise<CatalogSummary>;
  listDir?(params: WorkspaceListDirParams): Promise<WorkspaceListDirResult>;
  recentChanges(params: ChangesRecentParams): Promise<ChangesRecentResult>;
  searchIndex(params: IndexSearchParams, signal?: AbortSignal): Promise<IndexSearchResult>;
  sliceDocument(params: IndexSliceParams, signal?: AbortSignal): Promise<IndexSliceResult>;
  /** Local cancellation only. Never include the signal in an IPC payload. */
  getOutline?(params: IndexOutlineParams, signal?: AbortSignal): Promise<IndexOutlineResult>;
  checkPath(params: SecurityCheckPathParams): Promise<SecurityCheckPathResult>;
}

// ---------- 5. 第三波次：双版本自动鉴权与跨 Harness 高效协作 ----------

export type DeploymentMode = "local" | "server";

export type AuthMethod = "none" | "local_auto" | "session_cookie" | "bearer_token";

export interface AuthSessionState {
  deployment_mode: DeploymentMode;
  authenticated: boolean;
  role: ViewerRole;
  auth_method: AuthMethod;
  can_login_with_token: boolean;
  can_logout: boolean;
}

export interface ContextBriefRequest {
  query: string;
  workspace_id?: string;
  /** Optional exact file name or workspace-relative index key, never a filesystem grant. */
  source_path?: string;
  domain?: string;
  include_profile?: boolean;
  max_evidence?: number;
  max_chars?: number;
  mode?: SearchMode;
}

/** 仅本地主人可见的发现页。反馈不授予写入工作区或画像的权限。 */
export type DiscoverySource = "arxiv" | "hackernews" | "github" | "cloudflare" | "huggingface"
  | "simon" | "jvns" | "rust" | "go" | "mozilla"
  | "aas" | "hplpb" | "geophysics" | "scau" | "scnu" | "meituan" | "zhangxinxu" | "oschina" | "sspai";
export interface DiscoveryTranslation {
  title: string;
  summary: string;
}
export interface DiscoveryPaper {
  blog?: { source: Exclude<DiscoverySource, "arxiv">; name: string; url: string; discussion_url?: string };
  translation?: DiscoveryTranslation;
  id: string;
  title: string;
  summary: string;
  authors: string[];
  published: string;
}
export type DiscoveryMark = "saved" | "hidden" | "none";
/** Owner-only console preference. Choosing an engine never requests a translation. */
export type DiscoveryTranslationMode = "local" | "llm";
export type DiscoveryAction =
  | { action: "translation_mode"; mode: DiscoveryTranslationMode }
  | { action: "settings"; topics: string[]; daily: boolean; blogs?: boolean; sources?: DiscoverySource[]; show_suggestions?: boolean;
      use_feedback?: boolean; tracking_workspace?: string | null }
  | { action: "refresh" }
  | { action: "mark"; id: string; mark: DiscoveryMark };
export type DiscoveryEntry = DiscoveryPaper & {
  matches: string[];
  mark: DiscoveryMark;
  interest?: number;
  feedback?: "saved" | "hidden";
  follow_up?: { title: string; date: string };
};
export interface DiscoveryState {
  interests_unavailable?: boolean;
  use_feedback?: boolean;
  tracking_workspace?: string | null;
  tracking_options?: { id: string; name: string }[];
  tracking?: { status: "ready" | "frozen" | "unavailable"; checked: number; truncated?: boolean };
  translation_mode?: DiscoveryTranslationMode;
  sources: DiscoverySource[];
  source_options: { id: DiscoverySource; name: string }[];
  show_suggestions: boolean;
  configured: boolean;
  other: DiscoveryEntry[];
  blogs?: boolean;
  unavailable_sources?: string[];
  topics: string[];
  daily: boolean;
  checked_at: string | null;
  issue: "limited" | "unavailable" | "empty" | "disabled" | null;
  suggestions: string[];
  papers: DiscoveryEntry[];
}

export interface ContextBriefResponse {
  schema_version: "savalet.context_brief.v1";
  query: string;
  scopes_used: string[];
  evidences: EvidenceSummary[];
  /** 可选：命中文档关联的已生效知识批注（含内容哈希漂移状态）。 */
  annotations?: EnrichedDocumentAnnotation[];
  user_profile_markdown?: string;
  truncated: boolean;
  estimated_tokens: number;
  rendered_markdown: string;
}

export interface ProfileDraftProposalInput {
  scope: string;
  category: UserProfileCategory;
  key: string;
  value: string;
  source_session_id: string;
  excerpt: string;
  confidence?: number;
}

// ---------- 6. 知识库分区与分组（借鉴 dsh-knowledge） ----------

export interface KnowledgeGroup {
  id: string;
  name: string;
  description?: string;
  created_at: string;
  updated_at: string;
}

export interface PartitionRoot {
  workspace_id: string;
  name: string;
  path: string;
  allow_owner_write: boolean;
  added_at: string;
}

/** 分区级 RAG 独立覆盖配置（未设置的字段自动继承全局设置）。 */
export interface PartitionRagOverrides {
  /** 是否参与未限定分区时的默认全局检索（默认 true；false 表示仅手动选中该分区时查）。 */
  include_in_default_search?: boolean;
  /** 分区级向量化开关：`false` 仅建 FTS5 词法索引，`true` 强制开启，未设置跟随工作区默认。 */
  embed_enabled?: boolean;
  top_k?: number;
  adjacent_chunks?: number;
  search_mode?: SearchMode;
  rrf_vector_weight?: number;
  vector_min_score?: number;
  max_chunks_per_doc?: number;
  rerank_enabled?: boolean;
  smart_chunk?: boolean;
  chunk_size_chars?: number;
  chunk_overlap_chars?: number;
  chunk_separator?: string;
}

export interface KnowledgePartition {
  id: string;
  name: string;
  description?: string;
  scope: string;
  /** 所属分组 ID；null 表示未分组。分组纯作组织展示，不影响权限与检索。 */
  group_id: string | null;
  protected?: boolean;
  roots: PartitionRoot[];
  rag_overrides?: PartitionRagOverrides;
  created_at: string;
  updated_at: string;
}

export interface KnowledgeOrganization {
  schema_version: "savalet.knowledge_org.v1";
  groups: KnowledgeGroup[];
  partitions: KnowledgePartition[];
}

// ---------- 7. 径向层次知识地图（Knowledge Atlas / D022） ----------

export type AtlasViewMode = "semantic" | "structure" | "hybrid";
export type AtlasNodeKind = "center" | "domain" | "topic" | "document" | "tag";
export type AtlasEdgeKind = "hierarchy" | "tag";
export type AtlasAudience = "owner" | "public";
export type AtlasCompilerMode = "llm_semantic" | "deterministic_semantic" | "structure";
export type AtlasClassificationState = "semantic" | "heuristic" | "pending";

export interface AtlasNode {
  id: string;
  kind: AtlasNodeKind;
  /** 同心圆层级：0=圆心，1=一级领域/分区，2=二级专题/目录，3=具体文档，4=交叉标签。 */
  ring: 0 | 1 | 2 | 3 | 4;
  label: string;
  /** 若经过主人手动重命名，保留原始自动归纳名供恢复。 */
  original_label?: string;
  summary?: string;
  parent_id: string | null;
  /** 该节点或子树包含的文档总数。 */
  doc_count: number;
  /** 相对视觉权重（用于节点半径与扇角分配）。 */
  weight: number;
  pinned: boolean;
  renamed?: boolean;
  recently_active?: boolean;
  /** L3 文档元信息（仅包含相对路径，绝不泄露本机绝对路径）。 */
  doc_id?: string;
  workspace_id?: string;
  partition_id?: string;
  partition_name?: string;
  rel_path?: string;
  mime?: string;
  size_bytes?: number;
  source_updated_at?: string | null;
  tags?: string[];
  classification_state?: AtlasClassificationState;
}

export interface AtlasEdge {
  id: string;
  source: string;
  target: string;
  kind: AtlasEdgeKind;
  weight: number;
}

export interface AtlasPartitionOption {
  id: string;
  name: string;
  scope: string;
  doc_count: number;
  is_public: boolean;
}

export interface AtlasSyncStatus {
  compiling: boolean;
  compiler: AtlasCompilerMode;
  degraded: boolean;
  degraded_reason?: string;
  pending_docs: number;
  last_compiled_at: string | null;
  source_snapshot: string;
}

export interface AtlasStats {
  total_docs: number;
  visible_docs: number;
  domains: number;
  topics: number;
  tags: number;
  pinned: number;
  recently_active_docs: number;
}

export interface AtlasGraph {
  schema_version: "savalet.knowledge_atlas.v1";
  audience: AtlasAudience;
  readonly: boolean;
  mode: AtlasViewMode;
  /** null 表示跨全部分区聚合；非空表示按单个分区聚合。 */
  partition_id: string | null;
  partition_name: string;
  center_id: string;
  generated_at: string;
  sync: AtlasSyncStatus;
  stats: AtlasStats;
  partitions: AtlasPartitionOption[];
  nodes: AtlasNode[];
  edges: AtlasEdge[];
}

export interface AtlasNodeOverride {
  node_id: string;
  custom_label?: string;
  pinned?: boolean;
  /** 主题类节点的核心文档指纹锚点，用于全量重归纳后无损迁回重命名与钉选。 */
  anchor_doc_ids?: string[];
  updated_at: string;
}

export interface AtlasNodePatchInput {
  custom_label?: string | null;
  pinned?: boolean;
}

// ---------- 8. 分层文档导航（L0 概览 → L1 章节树 → L2 行号切片 / D023） ----------

export type OutlineSourceKind = "markdown" | "paper" | "code" | "text";
export type OutlineSummarySource = "deterministic" | "llm";

export interface DocumentOutlineNode {
  node_id: string;
  /** 层级深度：1 为顶层章节/一级符号，最大 6。 */
  level: number;
  title: string;
  /** 层级面包屑路径，如 `2. Method > 2.1 Attention`。 */
  heading_path: string;
  /** 1 基起始行号（包含）。 */
  start_line: number;
  /** 1 基结束行号（包含）。 */
  end_line: number;
  char_count: number;
  /** 0-LLM 确定性首句预览。 */
  preview: string;
  /** 可选：启用快模型摘要后生成的 L1 章节一句话摘要。 */
  summary?: string;
  summary_source?: OutlineSummarySource;
}

export interface DocumentOutline {
  schema_version: "savalet.outline.v1";
  doc_id: string;
  file_id: string;
  workspace_id: string;
  rel_path: string;
  title: string;
  mime: string;
  visibility: string;
  content_hash: string;
  total_lines: number;
  total_chars: number;
  /** Set if the bounded outline covers only a prefix of a longer document. */
  next_line?: number;
  source_kind: OutlineSourceKind;
  l0_summary: string;
  summary_source: OutlineSummarySource;
  generated_at: string;
  nodes: DocumentOutlineNode[];
}

export interface IndexOutlineParams {
  visible_scopes: string[];
  workspace_id?: string;
  doc_id: string;
  max_depth?: number;
  max_nodes?: number;
}

export interface IndexOutlineResult {
  outline: DocumentOutline;
}

// ---------- 9. 跨 Agent 独立知识批注层与漂移检测（D024） ----------

export type AnnotationKind = "insight" | "pitfall" | "summary" | "correction" | "todo";
export type AnnotationStatus = "draft" | "active" | "rejected" | "archived";
export type AnnotationOrigin = "owner" | "agent_draft" | "agent_auto";
export type AnnotationDriftStatus = "fresh" | "stale" | "orphaned";
export type AnnotationVisibility = "owner-private" | "blog-public";

export interface DocumentAnnotation {
  annotation_id: string;
  doc_id: string;
  workspace_id: string;
  rel_path: string;
  scope: string;
  visibility: AnnotationVisibility;
  anchor_start_line: number | null;
  anchor_end_line: number | null;
  anchor_heading: string | null;
  source_content_hash: string;
  kind: AnnotationKind;
  title: string;
  body: string;
  tags: string[];
  status: AnnotationStatus;
  origin: AnnotationOrigin;
  source_agent: string;
  created_at: string;
  updated_at: string;
  verified_at: string | null;
}

export interface EnrichedDocumentAnnotation extends DocumentAnnotation {
  drift_status: AnnotationDriftStatus;
  current_content_hash: string | null;
}

export interface AnnotationProposalInput {
  doc_id: string;
  workspace_id: string;
  rel_path: string;
  scope: string;
  source_content_hash: string;
  kind?: AnnotationKind;
  title: string;
  body: string;
  tags?: string[];
  anchor_start_line?: number | null;
  anchor_end_line?: number | null;
  anchor_heading?: string | null;
  source_agent?: string;
  visibility?: AnnotationVisibility;
}
