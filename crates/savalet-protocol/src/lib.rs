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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HealthResult {
    pub version: String,
    pub workspaces_ready: u32,
    pub index_queue_depth: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceScanParams {
    pub workspace_id: String,
    pub mode: ScanMode,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceScanResult {
    pub scanned_files: u64,
    pub changes_count: u64,
    pub dirty_dirs: Vec<String>,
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

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangesRecentParams {
    pub visible_scopes: Vec<String>,
    pub workspace_id: Option<String>,
    pub since: Option<String>,
    pub limit: u32,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangesRecentResult {
    pub changes: Vec<ChangeRecord>,
    pub pending_count: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexSearchParams {
    pub visible_scopes: Vec<String>,
    pub workspace_id: Option<String>,
    pub query: String,
    pub mode: SearchMode,
    pub top_k: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IndexSearchResult {
    pub hits: Vec<Evidence>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct IndexSliceParams {
    pub visible_scopes: Vec<String>,
    pub doc_id: String,
    pub start_line: u32,
    pub end_line: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct IndexSliceResult {
    pub evidence: Evidence,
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
