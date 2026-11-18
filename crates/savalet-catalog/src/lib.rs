//! Savalet 目录编目与双时态变更模块（`savalet-catalog`）。
//!
//! 骨架阶段仅保留模块边界与基础类型占位，具体 SQLite 清单持久化、
//! 内容哈希与增量扫描逻辑由工作包 A（OpenCode）实现。

use savalet_protocol::{ChangeRecord, FileRecord, ScanMode, WorkspaceScanResult};
use savalet_security::WorkspaceRoot;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum CatalogError {
    #[error("workspace not registered: {0}")]
    WorkspaceNotFound(String),
    #[error("not implemented yet: {0}")]
    NotImplemented(&'static str),
}

/// 编目存储抽象（供上层 index / watcher 与 savaletd 组合）。
pub trait CatalogStore: Send + Sync {
    fn scan_workspace(
        &self,
        workspace: &WorkspaceRoot,
        mode: ScanMode,
    ) -> Result<WorkspaceScanResult, CatalogError>;

    fn list_files(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        limit: u32,
        offset: u32,
    ) -> Result<(Vec<FileRecord>, u64), CatalogError>;

    fn list_recent_changes(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        since: Option<&str>,
        limit: u32,
    ) -> Result<(Vec<ChangeRecord>, u64), CatalogError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_error_formats_cleanly() {
        let err = CatalogError::WorkspaceNotFound("ws_missing".to_string());
        assert!(err.to_string().contains("ws_missing"));
    }
}
