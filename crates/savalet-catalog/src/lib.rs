//! Savalet 目录编目（`savalet-catalog`）。
//!
//! 职责：
//! - 受控扫描工作区并计算内容哈希；
//! - 在 SQLite 中维护 `FileRecord` 清单；
//! - 生成双时态 `ChangeRecord`：`source_time` 是内容自身时间，`detected_at` 是扫描发现时间；
//! - 识别新增、修改、重命名与删除，删除后从活跃清单中移除。
//!
//! 双时态的意义：全量重扫会让所有文件的“发现时间”变成今天，
//! 如果回答“最近更新了什么”时按 `detected_at` 排序，旧文章会被误报为新文章。
//! 因此排序始终优先 `source_time`，缺失时才回退 `detected_at`。

mod meta;
mod store;
mod time;

pub use meta::{
    classify_mime, is_indexable_mime, is_markdown_mime, is_rich_document_mime,
    parse_frontmatter_times, FrontmatterTimes,
};
pub use store::SqliteCatalog;
pub use time::{mtime_nanos, normalize_datetime, now_iso};

use savalet_protocol::{
    CatalogFilters, ChangeRecord, FileRecord, ProcessingDepth, ScanMode, WorkspaceScanResult,
};
use savalet_security::{SecurityError, WorkspaceRoot};
use std::path::PathBuf;
use thiserror::Error;

/// 默认允许进入正文索引的纯文本/代码文件最大体积（4 MiB）。
/// 超过上限的文件仍然编目，只是不读取正文，避免扫描被超大日志拖慢。
pub const DEFAULT_MAX_INDEXABLE_BYTES: u64 = 4 * 1024 * 1024;

/// 默认允许进入富文档解析（PDF / Office / EPUB 等）的最大文件体积（64 MiB）。
pub const DEFAULT_MAX_RICH_BYTES: u64 = 64 * 1024 * 1024;

/// 编目存储配置。
#[derive(Debug, Clone)]
pub struct CatalogConfig {
    pub db_path: PathBuf,
    pub max_indexable_bytes: u64,
    pub max_rich_bytes: u64,
}

impl Default for CatalogConfig {
    fn default() -> Self {
        Self {
            db_path: PathBuf::from(".savalet/data/savalet.sqlite"),
            max_indexable_bytes: DEFAULT_MAX_INDEXABLE_BYTES,
            max_rich_bytes: DEFAULT_MAX_RICH_BYTES,
        }
    }
}

/// 一次扫描的完整结果。
#[derive(Debug, Clone)]
pub struct ScanOutcome {
    /// 对 IPC 暴露的统计结果。
    pub result: WorkspaceScanResult,
    /// 本次产生的变更记录。
    pub changes: Vec<ChangeRecord>,
    /// 需要重新索引的文件（包含此前遗留的 pending 文件）。
    pub changed_files: Vec<FileRecord>,
    /// 需要从正文索引中清除的文件 ID。
    pub removed_file_ids: Vec<String>,
}

/// 近期变更查询结果。
#[derive(Debug, Clone)]
pub struct RecentChanges {
    pub changes: Vec<ChangeRecord>,
    /// 当前可见范围内尚未完成索引的文件数量。
    pub pending_count: u64,
}

/// 编目存储抽象。
pub trait CatalogStore: Send + Sync {
    fn scan_workspace(
        &self,
        workspace: &WorkspaceRoot,
        mode: ScanMode,
    ) -> Result<ScanOutcome, CatalogError>;

    fn list_files(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        limit: u32,
        offset: u32,
    ) -> Result<(Vec<FileRecord>, u64), CatalogError>;

    fn list_files_filtered(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        _filters: Option<&CatalogFilters>,
        limit: u32,
        offset: u32,
    ) -> Result<(Vec<FileRecord>, u64), CatalogError> {
        self.list_files(visible_scopes, workspace_id, limit, offset)
    }

    fn list_recent_changes(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        since: Option<&str>,
        limit: u32,
    ) -> Result<RecentChanges, CatalogError>;
}

/// 编目错误。
#[derive(Debug, Error)]
pub enum CatalogError {
    #[error("工作区扫描已停止")]
    ScanCancelled,
    #[error("工作区未注册: {0}")]
    WorkspaceNotFound(String),
    #[error("安全检查失败: {0}")]
    Security(#[from] SecurityError),
    #[error("SQLite 错误: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("IO 错误: {0}")]
    Io(#[from] std::io::Error),
    #[error("编目数据无效: {0}")]
    InvalidData(String),
}

/// 把工作区配置里的处理深度转成 SQLite 存储值。
pub(crate) fn depth_to_str(depth: ProcessingDepth) -> &'static str {
    match depth {
        ProcessingDepth::CatalogOnly => "catalog-only",
        ProcessingDepth::Metadata => "metadata",
        ProcessingDepth::DeepIndex => "deep-index",
        ProcessingDepth::CodeAware => "code-aware",
        ProcessingDepth::ManifestOnly => "manifest-only",
    }
}

pub(crate) fn depth_from_str(raw: &str) -> Option<ProcessingDepth> {
    match raw {
        "catalog-only" => Some(ProcessingDepth::CatalogOnly),
        "metadata" => Some(ProcessingDepth::Metadata),
        "deep-index" => Some(ProcessingDepth::DeepIndex),
        "code-aware" => Some(ProcessingDepth::CodeAware),
        "manifest-only" => Some(ProcessingDepth::ManifestOnly),
        _ => None,
    }
}
