/** WebUI 使用的数据结构，字段与服务端契约保持一致。 */

export type AuthMethod = "none" | "local_auto" | "session_cookie" | "bearer_token";
export type DeploymentMode = "local" | "server";
export type AuthMode = DeploymentMode | "legacy" | "offline";
export type ViewerRole = "guest" | "owner";

export interface AuthSessionState {
  deployment_mode: DeploymentMode;
  authenticated: boolean;
  role: ViewerRole;
  auth_method: AuthMethod;
  can_login_with_token: boolean;
  can_logout: boolean;
}

export interface HealthPayload {
  status?: string;
  deployment_mode?: DeploymentMode;
  desktop_host?: boolean;
  conpty_build?: number;
  ipc?: {
    ok?: boolean;
    version?: string;
    workspaces_ready?: number;
    index_queue_depth?: number;
  };
  llm?: { configured?: boolean; fast_model?: string; main_model?: string };
  embedding?: { provider?: string; model?: string; dimensions?: number };
  workspaces_count?: number;
  plugins?: { id: string; enabled: boolean }[];
}

export interface AnswerUsage {
  model_calls?: number;
  model_tier?: string;
  input_tokens?: number;
  output_tokens?: number;
  cached_tokens?: number;
  latency_ms?: number;
}

export interface EvidenceLocator {
  workspace_id?: string | null;
  path?: string | null;
  start_line?: number | null;
  end_line?: number | null;
  url?: string | null;
}

export interface EvidenceSummary {
  evidence_id: string;
  doc_id?: string;
  source_type?: string;
  title?: string;
  excerpt?: string;
  locator?: EvidenceLocator;
  visibility?: string;
  score?: number;
}

export type TraceStepStatus = "running" | "success" | "denied" | "failed" | "pending_approval" | "cancelled";

/** 与 `@savalet/contracts` 中 `TraceStep` 对齐的助手执行轨迹步骤。 */
export interface TraceStep {
  call_id: string;
  tool_name: string;
  label: string;
  summary: string;
  status: TraceStepStatus;
  duration_ms?: number;
  result_summary?: string;
  preview?: string;
}

export interface EvidenceCalibration {
  level: "strong" | "weak" | "none";
  top_score?: number;
  matched_docs: number;
  reason: string;
}

export type ChatFeedbackReason =
  | "wrong_understanding"
  | "outdated_source"
  | "missed_retrieval"
  | "style_or_term";

export interface ChatFeedbackItem {
  feedback_id: string;
  session_id: string;
  message_id: string;
  reason: ChatFeedbackReason;
  note: string;
  query: string;
  doc_id?: string;
  rel_path?: string;
  evidence_ids: string[];
  routed_to: "annotation" | "profile" | "recall_miss";
  routed_id?: string;
  created_at: string;
}

export interface ChatFeedbackListPayload {
  items: ChatFeedbackItem[];
  stats: {
    total: number;
    missed_retrieval: number;
    annotation_created: number;
    profile_drafted: number;
  };
}

export interface AnswerPayload {
  calibration?: EvidenceCalibration;
  text?: string;
  route?: string;
  interaction_mode?: ChatInteractionMode;
  escalated_to_work?: boolean;
  escalation_reason?: string;
  evidence_ids?: string[];
  evidences?: EvidenceSummary[];
  /** 模型思考过程（脱敏后），供前端折叠展示。 */
  reasoning?: string;
  /** 本次回答的检索/工具步骤轨迹。 */
  trace?: TraceStep[];
  warnings?: string[];
  usage?: AnswerUsage;
  /** 本轮实时捕捉到的偏好草稿提示（仅主人可见）。 */
  profile_hints?: ProfileHint[];
}

export interface ChatMessage {
  pdfSources?: PdfSource[];
  workTaskId?: string;
  nextFile?: { workspace_id: string; rel_path: string };
  calibration?: EvidenceCalibration;
  id: string;
  role: "user" | "assistant";
  text: string;
  /** 消息创建时间（ISO 字符串），用于左侧轮次预览卡展示。 */
  createdAt?: string;
  streaming?: boolean;
  route?: string;
  usage?: AnswerUsage | null;
  evidenceIds: string[];
  evidences: EvidenceSummary[];
  warnings: string[];
  error?: string;
  /** 流式思考内容；与最终 `answer.reasoning` 合并展示。 */
  thinking?: string;
  /** 思考开始时间戳（毫秒），用于实时计时。 */
  thinkingStartedAt?: number | null;
  /** 服务端报告的思考耗时。 */
  thinkingDurationMs?: number | null;
  /** 工具调用时间线。 */
  trace?: TraceStep[];
  /** 路由原因，展示在角标 tooltip 中。 */
  routeReason?: string;
  /** 本次回答使用的模型档位。 */
  modelTier?: string;
  /** 本轮交互模式（Chat 对话 / Work 工作）。 */
  interactionMode?: ChatInteractionMode;
  /** 本轮是否由 Chat 自动临时升档至 Work 执行。 */
  escalatedToWork?: boolean;
  /** 临时升档至 Work 的原因说明。 */
  escalationReason?: string;
  /** 对话中捕捉到的轻量偏好建议（仅主人展示，可一键采纳或忽略）。 */
  profileHints?: ProfileHint[];
}

export interface FolderActivity {
  frozen?: boolean;
  auto_update?: boolean;
  activity_error?: "unsupported" | "unavailable";
}

export interface WorkspaceInfo extends FolderActivity {
  id: string;
  name: string;
  visibility: string;
  default_depth?: string;
  allow_owner_write?: boolean;
  is_default_notes?: boolean;
  root_path?: string;
  path?: string;
}

export interface DefaultNotesWorkspaceInfo {
  workspace_id: string;
  name: string;
  path: string;
  resolved_path: string;
  default_path: string;
  is_custom: boolean;
  exists: boolean;
  editable: boolean;
}

export type IndexState = "pending" | "indexed" | "skipped" | "failed" | "deleted";

/** 本机文件夹选择器结果：可能被取消，或当前桌面环境不支持原生对话框。 */
export interface FolderPickResult {
  path: string;
  name: string;
  cancelled: boolean;
  unavailable: boolean;
  message: string;
}

/** 知识库文件清单条目（`GET /api/admin/catalog`）。 */
export interface CatalogFile {
  file_id?: string;
  doc_id: string;
  workspace_id: string;
  rel_path: string;
  mime?: string;
  size_bytes?: number;
  processing_depth?: string;
  visibility?: string;
  index_state: IndexState | string;
  source_updated_at?: string | null;
  indexed_at?: string | null;
  error_message?: string | null;
}

export interface CatalogResult {
  files: CatalogFile[];
  total: number;
}

/** 文档切片响应（`GET /api/admin/document`）。 */
export interface DocumentSlice {
  doc_id: string;
  content_version?: string;
  text: string;
  start_line: number;
  end_line: number;
  next_cursor?: string;
  truncated?: boolean;
  title?: string;
  rel_path?: string;
  workspace_id?: string;
}

export type UserProfileCategory =
  | "terminology"
  | "domain_context"
  | "communication"
  | "coding_style"
  | "interest"
  | "workflow"
  | "constraint";

export interface ProfileEntryMeta {
  alias_from?: string;
  alias_to?: string;
  dimension?: string;
}

export interface ProfilePromptBudget {
  used_chars: number;
  budget_chars: number;
  injected_count: number;
}

export interface ProfileHint {
  entry_id: string;
  category: string;
  label?: string;
  value: string;
}

export interface ProfileEntry {
  entry_id: string;
  scope: string;
  category: UserProfileCategory | string;
  key: string;
  label?: string;
  value: string;
  status: "active" | "draft" | "rejected";
  confidence?: number;
  origin?: "explicit" | "inferred" | string;
  pinned?: boolean;
  observation_count?: number;
  session_ids?: string[];
  last_seen_at?: string;
  rejected_at?: string;
  supersedes_entry_id?: string;
  meta?: ProfileEntryMeta;
  evidence?: { source_session_id?: string; excerpt?: string };
  created_at?: string;
  updated_at?: string;
}

/** 主人手动新增的显式偏好（前端表单输入，`key` 可省略由服务端自动生成）。 */
export interface ManualProfileInput {
  scope?: string;
  category: UserProfileCategory | string;
  key?: string;
  label?: string;
  value: string;
  pinned?: boolean;
  meta?: ProfileEntryMeta;
  status?: "active" | "draft";
}

/** 修改已有画像条目的增量补丁（`PATCH /api/admin/profile/:entry_id`）。 */
export interface ProfileEntryPatch {
  scope?: string;
  category?: UserProfileCategory | string;
  label?: string | null;
  value?: string;
  pinned?: boolean;
  meta?: ProfileEntryMeta | null;
  promote_to_explicit?: boolean;
}

export interface ProfileListPayload {
  entries: ProfileEntry[];
  active_count?: number;
  draft_count?: number;
  rejected_count?: number;
  prompt_budget?: ProfilePromptBudget;
}

export interface ApprovalReceipt {
  next_file?: ChatMessage["nextFile"];
  message_id?: string;
  call_id: string;
  tool_name: string;
  status: "success" | "failed" | "cancelled";
  text: string;
  summary: string;
}

export interface PendingApproval {
  call_id?: string;
  tool_name?: string;
  approval_id?: string;
  approval_kind?: string;
  prompt?: string;
  command_preview?: string;
  script_preview?: string;
  script_preview_complete?: boolean;
  expected_sha256?: string;
  arguments?: Record<string, unknown>;
}

export interface ChatStreamStart {
  request_id?: string;
  session_id?: string;
  role?: ViewerRole;
}

export interface WorkTask {
  id: string;
  resume_revision?: string;
  session_id: string;
  goal: string;
  partition_id: string | null;
  workspace_id?: string;
  strict_grounding: boolean;
  attachment_ids: string[];
  stage: "running" | "approval" | "paused" | "verifying" | "completed" | "rolling_back" | "rolled_back" | "conflict";
  plan: ("inspect" | "implement" | "write" | "tests" | "execute" | "verify" | "deliver")[];
  inspected: string[];
  files: string[];
  read_count: number;
  verification: "none" | "bytes" | "passed" | "failed";
  needs_verification: boolean;
  conflict?: string;
  reason?: string;
  requires_auto: boolean;
  can_resume: boolean;
  can_rollback: boolean;
}

export interface ChatStreamDone {
  pdf_sources?: PdfSource[];
  answer?: AnswerPayload;
  work_task?: WorkTask;
  interaction_mode?: ChatInteractionMode;
  escalated_to_work?: boolean;
  escalation_reason?: string;
  approvals?: PendingApproval[];
  profile_hints?: ProfileHint[];
  session_context?: {
    session_id: string;
    title: string;
    assistant_message_id?: string;
    stats: SessionContextStats;
    compacted_checkpoint?: CompactionCheckpoint;
  };
}

export interface ProfileExportPayload {
  markdown_snippet?: string;
  [key: string]: unknown;
}

export type ImportEmbeddingPolicy = "skip_large" | "lexical_only" | "embed_all" | "on_demand";

export interface LargeFilePreviewItem {
  rel_path: string;
  size_bytes: number;
  ext: string;
  estimated_embed_tokens: number;
}

export interface WorkspaceInspectPayload {
  supports_on_demand?: boolean;
  path: string;
  suggested_name: string;
  already_registered: boolean;
  estimated_files: number;
  count_capped: boolean;
  top_entries: string[];
  will_actions: string[];
  total_bytes?: number;
  estimated_embed_tokens?: number;
  large_files?: LargeFilePreviewItem[];
  large_files_count?: number;
  large_file_threshold_mb?: number;
  requires_large_file_confirm?: boolean;
  embedding_mode?: "remote" | "local_bridge" | "local_hash" | "disabled";
  embedding_model?: string;
}

export interface KnowledgeGroup {
  id: string;
  name: string;
  description?: string;
  created_at: string;
  updated_at: string;
}

export type SearchMode = "hybrid" | "lexical" | "vector";
export type DocumentParserProvider = "builtin" | "mineru-local" | "mineru-cloud" | "disabled";

export interface PartitionRagOverrides {
  include_in_default_search?: boolean;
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

export interface PartitionRootInfo extends FolderActivity {
  default_depth?: string;
  resolved_path?: string;
  workspace_id: string;
  name: string;
  path: string;
  allow_owner_write: boolean;
  is_default_notes?: boolean;
  embed_enabled?: boolean;
  embed_default?: boolean;
  added_at: string;
  file_count: number;
  indexed_count: number;
}

export interface KnowledgePartitionInfo {
  id: string;
  name: string;
  description?: string;
  scope: string;
  group_id: string | null;
  protected?: boolean;
  effective_embed_enabled?: boolean;
  rag_overrides?: PartitionRagOverrides;
  file_count: number;
  indexed_count: number;
  roots: PartitionRootInfo[];
  created_at: string;
  updated_at: string;
}

export interface KnowledgeOrgPayload {
  deployment_mode: DeploymentMode;
  can_manage_local: boolean;
  groups: KnowledgeGroup[];
  partitions: KnowledgePartitionInfo[];
}

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogSource = "server" | "savaletd" | "embed-bridge" | "launcher" | "webui";

export interface LogEntry {
  id: string;
  ts: string;
  level: LogLevel;
  source: LogSource;
  event: string;
  message: string;
  request_id?: string;
  meta?: Record<string, unknown>;
}

export interface LogQueryResult {
  entries: LogEntry[];
  total: number;
  log_file: string | null;
}

export interface CompactionCheckpoint {
  checkpoint_id: string;
  created_at: string;
  mode: "auto" | "manual";
  strategy: "llm_structured" | "deterministic_fallback";
  covered_until_index: number;
  covered_turns: number;
  tokens_before: number;
  tokens_after: number;
  summary: string;
  warning?: string;
}

export interface SessionContextStats {
  active_tokens: number;
  threshold_tokens: number;
  usage_ratio: number;
  compaction_count: number;
  covered_messages: number;
  tail_messages: number;
  needs_compaction: boolean;
  latest_checkpoint?: CompactionCheckpoint;
}

export interface PersistedSessionMessage {
  file_receipt?: { workspace_id: string; remaining?: string[] };
  calibration?: EvidenceCalibration;
  id: string;
  role: "user" | "assistant";
  text: string;
  created_at: string;
  route?: string;
  route_reason?: string;
  model_tier?: string;
  reasoning?: string;
  trace?: TraceStep[];
  evidence_ids?: string[];
  evidences?: EvidenceSummary[];
  evidence_refs?: string[];
  warnings?: string[];
  usage?: AnswerUsage;
}

export interface PersistedSession {
  schema_version: "savalet.session.v1";
  session_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  partition_id: string | null;
  auto_compact_tokens: number | null;
  archived?: boolean;
  messages: PersistedSessionMessage[];
  checkpoints: CompactionCheckpoint[];
}

export interface SessionSummaryItem {
  session_id: string;
  title: string;
  created_at: string;
  updated_at: string;
  partition_id: string | null;
  archived?: boolean;
  message_count: number;
  turn_count: number;
  active_tokens: number;
  threshold_tokens: number;
  compaction_count: number;
  preview: string;
}

export interface SessionSettings {
  auto_compact_tokens: number;
  default_partition_id?: string | null;
}

export interface SessionListPayload {
  sessions: SessionSummaryItem[];
  settings: SessionSettings;
  presets: number[];
}

export interface SessionDetailPayload {
  session: PersistedSession;
  stats: SessionContextStats;
  settings?: SessionSettings;
}

export interface SessionCompactPayload {
  compacted: boolean;
  reason?: string;
  checkpoint?: CompactionCheckpoint;
  stats: SessionContextStats;
  session: PersistedSession;
}

export type ChatModelOverride = string;
export type ChatInteractionMode = "chat" | "work";
export type ChatPermissionMode = "controlled_write" | "auto_write" | "read_only";

export type PtyPreset = "shell" | "claude" | "codex" | "opencode" | "agy" | "kimi" | "dsh";

export interface PtySessionInfo {
  session_id: string;
  title: string;
  cwd: string;
  preset: string;
  command: string;
  alive: boolean;
  exit_code?: number | null;
  created_at: string;
}

export interface VerifierConfirmResult {
  approval_receipt?: ApprovalReceipt;
  status: "success" | "failed" | "denied";
  reason_code: string;
  exit_code: number | null;
  timed_out: boolean;
  duration_ms: number;
  stdout: string;
  stderr: string;
  truncated?: boolean;
  command_preview?: string;
}

export type LlmProtocol = "openai" | "anthropic" | "gemini";
export type EmbeddingProtocol = "openai" | "gemini" | "local_hash" | "disabled";

export interface ModelCapabilities {
  reasoning: boolean;
  vision: boolean;
  tools: boolean;
}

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

export type BackgroundModelSlot = "preference_model_id" | "summary_model_id" | "translation_model_id";
export interface LlmRoutingConfig extends Partial<Record<BackgroundModelSlot, string | null>> {
  smart_routing_enabled: boolean;
  fast_model_id: string | null;
  main_model_id: string | null;
  default_model_id: string | null;
}

export interface PublicEmbeddingConfig {
  protocol: EmbeddingProtocol;
  weights_revision?: string;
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

export interface ModelRegistrySnapshot {
  background_revision?: string;
  unavailable_background?: BackgroundModelSlot[];
  providers: PublicModelProvider[];
  llm_models: PublicLlmModel[];
  routing: LlmRoutingConfig;
  embedding: PublicEmbeddingConfig;
  rerank?: PublicRerankConfig;
}

export interface RerankTestResult {
  ok: boolean;
  model_id: string;
  latency_ms: number;
  top_score?: number;
  error_code?: string;
  error_message?: string;
  test_token?: string;
}

export interface RagRetrievalSettings {
  top_k: number;
  adjacent_chunks: number;
  parent_child_enabled?: boolean;
  preference_embedding_enabled?: boolean;
  search_mode: SearchMode;
  rrf_vector_weight: number;
  vector_min_score: number;
  max_chunks_per_doc: number;
  rerank_enabled: boolean;
  outline_llm_summary_enabled?: boolean;
}

export interface RagChunkingSettings {
  smart_chunk: boolean;
  chunk_size_chars: number;
  chunk_overlap_chars: number;
  chunk_separator: string;
  max_lines_per_chunk: number;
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

export interface RagSettingsSnapshot {
  retrieval: RagRetrievalSettings;
  chunking: RagChunkingSettings;
  document_parser: PublicDocumentParserSettings;
  updated_at: string;
}

export interface ScoreBreakdown {
  fused_score: number;
  lexical_rank?: number;
  vector_score?: number;
  rerank_score?: number;
  quality_weight?: number;
}

export interface RecallTestHit {
  evidence_id: string;
  doc_id: string;
  source_type: string;
  source_id: string;
  title: string;
  heading?: string;
  locator: EvidenceLocator;
  text: string;
  context_before?: string;
  context_after?: string;
  context_start_line?: number;
  context_end_line?: number;
  visibility: string;
  score?: number | null;
  score_breakdown?: ScoreBreakdown;
  partition_id?: string;
  partition_name?: string;
  workspace_name?: string;
}

export interface RecallTestDiagnostics {
  effective_mode: SearchMode;
  lexical_hits: number;
  vector_hits: number;
  vector_available: boolean;
  elapsed_ms: number;
}

export interface RecallTestRerankStatus {
  configured: boolean;
  enabled: boolean;
  model: string;
  status: "applied" | "disabled" | "not_needed" | "degraded";
  candidate_count: number;
  elapsed_ms?: number;
  error_code?: string;
  error_message?: string;
}

export interface RecallTestResponse {
  query: string;
  scope_label: string;
  effective_params: RagRetrievalSettings;
  hits: RecallTestHit[];
  diagnostics: RecallTestDiagnostics;
  rerank: RecallTestRerankStatus;
  elapsed_ms: number;
}

export interface LlmTestResult {
  ok: boolean;
  protocol: LlmProtocol;
  model: string;
  latency_ms: number;
  preview?: string;
  error_code?: string;
  error_message?: string;
  test_token?: string;
}

export interface EmbeddingTestResult {
  ok: boolean;
  changes_index?: boolean;
  weights_revision?: string;
  protocol: EmbeddingProtocol;
  model_id: string;
  dimensions: number;
  latency_ms: number;
  error_code?: string;
  error_message?: string;
  test_token?: string;
}

export interface EmbeddingIndexStatus {
  recent_health?: "ok" | "quota" | "missing_key" | "failed";
  updated_at: string;
  applied: boolean | null;
  mode: "disabled" | "hashing" | "bridge";
  workspaces: Array<{ id: string; name: string; compatible: number; different: number; unmarked: number }>;
}

export interface DiscoverModelsResult {
  others?: string[];
  models: string[];
  warning?: string;
}

export type PdfSource = { file_name: string; page?: number; figure?: string; line?: number } &
  ({ attachment_id: string } | { workspace_id: string; doc_id?: string; path: string });
export type AttachWorkspacePdf = (source: PdfSource, hash: string, selection: PdfSelection) => Promise<void>;
export interface PdfSelection {
  page: number;
  figure?: string;
  ocr?: boolean;
  vision?: { protocol: LlmProtocol; base_url: string; model: string };
}
export interface PdfParagraph {
  page: number;
  text: string;
  figure?: string;
  box: { x: number; y: number; width: number; height: number };
}
export interface PdfPage {
  content_hash?: string;
  page: number;
  page_count: number;
  width: number;
  height: number;
  paragraphs: PdfParagraph[];
  figure?: string;
  caption?: PdfParagraph;
  mentions: PdfParagraph[];
  image: { mime: "image/png" | "image/jpeg"; data: string };
  ocr?: string;
}

export interface UploadedAttachment {
  pdf_pages?: number;
  pdf_selection?: PdfSelection;
  attachment_id: string;
  file_name: string;
  mime: string;
  size_bytes: number;
  parser_used: string;
  char_count: number;
  preview: string;
  warnings: string[];
  created_at: string;
  expires_at: string;
}

export interface AdminPluginView {
  id: string;
  title: string;
  description: string;
  category: "knowledge" | "writing" | "agent" | "interop";
  availability: "all" | "local_only" | "desktop_only";
  security_boundary: string;
  installed: boolean;
  reinstallable?: boolean;
  planned: boolean;
  toggleable: boolean;
  enabled: boolean;
  version: string | null;
  error: string | null;
  tools: string[];
  hooks: Array<{ event: string; matcher: string; priority: number }>;
  requires: string[];
  settings: Record<string, unknown>;
}

export interface AdminPluginsPayload {
  deployment_mode: DeploymentMode;
  plugins: AdminPluginView[];
  events: Array<{
    timestamp: string;
    plugin_id: string;
    event: "registered" | "enabled" | "disabled" | "error";
    message: string;
  }>;
}

export interface ProfileDraftCounts {
  pending_profile_drafts: number;
  profile_sync_pending: boolean;
}

export interface SidebarCounts extends ProfileDraftCounts {
  pending_annotations: number;
  active_annotations: number;
  stale_annotations: number;
  calls_7d: number;
}

export interface MissionControlPayload {
  agents: Array<{
    client: string;
    calls_24h: number;
    calls_7d: number;
    saved_tokens_7d: number;
    last_seen_at: string;
    recent_tools: string[];
    recent_queries: string[];
  }>;
  inflow: {
    pending_annotations: number;
    stale_annotations: number;
    pending_profile_drafts: number;
    missed_retrievals: number;
    annotation_previews: Array<{ id: string; title: string; source_agent: string; updated_at: string }>;
    profile_draft_previews: Array<{ id: string; key: string; value: string; updated_at: string }>;
  };
  partitions: Array<{ id: string; name: string; scope: string; doc_count: number }>;
  cli_hint: { brief_cmd: string; outline_cmd: string; annotate_cmd: string };
}

export type AgentTelemetryRange = "7d" | "30d";
export type AgentTelemetryStatus = "allowed" | "draft" | "denied" | "error";

export interface AgentTelemetryEvent {
  id: string;
  timestamp: string;
  transport: "mcp_http" | "context_brief" | "mcp_stdio";
  client_name: string;
  tool_name: string;
  scope: string;
  role: ViewerRole;
  status: AgentTelemetryStatus;
  duration_ms: number;
  estimated_tokens_saved: number;
}

export interface AgentTelemetryClientStat {
  client_name: string;
  calls: number;
  share_pct: number;
  tokens_saved: number;
}

export interface AgentTelemetryDailyPoint {
  date: string;
  label: string;
  calls: number;
  allowed: number;
  denied: number;
  draft: number;
  tokens_saved: number;
}

export interface AgentTelemetrySummary {
  range: AgentTelemetryRange;
  total_calls: number;
  total_tokens_saved: number;
  avg_duration_ms: number;
  p50_duration_ms?: number;
  p95_duration_ms?: number;
  allowed_count?: number;
  denied_count: number;
  draft_count: number;
  error_count?: number;
  by_client: AgentTelemetryClientStat[];
  by_tool: Array<{ tool_name: string; calls: number }>;
  daily_trend?: AgentTelemetryDailyPoint[];
  recent: AgentTelemetryEvent[];
}

export type AtlasViewMode = "semantic" | "structure" | "hybrid";
export type AtlasNodeKind = "center" | "domain" | "topic" | "document" | "tag";
export type AtlasEdgeKind = "hierarchy" | "tag";
export type AtlasAudience = "owner" | "public";
export type AtlasCompilerMode = "llm_semantic" | "deterministic_semantic" | "structure";
export type AtlasClassificationState = "semantic" | "heuristic" | "pending";

export interface AtlasNode {
  id: string;
  kind: AtlasNodeKind;
  ring: 0 | 1 | 2 | 3 | 4;
  label: string;
  original_label?: string;
  summary?: string;
  parent_id: string | null;
  doc_count: number;
  weight: number;
  pinned: boolean;
  renamed?: boolean;
  recently_active?: boolean;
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

export interface AtlasNodePatchInput {
  custom_label?: string | null;
  pinned?: boolean;
}

// ---------- Agent Harness 个性化与存储统计（仅主人） ----------

export type ResponseTone = "partner" | "concise" | "deep" | "academic";
export type OutputLanguagePref = "auto" | "zh" | "en";
export type CitationDensity = "standard" | "strict" | "minimal";
export type ReasoningEffort = "auto" | "low" | "medium" | "high";
export type DefaultPermissionMode = "controlled_write" | "read_only";

export interface HarnessInstructionsSettings {
  tone: ResponseTone;
  output_language: OutputLanguagePref;
  citation_density: CitationDensity;
  custom_prompt: string;
}

export interface HarnessOrchestrationSettings {
  max_agent_steps: number;
  max_output_tokens: number;
  temperature: number;
  reasoning_effort: ReasoningEffort;
  step_timeout_sec: number;
  compaction_tail_turns: number;
  enable_model_router_fallback: boolean;
}

export interface HarnessSafetySettings {
  default_permission_mode: DefaultPermissionMode;
  default_strict_grounding: boolean;
  allow_web_search: boolean;
  auto_extract_profile_drafts: boolean;
  auto_approve_local_agent_annotations: boolean;
}

export interface HarnessOnboardingSettings {
  getting_started_seen: boolean;
}

export type HarnessShortcutsSettings = Record<string, string>;
export type HarnessShortcutsPatch = Record<string, string | null>;

export interface HarnessSettingsSnapshot {
  schema_version: "savalet.harness_settings.v1";
  updated_at: string;
  instructions: HarnessInstructionsSettings;
  orchestration: HarnessOrchestrationSettings;
  safety: HarnessSafetySettings;
  /** 首次使用引导的一次性状态；旧版服务端或默认回退快照可能省略。 */
  onboarding?: HarnessOnboardingSettings;
  /** 用户自定义的全局快捷键覆盖映射（动作 ID → 规范组合键）。 */
  shortcuts?: HarnessShortcutsSettings;
}

export interface HarnessSettingsPatch {
  instructions?: Partial<HarnessInstructionsSettings>;
  orchestration?: Partial<HarnessOrchestrationSettings>;
  safety?: Partial<HarnessSafetySettings>;
  onboarding?: Partial<HarnessOnboardingSettings>;
  shortcuts?: HarnessShortcutsPatch;
}

export type StorageCategoryId =
  | "index_db"
  | "sessions"
  | "atlas"
  | "logs"
  | "profiles"
  | "config_telemetry";

export interface StorageCategoryStat {
  id: StorageCategoryId;
  label: string;
  description: string;
  bytes: number;
  file_count: number;
  record_hint: string;
}

export interface StorageOverviewSnapshot {
  computed_at: string;
  total_bytes: number;
  data_dir: string;
  sqlite_path: string;
  config_path: string | null;
  categories: StorageCategoryStat[];
  sessions: {
    total: number;
    active: number;
    archived: number;
    messages_total: number;
  };
  attachments: {
    active_count: number;
    memory_bytes: number;
  };
}

export type StorageMaintenanceAction = "clear_attachments" | "prune_old_logs";

export interface StorageMaintenanceResult {
  action: StorageMaintenanceAction;
  removed: number;
  freed_bytes: number;
  storage: StorageOverviewSnapshot;
}

export interface ContextPackFileSummary {
  rel_path: string;
  bytes: number;
}

export interface ContextPackStats {
  groups_count: number;
  partitions_count: number;
  documents_count: number;
  profile_entries_count: number;
  files_count: number;
  total_bytes: number;
  estimated_combined_tokens: number;
  source_mode: "daemon" | "sqlite_readonly" | "unknown";
}

export interface ContextPackSelection {
  domain?: string;
  include_drafts?: boolean;
  profile_only?: boolean;
  partition_id?: string;
}

export interface ContextPackPreviewPayload {
  can_export?: boolean;
  schema_version: "savalet.context_pack.v1";
  preview_hash: string;
  profile_only: boolean;
  partition_id?: string;
  generated_at: string;
  domain_filter: string | null;
  include_drafts: boolean;
  stats: ContextPackStats;
  files: ContextPackFileSummary[];
  combined_markdown: string;
}

export interface ContextPackExportResult {
  target_dir: string;
  written_files: ContextPackFileSummary[];
  total_bytes: number;
  stats: ContextPackStats;
  generated_at: string;
}

// ---------- 分层文档导航（L0/L1/L2 · D023） ----------

export type OutlineSourceKind = "markdown" | "paper" | "code" | "text";
export type OutlineSummarySource = "deterministic" | "llm";

export interface DocumentOutlineNode {
  node_id: string;
  level: number;
  title: string;
  heading_path: string;
  start_line: number;
  end_line: number;
  char_count: number;
  preview: string;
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
  source_kind: OutlineSourceKind;
  l0_summary: string;
  summary_source: OutlineSummarySource;
  generated_at: string;
  nodes: DocumentOutlineNode[];
}

export interface DocumentOutlineResponse {
  outline: DocumentOutline;
  markdown: string;
  annotations?: EnrichedDocumentAnnotation[];
}

// ---------- 跨 Agent 独立知识批注与漂移检测（D024） ----------

export type AnnotationKind = "insight" | "pitfall" | "summary" | "correction" | "todo";
export type AnnotationStatus = "draft" | "active" | "rejected" | "archived";
export type AnnotationOrigin = "owner" | "agent_draft" | "agent_auto";
export type AnnotationDriftStatus = "fresh" | "stale" | "orphaned";
export type AnnotationVisibility = "owner-private" | "blog-public";

export interface EnrichedDocumentAnnotation {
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
  drift_status: AnnotationDriftStatus;
  current_content_hash: string | null;
}

export interface AnnotationStats {
  total: number;
  draft: number;
  active: number;
  rejected: number;
  archived: number;
  stale: number;
  orphaned: number;
  by_kind: Record<AnnotationKind, number>;
}

export interface AnnotationsListResponse {
  annotations: EnrichedDocumentAnnotation[];
  stats: AnnotationStats;
  total: number;
  limit: number;
  offset: number;
}

// ---------- 一键本机 Agent 无损接入向导（D025） ----------

export type LocalAgentId = import("@savalet/contracts/agent-clients").LocalAgentId;

export type AgentInstallComponentState = "installed" | "outdated" | "missing" | "manual" | "invalid_config";
export type PlannedFileAction = "create" | "merge" | "update" | "remove" | "unchanged" | "error";

export interface DetectedLocalAgent {
  executable?: string;
  config_only?: boolean;
  issue?: string;
  id: LocalAgentId;
  name: string;
  description: string;
  detected: boolean;
  mcp_path: string;
  skill_path: string;
  mcp_status: AgentInstallComponentState;
  skill_status: AgentInstallComponentState;
  preferences_status?: AgentInstallComponentState;
  preferences_mode?: Exclude<import("@savalet/contracts/agent-clients").PreferenceChange, "remove">;
  recommended_selected: boolean;
}

export interface PlannedFileChange {
  agent_id: LocalAgentId;
  agent_name: string;
  component: "skill" | "mcp" | "prefs" | "patch";
  target_path: string;
  action: PlannedFileAction;
  will_backup: boolean;
  before_preview: string;
  after_preview: string;
  notice?: string;
  error?: string;
}

export interface AgentInstallRequest {
  agents: LocalAgentId[];
  install_skill: boolean;
  install_mcp: boolean;
  preferences?: import("@savalet/contracts/agent-clients").PreferenceChange;
  disconnect?: boolean;
}

export interface AgentInstallPreview {
  preview_hash: string;
  plans: PlannedFileChange[];
  summary: {
    total_files: number;
    create_count: number;
    merge_count: number;
    update_count: number;
    remove_count: number;
    unchanged_count: number;
    error_count: number;
  };
}

export interface AppliedFileChange {
  agent_id: LocalAgentId;
  agent_name: string;
  component: PlannedFileChange["component"];
  target_path: string;
  action: PlannedFileAction;
  backup_path?: string;
  notice?: string;
  error?: string;
}

export interface AgentInstallApplyResponse {
  applied: AppliedFileChange[];
  summary: {
    succeeded: number;
    unchanged: number;
    failed: number;
    backups_created: number;
  };
  agents: DetectedLocalAgent[];
}
