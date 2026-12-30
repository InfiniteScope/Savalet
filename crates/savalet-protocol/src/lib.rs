//! Savalet 数据面与控制面共享契约（Rust 侧）。
//!
//! 本模块严格对齐 `docs/init/interface-contracts.md`，不包含任何文件 IO、网络请求或业务逻辑。
//! 字段命名与枚举值与 TypeScript 侧 `packages/contracts` 保持 1:1 一致。

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// IPC 协议版本号。
pub const IPC_PROTOCOL_VERSION: &str = "v1";

/// 权限判定原因码（对应 `interface-contracts.md` 第 8 节）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum PolicyReasonCode {
    Allowed,
    AuthRequired,
    ScopeForbidden,
    ActionForbidden,
    PathForbidden,
    PathNotFound,
    RateLimited,
    ApprovalRequired,
    PolicyError,
}

/// 路由路径枚举（对应 `interface-contracts.md` 第 3 节）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum RouteKind {
    DirectQuery,
    LocalRag,
    CorpusProfile,
    WebSearch,
    AgentLoop,
}

/// 模型档位（对应 `interface-contracts.md` 第 2 节）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelTier {
    None,
    Fast,
    Main,
}

/// 文件处理深度（对应 `interface-contracts.md` 第 4 节）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProcessingDepth {
    CatalogOnly,
    Metadata,
    DeepIndex,
    CodeAware,
    ManifestOnly,
}

/// 索引处理状态。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IndexState {
    Pending,
    Indexed,
    Skipped,
    Failed,
    Deleted,
}

/// 证据来源类型（`web` 与本地目录证据严格区分）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceSourceType {
    Article,
    Code,
    Note,
    Profile,
    Web,
}

/// 双时态变更类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChangeType {
    Added,
    Modified,
    Renamed,
    Deleted,
}

/// 文件编目记录 `FileRecord`（`catalog` 核心结构）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileRecord {
    pub file_id: String,
    pub doc_id: String,
    pub workspace_id: String,
    pub rel_path: String,
    pub mime: String,
    pub size_bytes: u64,
    pub content_hash: String,
    pub processing_depth: ProcessingDepth,
    pub visibility: String,
    pub index_state: IndexState,
    pub source_updated_at: Option<String>,
    pub indexed_at: Option<String>,
    pub error_message: Option<String>,
}

/// 证据定位信息 `EvidenceLocator`。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EvidenceLocator {
    pub workspace_id: Option<String>,
    pub path: Option<String>,
    pub start_line: Option<u32>,
    pub end_line: Option<u32>,
    pub url: Option<String>,
}

/// 检索单条命中的分项得分拆解（供召回测试与排序诊断使用）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScoreBreakdown {
    pub fused_score: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lexical_rank: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vector_score: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rerank_score: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quality_weight: Option<f32>,
}

/// 统一证据结构 `Evidence`（对应 `interface-contracts.md` 第 5 节）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Evidence {
    pub evidence_id: String,
    pub doc_id: String,
    pub source_type: EvidenceSourceType,
    pub source_id: String,
    pub title: String,
    pub locator: EvidenceLocator,
    pub text: String,
    pub content_version: String,
    pub visibility: String,
    pub score: Option<f32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub heading: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_before: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_after: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_start_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_end_line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub score_breakdown: Option<ScoreBreakdown>,
}

/// 双时态变更记录 `ChangeRecord`（区分 `source_time` 与 `detected_at`）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangeRecord {
    pub change_id: String,
    pub workspace_id: String,
    pub file_id: String,
    pub rel_path: String,
    pub change_type: ChangeType,
    pub old_hash: Option<String>,
    pub new_hash: Option<String>,
    pub source_time: Option<String>,
    pub detected_at: String,
    pub visibility: String,
}

/// 检索模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SearchMode {
    Hybrid,
    Lexical,
    Vector,
}

/// 本机向量桥的输入用途。单个分块和单个查询不能按输入形状区分。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EmbeddingPurpose {
    Document,
    Query,
}

/// 扫描模式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScanMode {
    Incremental,
    Full,
}

/// 路径安全校验操作类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PathOperation {
    Read,
    WriteNote,
}

// ---------- Local IPC v1 请求与响应信封 ----------

/// IPC 请求信封。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IpcRequest<T> {
    pub protocol_version: String,
    pub request_id: String,
    pub method: String,
    pub params: T,
}

/// IPC 错误体。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, Error)]
#[error("{code}: {message}")]
pub struct IpcError {
    pub code: String,
    pub message: String,
    pub reason_code: Option<PolicyReasonCode>,
}

/// IPC 响应信封。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IpcResponse<T> {
    pub protocol_version: String,
    pub request_id: String,
    pub ok: bool,
    pub result: Option<T>,
    pub error: Option<IpcError>,
}

impl<T> IpcResponse<T> {
    /// 构造成功响应。
    pub fn success(request_id: impl Into<String>, result: T) -> Self {
        Self {
            protocol_version: IPC_PROTOCOL_VERSION.to_string(),
            request_id: request_id.into(),
            ok: true,
            result: Some(result),
            error: None,
        }
    }

    /// 构造失败响应。
    pub fn failure(
        request_id: impl Into<String>,
        code: impl Into<String>,
        message: impl Into<String>,
        reason_code: Option<PolicyReasonCode>,
    ) -> Self {
        Self {
            protocol_version: IPC_PROTOCOL_VERSION.to_string(),
            request_id: request_id.into(),
            ok: false,
            result: None,
            error: Some(IpcError {
                code: code.into(),
                message: message.into(),
                reason_code,
            }),
        }
    }
}

// ---------- 7 个核心 IPC 方法参数与返回值 ----------

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HealthParams {}

/// Private core API. Never accepted by the MCP or context endpoints.
#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum PersonalRequest {
    List,
    Read {
        key: String,
    },
    Save {
        key: String,
        revision: Option<String>,
        value: serde_json::Value,
        summary: Option<serde_json::Value>,
    },
    DeleteSession {
        key: String,
        revision: String,
    },
}

/// Local-only history sources shared by the consent UI and the private
/// workbench control pipe. A source ID never carries a path or a permission.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AgentHistorySource {
    Codex,
    Opencode,
    Dsh,
    Claude,
    GeminiCli,
    QwenCode,
    KimiCode,
    CopilotCli,
    Cline,
    RooCode,
    Antigravity,
    AntigravityCli,
    WorkbuddyHistory,
    QoderHistory,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum RuntimeRequest {
    Status,
    Wake,
    Attach {
        config_path: String,
        data_dir: String,
        sqlite_path: String,
        supervised: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HealthResult {
    pub version: String,
    pub workspaces_ready: u32,
    pub index_queue_depth: u32,
}

/// Snapshot of work in this daemon only. Contains no workspace or document identifiers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexActivity {
    pub jobs: Vec<IndexJob>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexJob {
    pub id: u64,
    pub started_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    pub files_done: u64,
    pub files_total: u64,
    pub embedding: bool,
    // Chunk counts refer to the current batch, never the whole collection.
    pub chunks_done: u64,
    pub chunks_total: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub issue: Option<IndexJobIssue>,
}

#[derive(Debug, Copy, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum IndexJobIssue {
    FailedFiles,
    IncompleteVectors,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceScanParams {
    pub workspace_id: String,
    pub mode: ScanMode,
    #[serde(default)]
    pub background: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceActivityParams {
    pub workspace_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceSetActivityParams {
    pub workspace_id: String,
    #[serde(
        default,
        deserialize_with = "optional_flag",
        skip_serializing_if = "Option::is_none"
    )]
    pub frozen: Option<bool>,
    #[serde(
        default,
        deserialize_with = "optional_flag",
        skip_serializing_if = "Option::is_none"
    )]
    pub auto_update: Option<bool>,
}

// A missing member means "leave unchanged". Null is never a valid switch.
fn optional_flag<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<bool>, D::Error> {
    bool::deserialize(d).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceActivity {
    pub workspace_id: String,
    pub frozen: bool,
    pub auto_update: bool,
}

impl WorkspaceActivity {
    pub fn automatic(&self) -> bool {
        self.auto_update && !self.frozen
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceActivityResult {
    pub workspaces: Vec<WorkspaceActivity>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceScanResult {
    pub scanned_files: u64,
    pub changes_count: u64,
    pub dirty_dirs: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceListDirParams {
    pub visible_scopes: Vec<String>,
    pub workspace_id: String,
    pub rel_dir: Option<String>,
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceListDirResult {
    pub workspace_id: String,
    pub rel_dir: String,
    pub entries: Vec<WorkspaceDirEntry>,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorkspaceDirEntry {
    pub rel_path: String,
    pub name: String,
    pub kind: WorkspaceDirEntryKind,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WorkspaceDirEntryKind {
    File,
    Dir,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceRegisterParams {
    pub workspace_id: String,
    pub root_path: String,
    pub visibility: String,
    pub default_depth: ProcessingDepth,
    pub allow_owner_write: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceRegisterResult {
    pub workspace_id: String,
    pub scanned_files: u64,
    pub changes_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceUnregisterParams {
    pub workspace_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceUnregisterResult {
    pub workspace_id: String,
    pub removed_files: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogFilters {
    pub processing_depth: Option<ProcessingDepth>,
    pub index_state: Option<IndexState>,
    pub path_prefix: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name_contains: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub extension: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogSetExcludedParams {
    pub visible_scopes: Vec<String>,
    pub workspace_id: String,
    pub file_id: String,
    pub doc_id: String,
    pub rel_path: String,
    pub excluded: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogSetExcludedResult {
    pub excluded: bool,
    pub in_catalog: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogListParams {
    pub visible_scopes: Vec<String>,
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub filters: Option<CatalogFilters>,
    pub limit: u32,
    pub offset: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogListResult {
    pub files: Vec<FileRecord>,
    pub total: u64,
}

/// Read one catalogued original. Exactly one of doc_id and path must be present.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CatalogOriginalParams {
    pub visible_scopes: Vec<String>,
    pub workspace_id: String,
    pub doc_id: Option<String>,
    pub path: Option<String>,
    /// Revalidate access and content after processing without transferring bytes twice.
    pub verify_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogOriginalResult {
    pub file: FileRecord,
    pub bytes_base64: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogSummaryParams {
    pub visible_scopes: Vec<String>,
    pub workspace_id: Option<String>,
    #[serde(default)]
    pub include_snapshot: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogCount {
    pub workspace_id: String,
    pub visibility: String,
    pub file_count: u64,
    pub indexed_count: u64,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CatalogSummary {
    pub workspaces: Vec<CatalogCount>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_snapshot: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangesRecentParams {
    pub visible_scopes: Vec<String>,
    pub workspace_id: Option<String>,
    pub since: Option<String>,
    pub until: Option<String>,
    pub change_type: Option<ChangeType>,
    pub extension: Option<String>,
    #[serde(default)]
    pub include_total: bool,
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangesRecentResult {
    pub changes: Vec<ChangeRecord>,
    pub pending_count: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_count: Option<u64>,
}

/// 分块策略配置（同时支持全局默认与工作区级覆盖）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChunkingConfig {
    #[serde(default = "default_smart_chunk")]
    pub smart_chunk: bool,
    #[serde(default = "default_chunk_size_chars")]
    pub chunk_size_chars: usize,
    #[serde(default = "default_chunk_overlap_chars")]
    pub chunk_overlap_chars: usize,
    #[serde(default)]
    pub chunk_separator: String,
    #[serde(default = "default_max_lines_per_chunk")]
    pub max_lines_per_chunk: usize,
}

fn default_smart_chunk() -> bool {
    true
}

fn default_chunk_size_chars() -> usize {
    1200
}

fn default_chunk_overlap_chars() -> usize {
    160
}

fn default_max_lines_per_chunk() -> usize {
    120
}

impl Default for ChunkingConfig {
    fn default() -> Self {
        Self {
            smart_chunk: default_smart_chunk(),
            chunk_size_chars: default_chunk_size_chars(),
            chunk_overlap_chars: default_chunk_overlap_chars(),
            chunk_separator: String::new(),
            max_lines_per_chunk: default_max_lines_per_chunk(),
        }
    }
}

impl ChunkingConfig {
    /// 钳位所有参数到安全范围，保证分块永不死循环或切出超大块。
    pub fn clamped(&self) -> Self {
        let size = self.chunk_size_chars.clamp(200, 6000);
        let max_overlap = (size / 2).min(1200);
        let overlap = self.chunk_overlap_chars.min(max_overlap);
        let max_lines = self.max_lines_per_chunk.clamp(10, 500);
        Self {
            smart_chunk: self.smart_chunk,
            chunk_size_chars: size,
            chunk_overlap_chars: overlap,
            chunk_separator: self.chunk_separator.chars().take(64).collect(),
            max_lines_per_chunk: max_lines,
        }
    }
}

/// 检索诊断元信息（供召回测试展示各检索通道贡献与耗时）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchDiagnostics {
    pub effective_mode: SearchMode,
    pub lexical_hits: u32,
    pub vector_hits: u32,
    pub vector_available: bool,
    pub elapsed_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IndexSearchParams {
    /// Exact relative index key or basename, never an access grant or a host path.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source_path: Option<String>,
    pub visible_scopes: Vec<String>,
    pub workspace_id: Option<String>,
    pub query: String,
    pub mode: SearchMode,
    pub top_k: u32,
    #[serde(default)]
    pub adjacent_chunks: Option<u8>,
    #[serde(default)]
    pub parent_child_enabled: Option<bool>,
    #[serde(default)]
    pub rrf_vector_weight: Option<f32>,
    #[serde(default)]
    pub vector_min_score: Option<f32>,
    #[serde(default)]
    pub max_chunks_per_doc: Option<u32>,
    #[serde(default)]
    pub include_diagnostics: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IndexSearchResult {
    pub hits: Vec<Evidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diagnostics: Option<SearchDiagnostics>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceIndexOverride {
    pub workspace_id: String,
    #[serde(default)]
    pub embed_enabled: Option<bool>,
    #[serde(default)]
    pub chunking: Option<ChunkingConfig>,
}

/// No target URL or credential: the launcher pins the bridge endpoint.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case", deny_unknown_fields)]
pub enum EmbeddingRuntime {
    Disabled,
    Hashing {
        dimensions: u32,
    },
    Bridge {
        dimensions: u32,
        space_id: String,
        local: bool,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmbeddingStatusParams {
    pub visible_scopes: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceVectorCounts {
    pub workspace_id: String,
    pub visibility: String,
    pub compatible: u64,
    pub unmarked: u64,
    pub different: u64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmbeddingStatus {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub runtime: Option<EmbeddingRuntime>,
    pub workspaces: Vec<WorkspaceVectorCounts>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexConfigureParams {
    #[serde(default)]
    pub chunking: Option<ChunkingConfig>,
    #[serde(default)]
    pub workspace_overrides: Vec<WorkspaceIndexOverride>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedding: Option<EmbeddingRuntime>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexConfigureResult {
    pub ok: bool,
    pub applied_workspaces: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embedding: Option<EmbeddingRuntime>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexSliceParams {
    pub visible_scopes: Vec<String>,
    pub workspace_id: Option<String>,
    pub doc_id: String,
    pub start_line: u32,
    pub end_line: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IndexSliceResult {
    pub evidence: Evidence,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub total_lines: Option<u32>,
    pub truncated: bool,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecurityCheckPathParams {
    pub visible_scopes: Vec<String>,
    pub workspace_id: String,
    pub rel_path: String,
    pub op: PathOperation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecurityCheckPathResult {
    pub allowed: bool,
    pub resolved_rel_path: Option<String>,
    pub reason_code: PolicyReasonCode,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn index_configuration_preserves_old_clients_and_rejects_network_targets() {
        let old: IndexConfigureParams = serde_json::from_str("{}").unwrap();
        assert_eq!(old.embedding, None);
        let runtime = serde_json::json!({
            "mode": "bridge", "dimensions": 256, "space_id": "a".repeat(32), "local": false
        });
        let mut raw = serde_json::json!({ "embedding": runtime });
        let params: IndexConfigureParams = serde_json::from_value(raw.clone()).unwrap();
        assert_eq!(serde_json::to_value(params).unwrap()["embedding"], runtime);
        raw["embedding"]["endpoint"] = "http://example.invalid".into();
        assert!(serde_json::from_value::<IndexConfigureParams>(raw).is_err());
    }

    #[test]
    fn history_control_pipe_accepts_only_known_source_ids() {
        let json = r#"["codex","opencode","dsh","claude","gemini-cli","qwen-code","kimi-code","copilot-cli","cline","roo-code","antigravity","antigravity-cli","workbuddy-history","qoder-history"]"#;
        let sources: Vec<AgentHistorySource> = serde_json::from_str(json).unwrap();
        assert_eq!(serde_json::to_string(&sources).unwrap(), json);
        for value in [r#""../logs""#, r#""other""#, r#"{"path":"/"}"#] {
            assert!(serde_json::from_str::<AgentHistorySource>(value).is_err());
        }
    }

    #[test]
    fn policy_reason_code_serializes_as_screaming_snake_case() {
        let json = serde_json::to_string(&PolicyReasonCode::ApprovalRequired).unwrap();
        assert_eq!(json, "\"APPROVAL_REQUIRED\"");
        let parsed: PolicyReasonCode = serde_json::from_str(&json).unwrap();
        assert_eq!(parsed, PolicyReasonCode::ApprovalRequired);
    }

    #[test]
    fn ipc_response_roundtrip() {
        let resp = IpcResponse::success(
            "req_01",
            HealthResult {
                version: "0.1.0".to_string(),
                workspaces_ready: 2,
                index_queue_depth: 0,
            },
        );
        let serialized = serde_json::to_string(&resp).unwrap();
        let deserialized: IpcResponse<HealthResult> = serde_json::from_str(&serialized).unwrap();
        assert!(deserialized.ok);
        assert_eq!(deserialized.protocol_version, IPC_PROTOCOL_VERSION);
        assert_eq!(deserialized.result.unwrap().workspaces_ready, 2);
    }
}
