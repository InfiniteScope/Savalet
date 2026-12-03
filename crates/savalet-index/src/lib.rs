//! Savalet 混合检索与切片取证引擎（`savalet-index`）。
//!
//! 职责边界：
//! - 对已编目文本按行号分块，写入 SQLite FTS5；
//! - 可选向量索引与 RRF（倒数排序融合）；
//! - 检索候选阶段先按 `visible_scopes` 过滤，私有文件绝不进入排序；
//! - 按 `doc_id` + 行号范围返回精确原文切片与续读游标。
//!
//! 与 `savalet-catalog` 共用同一个 SQLite 连接：编目是事实来源，
//! 索引只保存分块与向量，删除、可见性与内容版本都以编目表为准。

mod chunk;
mod embedding;
mod parser;
mod store;

pub use chunk::{
    build_fts_query, chunk_text, chunk_text_with_config, extract_title, source_type_for,
    tokenize_for_fts, TextChunk,
};
pub use embedding::{
    cosine_similarity, EmbeddingProvider, HashingEmbedding, LoopbackHttpEmbedding,
};
pub use parser::{DocumentParser, LoopbackHttpDocumentParser, ParsedContent};
pub use store::{SearchOptions, SqliteIndex};

use savalet_catalog::CatalogError;
use savalet_protocol::{Evidence, IndexSearchResult, IndexSliceResult, PolicyReasonCode, SearchMode};
use thiserror::Error;

/// 默认单次切片最多返回的行数，防止一次把整篇长文塞进模型。
pub const DEFAULT_MAX_SLICE_LINES: u32 = 200;

/// 默认分块字符上限。
pub const DEFAULT_CHUNK_CHARS: usize = 1200;

/// 默认分块行数上限。
pub const DEFAULT_CHUNK_LINES: usize = 120;

/// RRF（Reciprocal Rank Fusion）常数，取常见值 60。
pub const RRF_K: f32 = 60.0;

/// 索引与检索错误。
#[derive(Debug, Error)]
pub enum IndexError {
    #[error("文档不存在或无权访问: {0}")]
    DocumentUnavailable(String),
    #[error("切片行号范围无效: {0}")]
    InvalidRange(String),
    #[error("文档内容在索引后已变化: {0}")]
    StaleContent(String),
    #[error("路径被拒绝: {0:?}")]
    PathForbidden(PolicyReasonCode),
    #[error("内容不适合建立文本索引: {0}")]
    Unsupported(String),
    #[error("编目错误: {0}")]
    Catalog(#[from] CatalogError),
    #[error("SQLite 错误: {0}")]
    Sqlite(#[from] rusqlite::Error),
    #[error("IO 错误: {0}")]
    Io(#[from] std::io::Error),
    #[error("向量化错误: {0}")]
    Embedding(String),
    #[error("文档解析错误: {0}")]
    Parse(String),
}

/// 检索与切片引擎抽象。
pub trait SearchEngine: Send + Sync {
    fn search(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        query: &str,
        mode: SearchMode,
        top_k: u32,
    ) -> Result<Vec<Evidence>, IndexError>;

    fn search_detailed(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        query: &str,
        mode: SearchMode,
        top_k: u32,
        _options: &SearchOptions,
    ) -> Result<IndexSearchResult, IndexError> {
        let hits = self.search(visible_scopes, workspace_id, query, mode, top_k)?;
        Ok(IndexSearchResult {
            hits,
            diagnostics: None,
        })
    }

    fn slice(
        &self,
        visible_scopes: &[String],
        doc_id: &str,
        start_line: u32,
        end_line: u32,
    ) -> Result<IndexSliceResult, IndexError>;
}
