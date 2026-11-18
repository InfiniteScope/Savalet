//! Savalet 混合检索与切片取证引擎（`savalet-index`）。
//!
//! 职责边界：
//! - 词法检索（SQLite FTS5 / Tantivy）+ 轻量向量检索 + RRF 融合；
//! - 按 `visible_scopes` 在检索候选阶段完成权限过滤；
//! - 基于 `doc_id` 与 `start_line..=end_line` 提供精确原文切片续读。

use savalet_protocol::{Evidence, IndexSliceResult, SearchMode};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum IndexError {
    #[error("document not found or forbidden: {0}")]
    DocumentUnavailable(String),
    #[error("not implemented yet: {0}")]
    NotImplemented(&'static str),
}

/// 检索与切片引擎抽象（工作包 A 实现具体 SQLite FTS5 + 向量存储）。
pub trait SearchEngine: Send + Sync {
    fn search(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        query: &str,
        mode: SearchMode,
        top_k: u32,
    ) -> Result<Vec<Evidence>, IndexError>;

    fn slice(
        &self,
        visible_scopes: &[String],
        doc_id: &str,
        start_line: u32,
        end_line: u32,
    ) -> Result<IndexSliceResult, IndexError>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn index_error_formats_cleanly() {
        let err = IndexError::DocumentUnavailable("d_123456".to_string());
        assert!(err.to_string().contains("d_123456"));
    }
}
