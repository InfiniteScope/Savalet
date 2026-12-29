//! SQLite FTS5 + 向量索引实现。

use crate::chunk::{
    build_fts_query, build_fts_relaxed_query, chunk_text_with_config, extract_title,
    source_type_for, tokenize_for_fts, RelaxedFtsQuery,
};
use crate::embedding::{blob_to_vector, vector_to_blob, EmbeddingProvider};
use crate::parser::DocumentParser;
use crate::{IndexError, SearchEngine, DEFAULT_MAX_SLICE_LINES, RRF_K};
use rusqlite::types::{Value, ValueRef};
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row, Transaction};
use savalet_catalog::{classify_mime, is_rich_document_mime, now_iso, SqliteCatalog};
use savalet_protocol::{
    ChunkingConfig, EmbeddingRuntime, EmbeddingStatus, EmbeddingStatusParams, Evidence,
    EvidenceLocator, FileRecord, IndexConfigureParams, IndexSearchResult, IndexSliceResult,
    IndexState, PathOperation, ProcessingDepth, ScoreBreakdown, SearchDiagnostics, SearchMode,
    WorkspaceVectorCounts,
};
use savalet_security::{path_is_still_canonical, resolve_path, WorkspaceRoot};
use std::collections::{HashMap, HashSet};
use std::sync::{Arc, RwLock};
use std::time::Instant;

// Like contracts/spelling.ts, work only on ASCII words from the scoped
// result page. An edit is an insertion, deletion, substitution or swap.
fn spelling_edit(a: &[u8], b: &[u8]) -> bool {
    if a == b || a.len().abs_diff(b.len()) > 1 {
        return false;
    }
    let i = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    match a.len().cmp(&b.len()) {
        std::cmp::Ordering::Less => a[i..] == b[i + 1..],
        std::cmp::Ordering::Greater => a[i + 1..] == b[i..],
        std::cmp::Ordering::Equal => {
            a[i + 1..] == b[i + 1..]
                || (i + 1 < a.len()
                    && a[i] == b[i + 1]
                    && a[i + 1] == b[i]
                    && a[i + 2..] == b[i + 2..])
        }
    }
}

fn spelling_hits(term: &str, page: Vec<ChunkRow>, limit: u32) -> Vec<ChunkRow> {
    let mut correction = None;
    let mut hits = Vec::new();
    for row in page {
        let mut found = false;
        for word in row.text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')) {
            if !(5..=33).contains(&word.len()) || !word.bytes().all(|b| b.is_ascii_alphabetic()) {
                continue;
            }
            let word = word.to_ascii_lowercase();
            if word == term {
                return Vec::new();
            }
            if !word.starts_with(&term[..3]) || !spelling_edit(term.as_bytes(), word.as_bytes()) {
                continue;
            }
            if correction.as_ref().is_some_and(|old| *old != word) {
                return Vec::new();
            }
            correction = Some(word);
            found = true;
        }
        if found && hits.len() < limit as usize {
            hits.push(row);
        }
    }
    hits
}

/// 单个文件默认远程向量化体积上限（2 MiB）；超过此阈值在默认 `deep-index` 下自动仅做 FTS5 词法索引，
/// 防止超大文档或报表瞬间消耗完用户的 Embedding API 额度（可通过 `SAVALET_MAX_EMBED_FILE_BYTES` 调整）。
pub const DEFAULT_MAX_EMBED_FILE_BYTES: u64 = 2 * 1024 * 1024;
/// 本地免费 Embedding（如 Ollama）放宽的单文件体积上限（64 MiB）。
pub const LOCAL_MAX_EMBED_FILE_BYTES: u64 = 64 * 1024 * 1024;
/// 单个文件在默认 `deep-index` 模式下最多向量化的分块数（约 48k 字符）；其余分块仍完整保留在 FTS5 词法索引中。
pub const DEFAULT_MAX_EMBED_CHUNKS_PER_FILE: usize = 48;
/// 本地免费 Embedding（如 Ollama）下普通核心文档单文件默认最多向量化的分块数。
pub const LOCAL_MAX_EMBED_CHUNKS_PER_FILE: usize = 256;
/// 用户明确二次确认全量向量化（`code-aware`）时的单文件安全上限，避免异常超大文件无限扣费。
pub const HARD_MAX_EMBED_CHUNKS_PER_FILE: usize = 256;
// A refresh may keep serving an unchanged snapshot until its atomic replacement.
const CURRENT_CHUNK: &str = "f.content_hash = c.content_hash AND f.workspace_id = c.workspace_id
    AND f.workspace_id NOT IN (SELECT workspace_id FROM workspace_activity WHERE frozen = 1)
    AND f.rel_path = c.rel_path AND f.doc_id = c.doc_id
    AND (f.index_state = 'indexed' OR (f.index_state = 'pending' AND f.indexed_at IS NOT NULL))";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum LexicalPlan {
    Small,
    Scoped,
    Wide,
    Mixed,
}

// In a single workspace or visibility, the default plan can issue MATCH
// once per chunk. Measure keys in the same snapshot, never document text.
// Match the thresholds and ordering used by the offline sqlite-client.
fn lexical_plan(
    db: &Connection,
    filter: &str,
    grants: &[Value],
) -> Result<LexicalPlan, IndexError> {
    let many = format!("SELECT 1 FROM files f WHERE {filter} LIMIT 1 OFFSET 1024");
    if db
        .query_row(&many, params_from_iter(grants), |_| Ok(()))
        .optional()?
        .is_some()
    {
        return Ok(LexicalPlan::Wide);
    }
    let sample = format!(
        "SELECT count(*) FROM (SELECT c.id FROM files f
         JOIN chunks c ON c.file_id = f.file_id WHERE {filter} LIMIT 32769)"
    );
    let n: u32 = db.query_row(&sample, params_from_iter(grants), |row| row.get(0))?;
    Ok(match n {
        0..=64 => LexicalPlan::Small,
        65..=32768 => LexicalPlan::Scoped,
        _ => LexicalPlan::Wide,
    })
}

/// 稠密语义向量（维度 >= 384，如 qwen3-embedding:0.6b 1024d）的最低余弦阈值，抑制库外无关问句假阳性。
const DENSE_VECTOR_MIN_COSINE: f32 = 0.38;

// Indexing and evidence slicing must use the same bounded, verified source.
fn read_verified_file(
    path: &std::path::Path,
    file: &FileRecord,
    max_bytes: u64,
) -> Result<Vec<u8>, IndexError> {
    use std::io::Read;
    if file.size_bytes > max_bytes {
        return Err(IndexError::Unsupported(format!("文件大小 {} 字节超过索引上限", file.size_bytes)));
    }
    let source = std::fs::File::open(path)?;
    if source.metadata()?.len() != file.size_bytes {
        return Err(IndexError::StaleContent(file.doc_id.clone()));
    }
    let mut bytes = Vec::with_capacity(file.size_bytes as usize);
    source.take(file.size_bytes.saturating_add(1)).read_to_end(&mut bytes)?;
    if !path_is_still_canonical(path) {
        return Err(IndexError::PathForbidden(savalet_protocol::PolicyReasonCode::PathForbidden));
    }
    if bytes.len() as u64 != file.size_bytes
        || format!("blake3:{}", blake3::hash(&bytes).to_hex()) != file.content_hash
    {
        return Err(IndexError::StaleContent(file.doc_id.clone()));
    }
    Ok(bytes)
}

fn max_embed_file_bytes(local_embedding: bool) -> u64 {
    let default_limit = if local_embedding {
        LOCAL_MAX_EMBED_FILE_BYTES
    } else {
        DEFAULT_MAX_EMBED_FILE_BYTES
    };
    std::env::var("SAVALET_MAX_EMBED_FILE_BYTES")
        .ok()
        .and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|v| *v >= 64 * 1024)
        .unwrap_or(default_limit)
}

fn max_embed_chunks_for_depth(
    depth: ProcessingDepth,
    file_size_bytes: u64,
    local_embedding: bool,
) -> usize {
    match depth {
        // CatalogOnly 不索引正文。Metadata / ManifestOnly 仅建 FTS5 词法索引。
        ProcessingDepth::Metadata
        | ProcessingDepth::CatalogOnly
        | ProcessingDepth::ManifestOnly => 0,
        // CodeAware：用户已在导入确认时显式确认允许对大文档执行向量化，仍保留硬性单文件上限。
        ProcessingDepth::CodeAware => HARD_MAX_EMBED_CHUNKS_PER_FILE,
        // DeepIndex：远程按 2 MiB / 48 块做额度保护；本地 Ollama 免费推理放宽至 64 MiB / 256 块以覆盖核心文档库。
        ProcessingDepth::DeepIndex => {
            if file_size_bytes > max_embed_file_bytes(local_embedding) {
                return 0;
            }
            let default_chunks = if local_embedding {
                LOCAL_MAX_EMBED_CHUNKS_PER_FILE
            } else {
                DEFAULT_MAX_EMBED_CHUNKS_PER_FILE
            };
            std::env::var("SAVALET_MAX_EMBED_CHUNKS_PER_FILE")
                .ok()
                .and_then(|v| v.trim().parse::<usize>().ok())
                .filter(|v| *v > 0 && *v <= HARD_MAX_EMBED_CHUNKS_PER_FILE)
                .unwrap_or(default_chunks)
        }
    }
}

fn is_fatal_embed_error(err: &IndexError) -> bool {
    let msg = err.to_string().to_lowercase();
    msg.contains("402")
        || msg.contains("429")
        || msg.contains("quota")
        || msg.contains("balance")
        || msg.contains("insufficient")
        || msg.contains("embed_quota_exhausted")
        || msg.contains("embed_api_key_missing")
        || msg.contains("embed_local_hash_only")
        || msg.contains("欠费")
        || msg.contains("余额")
}

/// 单次检索的可选调优参数（全部具备安全默认值，保持向后兼容）。
#[derive(Debug, Clone, PartialEq)]
pub struct SearchOptions {
    /// Explicit authorized index key or basename, never a filesystem path.
    pub source_path: Option<String>,
    /// 每个命中结果前后各自拼接的相邻分块数（0–3，0 = 关闭）。
    pub adjacent_chunks: u8,
    /// Aggregate matching passages by section and select relevant children.
    pub parent_child_enabled: bool,
    /// RRF 混合融合中向量通道相对词法通道的权重（0.1–5.0，1.0 = 均衡）。
    pub rrf_vector_weight: f32,
    /// 向量通道最低余弦相似度阈值（`None` 时稠密向量默认 `0.38`，稀疏哈希默认 `0.0`）。
    pub vector_min_score: Option<f32>,
    /// 单篇文档最多返回的命中块数（0 = 不限制）。
    pub max_chunks_per_doc: u32,
    /// 是否填充 `score_breakdown` 与 `diagnostics`（供召回测试使用）。
    pub include_diagnostics: bool,
}

impl Default for SearchOptions {
    fn default() -> Self {
        Self {
            source_path: None,
            adjacent_chunks: 0,
            parent_child_enabled: false,
            rrf_vector_weight: 1.0,
            vector_min_score: None,
            max_chunks_per_doc: 0,
            include_diagnostics: false,
        }
    }
}

/// 检索候选的中间结构。
#[derive(Debug, Clone)]
struct ChunkRow {
    chunk_id: i64,
    chunk_index: i64,
    file_id: String,
    doc_id: String,
    start_line: u32,
    end_line: u32,
    title: String,
    heading: String,
    text: String,
    rel_path: String,
    workspace_id: String,
    content_hash: String,
    visibility: String,
}

// Parents are virtual. Never mix terms across files, scopes or revisions,
// even when the index changes between two reads of the candidate window.
#[derive(Hash, Eq, PartialEq)]
struct Parent<'a> {
    file: &'a str,
    workspace: &'a str,
    scope: &'a str,
    version: &'a str,
    heading: &'a str,
    group: i64,
}

impl ChunkRow {
    fn parent(&self) -> Parent<'_> {
        let heading = self.heading.trim();
        Parent {
            file: &self.file_id,
            workspace: &self.workspace_id,
            scope: &self.visibility,
            version: &self.content_hash,
            heading,
            group: if heading.is_empty() { self.chunk_index / 8 } else { 0 },
        }
    }
}

// Pool the distinct high-confidence FTS terms within each parent. A sibling
// only benefits if it contributes a term itself. Filename matches, repeated
// headings and duplicate overlap cannot create extra coverage.
fn parent_support(rows: &[ChunkRow], terms: &[String], bigrams: bool) -> HashMap<i64, usize> {
    let max_terms = if bigrams { 14 } else { 8 };
    let mut coverage = HashMap::new();
    let masks = rows.iter().map(|chunk| {
        let text = chunk.text.to_lowercase();
        let mut mask = 0u16;
        for (i, term) in terms.iter().take(max_terms).enumerate() {
            if text.contains(term) {
                mask |= 1 << i;
            }
        }
        *coverage.entry(chunk.parent()).or_insert(0u16) |= mask;
        mask
    }).collect::<Vec<_>>();
    let mut result = HashMap::new();
    for (row, mask) in rows.iter().zip(masks) {
        let together = coverage[&row.parent()];
        let distinct = together.count_ones() as usize;
        // Unsegmented CJK yields overlapping bigrams. Demand two per child
        // and 60% of the whole query, so a common word alone cannot qualify.
        let supported = if bigrams {
            mask.count_ones() >= 2 && distinct * 5 >= terms.len() * 3
        } else {
            mask != 0 && distinct * 2 >= terms.len().min(max_terms)
        };
        if supported && together != mask {
            result.insert(row.chunk_id, distinct);
        }
    }
    result
}

/// Pin for an indexing pass. Model, cost limits and output identity must
/// refer to the same configuration even while another thread changes models.
#[derive(Clone, Default)]
struct EmbeddingSnapshot {
    provider: Option<Arc<dyn EmbeddingProvider>>,
    local: bool,
}

#[derive(Clone, Default)]
struct IndexRuntimeSettings {
    embedding: EmbeddingSnapshot,
    default_chunking: ChunkingConfig,
    workspace_chunking: HashMap<String, ChunkingConfig>,
    disabled_embed_workspaces: HashSet<String>,
}

const EMBED_BATCH_SIZE: usize = 16;
const SMALL_TEXT_BYTES: u64 = 16 * 1024;

struct PreparedFile<'a> {
    file: &'a FileRecord,
    title: String,
    chunks: Vec<crate::TextChunk>,
    parsed: Option<(String, String, String)>,
    // Only budgeted chunks have a slot. Missing slots retain their original index.
    vectors: Vec<Option<Vec<f32>>>,
}

/// SQLite 混合索引。
pub struct SqliteIndex {
    catalog: Arc<SqliteCatalog>,
    parser: Option<Arc<dyn DocumentParser>>,
    max_slice_lines: u32,
    /// 运行时可热更新的分块配置与工作区级向量开关（通过 IPC `index.configure` 实时生效）。
    runtime_settings: RwLock<IndexRuntimeSettings>,
}

impl SqliteIndex {
    /// 纯词法索引。
    pub fn new(catalog: Arc<SqliteCatalog>) -> Result<Self, IndexError> {
        Self::with_options_and_parser(catalog, None, None, DEFAULT_MAX_SLICE_LINES)
    }

    /// 带向量能力的索引。
    pub fn with_embedding(
        catalog: Arc<SqliteCatalog>,
        embedder: Arc<dyn EmbeddingProvider>,
    ) -> Result<Self, IndexError> {
        Self::with_options_and_parser(catalog, Some(embedder), None, DEFAULT_MAX_SLICE_LINES)
    }

    pub fn with_options(
        catalog: Arc<SqliteCatalog>,
        embedder: Option<Arc<dyn EmbeddingProvider>>,
        max_slice_lines: u32,
    ) -> Result<Self, IndexError> {
        Self::with_options_and_parser(catalog, embedder, None, max_slice_lines)
    }

    pub fn with_options_and_parser(
        catalog: Arc<SqliteCatalog>,
        embedder: Option<Arc<dyn EmbeddingProvider>>,
        parser: Option<Arc<dyn DocumentParser>>,
        max_slice_lines: u32,
    ) -> Result<Self, IndexError> {
        {
            let conn = catalog.conn()?;
            migrate(&conn)?;
            store_vector_binding(&conn, embedder.as_deref())?;
        }
        Ok(Self {
            catalog,
            parser,
            max_slice_lines: max_slice_lines.max(1),
            runtime_settings: RwLock::new(IndexRuntimeSettings {
                embedding: EmbeddingSnapshot {
                    provider: embedder,
                    local: false,
                },
                ..Default::default()
            }),
        })
    }

    pub fn with_local_embedding(self, enabled: bool) -> Self {
        if let Ok(mut guard) = self.runtime_settings.write() {
            guard.embedding.local = enabled;
        }
        self
    }

    fn embedding(&self) -> EmbeddingSnapshot {
        self.runtime_settings
            .read()
            .map(|s| s.embedding.clone())
            .unwrap_or_default()
    }

    /// Read only the vector index keys. Never load document text, vector blobs or contact a model.
    pub fn embedding_status(
        &self,
        params: &EmbeddingStatusParams,
    ) -> Result<EmbeddingStatus, IndexError> {
        if params.visible_scopes.is_empty() {
            return Ok(EmbeddingStatus::default());
        }
        let binding = self.embedding();
        let provider = binding.provider.as_deref();
        let space = provider.and_then(|p| p.space_id());
        let dimensions = provider.map_or(0, |p| p.dimensions() as u32);
        let runtime = match (provider, space) {
            (None, _) => Some(EmbeddingRuntime::Disabled),
            (_, Some("hashing-v1")) => Some(EmbeddingRuntime::Hashing { dimensions }),
            (_, Some(id)) => Some(EmbeddingRuntime::Bridge {
                dimensions,
                space_id: id.to_string(),
                local: binding.local,
            }),
            _ => None,
        };
        let mut sql = format!(
            "SELECT f.workspace_id, f.visibility,
                    SUM(v.space_id <> '' AND v.space_id = ? AND v.dim = ?),
                    SUM(v.space_id = ''), COUNT(*)
             FROM chunk_vectors v INDEXED BY idx_vectors_space
             JOIN chunks c ON c.id = v.chunk_id
             JOIN files f ON f.file_id = c.file_id
             WHERE f.index_state = 'indexed' AND f.visibility IN ({})
               AND f.workspace_id NOT IN (SELECT workspace_id FROM workspace_activity WHERE frozen = 1)",
            placeholders(params.visible_scopes.len()),
        );
        let mut values = vec![
            Value::Text(space.unwrap_or_default().into()),
            Value::Integer(dimensions.into()),
        ];
        values.extend(params.visible_scopes.iter().cloned().map(Value::Text));
        if let Some(id) = &params.workspace_id {
            sql.push_str(" AND f.workspace_id = ?");
            values.push(Value::Text(id.clone()));
        }
        sql.push_str(" GROUP BY f.workspace_id, f.visibility ORDER BY f.workspace_id");
        let conn = self.catalog.read_conn()?;
        let mut stmt = conn.prepare(&sql)?;
        let workspaces = stmt
            .query_map(params_from_iter(values.iter()), |row| {
                let compatible = row.get::<_, i64>(2)? as u64;
                let unmarked = row.get::<_, i64>(3)? as u64;
                Ok(WorkspaceVectorCounts {
                    workspace_id: row.get(0)?,
                    visibility: row.get(1)?,
                    compatible,
                    unmarked,
                    different: row.get::<_, i64>(4)? as u64 - compatible - unmarked,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        Ok(EmbeddingStatus {
            runtime,
            workspaces,
        })
    }

    pub fn replace_embedding(
        &self,
        provider: Option<Arc<dyn EmbeddingProvider>>,
        local: bool,
    ) -> Result<(), IndexError> {
        let mut guard = self
            .runtime_settings
            .write()
            .map_err(|_| IndexError::Embedding("无法更新向量模型".into()))?;
        store_vector_binding(&*self.catalog.conn()?, provider.as_deref())?;
        guard.embedding = EmbeddingSnapshot { provider, local };
        Ok(())
    }

    pub fn with_chunking_config(self, config: ChunkingConfig) -> Self {
        if let Ok(mut guard) = self.runtime_settings.write() {
            guard.default_chunking = config.clamped();
        }
        self
    }

    pub fn with_initial_settings(self, params: &IndexConfigureParams) -> Result<Self, IndexError> {
        // Also write an empty set on startup to clear exclusions from a previous run.
        self.apply_settings(params, true)?;
        Ok(self)
    }

    // Offline readers must see the same exclusions after a clean shutdown.
    // Keep compatible vectors intact so turning retrieval back on is reversible.
    fn persist_exclusions(&self, disabled: &HashSet<String>) -> Result<(), IndexError> {
        let mut conn = self.catalog.conn()?;
        let tx = conn.transaction()?;
        tx.execute("DELETE FROM vector_exclusions", [])?;
        {
            let mut insert =
                tx.prepare("INSERT INTO vector_exclusions(workspace_id) VALUES (?)")?;
            for id in disabled {
                insert.execute([id])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    /// 运行时热更新全局分块参数及工作区级覆盖（向量开关、独立分块），无需重启 `savaletd`。
    pub fn configure(&self, params: &IndexConfigureParams) -> Result<u32, IndexError> {
        self.apply_settings(params, false)
    }

    fn apply_settings(
        &self,
        params: &IndexConfigureParams,
        initial: bool,
    ) -> Result<u32, IndexError> {
        let mut settings = self
            .runtime_settings
            .write()
            .map_err(|_| IndexError::Embedding("无法更新向量策略".into()))?;
        let mut guard = settings.clone();
        if let Some(chunking) = &params.chunking {
            guard.default_chunking = chunking.clamped();
        }
        let mut applied = 0u32;
        for item in &params.workspace_overrides {
            let ws_id = item.workspace_id.trim();
            if ws_id.is_empty() {
                continue;
            }
            if let Some(embed_enabled) = item.embed_enabled {
                if embed_enabled {
                    guard.disabled_embed_workspaces.remove(ws_id);
                } else {
                    guard.disabled_embed_workspaces.insert(ws_id.to_string());
                }
            }
            match &item.chunking {
                Some(cfg) => {
                    guard.workspace_chunking.insert(ws_id.to_string(), cfg.clamped());
                }
                None => {
                    guard.workspace_chunking.remove(ws_id);
                }
            }
            applied = applied.saturating_add(1);
        }
        if initial || guard.disabled_embed_workspaces != settings.disabled_embed_workspaces {
            self.persist_exclusions(&guard.disabled_embed_workspaces)?;
        }
        *settings = guard;
        Ok(applied)
    }

    /// Older manual splitting dropped entire lines containing an inline separator.
    /// Queue existing indexes once. The ordinary incremental scan checks the source
    /// again, and keeps unchanged chunks available until the replacement is ready.
    pub fn schedule_chunk_repair(&self, workspace_id: &str) -> Result<(), IndexError> {
        let cfg = self.effective_chunking(workspace_id);
        let mut conn = self.catalog.conn()?;
        let tx = conn.transaction()?;
        if tx.query_row(
            "SELECT EXISTS (SELECT 1 FROM workspace_activity WHERE workspace_id=?1 AND frozen=1)",
            [workspace_id],
            |row| row.get::<_, bool>(0),
        )? {
            return Ok(());
        }
        // Revisit old PDF snapshots exactly once, including mixed scan/text
        // documents. Never start a cloud parser job on upgrade.
        if self.parser.as_ref().is_some_and(|p| p.fingerprint().starts_with("builtin:"))
            && tx.execute(
                "INSERT OR IGNORE INTO chunk_migrations(workspace_id, version) VALUES (?1, 2)",
                [workspace_id],
            )? > 0
        {
            tx.execute(
                "UPDATE files SET index_state = 'pending' WHERE workspace_id = ?1
                 AND index_state IN ('skipped', 'indexed') AND processing_depth <> 'catalog-only'
                 AND visibility <> 'blog-public' AND mime = 'application/pdf' AND size_bytes <= ?2",
                params![workspace_id, i64::try_from(self.catalog.max_bytes_for_mime("application/pdf")).unwrap_or(i64::MAX)],
            )?;
        }
        if !cfg.smart_chunk && !cfg.chunk_separator.trim().is_empty() && tx.execute(
            "INSERT OR IGNORE INTO chunk_migrations(workspace_id, version) VALUES (?1, 1)",
            [workspace_id],
        )? > 0 {
            tx.execute(
                "UPDATE files SET index_state = 'pending' WHERE workspace_id = ?1
                 AND index_state = 'indexed' AND processing_depth <> 'catalog-only'",
                [workspace_id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    fn effective_chunking(&self, workspace_id: &str) -> ChunkingConfig {
        self.runtime_settings
            .read()
            .ok()
            .map(|guard| {
                guard
                    .workspace_chunking
                    .get(workspace_id)
                    .cloned()
                    .unwrap_or_else(|| guard.default_chunking.clone())
            })
            .unwrap_or_default()
    }

    fn is_workspace_embed_disabled(&self, workspace_id: &str) -> bool {
        self.runtime_settings
            .read()
            .map(|guard| guard.disabled_embed_workspaces.contains(workspace_id))
            .unwrap_or(true)
    }

    fn binding_current(&self, expected: &EmbeddingSnapshot, workspace_id: Option<&str>) -> bool {
        let Ok(settings) = self.runtime_settings.read() else {
            return false;
        };
        let (Some(current), Some(old)) = (&settings.embedding.provider, &expected.provider) else {
            return false;
        };
        Arc::ptr_eq(current, old)
            && !workspace_id.is_some_and(|id| settings.disabled_embed_workspaces.contains(id))
    }

    fn load_cached_parsed_text(
        &self,
        file_id: &str,
        content_hash: &str,
        expected_fingerprint: Option<&str>,
    ) -> Result<Option<String>, IndexError> {
        let conn = self.catalog.read_conn()?;
        let row: Option<(String, String)> = conn
            .query_row(
                "SELECT text, parser_fingerprint FROM parsed_documents
                 WHERE file_id = ?1 AND content_hash = ?2",
                params![file_id, content_hash],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        match (row, expected_fingerprint) {
            (Some((text, fp)), Some(expected)) if fp == expected => Ok(Some(text)),
            (Some((text, _)), None) => Ok(Some(text)),
            _ => Ok(None),
        }
    }

    /// A full scan still re-reads and verifies the file and re-chunks the text.
    /// Only an identical document input in the active model space can avoid an
    /// upstream call. Consult SQLite, not a queued FileRecord's old indexed_at.
    fn restore_vectors(
        &self,
        doc: &mut PreparedFile<'_>,
        provider: &dyn EmbeddingProvider,
    ) -> Result<(), IndexError> {
        let Some(space) = provider.space_id().filter(|s| !s.is_empty()) else {
            return Ok(());
        };
        let file = doc.file;
        let conn = self.catalog.read_conn()?;
        let mut stmt = conn.prepare_cached(&format!(
            "SELECT c.chunk_index, c.text, v.vector
             FROM chunks c INDEXED BY idx_chunks_file_seq
             JOIN files f ON f.file_id = c.file_id
             CROSS JOIN chunk_vectors v ON v.chunk_id = c.id
             WHERE c.file_id = ?1 AND c.chunk_index >= 0 AND c.chunk_index < ?2
               AND typeof(c.chunk_index) = 'integer'
               AND {CURRENT_CHUNK} AND f.workspace_id = ?3 AND f.doc_id = ?4
               AND f.rel_path = ?5 AND f.content_hash = ?6 AND f.visibility = ?7
               AND v.space_id = ?8 AND v.dim = ?9 AND length(v.vector) = 4 * ?9"
        ))?;
        let mut rows = stmt.query(params![
            file.file_id, doc.vectors.len() as i64, file.workspace_id, file.doc_id,
            file.rel_path, file.content_hash, file.visibility, space, provider.dimensions() as i64
        ])?;
        while let Some(row) = rows.next()? {
            let i = row.get::<_, i64>(0)? as usize;
            if let (ValueRef::Text(text), ValueRef::Blob(bytes)) = (row.get_ref(1)?, row.get_ref(2)?)
                && text == doc.chunks[i].text.as_bytes()
            {
                doc.vectors[i] = blob_to_vector(bytes);
            }
        }
        Ok(())
    }

    /// 限定在同一工作区内合并短文本的向量请求。长文件与富文档独立处理，
    /// 避免批量持有解析结果。每个文件独立提交、报错，保持输入顺序。
    pub fn index_files<'a>(
        &'a self,
        workspace: &'a WorkspaceRoot,
        files: &'a [FileRecord],
    ) -> impl Iterator<Item = (&'a FileRecord, Result<(), IndexError>)> + 'a {
        self.index_files_with_progress(workspace, files, |_, _, _| {})
    }

    /// The callback reports completed chunks, batch size and any gaps. No
    /// text or vectors leave this layer, and no SQLite lock is held here.
    pub fn index_files_with_progress<'a>(
        &'a self,
        workspace: &'a WorkspaceRoot,
        files: &'a [FileRecord],
        embedding_progress: impl FnMut(usize, usize, bool) + 'a,
    ) -> impl Iterator<Item = (&'a FileRecord, Result<(), IndexError>)> + 'a {
        let active = self
            .catalog
            .frozen_ids()
            .is_ok_and(|ids| !ids.contains(&workspace.workspace_id));
        self.index_files_while(workspace, files, move || active, embedding_progress)
    }

    /// The daemon uses an in-memory registration token, replaced on freeze or
    /// removal. Re-enable never reactivates an old parser or embedding batch.
    /// The predicate must be lock-free: it is also checked inside the writer.
    pub fn index_files_while<'a>(
        &'a self,
        workspace: &'a WorkspaceRoot,
        files: &'a [FileRecord],
        current: impl Fn() -> bool + Copy + 'a,
        mut embedding_progress: impl FnMut(usize, usize, bool) + 'a,
    ) -> impl Iterator<Item = (&'a FileRecord, Result<(), IndexError>)> + 'a {
        let short_text =
            |f: &FileRecord| f.size_bytes <= SMALL_TEXT_BYTES && !is_rich_document_mime(&f.mime);
        let embedding = self.embedding();
        let batch_size = if embedding.provider.is_some() {
            EMBED_BATCH_SIZE
        } else {
            1
        };
        files
            .chunks(batch_size)
            .take_while(move |_| current())
            .flat_map(move |window| window.chunk_by(move |a, b| short_text(a) && short_text(b)))
            .take_while(move |_| current())
            .flat_map(move |batch| {
                let mut prepared: Vec<_> = batch
                    .iter()
                    .take_while(|_| current())
                    .map(|f| self.prepare_file(workspace, f, &embedding))
                    .collect();
                let inputs: Vec<_> = prepared
                    .iter()
                    .flatten()
                    .flat_map(|p| p.chunks.iter().zip(&p.vectors))
                    .filter_map(|(chunk, slot)| slot.is_none().then_some(chunk.text.as_str()))
                    .collect();
                let provider = embedding.provider.as_deref();
                let mut fresh = Self::embed_with_progress(
                    provider,
                    &inputs,
                    || current() && self.binding_current(&embedding, Some(&workspace.workspace_id)),
                    &mut embedding_progress,
                ).into_iter();
                // Scatter before writing any file. A stale file or failed commit
                // must never shift another document's vectors.
                for doc in prepared.iter_mut().flatten() {
                    for slot in doc.vectors.iter_mut().filter(|slot| slot.is_none()) {
                        *slot = fresh.next().flatten();
                    }
                }
                debug_assert!(fresh.next().is_none());
                let binding = embedding.clone();
                batch.iter().zip(
                    prepared
                        .into_iter()
                        .map(move |result| self.commit_file(result?, &binding, current)),
                )
            })
    }

    pub fn index_file(
        &self,
        workspace: &WorkspaceRoot,
        file: &FileRecord,
    ) -> Result<(), IndexError> {
        self.index_files(workspace, std::slice::from_ref(file))
            .next()
            .ok_or_else(|| IndexError::DocumentUnavailable(file.doc_id.clone()))?
            .1
    }

    fn prepare_file<'a>(
        &self,
        workspace: &WorkspaceRoot,
        file: &'a FileRecord,
        embedding: &EmbeddingSnapshot,
    ) -> Result<PreparedFile<'a>, IndexError> {
        if file.workspace_id != workspace.workspace_id {
            return Err(IndexError::Unsupported(
                "文件不属于指定工作区".to_string(),
            ));
        }

        let scopes = vec![file.visibility.clone()];
        let resolved = resolve_path(
            self.catalog.policy(),
            workspace,
            &scopes,
            &file.rel_path,
            PathOperation::Read,
        )
        .map_err(|outcome| IndexError::PathForbidden(outcome.reason_code))?;

        let bytes = read_verified_file(
            &resolved.abs_path, file, self.catalog.max_bytes_for_mime(&file.mime),
        )?;
        let mut parsed_to_store: Option<(String, String)> = None;
        let text: String = if is_rich_document_mime(&file.mime) {
            if let Some(parser) = &self.parser {
                let allow_local_ocr = file.visibility != "blog-public";
                // A previously cached private OCR layer must never be reused
                // to expand public visibility after a scope change.
                let fp = if file.mime == "application/pdf" && allow_local_ocr {
                    format!("{}:local-ocr-v1", parser.fingerprint())
                } else {
                    parser.fingerprint().to_owned()
                };
                if let Some(cached) =
                    self.load_cached_parsed_text(&file.file_id, &file.content_hash, Some(&fp))?
                {
                    cached
                } else {
                    let file_name = file
                        .rel_path
                        .rsplit(['/', '\\'])
                        .next()
                        .unwrap_or(&file.rel_path);
                    let parsed = parser.parse(file_name, &file.mime, &bytes, allow_local_ocr)?;
                    parsed_to_store = Some((parsed.parser_used, fp));
                    parsed.text
                }
            } else if file.mime == "text/html" && !bytes.contains(&0) {
                String::from_utf8_lossy(&bytes).into_owned()
            } else {
                return Err(IndexError::Unsupported(
                    "未配置文档解析服务（document_parser）".to_string(),
                ));
            }
        } else {
            if bytes.contains(&0) {
                return Err(IndexError::Unsupported("包含二进制内容".to_string()));
            }
            String::from_utf8_lossy(&bytes).into_owned()
        };

        let chunking_cfg = self.effective_chunking(&file.workspace_id);
        let chunks = chunk_text_with_config(&text, &chunking_cfg);
        if is_rich_document_mime(&file.mime) && chunks.is_empty() {
            return Err(IndexError::Unsupported(
                "文档未提取到可索引正文".to_string(),
            ));
        }
        let title = extract_title(&text, file_stem(&file.rel_path));

        // 向量化属于耗时/计费网络操作，必须在获取 SQLite 连接锁之前批量完成，
        // 同时按工作区策略、处理深度与单文件体积/分块上限进行保护，并遇到欠费/限流立即熔断降级至 FTS5。
        let embed_budget = if embedding.provider.is_none()
            || self.is_workspace_embed_disabled(&file.workspace_id)
        {
            0
        } else {
            max_embed_chunks_for_depth(file.processing_depth, file.size_bytes, embedding.local)
        };
        let mut doc = PreparedFile {
            file,
            title,
            vectors: vec![None; chunks.len().min(embed_budget)],
            chunks,
            parsed: parsed_to_store.map(|(parser, fingerprint)| (parser, fingerprint, text)),
        };
        if !doc.vectors.is_empty() && let Some(provider) = embedding.provider.as_deref() {
            self.restore_vectors(&mut doc, provider)?;
        }
        Ok(doc)
    }

    #[cfg(test)]
    fn embed_documents(
        provider: Option<&dyn EmbeddingProvider>,
        texts: &[&str],
        enabled: impl FnMut() -> bool,
    ) -> Vec<Option<Vec<f32>>> {
        Self::embed_with_progress(provider, texts, enabled, |_, _, _| {})
    }

    /// 每个输入留一个槽位。仅在提供方未处理拆批时尝试单条，额度错误直接熔断，
    /// 其余分块仍然建立词法索引。网络调用期间不占用 SQLite 连接。
    fn embed_with_progress(
        provider: Option<&dyn EmbeddingProvider>,
        texts: &[&str],
        mut enabled: impl FnMut() -> bool,
        mut on_progress: impl FnMut(usize, usize, bool),
    ) -> Vec<Option<Vec<f32>>> {
        let mut vectors = vec![None; texts.len()];
        let Some(embedder) = provider else {
            return vectors;
        };
        if texts.is_empty() {
            return vectors;
        }
        let mut done = 0;
        let mut last_failed = false;
        'batches: for (group, slots) in texts
            .chunks(EMBED_BATCH_SIZE)
            .zip(vectors.chunks_mut(EMBED_BATCH_SIZE))
        {
            if !enabled() {
                break;
            }
            on_progress(done, texts.len(), false);
            match embedder.embed_batch_slots(group) {
                Ok(batch) if batch.len() == group.len() => {
                    for (slot, item) in slots.iter_mut().zip(batch) {
                        *slot = item;
                    }
                    if slots.iter().any(Option::is_none) {
                        // The bridge already attempted fallback. Do not fan out
                        // or start another group after a partial outage/quota.
                        break;
                    }
                    last_failed = false;
                }
                Err(err) if embedder.handles_batch_fallback() || is_fatal_embed_error(&err) => break,
                _ if last_failed => break,
                _ => {
                    last_failed = true;
                    for (slot, text) in slots.iter_mut().zip(group) {
                        if !enabled() {
                            break 'batches;
                        }
                        match embedder.embed(text) {
                            Ok(vector) => {
                                *slot = Some(vector);
                                last_failed = false;
                            }
                            Err(err) if is_fatal_embed_error(&err) => break 'batches,
                            Err(_) => {}
                        }
                    }
                }
            }
            done += slots.iter().filter(|v| v.is_some()).count();
        }
        // A failed provider may stop in the middle of a batch.
        if done != texts.len() {
            done = vectors.iter().filter(|v| v.is_some()).count();
        }
        on_progress(done, texts.len(), done != texts.len());
        vectors
    }

    fn commit_file(
        &self,
        doc: PreparedFile<'_>,
        binding: &EmbeddingSnapshot,
        current: impl Fn() -> bool,
    ) -> Result<(), IndexError> {
        let PreparedFile {
            file,
            title,
            chunks,
            parsed,
            vectors: chunk_vectors,
        } = doc;
        {
            // Same lock order as replace_embedding. No network call is made
            // while holding the settings lock or the SQLite transaction.
            let settings = self.runtime_settings.read()
                .map_err(|_| IndexError::Embedding("无法读取向量配置".into()))?;
            let space_id = match (&settings.embedding.provider, &binding.provider) {
                (Some(current), Some(old)) if Arc::ptr_eq(current, old)
                    && !settings.disabled_embed_workspaces.contains(&file.workspace_id) =>
                    old.space_id().filter(|s| !s.is_empty()),
                _ => None,
            };
            let mut conn = self.catalog.conn()?;
            if !current() {
                return Ok(());
            }
            let tx = conn.transaction()?;
            // A newer scan may supersede this file while embedding is in flight.
            let updated = tx.execute(
                "UPDATE files SET index_state = 'indexed', indexed_at = ?2, error_message = NULL
                 WHERE file_id = ?1 AND content_hash = ?3 AND rel_path = ?4 AND visibility = ?5
                   AND workspace_id = ?6 AND doc_id = ?7
                   AND index_state <> 'deleted' AND EXISTS (
                     SELECT 1 FROM workspaces w
                     WHERE w.workspace_id = files.workspace_id AND w.default_depth <> 'catalog-only'
                       AND w.workspace_id NOT IN (SELECT workspace_id FROM workspace_activity WHERE frozen = 1)
                   )",
                params![file.file_id, now_iso(), file.content_hash, file.rel_path, file.visibility,
                    file.workspace_id, file.doc_id],
            )?;
            if updated == 0 {
                return Ok(());
            }
            delete_chunks(&tx, &file.file_id)?;

            if let Some((parser_used, parser_fingerprint, text)) = &parsed {
                tx.execute(
                    "INSERT INTO parsed_documents (
                        file_id, doc_id, content_hash, parser_fingerprint, text, parser_used, updated_at
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                    ON CONFLICT(file_id) DO UPDATE SET
                        doc_id = excluded.doc_id,
                        content_hash = excluded.content_hash,
                        parser_fingerprint = excluded.parser_fingerprint,
                        text = excluded.text,
                        parser_used = excluded.parser_used,
                        updated_at = excluded.updated_at",
                    params![
                        file.file_id,
                        file.doc_id,
                        file.content_hash,
                        parser_fingerprint,
                        text,
                        parser_used,
                        now_iso(),
                    ],
                )?;
            }

            for (chunk_idx, chunk) in chunks.iter().enumerate() {
                let heading_str = chunk.heading.as_deref().unwrap_or("");
                tx.execute(
                    "INSERT INTO chunks (
                        file_id, doc_id, workspace_id, rel_path, start_line, end_line,
                        title, text, content_hash, heading, chunk_index
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)",
                    params![
                        file.file_id,
                        file.doc_id,
                        file.workspace_id,
                        file.rel_path,
                        i64::from(chunk.start_line),
                        i64::from(chunk.end_line),
                        title,
                        chunk.text,
                        file.content_hash,
                        heading_str,
                        chunk_idx as i64,
                    ],
                )?;

                let chunk_id = tx.last_insert_rowid();
                let fts_source = if heading_str.is_empty() {
                    chunk.text.clone()
                } else {
                    format!("{heading_str}\n{}", chunk.text)
                };
                tx.execute(
                    "INSERT INTO chunk_fts(rowid, text) VALUES (?1, ?2)",
                    params![chunk_id, tokenize_for_fts(&fts_source)],
                )?;

                if let (Some(Some(vector)), Some(space)) = (chunk_vectors.get(chunk_idx), space_id)
                {
                    tx.execute(
                        "INSERT INTO chunk_vectors (chunk_id, dim, space_id, vector)
                         VALUES (?1, ?2, ?3, ?4)",
                        params![chunk_id, vector.len() as i64, space, vector_to_blob(vector)],
                    )?;
                }
            }

            tx.commit()?;
        }

        Ok(())
    }

    /// 删除一个文件的全部分块、向量与富文档解析缓存。
    pub fn remove_file(&self, file_id: &str) -> Result<(), IndexError> {
        self.remove_file_while(file_id, || true)
    }

    /// Check after acquiring the writer, so a resumed scan can never have
    /// its new chunks deleted by an older, cancelled scan.
    pub fn remove_file_while(
        &self,
        file_id: &str,
        current: impl FnOnce() -> bool,
    ) -> Result<(), IndexError> {
        let mut conn = self.catalog.conn()?;
        if !current() {
            return Ok(());
        }
        let tx = conn.transaction()?;
        delete_chunks(&tx, file_id)?;
        tx.execute("DELETE FROM parsed_documents WHERE file_id = ?1", [file_id])?;
        tx.commit()?;
        Ok(())
    }

    /// Query only the current chunks of authorized files. Scope and path
    /// checks precede ranking. Each matching file gets a first passage
    /// before more passages from the same file are considered.
    fn search_source(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        source: &str,
        query: &str,
        limit: u32,
    ) -> Result<Vec<ChunkRow>, IndexError> {
        let key = source.replace('\\', "/");
        if key.encode_utf16().count() > 512
            || key.trim() != key
            || key.starts_with('~')
            || key.contains(':')
            || key.chars().any(|c| c.is_ascii_control())
            || key.split('/').any(|part| matches!(part, "" | "." | ".."))
        {
            return Ok(Vec::new());
        }
        let terms = if query == key {
            Vec::new()
        } else {
            build_fts_relaxed_query(query)
                .map(|q| q.match_terms.into_iter().take(12).collect())
                .unwrap_or_default()
        };
        let score = if terms.is_empty() {
            "0".to_owned()
        } else {
            vec!["(instr(lower(c.text), ?) > 0)"; terms.len()].join(" + ")
        };
        let mut values: Vec<_> = terms.into_iter().map(Value::Text).collect();
        let mut filter = format!("f.visibility IN ({})", placeholders(visible_scopes.len()));
        values.extend(visible_scopes.iter().cloned().map(Value::Text));
        if let Some(workspace) = workspace_id {
            filter.push_str(" AND f.workspace_id = ?");
            values.push(Value::Text(workspace.to_owned()));
        }
        let target = if key.contains('/') {
            values.push(Value::Text(key));
            "replace(f.rel_path, char(92), '/')"
        } else {
            values.extend([Value::Text(format!("/{key}")), Value::Text(format!("/{key}"))]);
            "substr('/' || replace(f.rel_path, char(92), '/'), -length(?))"
        };
        values.push(Value::Integer(i64::from(limit)));
        let sql = format!(
            "WITH matches AS (
                SELECT c.id, c.file_id, c.start_line, {score} AS relevance
                FROM files f CROSS JOIN chunks c ON c.file_id = f.file_id
                WHERE {filter} AND {target} = ? COLLATE NOCASE
                  AND {CURRENT_CHUNK} AND trim(c.text) != ''
             ), ranked AS (
                SELECT id, relevance, row_number() OVER (
                  PARTITION BY file_id ORDER BY relevance DESC, start_line, id
                ) AS pos FROM matches
             )
             SELECT c.id, c.doc_id, c.start_line, c.end_line, c.title, c.text,
                    c.rel_path, c.workspace_id, c.content_hash, f.visibility,
                    c.file_id, c.heading, c.chunk_index
             FROM ranked r JOIN chunks c ON c.id = r.id JOIN files f ON f.file_id = c.file_id
             ORDER BY r.pos, r.relevance DESC, c.start_line, c.id LIMIT ?"
        );
        let conn = self.catalog.read_conn()?;
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(values), row_to_chunk)?;
        Ok(rows.collect::<Result<Vec<_>, _>>()?)
    }

    fn search_lexical(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        fts_query: &str,
        limit: u32,
        doc_cap: u32,
    ) -> Result<Vec<ChunkRow>, IndexError> {
        let mut filter = format!("f.visibility IN ({})", placeholders(visible_scopes.len()));
        let mut grants: Vec<_> = visible_scopes.iter().cloned().map(Value::Text).collect();
        if let Some(workspace_id) = workspace_id {
            filter.push_str(" AND f.workspace_id = ?");
            grants.push(Value::Text(workspace_id.to_string()));
        }
        let conn = self.catalog.read_conn()?;
        let snapshot = conn.unchecked_transaction()?;
        let plan = if workspace_id.is_some() || visible_scopes.len() == 1 {
            lexical_plan(&snapshot, &filter, &grants)?
        } else {
            LexicalPlan::Mixed
        };
        let join = if plan == LexicalPlan::Small { "JOIN" } else { "CROSS JOIN" };
        let mut sql = format!(
            "SELECT c.id, c.doc_id, c.start_line, c.end_line, c.title, c.text,
                    c.rel_path, c.workspace_id, c.content_hash, f.visibility,
                    c.file_id, c.heading, c.chunk_index
             FROM chunk_fts
             {join} chunks c ON c.id = chunk_fts.rowid
             {join} files f ON f.file_id = c.file_id
             WHERE chunk_fts MATCH ?1 AND {CURRENT_CHUNK} AND {filter}"
        );
        let mut values = vec![Value::Text(fts_query.to_owned())];
        values.extend_from_slice(&grants);
        if plan == LexicalPlan::Scoped {
            // Membership before seeking unrelated chunks. CAST prevents IN
            // from turning into one FTS probe per rowid. Keep the full ACL
            // and current-chunk checks above, before any LIMIT.
            sql.push_str(&format!(
                " AND CAST(chunk_fts.rowid AS INTEGER) IN (SELECT c.id FROM files f
                 JOIN chunks c ON c.file_id = f.file_id WHERE {filter})"
            ));
            values.extend(grants);
        }
        let order = if plan == LexicalPlan::Wide
            || (plan == LexicalPlan::Mixed && fts_query.contains(" OR "))
        {
            " AND chunk_fts.rank MATCH 'bm25()' ORDER BY chunk_fts.rank LIMIT ?"
        } else {
            " ORDER BY bm25(chunk_fts), c.id LIMIT ?"
        };
        let page = |sql: &str, mut values: Vec<Value>| -> Result<Vec<ChunkRow>, IndexError> {
            values.push(Value::Integer(i64::from(limit)));
            let mut stmt = snapshot.prepare(&format!("{sql}{order}"))?;
            let rows = stmt.query_map(params_from_iter(values.iter()), row_to_chunk)?;
            Ok(rows.collect::<Result<Vec<_>, _>>()?)
        };
        let mut hits = page(&sql, values.clone())?;
        // When a long document consumes the whole window, growing LIMIT by a
        // constant still misses short amendments. Refill once from other documents.
        if doc_cap > 0 && hits.len() == limit as usize {
            let seen: HashSet<_> = hits.iter().map(|h| &h.doc_id).collect();
            if seen.len() * (doc_cap as usize) < limit as usize {
                sql.push_str(&format!(" AND c.doc_id NOT IN ({})", placeholders(seen.len())));
                values.extend(seen.into_iter().cloned().map(Value::Text));
                hits.extend(page(&sql, values)?);
            }
        }
        Ok(hits)
    }

    fn search_vector(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        query: &str,
        limit: u32,
        min_score_override: Option<f32>,
    ) -> Result<Vec<(ChunkRow, f32)>, IndexError> {
        let binding = self.embedding();
        let unavailable = || IndexError::Embedding("当前可见范围没有匹配模型的向量".into());
        let embedder = binding.provider.as_deref().ok_or_else(unavailable)?;
        let limit = limit as usize;
        if limit == 0 {
            return Ok(Vec::new());
        }

        let mut values: Vec<Value> = visible_scopes.iter().cloned().map(Value::Text).collect();
        let mut scope = format!("f.visibility IN ({})", placeholders(visible_scopes.len()));
        if let Some(id) = workspace_id {
            if self.is_workspace_embed_disabled(id) {
                return Err(unavailable());
            }
            // Prefer the workspace index when directories share a visibility.
            scope = format!("likely({scope}) AND f.workspace_id = ?");
            values.push(Value::Text(id.into()));
        }
        // Driving the join from a small scope avoids visiting unrelated vectors
        // twice. On large scopes keep the sequential model scan. The bounded
        // probe only chooses the plan, never limits the number of candidates.
        let reader = self.catalog.vector_read_conn()?;
        let probe = format!(
            "SELECT EXISTS(SELECT 1 FROM files f WHERE {scope}
               AND f.index_state = 'indexed' LIMIT 1 OFFSET 256)"
        );
        let files_first = !reader.query_row(&probe, params_from_iter(values.iter()), |row| {
            row.get::<_, bool>(0)
        })?;
        let sources = if files_first {
            "files f CROSS JOIN chunks c ON c.file_id = f.file_id
                     CROSS JOIN chunk_vectors v ON v.chunk_id = c.id"
        } else {
            "chunks c JOIN files f ON f.file_id = c.file_id
                      JOIN chunk_vectors v ON v.chunk_id = c.id"
        };
        let mut from = format!(
            " FROM {sources} WHERE {CURRENT_CHUNK}
                AND f.workspace_id NOT IN (SELECT workspace_id FROM vector_exclusions)
                AND {scope} AND v.dim = ?"
        );
        values.push(Value::Integer(embedder.dimensions() as i64));
        let known = embedder.space_id();
        if let Some(id) = known {
            from.push_str(" AND v.space_id = ?");
            values.push(Value::Text(id.into()));
        } else {
            from.push_str(" AND v.space_id <> ''");
        }
        // Do not send a query to the provider if it cannot find a compatible
        // vector in this scope. Never hold a SQLite connection across HTTP.
        if files_first && let Some(space) = known {
            // An empty or newly changed model can be ruled out by its covering index.
            if !reader.query_row(
                "SELECT EXISTS(SELECT 1 FROM chunk_vectors WHERE space_id = ? AND dim = ?)",
                params![space, embedder.dimensions() as i64],
                |row| row.get::<_, bool>(0),
            )? {
                return Err(unavailable());
            }
        }
        let exists = reader.query_row(
            &format!("SELECT EXISTS(SELECT 1{from})"),
            params_from_iter(values.iter()),
            |row| row.get::<_, bool>(0),
        )?;
        drop(reader);
        if !exists {
            return Err(unavailable());
        }
        let query_vector = embedder.embed_query(query)?;
        if !self.binding_current(&binding, workspace_id) {
            return Err(unavailable());
        }
        if known.is_none() {
            from.push_str(" AND v.space_id = ?");
            values.push(Value::Text(
                embedder.space_id().ok_or_else(unavailable)?.into(),
            ));
        }
        let query_norm_squared: f32 = query_vector.iter().map(|value| value * value).sum();
        if query_norm_squared <= f32::EPSILON {
            return Ok(Vec::new());
        }
        let query_norm = query_norm_squared.sqrt();
        let sql = format!("SELECT v.chunk_id, v.vector{from}");
        let conn = self.catalog.vector_read_conn()?;
        // 在同一快照内校验范围、排序并取回正文，避免两次 SELECT 之间看到不同的权限或版本。
        let snapshot = conn.unchecked_transaction()?;
        let mut stmt = snapshot.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(values.iter()))?;

        let min_cosine = if let Some(custom) = min_score_override {
            if custom.is_finite() {
                custom.clamp(0.0, 0.95)
            } else {
                DENSE_VECTOR_MIN_COSINE
            }
        } else if binding.local || embedder.dimensions() >= 384 {
            DENSE_VECTOR_MIN_COSINE
        } else {
            0.0
        };

        let vector_bytes = query_vector.len() * size_of::<f32>();
        let mut winners = Vec::<(i64, f32)>::with_capacity(limit);
        let mut compatible = false;
        while let Some(row) = rows.next()? {
            let chunk_id = row.get(0)?;
            let blob = match row.get_ref(1)? {
                ValueRef::Blob(blob) => blob,
                value => {
                    return Err(rusqlite::Error::InvalidColumnType(
                        1,
                        "vector".into(),
                        value.data_type(),
                    )
                    .into());
                }
            };
            if blob.len() != vector_bytes {
                continue;
            }
            compatible = true;

            let (mut dot, mut norm_squared) = (0.0f32, 0.0f32);
            for (query_value, bytes) in query_vector.iter().zip(blob.chunks_exact(4)) {
                let value = f32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
                dot += query_value * value;
                norm_squared += value * value;
            }
            if norm_squared <= f32::EPSILON {
                continue;
            }
            let score = dot / (query_norm * norm_squared.sqrt());
            if score > min_cosine {
                let position = winners.partition_point(|&(id, current)| {
                    current > score || (current == score && id < chunk_id)
                });
                if position < limit {
                    if winners.len() == limit {
                        winners.pop();
                    }
                    winners.insert(position, (chunk_id, score));
                }
            }
        }
        drop(rows);
        drop(stmt);

        if !compatible {
            return Err(unavailable());
        }
        let mut chunks = snapshot.prepare(
            "SELECT c.id, c.doc_id, c.start_line, c.end_line, c.title, c.text,
                    c.rel_path, c.workspace_id, c.content_hash, f.visibility, c.file_id, c.heading, c.chunk_index
             FROM chunks c JOIN files f ON f.file_id = c.file_id
             WHERE c.id = ?1",
        )?;
        winners
            .into_iter()
            .map(|(id, score)| Ok((chunks.query_row([id], row_to_chunk)?, score)))
            .collect()
    }

    /// 第二/三阶段渐进降级词法检索（先高辨识度强词项 OR，不足时再回落中文二元组 OR），
    /// 附带词项覆盖度重排与假阳性过滤，避免大代码仓上泛化二元组拖慢查询。
    fn search_lexical_relaxed(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        relaxed: &RelaxedFtsQuery,
        limit: u32,
        exclude_ids: &HashSet<i64>,
        hierarchical: bool,
    ) -> Result<Vec<ChunkRow>, IndexError> {
        let fetch_limit = (limit.saturating_mul(3)).clamp(24, 60);
        let mut raw_hits = if let Some(strong_expr) = &relaxed.strong_fts_expr {
            self.search_lexical(visible_scopes, workspace_id, strong_expr, fetch_limit, 0)?
        } else {
            Vec::new()
        };
        if raw_hits.len() < limit as usize && relaxed.strong_fts_expr.as_deref() != Some(relaxed.fts_expr.as_str()) {
            let seen: HashSet<i64> = raw_hits.iter().map(|c| c.chunk_id).collect();
            let extra = self.search_lexical(visible_scopes, workspace_id, &relaxed.fts_expr, fetch_limit, 0)?;
            for row in extra {
                if !seen.contains(&row.chunk_id) {
                    raw_hits.push(row);
                }
            }
        }
        if raw_hits.is_empty() {
            return Ok(Vec::new());
        }

        let total_terms = relaxed.match_terms.len();
        let ascii = relaxed.match_terms.iter().all(|term| term.is_ascii());
        // 单、双词的英文查询只需一次命中，包含单复数变体。SQL 已按 BM25 排序。
        if !hierarchical && ascii && (1..=2).contains(&total_terms) {
            return Ok(raw_hits
                .into_iter()
                .filter(|hit| !exclude_ids.contains(&hit.chunk_id))
                .take(limit as usize)
                .collect());
        }
        let total_strong = relaxed.strong_terms.len();
        let min_matches = if total_terms <= 2 {
            1
        } else if total_terms <= 6 {
            2
        } else {
            ((total_terms * 35 + 99) / 100).max(3)
        };

        let parents = if hierarchical && total_strong >= 2 {
            parent_support(&raw_hits, &relaxed.strong_terms, false)
        } else if hierarchical && total_strong == 0 && total_terms >= 5 {
            parent_support(&raw_hits, &relaxed.match_terms, true)
        } else {
            HashMap::new()
        };
        let mut scored: Vec<(usize, usize, usize, usize, ChunkRow)> = Vec::new();
        for (bm25_rank, chunk) in raw_hits.into_iter().enumerate() {
            if exclude_ids.contains(&chunk.chunk_id) {
                continue;
            }
            let haystack = format!(
                "{}\n{}\n{}",
                chunk.title.to_lowercase(),
                chunk.rel_path.to_lowercase(),
                chunk.text.to_lowercase()
            );
            let strong_hits = relaxed
                .strong_terms
                .iter()
                .filter(|term| haystack.contains(term.as_str()))
                .count();
            let distinct_hits = relaxed
                .match_terms
                .iter()
                .filter(|term| haystack.contains(term.as_str()))
                .count();

            // 覆盖度门禁：多词或长中文问句至少命中足够多的独立概念/强词项，避免单通用词造成假阳性。
            let passes_coverage = if total_strong >= 2 && strong_hits >= 2 {
                true
            } else if total_strong == 1 && strong_hits >= 1 && total_terms <= 4 {
                true
            } else {
                distinct_hits >= min_matches
            };

            let parent = parents.get(&chunk.chunk_id).copied().unwrap_or_default();
            if passes_coverage || parent >= 2 {
                scored.push((strong_hits.max(parent), strong_hits, distinct_hits, bm25_rank, chunk));
            }
        }

        // 长英文查询仍需通过覆盖度门槛，再保留 BM25 的稀有术语权重。
        // 中文及混合文本优先考虑完整词项，避免重叠二元组主导排序。
        if !ascii || hierarchical {
            scored.sort_by(|a, b| {
                b.0.cmp(&a.0)
                    .then_with(|| b.1.cmp(&a.1))
                    .then_with(|| b.2.cmp(&a.2))
                    .then_with(|| a.3.cmp(&b.3))
            });
        }
        scored.truncate(limit as usize);
        Ok(scored.into_iter().map(|(_, _, _, _, chunk)| chunk).collect())
    }

    /// 向量检索失败时只吞掉“Embedding 服务不可用”这一种可降级错误；
    /// SQLite 等存储错误必须继续向上报，不能被静默伪装成空结果。
    fn vector_hits(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        query: &str,
        limit: u32,
        min_score_override: Option<f32>,
    ) -> Result<(Vec<(ChunkRow, f32)>, bool), IndexError> {
        match self.search_vector(visible_scopes, workspace_id, query, limit, min_score_override) {
            Ok(hits) => Ok((hits, true)),
            Err(IndexError::Embedding(_)) => Ok((Vec::new(), false)),
            Err(err) => Err(err),
        }
    }

    fn fuse(
        &self,
        query: &str,
        lexical: Vec<ChunkRow>,
        vector: Vec<(ChunkRow, f32)>,
        top_k: u32,
        options: &SearchOptions,
    ) -> Result<Vec<Evidence>, IndexError> {
        let vector_weight = if options.rrf_vector_weight.is_finite() {
            options.rrf_vector_weight.clamp(0.1, 5.0)
        } else {
            1.0
        };

        struct FusedEntry {
            chunk: ChunkRow,
            raw_score: f32,
            lexical_rank: Option<u32>,
            vector_score: Option<f32>,
        }

        let mut fused: HashMap<i64, FusedEntry> = HashMap::new();

        for (rank, chunk) in lexical.into_iter().enumerate() {
            let score = 1.0 / (RRF_K + rank as f32 + 1.0);
            fused.insert(
                chunk.chunk_id,
                FusedEntry {
                    chunk,
                    raw_score: score,
                    lexical_rank: Some((rank + 1) as u32),
                    vector_score: None,
                },
            );
        }
        for (rank, (chunk, cosine)) in vector.into_iter().enumerate() {
            let score = vector_weight / (RRF_K + rank as f32 + 1.0);
            fused
                .entry(chunk.chunk_id)
                .and_modify(|entry| {
                    entry.raw_score += score;
                    entry.vector_score = Some(cosine);
                })
                .or_insert(FusedEntry {
                    chunk,
                    raw_score: score,
                    lexical_rank: None,
                    vector_score: Some(cosine),
                });
        }

        let mut results: Vec<(FusedEntry, f32, f32)> = fused
            .into_values()
            .map(|entry| {
                let weight = if options.source_path.is_some() {
                    1.0
                } else {
                    chunk_quality_weight(&entry.chunk.rel_path, &entry.chunk.text, query)
                };
                let final_score = entry.raw_score * weight;
                (entry, final_score, weight)
            })
            .collect();
        results.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.chunk.chunk_id.cmp(&b.0.chunk.chunk_id))
        });

        if options.parent_child_enabled {
            // Keep the strongest fine-grained match. Apply bounded diminishing
            // returns rather than a hard one-hit cap to the rest of the page.
            let mut documents = HashMap::new();
            let mut sections = HashMap::new();
            let adjusted = results.iter().map(|(entry, score, _)| {
                let doc = documents.entry(&entry.chunk.doc_id).or_insert(0usize);
                let section = sections.entry(entry.chunk.parent()).or_insert(0usize);
                let penalty = 1.0 + 0.08 * (*doc).min(3) as f32 + 0.05 * (*section).min(3) as f32;
                *doc += 1;
                *section += 1;
                *score / penalty
            }).collect::<Vec<_>>();
            for (item, score) in results.iter_mut().zip(adjusted) {
                item.1 = score;
            }
            results.sort_by(|a, b| b.1.total_cmp(&a.1));
        }

        // 先保留排名靠前的命中。扩展后完全相同的窗口不重复占名额，
        // 继续从本次召回的候选里递补，绝不因同文档或部分重叠丢掉其他段落。
        let radius = options.adjacent_chunks.min(3);
        let per_doc_cap = options.max_chunks_per_doc as usize;
        let limit = top_k as usize;
        let mut per_doc: HashMap<String, usize> = HashMap::new();
        let mut selected: Vec<(FusedEntry, f32, f32)> = Vec::with_capacity(limit);
        let mut adjacent_map = HashMap::new();
        let mut candidates = results.into_iter();
        while selected.len() < limit {
            let batch: Vec<_> = candidates
                .by_ref()
                .filter(|(e, _, _)| {
                    per_doc_cap == 0
                        || per_doc.get(&e.chunk.doc_id).copied().unwrap_or(0) < per_doc_cap
                })
                .take(limit)
                .collect();
            if batch.is_empty() {
                break;
            }
            if radius > 0 {
                let anchors: Vec<_> = batch.iter().map(|(e, _, _)| &e.chunk).collect();
                adjacent_map.extend(self.load_adjacent_context(&anchors, radius)?);
            }
            for item in batch {
                let chunk = &item.0.chunk;
                if radius > 0 {
                    // 再读取期间文档版本或可见性发生变化，跳过失效的命中。
                    let Some(adj) = adjacent_map.get(&chunk.chunk_id) else {
                        continue;
                    };
                    if selected.iter().any(|(prior, _, _)| {
                        let other = &prior.chunk;
                        chunk.file_id == other.file_id
                            && chunk.content_hash == other.content_hash
                            && adj.same_passage(chunk, &adjacent_map[&other.chunk_id], other)
                    }) {
                        continue;
                    }
                }
                if per_doc_cap > 0 {
                    let count = per_doc.entry(chunk.doc_id.clone()).or_insert(0);
                    if *count >= per_doc_cap {
                        continue;
                    }
                    *count += 1;
                }
                selected.push(item);
                if selected.len() >= limit {
                    break;
                }
            }
        }
        Ok(selected
            .into_iter()
            .map(|(entry, score, quality_weight)| {
                let chunk = entry.chunk;
                let mime = classify_mime(&chunk.rel_path);
                let heading = if chunk.heading.trim().is_empty() {
                    None
                } else {
                    Some(chunk.heading)
                };
                let adj = adjacent_map
                    .get(&chunk.chunk_id)
                    .filter(|ctx| ctx.has_neighbors());
                let score_breakdown = if options.include_diagnostics {
                    Some(ScoreBreakdown {
                        fused_score: score,
                        lexical_rank: entry.lexical_rank,
                        vector_score: entry.vector_score,
                        rerank_score: None,
                        quality_weight: Some(quality_weight),
                    })
                } else {
                    None
                };

                Evidence {
                    evidence_id: evidence_id_for(chunk.chunk_id, &chunk.content_hash),
                    doc_id: chunk.doc_id,
                    source_type: source_type_for(&chunk.rel_path, mime),
                    source_id: chunk.rel_path.clone(),
                    title: chunk.title,
                    locator: EvidenceLocator {
                        workspace_id: Some(chunk.workspace_id),
                        path: Some(chunk.rel_path),
                        start_line: Some(chunk.start_line),
                        end_line: Some(chunk.end_line),
                        url: None,
                    },
                    text: chunk.text,
                    content_version: chunk.content_hash,
                    visibility: chunk.visibility,
                    score: Some(score),
                    heading,
                    context_before: adj.and_then(|a| a.before.clone()),
                    context_after: adj.and_then(|a| a.after.clone()),
                    context_start_line: adj.map(|a| a.start_line),
                    context_end_line: adj.map(|a| a.end_line),
                    score_breakdown,
                }
            })
            .collect())
    }

    /// 批量加载所有命中分块的同文件相邻分块（前后各 `radius` 块），
    /// 并基于精确行号自动剔除因 `chunk_overlap` 产生的重叠行，保证拼接零重复。
    fn load_adjacent_context(
        &self,
        anchors: &[&ChunkRow],
        radius: u8,
    ) -> Result<HashMap<i64, AdjacentContext>, IndexError> {
        if anchors.is_empty() || radius == 0 {
            return Ok(HashMap::new());
        }

        // (file_id, chunk_index, id) 索引允许跳过长文的其余正文。
        // 旧库可能有重复或不连续的 chunk_index，用 id 决定同序号的顺序。
        let requested = vec!["(?, ?, ?, ?, ?)"; anchors.len()].join(",");
        let sql = format!(
            "WITH requested(chunk_id, file_id, content_hash, workspace_id, visibility) AS (VALUES {requested}),
             anchors AS (
               SELECT c.id, c.file_id, c.chunk_index, c.content_hash, c.workspace_id
               FROM requested r JOIN chunks c ON c.id = r.chunk_id JOIN files f ON f.file_id = c.file_id
               WHERE c.file_id = r.file_id AND c.content_hash = r.content_hash AND c.workspace_id = r.workspace_id
                 AND f.workspace_id = r.workspace_id AND f.content_hash = r.content_hash
                 AND f.visibility = r.visibility AND {CURRENT_CHUNK}
             )
             SELECT a.id, n.id, n.start_line, n.text
             FROM anchors a CROSS JOIN chunks n
             WHERE n.id IN (
               SELECT id FROM (
                 SELECT id FROM chunks WHERE file_id = a.file_id AND (chunk_index, id) < (a.chunk_index, a.id)
                 ORDER BY chunk_index DESC, id DESC LIMIT ?
               )
               UNION ALL SELECT a.id
               UNION ALL SELECT id FROM (
                 SELECT id FROM chunks WHERE file_id = a.file_id AND (chunk_index, id) > (a.chunk_index, a.id)
                 ORDER BY chunk_index, id LIMIT ?
               )
             ) AND n.content_hash = a.content_hash AND n.workspace_id = a.workspace_id
             ORDER BY a.id, n.chunk_index, n.id"
        );
        let mut values = Vec::with_capacity(anchors.len() * 5 + 2);
        for anchor in anchors {
            values.extend([
                Value::Integer(anchor.chunk_id),
                Value::Text(anchor.file_id.clone()),
                Value::Text(anchor.content_hash.clone()),
                Value::Text(anchor.workspace_id.clone()),
                Value::Text(anchor.visibility.clone()),
            ]);
        }
        values.extend([Value::Integer(radius.into()), Value::Integer(radius.into())]);
        let conn = self.catalog.read_conn()?;
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(values.iter()))?;

        struct NeighborChunk {
            chunk_id: i64,
            start_line: u32,
            text: String,
        }

        let mut neighbors: HashMap<i64, Vec<NeighborChunk>> = HashMap::new();
        while let Some(row) = rows.next()? {
            neighbors
                .entry(row.get(0)?)
                .or_default()
                .push(NeighborChunk {
                    chunk_id: row.get(1)?,
                    start_line: row.get::<_, i64>(2)?.max(1) as u32,
                    text: row.get(3)?,
                });
        }
        const MAX_SIDE_CHARS: usize = 2400;
        let radius = radius as usize;
        let mut out = HashMap::with_capacity(anchors.len());

        for anchor in anchors {
            let Some(list) = neighbors.get(&anchor.chunk_id) else {
                continue;
            };
            let Some(pos) = list.iter().position(|c| c.chunk_id == anchor.chunk_id) else {
                continue;
            };

            let before_start = pos.saturating_sub(radius);
            let mut before_lines: Vec<(u32, String)> = Vec::new();
            let mut last_line_emitted = 0u32;
            for neighbor in &list[before_start..pos] {
                for (offset, line) in neighbor.text.lines().enumerate() {
                    let line_no = neighbor.start_line.saturating_add(offset as u32);
                    if line_no <= last_line_emitted || line_no >= anchor.start_line {
                        continue;
                    }
                    last_line_emitted = line_no;
                    before_lines.push((line_no, line.to_string()));
                }
            }
            // 前文保留最贴近锚点的末尾行，确保截断时紧邻上下文不被截掉。
            let (before_text, ctx_start_line) =
                trim_before_lines(&before_lines, anchor.start_line, MAX_SIDE_CHARS);

            let after_end = (pos + 1 + radius).min(list.len());
            let mut after_lines: Vec<(u32, String)> = Vec::new();
            let mut after_last_emitted = anchor.end_line;
            for neighbor in &list[(pos + 1)..after_end] {
                for (offset, line) in neighbor.text.lines().enumerate() {
                    let line_no = neighbor.start_line.saturating_add(offset as u32);
                    if line_no <= after_last_emitted {
                        continue;
                    }
                    after_last_emitted = line_no;
                    after_lines.push((line_no, line.to_string()));
                }
            }
            let (after_text, ctx_end_line) =
                trim_after_lines(&after_lines, anchor.end_line, MAX_SIDE_CHARS);

            out.insert(
                anchor.chunk_id,
                AdjacentContext {
                    before: before_text,
                    after: after_text,
                    start_line: ctx_start_line,
                    end_line: ctx_end_line,
                },
            );
        }

        Ok(out)
    }
}

struct AdjacentContext {
    before: Option<String>,
    after: Option<String>,
    start_line: u32,
    end_line: u32,
}

impl AdjacentContext {
    fn has_neighbors(&self) -> bool {
        self.before.is_some() || self.after.is_some()
    }

    fn lines<'a>(&'a self, chunk: &'a ChunkRow) -> impl Iterator<Item = &'a str> {
        self.before
            .as_deref()
            .into_iter()
            .chain(std::iter::once(chunk.text.as_str()))
            .chain(self.after.as_deref())
            .flat_map(str::lines)
    }

    fn same_passage(&self, chunk: &ChunkRow, other: &Self, prior: &ChunkRow) -> bool {
        self.has_neighbors()
            && self.start_line == other.start_line
            && self.end_line == other.end_line
            && self.lines(chunk).eq(other.lines(prior))
    }
}

fn trim_before_lines(
    lines: &[(u32, String)],
    anchor_start: u32,
    max_chars: usize,
) -> (Option<String>, u32) {
    if lines.is_empty() {
        return (None, anchor_start);
    }
    let mut kept_rev: Vec<&(u32, String)> = Vec::new();
    let mut chars = 0usize;
    for item in lines.iter().rev() {
        let add = item.1.chars().count() + usize::from(!kept_rev.is_empty());
        if !kept_rev.is_empty() && chars + add > max_chars {
            break;
        }
        chars += add;
        kept_rev.push(item);
    }
    kept_rev.reverse();
    let first_line = kept_rev.first().map(|(l, _)| *l).unwrap_or(anchor_start);
    let text = kept_rev
        .iter()
        .map(|(_, s)| s.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    if text.trim().is_empty() {
        (None, anchor_start)
    } else {
        (Some(text), first_line.min(anchor_start))
    }
}

fn trim_after_lines(
    lines: &[(u32, String)],
    anchor_end: u32,
    max_chars: usize,
) -> (Option<String>, u32) {
    if lines.is_empty() {
        return (None, anchor_end);
    }
    let mut kept: Vec<&(u32, String)> = Vec::new();
    let mut chars = 0usize;
    for item in lines {
        let add = item.1.chars().count() + usize::from(!kept.is_empty());
        if !kept.is_empty() && chars + add > max_chars {
            break;
        }
        chars += add;
        kept.push(item);
    }
    let last_line = kept.last().map(|(l, _)| *l).unwrap_or(anchor_end);
    let text = kept
        .iter()
        .map(|(_, s)| s.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    if text.trim().is_empty() {
        (None, anchor_end)
    } else {
        (Some(text), last_line.max(anchor_end))
    }
}

/// 按文件路径与内容特征对测试夹具、内联单测块、锁文件与 IDE 元数据做确定性降权，
/// 防止代码仓自引用或测试断言压过真实文档。
fn chunk_quality_weight(rel_path: &str, text: &str, query: &str) -> f32 {
    let lower_path = rel_path.replace('\\', "/").to_lowercase();
    let lower_query = query.to_lowercase();
    let wants_tests = lower_query.contains("test")
        || lower_query.contains("spec")
        || lower_query.contains("benchmark")
        || lower_query.contains("eval")
        || query.contains("测试");

    if lower_path.contains("/.idea/")
        || lower_path.starts_with(".idea/")
        || lower_path.contains("/.vscode/")
        || lower_path.starts_with(".vscode/")
        || lower_path.ends_with("pnpm-lock.yaml")
        || lower_path.ends_with("package-lock.json")
        || lower_path.ends_with("cargo.lock")
    {
        return 0.25;
    }

    if !wants_tests
        && (lower_path.contains(".test.")
            || lower_path.contains(".spec.")
            || lower_path.contains("/__tests__/")
            || lower_path.contains("/eval/datasets/")
            || lower_path.ends_with("benchmark-v1.json")
            || text.contains("#[test]")
            || text.contains("#[cfg(test)]"))
    {
        return 0.4;
    }

    1.0
}

impl SearchEngine for SqliteIndex {
    fn search(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        query: &str,
        mode: SearchMode,
        top_k: u32,
    ) -> Result<Vec<Evidence>, IndexError> {
        Ok(self
            .search_detailed(
                visible_scopes,
                workspace_id,
                query,
                mode,
                top_k,
                &SearchOptions::default(),
            )?
            .hits)
    }

    fn search_detailed(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        query: &str,
        mode: SearchMode,
        top_k: u32,
        options: &SearchOptions,
    ) -> Result<IndexSearchResult, IndexError> {
        let started = Instant::now();
        if visible_scopes.is_empty() || query.trim().is_empty() || top_k == 0 {
            return Ok(IndexSearchResult {
                hits: Vec::new(),
                diagnostics: options.include_diagnostics.then(|| SearchDiagnostics {
                    effective_mode: mode,
                    lexical_hits: 0,
                    vector_hits: 0,
                    vector_available: self.embedding().provider.is_some(),
                    elapsed_ms: started.elapsed().as_millis() as u64,
                }),
            });
        }

        let top_k = top_k.min(50);
        // Reserve room for other documents before applying the per-document cap.
        let diversify = options.parent_child_enabled ||
            (options.max_chunks_per_doc > 0 && options.max_chunks_per_doc < top_k);
        let candidate_limit = (top_k * 3).max(if diversify { 32 } else { 12 });

        let mode = if options.source_path.is_some() { SearchMode::Lexical } else { mode };
        let run_lexical = |limit: u32| -> Result<Vec<ChunkRow>, IndexError> {
            if let Some(source) = &options.source_path {
                return self.search_source(visible_scopes, workspace_id, source, query, limit);
            }
            // 第一阶段：严格短语 AND 词法检索（最高精度）。
            let mut lexical = match build_fts_query(query) {
                Some(fts_query) => {
                    let cap = if options.parent_child_enabled { 1 } else { options.max_chunks_per_doc.min(top_k) };
                    self.search_lexical(visible_scopes, workspace_id, &fts_query, limit, cap)?
                }
                None => Vec::new(),
            };

            // 第二阶段：严格 AND 召回不足时，自动渐进降级为中文切词 + 二元组 OR（带覆盖度重排）。
            if lexical.len() < top_k as usize {
                if let Some(relaxed) = build_fts_relaxed_query(query) {
                    let exclude: HashSet<i64> = lexical.iter().map(|c| c.chunk_id).collect();
                    let needed = limit.saturating_sub(lexical.len() as u32).max(top_k);
                    let extra = self.search_lexical_relaxed(
                        visible_scopes,
                        workspace_id,
                        &relaxed,
                        needed,
                        &exclude,
                        options.parent_child_enabled,
                    )?;
                    lexical.extend(extra);
                }
            }
            // Never consult a global spelling dictionary. FTS must join
            // current chunks to the same scopes and workspace on every probe.
            let term = query.trim();
            if lexical.is_empty()
                && (6..=32).contains(&term.len())
                && term.as_bytes()[0].is_ascii_alphabetic()
                && term.bytes().skip(1).all(|b| b.is_ascii_lowercase())
            {
                let word = term.to_ascii_lowercase();
                let prefix = &word[..(word.len() / 2).min(6)];
                let page = self.search_lexical(
                    visible_scopes, workspace_id, &format!("\"{prefix}\"*"), 49, 0,
                )?;
                if !page.is_empty() && page.len() < 49 {
                    lexical = spelling_hits(&word, page, limit);
                }
            }
            Ok(lexical)
        };

        let (mut hits, lexical_count, vector_count, vector_available, effective_mode) = match mode {
            SearchMode::Lexical => {
                let lexical = run_lexical(candidate_limit)?;
                let lex_len = lexical.len() as u32;
                let hits = self.fuse(query, lexical, Vec::new(), top_k, options)?;
                (
                    hits,
                    lex_len,
                    0u32,
                    self.embedding().provider.is_some(),
                    SearchMode::Lexical,
                )
            }
            SearchMode::Hybrid => {
                let lexical = run_lexical(candidate_limit)?;
                let (vector, vec_avail) = self.vector_hits(
                    visible_scopes,
                    workspace_id,
                    query,
                    candidate_limit,
                    options.vector_min_score,
                )?;
                let lex_len = lexical.len() as u32;
                let vec_len = vector.len() as u32;
                let eff = if vec_avail && vec_len > 0 {
                    SearchMode::Hybrid
                } else {
                    SearchMode::Lexical
                };
                let hits = self.fuse(query, lexical, vector, top_k, options)?;
                (hits, lex_len, vec_len, vec_avail, eff)
            }
            SearchMode::Vector => {
                let (vector, vec_avail) = self.vector_hits(
                    visible_scopes,
                    workspace_id,
                    query,
                    candidate_limit,
                    options.vector_min_score,
                )?;
                let vec_len = vector.len() as u32;

                // 没有向量配置，或历史索引尚未生成向量时，平滑退化为纯词法。
                if vector.is_empty() && !vec_avail {
                    let lexical = run_lexical(candidate_limit)?;
                    let lex_len = lexical.len() as u32;
                    let hits = self.fuse(query, lexical, Vec::new(), top_k, options)?;
                    (hits, lex_len, 0u32, false, SearchMode::Lexical)
                } else if vector.is_empty() && options.vector_min_score.is_none() {
                    let lexical = run_lexical(candidate_limit)?;
                    let lex_len = lexical.len() as u32;
                    let hits = self.fuse(query, lexical, Vec::new(), top_k, options)?;
                    (hits, lex_len, 0u32, vec_avail, SearchMode::Lexical)
                } else {
                    let hits = self.fuse(query, Vec::new(), vector, top_k, options)?;
                    (hits, 0u32, vec_len, vec_avail, SearchMode::Vector)
                }
            }
        };

        // A hybrid query can cross an asynchronous embedding call. Do not
        // return a lexical hit from before the owner suspended its workspace.
        if !hits.is_empty() {
            let frozen = self.catalog.frozen_ids()?;
            hits.retain(|hit| {
                hit.locator
                    .workspace_id
                    .as_ref()
                    .is_some_and(|id| !frozen.contains(id))
            });
        }
        Ok(IndexSearchResult {
            hits,
            diagnostics: options.include_diagnostics.then(|| SearchDiagnostics {
                effective_mode,
                lexical_hits: lexical_count,
                vector_hits: vector_count,
                vector_available,
                elapsed_ms: started.elapsed().as_millis() as u64,
            }),
        })
    }

    fn slice(
        &self,
        visible_scopes: &[String],
        doc_id: &str,
        start_line: u32,
        end_line: u32,
    ) -> Result<IndexSliceResult, IndexError> {
        let Some(file) = self.catalog.get_file_by_doc_id(doc_id)? else {
            // 不存在与无权限返回同一个错误，避免调用方探测文档是否存在。
            return Err(IndexError::DocumentUnavailable(doc_id.to_string()));
        };
        if file.index_state == IndexState::Deleted
            || !visible_scopes.iter().any(|scope| scope == &file.visibility)
        {
            return Err(IndexError::DocumentUnavailable(doc_id.to_string()));
        }

        if file.index_state != IndexState::Indexed
            && !(file.index_state == IndexState::Pending && file.indexed_at.is_some())
        {
            return Err(IndexError::Unsupported("当前版本尚无可读正文".to_owned()));
        }

        let Some(workspace) = self.catalog.find_workspace(&file.workspace_id)? else {
            return Err(IndexError::DocumentUnavailable(doc_id.to_string()));
        };

        // 每次切片都重新做路径边界校验：索引建立后文件可能被替换成软链接。
        let resolved = match resolve_path(
            self.catalog.policy(),
            &workspace,
            visible_scopes,
            &file.rel_path,
            PathOperation::Read,
        ) {
            Ok(resolved) => resolved,
            Err(outcome) if outcome.reason_code == savalet_protocol::PolicyReasonCode::ScopeForbidden => {
                return Err(IndexError::DocumentUnavailable(doc_id.to_string()));
            }
            Err(outcome) => return Err(IndexError::PathForbidden(outcome.reason_code)),
        };

        let bytes = read_verified_file(
            &resolved.abs_path, &file, self.catalog.max_bytes_for_mime(&file.mime),
        )?;
        let text: String = if is_rich_document_mime(&file.mime) {
            if let Some(cached) =
                self.load_cached_parsed_text(&file.file_id, &file.content_hash, None)?
            {
                cached
            } else if file.mime == "text/html" && !bytes.contains(&0) {
                String::from_utf8_lossy(&bytes).into_owned()
            } else {
                return Err(IndexError::Unsupported(
                    "富文档尚未完成解析，请先重新索引".to_string(),
                ));
            }
        } else {
            if bytes.contains(&0) {
                return Err(IndexError::Unsupported("包含二进制内容".to_string()));
            }
            String::from_utf8_lossy(&bytes).into_owned()
        };

        let lines: Vec<&str> = text.lines().collect();
        let total_lines = lines.len() as u32;

        if start_line == 0 || end_line < start_line || start_line > total_lines {
            return Err(IndexError::InvalidRange(format!(
                "start_line={start_line}, end_line={end_line}, total_lines={total_lines}"
            )));
        }

        let requested_end = end_line.min(total_lines);
        let max_end = start_line.saturating_add(self.max_slice_lines.saturating_sub(1));
        let actual_end = requested_end.min(max_end);
        let truncated = actual_end < requested_end;
        let next_cursor = if actual_end < total_lines {
            Some(format!("line:{}", actual_end + 1))
        } else {
            None
        };

        let slice_text = lines[(start_line - 1) as usize..actual_end as usize].join("\n");
        let title = extract_title(&text, file_stem(&file.rel_path));

        if self.catalog.frozen_ids()?.contains(&file.workspace_id) {
            return Err(IndexError::DocumentUnavailable(doc_id.to_string()));
        }
        Ok(IndexSliceResult {
            total_lines: Some(total_lines),
            evidence: Evidence {
                evidence_id: slice_evidence_id(doc_id, start_line, actual_end, &file.content_hash),
                doc_id: doc_id.to_string(),
                source_type: source_type_for(&file.rel_path, classify_mime(&file.rel_path)),
                source_id: file.rel_path.clone(),
                title,
                locator: EvidenceLocator {
                    workspace_id: Some(file.workspace_id),
                    path: Some(file.rel_path),
                    start_line: Some(start_line),
                    end_line: Some(actual_end),
                    url: None,
                },
                text: slice_text,
                content_version: file.content_hash,
                visibility: file.visibility,
                score: None,
                heading: None,
                context_before: None,
                context_after: None,
                context_start_line: None,
                context_end_line: None,
                score_breakdown: None,
            },
            truncated,
            next_cursor,
        })
    }
}

// Only store the public identity needed by the read-only adapter. Standalone
// bridges learn their identity at first use, so leave their binding unspecified.
fn store_vector_binding(
    conn: &Connection,
    provider: Option<&dyn EmbeddingProvider>,
) -> rusqlite::Result<()> {
    let (space, dim) = match provider {
        None => ("", 0),
        Some(p) => match p.space_id() {
            Some(space) => (space, p.dimensions() as i64),
            None => {
                conn.execute("DELETE FROM vector_binding", [])?;
                return Ok(());
            }
        },
    };
    conn.execute(
        "INSERT INTO vector_binding(id, space_id, dim) VALUES(1, ?1, ?2)
         ON CONFLICT(id) DO UPDATE SET space_id=excluded.space_id, dim=excluded.dim
         WHERE space_id<>excluded.space_id OR dim<>excluded.dim",
        params![space, dim],
    )?;
    Ok(())
}

fn migrate(conn: &Connection) -> Result<(), rusqlite::Error> {
    // 使用内存临时区，避免在存量大型索引库上建索引或排序时受宿主机 %TEMP% 权限/杀软文件锁干扰导致 SQLITE_CANTOPEN。
    conn.execute_batch("PRAGMA temp_store = MEMORY;")?;
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS chunk_migrations (
            workspace_id TEXT NOT NULL,
            version INTEGER NOT NULL,
            PRIMARY KEY(workspace_id, version)
        );
        CREATE TABLE IF NOT EXISTS chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            file_id TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            workspace_id TEXT NOT NULL,
            rel_path TEXT NOT NULL,
            start_line INTEGER NOT NULL,
            end_line INTEGER NOT NULL,
            title TEXT NOT NULL,
            text TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            heading TEXT NOT NULL DEFAULT '',
            chunk_index INTEGER NOT NULL DEFAULT 0
        );

        CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_id);
        CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);

        CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts
            USING fts5(text, tokenize = 'unicode61');

        CREATE TABLE IF NOT EXISTS chunk_vectors (
            chunk_id INTEGER PRIMARY KEY,
            dim INTEGER NOT NULL,
            space_id TEXT NOT NULL DEFAULT '',
            vector BLOB NOT NULL
        );

        CREATE TABLE IF NOT EXISTS vector_exclusions (
            workspace_id TEXT PRIMARY KEY NOT NULL
        ) WITHOUT ROWID;

        CREATE TABLE IF NOT EXISTS vector_binding (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            space_id TEXT NOT NULL,
            dim INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS parsed_documents (
            file_id TEXT PRIMARY KEY,
            doc_id TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            parser_fingerprint TEXT NOT NULL,
            text TEXT NOT NULL,
            parser_used TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_parsed_documents_doc
            ON parsed_documents(doc_id);",
    )?;

    // A legacy vector cannot be attributed to a model by dimension alone.
    // Keep these rows untouched until their workspace is explicitly rebuilt.
    if !conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('chunk_vectors') WHERE name='space_id')",
        [],
        |row| row.get::<_, bool>(0),
    )? {
        conn.execute(
            "ALTER TABLE chunk_vectors ADD COLUMN space_id TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_vectors_space ON chunk_vectors(space_id, dim)",
        [],
    )?;

    // 兼容存量 SQLite 数据库：按需无损补齐 heading / chunk_index 列及顺序索引。
    let mut existing_cols = HashSet::new();
    {
        let mut stmt = conn.prepare("PRAGMA table_info(chunks)")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(1))?;
        for col in rows {
            existing_cols.insert(col?);
        }
    }
    if !existing_cols.contains("heading") {
        conn.execute(
            "ALTER TABLE chunks ADD COLUMN heading TEXT NOT NULL DEFAULT ''",
            [],
        )?;
    }
    if !existing_cols.contains("chunk_index") {
        conn.execute(
            "ALTER TABLE chunks ADD COLUMN chunk_index INTEGER NOT NULL DEFAULT 0",
            [],
        )?;
    }
    conn.execute(
        "CREATE INDEX IF NOT EXISTS idx_chunks_file_seq ON chunks(file_id, chunk_index, id)",
        [],
    )?;
    Ok(())
}

fn delete_chunks(tx: &Transaction<'_>, file_id: &str) -> Result<(), rusqlite::Error> {
    tx.execute(
        "DELETE FROM chunk_fts WHERE rowid IN (SELECT id FROM chunks WHERE file_id = ?1)",
        [file_id],
    )?;
    tx.execute(
        "DELETE FROM chunk_vectors WHERE chunk_id IN (SELECT id FROM chunks WHERE file_id = ?1)",
        [file_id],
    )?;
    tx.execute("DELETE FROM chunks WHERE file_id = ?1", [file_id])?;
    Ok(())
}

fn row_to_chunk(row: &Row<'_>) -> Result<ChunkRow, rusqlite::Error> {
    Ok(ChunkRow {
        chunk_id: row.get(0)?,
        doc_id: row.get(1)?,
        start_line: row.get::<_, i64>(2)?.max(0) as u32,
        end_line: row.get::<_, i64>(3)?.max(0) as u32,
        title: row.get(4)?,
        text: row.get(5)?,
        rel_path: row.get(6)?,
        workspace_id: row.get(7)?,
        content_hash: row.get(8)?,
        visibility: row.get(9)?,
        file_id: row.get(10)?,
        heading: row.get::<_, String>(11).unwrap_or_default(),
        chunk_index: row.get(12)?,
    })
}

fn placeholders(count: usize) -> String {
    std::iter::repeat_n("?", count).collect::<Vec<_>>().join(",")
}

fn evidence_id_for(chunk_id: i64, content_hash: &str) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(&chunk_id.to_le_bytes());
    hasher.update(content_hash.as_bytes());
    format!("ev_{}", &hasher.finalize().to_hex()[..16])
}

fn slice_evidence_id(
    doc_id: &str,
    start_line: u32,
    end_line: u32,
    content_hash: &str,
) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(doc_id.as_bytes());
    hasher.update(&start_line.to_le_bytes());
    hasher.update(&end_line.to_le_bytes());
    hasher.update(content_hash.as_bytes());
    format!("ev_{}", &hasher.finalize().to_hex()[..16])
}

fn file_stem(rel_path: &str) -> &str {
    let name = rel_path.rsplit(['/', '\\']).next().unwrap_or(rel_path);
    name.rsplit_once('.').map(|(stem, _)| stem).unwrap_or(name)
}

#[cfg(test)]
mod tests {
    mod rebuild;

    use super::*;
    use crate::HashingEmbedding;
    use savalet_catalog::SqliteCatalog;
    use savalet_protocol::{ProcessingDepth, ScanMode};
    use savalet_security::SecurityPolicy;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(tag: &str) -> Self {
            let unique = format!(
                "savalet-index-{tag}-{}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            );
            let path = std::env::temp_dir().join(unique);
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn path(&self) -> &std::path::Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn write(path: &std::path::Path, content: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
    }

    fn scan_and_index(
        catalog: &SqliteCatalog,
        index: &SqliteIndex,
        workspace: &WorkspaceRoot,
    ) -> Vec<FileRecord> {
        let outcome = catalog
            .scan_workspace_detailed(workspace, ScanMode::Incremental)
            .unwrap();
        for file in &outcome.changed_files {
            index.index_file(workspace, file).unwrap();
        }
        for file_id in &outcome.removed_file_ids {
            index.remove_file(file_id).unwrap();
        }
        outcome.changed_files
    }

    struct Fixture {
        _temp: TempDir,
        catalog: Arc<SqliteCatalog>,
        index: SqliteIndex,
        public_ws: WorkspaceRoot,
        public_file: FileRecord,
        private_file: FileRecord,
        article_path: PathBuf,
    }

    impl Fixture {
        fn new(
            embedder: Option<Arc<dyn EmbeddingProvider>>,
            max_slice_lines: u32,
        ) -> Self {
            let temp = TempDir::new("fixture");
            let public_root = temp.path().join("public");
            let private_root = temp.path().join("private");

            let article_path = public_root.join("content/tarjan.md");
            write(
                &article_path,
                "# Tarjan 算法\n\n\
                 Tarjan 算法用于求有向图的强连通分量。\n\
                 它通过一次 DFS 维护 dfn 与 low 数组。\n\
                 当 low[v] == dfn[u] 时弹出栈顶形成分量。\n\
                 本段包含英文 Tarjan strongly connected components。\n\
                 第七行用于测试切片。\n\
                 第八行。\n\
                 第九行。\n\
                 第十行结束。\n",
            );
            write(
                &private_root.join("notes/secret.md"),
                "# 私有笔记\n\
                 这是只属于主人的秘密内容，公开访客绝不能检索到。\n",
            );

            let policy = Arc::new(SecurityPolicy::default());
            let catalog = Arc::new(SqliteCatalog::open_in_memory(policy).unwrap());

            let public_ws = WorkspaceRoot {
                workspace_id: "ws_public".to_string(),
                root_path: public_root,
                visibility: "blog-public".to_string(),
            };
            let private_ws = WorkspaceRoot {
                workspace_id: "ws_private".to_string(),
                root_path: private_root,
                visibility: "owner-private".to_string(),
            };

            catalog
                .register_workspace(&public_ws, ProcessingDepth::DeepIndex)
                .unwrap();
            catalog
                .register_workspace(&private_ws, ProcessingDepth::DeepIndex)
                .unwrap();

            let index =
                SqliteIndex::with_options(catalog.clone(), embedder, max_slice_lines).unwrap();
            let public_files = scan_and_index(&catalog, &index, &public_ws);
            let private_files = scan_and_index(&catalog, &index, &private_ws);

            assert_eq!(public_files.len(), 1);
            assert_eq!(private_files.len(), 1);

            Self {
                _temp: temp,
                catalog,
                index,
                public_ws,
                public_file: public_files[0].clone(),
                private_file: private_files[0].clone(),
                article_path,
            }
        }
    }

    #[test]
    fn refresh_reuses_only_unchanged_chunks_and_repairs_old_separators_once() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let ws = &fixture.public_ws;
        let id = &ws.workspace_id;
        let catalog = &fixture.catalog;
        fixture.index.schedule_chunk_repair(id).unwrap();
        assert!(catalog.list_pending_files(id).unwrap().is_empty());
        let index = fixture.index.with_chunking_config(ChunkingConfig {
            smart_chunk: false, chunk_separator: "---".into(), ..Default::default()
        });
        let hits = || index.search(&[ws.visibility.clone()], Some(id), "Tarjan", SearchMode::Lexical, 5).unwrap();
        index.schedule_chunk_repair(id).unwrap();
        let pending = catalog.list_pending_files(id).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(!hits().is_empty());
        index.index_file(ws, &pending[0]).unwrap();
        index.schedule_chunk_repair(id).unwrap();
        assert!(catalog.list_pending_files(id).unwrap().is_empty());

        catalog.scan_workspace_detailed(ws, ScanMode::Full).unwrap();
        assert!(!hits().is_empty());
        std::fs::write(&fixture.article_path, "# Replaced\nnew document").unwrap();
        catalog.scan_workspace_detailed(ws, ScanMode::Full).unwrap();
        assert!(hits().is_empty());
    }

    #[test]
    fn exact_source_is_current_scoped_and_ranked_inside_the_requested_file() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let ws = &fixture.public_ws;
        let index = fixture.index.with_chunking_config(ChunkingConfig {
            smart_chunk: false,
            chunk_separator: "---".into(),
            chunk_overlap_chars: 0,
            ..Default::default()
        });
        let path = ws.root_path.join("east/展厅 A.md");
        write(&path, "Welcome\n---\nReservations open Friday\n---\nDetails here");
        write(&ws.root_path.join("west/展厅 A.md"), "Separate branch");
        write(&ws.root_path.join("mirror.md"), "Reservations in 展厅 A.md");
        write(&ws.root_path.join("旧展厅 A.md"), "Reservations Thursday");
        scan_and_index(&fixture.catalog, &index, ws);
        let query = |source: &str, text: &str, workspace| {
            index.search_detailed(
                std::slice::from_ref(&ws.visibility),
                workspace,
                text,
                SearchMode::Hybrid,
                2,
                &SearchOptions {
                    source_path: Some(source.into()),
                    include_diagnostics: true,
                    ..Default::default()
                },
            ).unwrap()
        };
        let page = query("展厅 A.MD", "reservations", None);
        assert_eq!(page.hits.len(), 2);
        assert_eq!(page.diagnostics.unwrap().effective_mode, SearchMode::Lexical);
        assert_eq!(page.hits[0].locator.path.as_deref(), Some("east/展厅 A.md"));
        assert!(page.hits[0].text.contains("Friday"));
        assert!(page.hits[1].text.contains("Separate branch"));
        let exact = query("east\\展厅 A.md", "east/展厅 A.md", Some(&ws.workspace_id));
        assert!(exact.hits[0].text.contains("Welcome"));
        assert!(exact.hits.iter().all(|item| item.doc_id == page.hits[0].doc_id));
        for invalid in ["secret.md", "missing.md", "../展厅 A.md", "C:/east/展厅 A.md"] {
            assert!(query(invalid, "Reservations", None).hits.is_empty());
        }
        assert!(query("tarjan.md", "Tarjan", Some("ws_private")).hits.is_empty());
        write(&path, "Different content without a fresh index");
        fixture.catalog.scan_workspace_detailed(ws, ScanMode::Full).unwrap();
        assert!(query("east/展厅 A.md", "Reservations", None).hits.is_empty());
    }

    #[test]
    fn parent_terms_recover_separated_children_without_crossing_sections() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let ws = &fixture.public_ws;
        let index = fixture.index.with_chunking_config(ChunkingConfig {
            smart_chunk: false, chunk_separator: "---".into(), chunk_overlap_chars: 0,
            ..Default::default()
        });
        write(&ws.root_path.join("options.md"), "prototype\n---\ncrimson\n---\ninterlude\n---\norbit\n---\ncedar");
        write(&ws.root_path.join("unrelated.md"), "crimson");
        write(&ws.root_path.join("shipping.md"), "Report\n---\n物流运输\n---\n库存管理\n---\n结算");
        let pending = fixture.catalog.scan_workspace_detailed(ws, ScanMode::Incremental).unwrap();
        for file in &pending.changed_files {
            index.index_file(ws, file).unwrap();
        }
        let search = |on| index.search_detailed(
            &[ws.visibility.clone()], Some(&ws.workspace_id), "crimson orbit cedar",
            SearchMode::Lexical, 5, &SearchOptions { parent_child_enabled: on, ..Default::default() }
        ).unwrap().hits;
        assert!(search(false).is_empty());
        let page = search(true);
        assert_eq!(page.len(), 3);
        assert!(page.iter().all(|ev| ev.locator.path.as_deref() == Some("options.md")));
        let cjk = index.search_detailed(
            &[ws.visibility.clone()], Some(&ws.workspace_id), "物流运输库存管理结算",
            SearchMode::Lexical, 5, &SearchOptions { parent_child_enabled: true, ..Default::default() }
        ).unwrap().hits;
        assert_eq!(cjk.len(), 2);
        assert!(cjk.iter().all(|ev| ev.text.trim() != "结算"));
        fixture.catalog.conn().unwrap().execute(
            "UPDATE chunks SET heading = CAST(id AS TEXT) WHERE rel_path = 'options.md'", []
        ).unwrap();
        assert!(search(true).is_empty());
    }

    #[test]
    fn one_long_document_cannot_hide_a_short_amendment() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let ws = &fixture.public_ws;
        let index = fixture.index.with_chunking_config(ChunkingConfig {
            smart_chunk: false, chunk_separator: "---".into(), chunk_overlap_chars: 0,
            ..Default::default()
        });
        let clauses = (0..80).map(|n| format!("settlement {n}")).collect::<Vec<_>>();
        write(&ws.root_path.join("archive.md"), &clauses.join("\n---\n"));
        write(&ws.root_path.join("revision.md"), &format!("settlement {}", "changed ".repeat(40)));
        let pending = fixture.catalog.scan_workspace_detailed(ws, ScanMode::Incremental).unwrap();
        for file in &pending.changed_files {
            index.index_file(ws, file).unwrap();
        }
        let scopes = [ws.visibility.clone()];
        let all = index.search_detailed(&scopes, Some(&ws.workspace_id), "settlement",
            SearchMode::Lexical, 4, &SearchOptions { max_chunks_per_doc: 1, ..Default::default() }).unwrap();
        assert_eq!(all.hits.len(), 2);
        assert!(all.hits.iter().any(|h| h.locator.path.as_deref() == Some("revision.md")));
    }

    #[test]
    fn scoped_and_wide_plans_match_only_current_permitted_chunks() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let grants = [Value::Text("blog-public".to_owned()), Value::Text("ws_public".to_owned())];
        let filter = "f.visibility IN (?) AND f.workspace_id = ?";
        let plan = || {
            lexical_plan(&fixture.catalog.conn().unwrap(), filter, &grants).unwrap()
        };
        let query = r#""tarjan" OR "秘 密""#;
        let lookup = |workspace| {
            fixture.index.search_lexical(&["blog-public".to_owned()], workspace, query, 1, 1).unwrap()
        };
        assert_eq!(plan(), LexicalPlan::Small);
        let expected = lookup(None)[0].chunk_id;
        // Pad only the candidate set, never the text matching the query.
        fixture.catalog.conn().unwrap().execute_batch(
            "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 66)
             INSERT INTO chunks(file_id, doc_id, workspace_id, rel_path, start_line, end_line,
                                title, text, content_hash, heading, chunk_index)
             SELECT file_id, doc_id, workspace_id, rel_path, x+20, x+20,
                    title, 'filler', content_hash, heading, x+20
             FROM chunks, n WHERE workspace_id = 'ws_public';"
        ).unwrap();
        assert_eq!(plan(), LexicalPlan::Scoped);
        for wide in [false, true] {
            if wide {
                fixture.catalog.conn().unwrap().execute_batch(
                    "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 1024)
                     INSERT INTO files(file_id, doc_id, workspace_id, rel_path, mime, size_bytes,
                                       content_hash, processing_depth, visibility, index_state)
                     SELECT 'f'||x, 'd'||x, 'ws_public', x||'.md', 'text/markdown', 0,
                            'h', 'deep-index', 'blog-public', 'pending' FROM n;"
                ).unwrap();
                assert_eq!(plan(), LexicalPlan::Wide);
            }
            assert_eq!(lookup(None)[0].chunk_id, expected);
            assert_eq!(lookup(Some("ws_public"))[0].chunk_id, expected);
            assert!(lookup(Some("ws_private")).is_empty());
            let update = |hash: &str| {
                fixture.catalog.conn().unwrap().execute(
                    "UPDATE files SET content_hash = ? WHERE file_id = ?",
                    [hash, &fixture.public_file.file_id],
                ).unwrap();
            };
            update("changed");
            assert!(lookup(None).is_empty());
            update(&fixture.public_file.content_hash);
        }
    }

    #[test]
    fn broad_lexical_order_respects_visibility_before_limiting() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let scopes = ["owner-private".to_owned(), "ws:another".to_owned()];
        let query = r#""tarjan" OR "秘 密""#;
        let rows = fixture.index.search_lexical(&scopes, None, query, 1, 0).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].visibility, "owner-private");
        let restricted = fixture.index.search_lexical(&scopes, Some("ws_private"), query, 1, 0).unwrap();
        assert_eq!(rows[0].chunk_id, restricted[0].chunk_id);
        let public = ["blog-public".to_owned(), "ws:another".to_owned()];
        let rows = fixture.index.search_lexical(&public, None, query, 5, 1).unwrap();
        assert!(!rows.is_empty());
        assert!(rows.iter().all(|row| row.visibility == "blog-public"));
    }

    #[test]
    fn lexical_search_and_scope_filter() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let public_scopes = vec!["blog-public".to_string()];

        let hits = fixture
            .index
            .search(&public_scopes, None, "Tarjan", SearchMode::Lexical, 5)
            .unwrap();
        assert!(!hits.is_empty());
        assert!(hits.iter().all(|hit| hit.visibility == "blog-public"));
        assert!(hits.iter().all(|hit| hit.evidence_id.starts_with("ev_")));
        assert!(hits.iter().any(|hit| hit.text.contains("Tarjan")));
        assert!(hits
            .iter()
            .any(|hit| hit.locator.path.as_deref() == Some("content/tarjan.md")));

        // 中文按字拆分 + 短语邻近，仍能命中。
        let chinese = fixture
            .index
            .search(&public_scopes, None, "算法", SearchMode::Lexical, 5)
            .unwrap();
        assert!(!chinese.is_empty());

        // 私有内容绝不能进入公开候选集。
        let forbidden = fixture
            .index
            .search(&public_scopes, None, "秘密", SearchMode::Lexical, 5)
            .unwrap();
        assert!(forbidden.is_empty());

        let owner_scopes = vec!["owner-private".to_string()];
        let private_hits = fixture
            .index
            .search(&owner_scopes, None, "秘密", SearchMode::Lexical, 5)
            .unwrap();
        assert!(!private_hits.is_empty());
        assert!(private_hits
            .iter()
            .all(|hit| hit.visibility == "owner-private"));

        // 工作区过滤
        let scoped = fixture
            .index
            .search(
                &public_scopes,
                Some("ws_private"),
                "秘密",
                SearchMode::Lexical,
                5,
            )
            .unwrap();
        assert!(scoped.is_empty());
    }

    #[test]
    fn slice_returns_exact_lines_and_next_cursor() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let public_scopes = vec!["blog-public".to_string()];

        let sliced = fixture
            .index
            .slice(&public_scopes, &fixture.public_file.doc_id, 3, 6)
            .unwrap();

        assert!(!sliced.truncated);
        assert_eq!(sliced.next_cursor.as_deref(), Some("line:7"));
        assert_eq!(sliced.evidence.locator.start_line, Some(3));
        assert_eq!(sliced.evidence.locator.end_line, Some(6));
        assert!(sliced.evidence.text.starts_with("Tarjan 算法用于求有向图"));
        assert!(sliced.evidence.text.contains("strongly connected components"));
        assert_eq!(
            sliced.evidence.content_version,
            fixture.public_file.content_hash
        );

        // 超出文件末尾时截到真实行数，不报错。
        let tail = fixture
            .index
            .slice(&public_scopes, &fixture.public_file.doc_id, 9, 100)
            .unwrap();
        assert_eq!(tail.evidence.locator.end_line, Some(10));
        assert!(!tail.truncated);
        assert_eq!(tail.next_cursor, None);

        assert!(matches!(
            fixture
                .index
                .slice(&public_scopes, &fixture.public_file.doc_id, 0, 2),
            Err(IndexError::InvalidRange(_))
        ));
        assert!(matches!(
            fixture
                .index
                .slice(&public_scopes, &fixture.public_file.doc_id, 50, 60),
            Err(IndexError::InvalidRange(_))
        ));
    }

    #[test]
    fn slice_caps_output_and_reports_truncation() {
        let fixture = Fixture::new(None, 2);
        let public_scopes = vec!["blog-public".to_string()];

        let sliced = fixture
            .index
            .slice(&public_scopes, &fixture.public_file.doc_id, 3, 6)
            .unwrap();
        assert!(sliced.truncated);
        assert_eq!(sliced.evidence.locator.start_line, Some(3));
        assert_eq!(sliced.evidence.locator.end_line, Some(4));
        assert_eq!(sliced.next_cursor.as_deref(), Some("line:5"));
    }

    #[test]
    fn slice_rejects_out_of_scope_document() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let public_scopes = vec!["blog-public".to_string()];

        // 私有 doc 在公开范围下必须与“不存在”返回相同错误。
        assert!(matches!(
            fixture
                .index
                .slice(&public_scopes, &fixture.private_file.doc_id, 1, 2),
            Err(IndexError::DocumentUnavailable(_))
        ));
    }

    #[test]
    fn old_vector_schema_is_migrated_without_claiming_or_erasing_existing_rows() {
        let catalog =
            Arc::new(SqliteCatalog::open_in_memory(Arc::new(SecurityPolicy::default())).unwrap());
        {
            let conn = catalog.conn().unwrap();
            conn.execute_batch(
                "CREATE TABLE chunk_vectors (chunk_id INTEGER PRIMARY KEY, dim INTEGER NOT NULL, vector BLOB NOT NULL);
                 INSERT INTO chunk_vectors VALUES(1, 1, x'0000803F');"
            ).unwrap();
            migrate(&conn).unwrap();
            migrate(&conn).unwrap();
            let (id, blob): (String, Vec<u8>) = conn
                .query_row(
                    "SELECT space_id, vector FROM chunk_vectors WHERE chunk_id=1",
                    [],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap();
            assert_eq!(id, "");
            assert_eq!(blob, 1.0f32.to_le_bytes());
        }
    }

    #[test]
    fn vector_compatibility_is_scoped_and_rechecked_on_every_switch() {
        let hashing = Arc::new(HashingEmbedding::new(256).unwrap());
        let fixture = Fixture::new(Some(hashing.clone()), DEFAULT_MAX_SLICE_LINES);
        let idx = &fixture.index;
        let params = EmbeddingStatusParams {
            visible_scopes: vec!["blog-public".into()],
            workspace_id: None,
        };
        let counts = || idx.embedding_status(&params).unwrap();
        let search = || idx.search_vector(&params.visible_scopes, None, "Tarjan", 5, Some(0.0));
        let initial = counts();
        assert_eq!(
            initial.runtime,
            Some(EmbeddingRuntime::Hashing { dimensions: 256 })
        );
        assert_eq!(initial.workspaces.len(), 1);
        assert_eq!(initial.workspaces[0].workspace_id, "ws_public");
        assert!(initial.workspaces[0].compatible > 0);
        assert!(!search().unwrap().is_empty());
        assert!(
            idx.embedding_status(&EmbeddingStatusParams {
                workspace_id: Some("ws_private".into()),
                ..params.clone()
            })
            .unwrap()
            .workspaces
            .is_empty()
        );
        assert_eq!(
            idx.embedding_status(&EmbeddingStatusParams {
                workspace_id: None,
                visible_scopes: vec![],
            })
            .unwrap(),
            EmbeddingStatus::default()
        );

        struct NeverSend;
        impl EmbeddingProvider for NeverSend {
            fn space_id(&self) -> Option<&str> {
                Some("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
            }
            fn dimensions(&self) -> usize {
                256
            }
            fn embed(&self, _: &str) -> Result<Vec<f32>, IndexError> {
                panic!("must not send a query for incompatible or hidden rows")
            }
        }
        fixture
            .catalog
            .conn()
            .unwrap()
            .execute(
                "UPDATE chunk_vectors SET space_id=? WHERE chunk_id IN
             (SELECT id FROM chunks WHERE workspace_id='ws_private')",
                [NeverSend.space_id().unwrap()],
            )
            .unwrap();
        idx.replace_embedding(Some(Arc::new(NeverSend)), true)
            .unwrap();
        assert_eq!(
            counts().workspaces[0].different,
            initial.workspaces[0].compatible
        );
        assert!(search().is_err());
        idx.replace_embedding(Some(Arc::new(HashingEmbedding::new(512).unwrap())), false)
            .unwrap();
        assert_eq!(counts().workspaces[0].compatible, 0);
        assert!(search().is_err());
        idx.replace_embedding(Some(hashing), false).unwrap();
        assert_eq!(counts(), initial);
        assert!(!search().unwrap().is_empty());
        fixture
            .catalog
            .conn()
            .unwrap()
            .execute("UPDATE chunk_vectors SET space_id=''", [])
            .unwrap();
        assert_eq!(
            counts().workspaces[0].unmarked,
            initial.workspaces[0].compatible
        );
        assert!(search().is_err());
        idx.replace_embedding(None, false).unwrap();
        assert_eq!(counts().runtime, Some(EmbeddingRuntime::Disabled));
    }

    #[test]
    fn hybrid_and_vector_search_with_hashing_embedding() {
        let embedder = Arc::new(HashingEmbedding::new(256).unwrap());
        let fixture = Fixture::new(Some(embedder), DEFAULT_MAX_SLICE_LINES);
        let public_scopes = vec!["blog-public".to_string()];

        let hybrid = fixture
            .index
            .search(&public_scopes, None, "Tarjan 算法", SearchMode::Hybrid, 5)
            .unwrap();
        assert!(!hybrid.is_empty());
        assert!(hybrid.iter().all(|hit| hit.visibility == "blog-public"));

        let vector = fixture
            .index
            .search(&public_scopes, None, "Tarjan 算法", SearchMode::Vector, 5)
            .unwrap();
        assert!(!vector.is_empty());

        // 分数必须单调不增，方便调用方直接截断。
        for window in hybrid.windows(2) {
            assert!(window[0].score.unwrap() >= window[1].score.unwrap());
        }
    }

    #[test]
    fn delete_removes_chunks_from_search_and_slice() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let public_scopes = vec!["blog-public".to_string()];

        std::fs::remove_file(&fixture.article_path).unwrap();
        scan_and_index(&fixture.catalog, &fixture.index, &fixture.public_ws);

        let hits = fixture
            .index
            .search(&public_scopes, None, "Tarjan", SearchMode::Lexical, 5)
            .unwrap();
        assert!(hits.is_empty());

        assert!(matches!(
            fixture
                .index
                .slice(&public_scopes, &fixture.public_file.doc_id, 1, 2),
            Err(IndexError::DocumentUnavailable(_))
        ));
    }

    #[test]
    fn slice_detects_content_changed_after_indexing() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let public_scopes = vec!["blog-public".to_string()];

        let mut content = std::fs::read_to_string(&fixture.article_path).unwrap();
        content.push_str("新增一行，尚未重新扫描。\n");
        std::fs::write(&fixture.article_path, content).unwrap();

        assert!(matches!(
            fixture
                .index
                .slice(&public_scopes, &fixture.public_file.doc_id, 1, 2),
            Err(IndexError::StaleContent(_))
        ));
    }

    #[test]
    fn indexing_marks_catalog_state_indexed() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let stored = fixture
            .catalog
            .get_file_by_doc_id(&fixture.public_file.doc_id)
            .unwrap()
            .unwrap();

        assert_eq!(stored.index_state, IndexState::Indexed);
        assert!(stored.indexed_at.is_some());
    }

    struct CountingMockParser {
        calls: std::sync::atomic::AtomicUsize,
        fingerprint: String,
    }

    impl DocumentParser for CountingMockParser {
        fn fingerprint(&self) -> &str {
            &self.fingerprint
        }

        fn parse(
            &self,
            _file_name: &str,
            mime: &str,
            _bytes: &[u8],
            _allow_local_ocr: bool,
        ) -> Result<crate::ParsedContent, IndexError> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            assert_eq!(mime, "application/pdf");
            Ok(crate::ParsedContent {
                text: "# Maximum k-Plex Search\n\n## Page 1\nGraph Edit Distance and VLDB benchmark.\n## Page 2\nExact branch and bound algorithm.".to_string(),
                parser_used: "mock-pdf".to_string(),
                warnings: Vec::new(),
            })
        }
    }

    #[test]
    fn rich_document_parses_caches_slices_and_cleans_up() {
        let temp = TempDir::new("rich-pdf");
        let root = temp.path().join("papers");
        std::fs::create_dir_all(&root).unwrap();
        let pdf_path = root.join("2022---VLDB---kplex.pdf");
        // 含 NUL 字节，确保验证富文档走解析器而非被当成纯文本二进制拒绝。
        std::fs::write(&pdf_path, b"%PDF-1.7\x00binary-stream-body").unwrap();

        let policy = Arc::new(SecurityPolicy::default());
        let catalog = Arc::new(SqliteCatalog::open_in_memory(policy).unwrap());
        let parser = Arc::new(CountingMockParser {
            calls: std::sync::atomic::AtomicUsize::new(0),
            fingerprint: "builtin:v1".to_string(),
        });
        let index = SqliteIndex::with_options_and_parser(
            Arc::clone(&catalog),
            None,
            Some(parser.clone()),
            DEFAULT_MAX_SLICE_LINES,
        )
        .unwrap();

        let ws = WorkspaceRoot {
            workspace_id: "ws_papers".to_string(),
            root_path: root,
            visibility: "owner-private".to_string(),
        };
        catalog
            .register_workspace(&ws, ProcessingDepth::DeepIndex)
            .unwrap();

        let outcome = catalog.scan_workspace_detailed(&ws, ScanMode::Full).unwrap();
        assert_eq!(outcome.changed_files.len(), 1);
        let pdf_file = &outcome.changed_files[0];
        assert_eq!(pdf_file.mime, "application/pdf");

        index.index_file(&ws, pdf_file).unwrap();
        assert_eq!(parser.calls.load(Ordering::SeqCst), 1);

        // 同一内容哈希与同一解析器指纹重复索引时必须命中 SQLite 解析缓存，不重复调用解析器。
        index.index_file(&ws, pdf_file).unwrap();
        assert_eq!(parser.calls.load(Ordering::SeqCst), 1);

        let scopes = vec!["owner-private".to_string()];
        let hits = index
            .search(&scopes, None, "VLDB benchmark", SearchMode::Lexical, 5)
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].doc_id, pdf_file.doc_id);

        let sliced = index.slice(&scopes, &pdf_file.doc_id, 1, 5).unwrap();
        assert!(sliced.evidence.text.contains("## Page 1"));
        assert!(sliced.evidence.text.contains("Graph Edit Distance"));
        assert_eq!(sliced.total_lines, Some(6));

        // A parser capability change refreshes the old index once. Reads of
        // the unchanged file continue to work during the replacement.
        index.schedule_chunk_repair(&ws.workspace_id).unwrap();
        let pending = catalog.list_pending_files(&ws.workspace_id).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(index.slice(&scopes, &pdf_file.doc_id, 1, 5).is_ok());
        index.index_file(&ws, &pending[0]).unwrap();
        index.schedule_chunk_repair(&ws.workspace_id).unwrap();
        assert!(catalog.list_pending_files(&ws.workspace_id).unwrap().is_empty());

        // A private PDF snapshot must disappear before any public scan.
        let public = WorkspaceRoot { visibility: "blog-public".into(), ..ws.clone() };
        let guests = ["blog-public".to_owned()];
        catalog.register_workspace(&public, ProcessingDepth::DeepIndex).unwrap();
        assert!(index.slice(&guests, &pdf_file.doc_id, 1, 5).is_err());
        assert!(index.search(&guests, None, "VLDB", SearchMode::Lexical, 5).unwrap().is_empty());
        // Completing an old job cannot reinstate the private snapshot.
        index.index_file(&ws, pdf_file).unwrap();
        assert!(index.slice(&guests, &pdf_file.doc_id, 1, 5).is_err());
        let refresh = catalog.scan_workspace_detailed(&public, ScanMode::Incremental).unwrap();
        assert_eq!(refresh.changed_files.len(), 1);
        index.index_file(&public, &refresh.changed_files[0]).unwrap();
        assert_eq!(parser.calls.load(Ordering::SeqCst), 2);

        // 清理后解析缓存也必须同步删除。
        index.remove_file(&pdf_file.file_id).unwrap();
        let cached = index
            .load_cached_parsed_text(&pdf_file.file_id, &pdf_file.content_hash, None)
            .unwrap();
        assert!(cached.is_none());
    }

    #[test]
    fn english_relaxed_search_preserves_precision_and_visibility() {
        let temp = TempDir::new("english");
        let root = temp.path.join("ws");
        write(&root.join("match.md"), "Pineapple market");
        write(&root.join("unrelated.md"), "Market report");
        let ws = WorkspaceRoot {
            workspace_id: "english".into(),
            root_path: root,
            visibility: "owner-private".into(),
        };
        let catalog =
            Arc::new(SqliteCatalog::open_in_memory(Arc::new(SecurityPolicy::default())).unwrap());
        catalog
            .register_workspace(&ws, ProcessingDepth::DeepIndex)
            .unwrap();
        let index = SqliteIndex::new(catalog.clone()).unwrap();
        scan_and_index(&catalog, &index, &ws);
        let search = |scope: &str, query: &str| {
            index
                .search(&[scope.into()], None, query, SearchMode::Lexical, 5)
                .unwrap()
        };
        assert_eq!(search("owner-private", "pineapples").len(), 1);
        assert!(search("blog-public", "pineapples").is_empty());
        assert!(search("owner-private", "polar market geology").is_empty());
        assert_eq!(search("owner-private", "pineappel").len(), 1);
        assert_eq!(search("owner-private", "pineaapple").len(), 1);
        assert_eq!(search("owner-private", "pineaple").len(), 1);
        assert_eq!(search("owner-private", "pineapplu").len(), 1);
        assert!(search("blog-public", "pineappel").is_empty());
        assert!(search("owner-private", "PINEAPPEL").is_empty());
        assert!(search("owner-private", "\"pineappel\"").is_empty());
        write(&ws.root_path.join("second.md"), "pineappal");
        scan_and_index(&catalog, &index, &ws);
        assert!(search("owner-private", "pineappel").is_empty());
    }

    #[test]
    fn short_file_batches_preserve_mapping_across_invalid_and_skipped_files() {
        struct ByText(AtomicU64);
        impl EmbeddingProvider for ByText {
            fn space_id(&self) -> Option<&str> {
                Some("test-ByText")
            }

            fn dimensions(&self) -> usize {
                2
            }
            fn embed(&self, text: &str) -> Result<Vec<f32>, IndexError> {
                Ok(if text.contains("violet") {
                    vec![1., 0.]
                } else {
                    vec![0., 1.]
                })
            }
            fn embed_batch(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, IndexError> {
                assert!(texts.len() <= EMBED_BATCH_SIZE);
                assert!(texts.iter().all(|s| !s.contains("private")));
                self.0.fetch_add(1, Ordering::SeqCst);
                texts.iter().map(|s| self.embed(s)).collect()
            }
        }
        let dir = TempDir::new("batch");
        let ws = WorkspaceRoot {
            workspace_id: "notes".into(),
            root_path: dir.path.join("notes"),
            visibility: "owner-private".into(),
        };
        for i in 0..20 {
            let text = match i {
                1 | 2 | 3 => "private",
                8 => "violet",
                _ => "green",
            };
            write(&ws.root_path.join(format!("{i:02}.md")), text);
        }
        let catalog =
            Arc::new(SqliteCatalog::open_in_memory(Arc::new(SecurityPolicy::default())).unwrap());
        catalog
            .register_workspace(&ws, ProcessingDepth::DeepIndex)
            .unwrap();
        let mut files = catalog
            .scan_workspace_detailed(&ws, ScanMode::Full)
            .unwrap()
            .changed_files;
        files.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        files[1].processing_depth = ProcessingDepth::Metadata;
        files[2].workspace_id = "other".into();
        write(&ws.root_path.join("03.md"), "changed");
        let embedder = Arc::new(ByText(AtomicU64::new(0)));
        let index = SqliteIndex::with_embedding(catalog, embedder.clone()).unwrap();
        let results: Vec<_> = index.index_files(&ws, &files).map(|(_, r)| r).collect();
        assert_eq!(results.len(), 20);
        assert_eq!(results.iter().filter(|r| r.is_err()).count(), 2);
        assert!(matches!(results[2], Err(IndexError::Unsupported(_))));
        assert!(matches!(results[3], Err(IndexError::StaleContent(_))));
        assert_eq!(embedder.0.load(Ordering::SeqCst), 2);
        let hits = index
            .search(&[ws.visibility], None, "violet", SearchMode::Vector, 5)
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].locator.path.as_deref(), Some("08.md"));
    }

    #[test]
    fn a_failed_bridge_batch_does_not_trigger_individual_retries() {
        struct OfflineBridge;
        impl EmbeddingProvider for OfflineBridge {
            fn space_id(&self) -> Option<&str> {
                Some("test-OfflineBridge")
            }

            fn dimensions(&self) -> usize {
                3
            }
            fn embed(&self, _: &str) -> Result<Vec<f32>, IndexError> {
                panic!("already handled by the bridge");
            }
            fn embed_batch(&self, _: &[&str]) -> Result<Vec<Vec<f32>>, IndexError> {
                Err(IndexError::Embedding("service unavailable".into()))
            }
            fn handles_batch_fallback(&self) -> bool {
                true
            }
        }
        let catalog =
            Arc::new(SqliteCatalog::open_in_memory(Arc::new(SecurityPolicy::default())).unwrap());
        let index = SqliteIndex::with_embedding(catalog, Arc::new(OfflineBridge)).unwrap();
        let mut events = Vec::new();
        let result = SqliteIndex::embed_with_progress(
            index.embedding().provider.as_deref(),
            &["a", "b", "c"],
            || true,
            |done, total, incomplete| events.push((done, total, incomplete)),
        );
        assert_eq!(events, vec![(0, 3, false), (0, 3, true)]);
        assert_eq!(result, vec![None; 3]);
    }

    #[test]
    fn single_input_fallback_continues_across_batches_without_shifting_failures() {
        struct Singles;
        impl EmbeddingProvider for Singles {
            fn space_id(&self) -> Option<&str> {
                Some("test-Singles")
            }

            fn dimensions(&self) -> usize {
                1
            }
            fn embed(&self, text: &str) -> Result<Vec<f32>, IndexError> {
                match text {
                    "missing" => Err(IndexError::Embedding("unavailable".into())),
                    "last" => Ok(vec![2.]),
                    _ => Ok(vec![1.]),
                }
            }
            fn embed_batch(&self, _: &[&str]) -> Result<Vec<Vec<f32>>, IndexError> {
                Err(IndexError::Embedding("no batch support".into()))
            }
        }
        let catalog =
            Arc::new(SqliteCatalog::open_in_memory(Arc::new(SecurityPolicy::default())).unwrap());
        let index = SqliteIndex::with_embedding(catalog, Arc::new(Singles)).unwrap();
        let mut inputs = vec!["normal"; EMBED_BATCH_SIZE + 2];
        inputs[EMBED_BATCH_SIZE] = "missing";
        inputs[EMBED_BATCH_SIZE + 1] = "last";
        let output =
            SqliteIndex::embed_documents(index.embedding().provider.as_deref(), &inputs, || true);
        assert_eq!(output.len(), inputs.len());
        assert_eq!(output[EMBED_BATCH_SIZE - 1], Some(vec![1.]));
        assert_eq!(output[EMBED_BATCH_SIZE], None);
        assert_eq!(output[EMBED_BATCH_SIZE + 1], Some(vec![2.]));
    }

    #[test]
    fn changing_the_scope_size_does_not_limit_vector_candidates_or_expand_visibility() {
        let fixture = Fixture::new(
            Some(Arc::new(HashingEmbedding::new(64).unwrap())),
            DEFAULT_MAX_SLICE_LINES,
        );
        let public = ["blog-public".to_string()];
        let search = |workspace| {
            fixture
                .index
                .search_vector(&public, workspace, "Tarjan", 3, Some(0.0))
                .unwrap()
                .into_iter()
                .map(|(c, score)| (c.doc_id, score))
                .collect::<Vec<_>>()
        };
        let small = search(None);
        assert!(!small.is_empty());
        assert!(
            small
                .iter()
                .all(|(id, _)| id == &fixture.public_file.doc_id)
        );
        assert_eq!(search(Some("ws_public")), small);
        fixture
            .catalog
            .conn()
            .unwrap()
            .execute_batch(
                "WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM seq WHERE n < 300)
                 INSERT INTO files(rowid, file_id, doc_id, workspace_id, rel_path, mime, size_bytes,
                                   content_hash, processing_depth, visibility, index_state)
                 SELECT -n, 'f'||n, 'd'||n, 'ws_public', 'a'||n||'.md', 'text/markdown', 10,
                        'hash', 'deep-index', 'blog-public', 'indexed' FROM seq;",
            )
            .unwrap();
        assert_eq!(search(None), small);
        assert_eq!(search(Some("ws_public")), small);
        assert!(
            fixture
                .index
                .search_vector(&public, Some("ws_private"), "Tarjan", 3, Some(0.0))
                .is_err()
        );
    }

    #[test]
    fn workspace_exclusions_pause_queries_and_remaining_document_batches_without_losing_vectors() {
        let fixture = Fixture::new(
            Some(Arc::new(HashingEmbedding::new(64).unwrap())),
            DEFAULT_MAX_SLICE_LINES,
        );
        let index = &fixture.index;
        let binding = index.embedding();
        let toggle = |enabled: bool| {
            index
                .configure(&IndexConfigureParams {
                    workspace_overrides: vec![savalet_protocol::WorkspaceIndexOverride {
                        workspace_id: "ws_public".into(),
                        embed_enabled: Some(enabled),
                        chunking: None,
                    }],
                    ..Default::default()
                })
                .unwrap()
        };
        let mut calls = 0;
        let result = SqliteIndex::embed_documents(
            binding.provider.as_deref(),
            &["test"; EMBED_BATCH_SIZE * 3],
            || {
                calls += 1;
                if calls == 2 {
                    assert_eq!(toggle(false), 1);
                }
                index.binding_current(&binding, Some("ws_public"))
            },
        );
        assert_eq!(calls, 2);
        assert_eq!(result.len(), EMBED_BATCH_SIZE * 3);
        assert_eq!(result.iter().flatten().count(), EMBED_BATCH_SIZE);
        let public = ["blog-public".to_string()];
        for ws in [None, Some("ws_public")] {
            assert!(
                index
                    .search_vector(&public, ws, "Tarjan", 3, Some(0.0))
                    .is_err()
            );
        }
        let both = ["blog-public".to_string(), "owner-private".to_string()];
        let mixed = index
            .search_vector(&both, None, "私有笔记", 3, Some(0.0))
            .unwrap();
        assert!(!mixed.is_empty());
        assert!(mixed.iter().all(|(c, _)| c.workspace_id == "ws_private"));
        assert_eq!(toggle(true), 1);
        assert!(
            !index
                .search_vector(&public, None, "Tarjan", 3, Some(0.0))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn embedding_budget_skips_metadata_depth_and_short_circuits_quota_errors() {
        struct CountingEmbedder {
            calls: AtomicU64,
            fail_with_quota: bool,
        }
        impl EmbeddingProvider for CountingEmbedder {
            fn space_id(&self) -> Option<&str> {
                Some("test-CountingEmbedder")
            }

            fn dimensions(&self) -> usize {
                4
            }
            fn embed(&self, _text: &str) -> Result<Vec<f32>, IndexError> {
                self.calls.fetch_add(1, Ordering::SeqCst);
                if self.fail_with_quota {
                    return Err(IndexError::Embedding(
                        "HTTP 402 EMBED_QUOTA_EXHAUSTED".to_string(),
                    ));
                }
                Ok(vec![0.5, 0.5, 0.5, 0.5])
            }
            fn embed_batch(&self, texts: &[&str]) -> Result<Vec<Vec<f32>>, IndexError> {
                self.calls.fetch_add(1, Ordering::SeqCst);
                if self.fail_with_quota {
                    return Err(IndexError::Embedding(
                        "HTTP 402 EMBED_QUOTA_EXHAUSTED".to_string(),
                    ));
                }
                Ok(vec![vec![0.5, 0.5, 0.5, 0.5]; texts.len()])
            }
        }

        let temp = TempDir::new("embed-budget");
        let root = temp.path.join("ws");
        std::fs::create_dir_all(&root).unwrap();
        let long_doc = (0..120)
            .map(|i| format!("Section {i}: mathematical modeling dataset summary line {i}.\n"))
            .collect::<String>();
        std::fs::write(root.join("notes.md"), &long_doc).unwrap();

        let catalog = Arc::new(
            SqliteCatalog::open_in_memory(Arc::new(SecurityPolicy::default())).unwrap(),
        );
        let ws = WorkspaceRoot {
            workspace_id: "ws_meta".to_string(),
            root_path: root.clone(),
            visibility: "owner-private".to_string(),
        };
        catalog
            .register_workspace(&ws, ProcessingDepth::Metadata)
            .unwrap();

        // 1. Metadata 深度零远程向量调用，但词法检索仍完整可用。
        let embedder_meta = Arc::new(CountingEmbedder {
            calls: AtomicU64::new(0),
            fail_with_quota: false,
        });
        let index_meta = SqliteIndex::with_options(
            Arc::clone(&catalog),
            Some(embedder_meta.clone()),
            DEFAULT_MAX_SLICE_LINES,
        )
        .unwrap();
        let outcome = catalog.scan_workspace_detailed(&ws, ScanMode::Full).unwrap();
        index_meta.index_file(&ws, &outcome.changed_files[0]).unwrap();
        assert_eq!(embedder_meta.calls.load(Ordering::SeqCst), 0);
        let hits = index_meta
            .search(
                &["owner-private".to_string()],
                None,
                "mathematical modeling",
                SearchMode::Lexical,
                5,
            )
            .unwrap();
        assert!(!hits.is_empty());

        // 2. 遇到 402 欠费错误立即熔断，只发起 1 次批请求，绝不逐条重试。
        let mut deep_file = outcome.changed_files[0].clone();
        deep_file.processing_depth = ProcessingDepth::DeepIndex;
        let embedder_quota = Arc::new(CountingEmbedder {
            calls: AtomicU64::new(0),
            fail_with_quota: true,
        });
        let index_quota = SqliteIndex::with_options(
            Arc::clone(&catalog),
            Some(embedder_quota.clone()),
            DEFAULT_MAX_SLICE_LINES,
        )
        .unwrap();
        index_quota.index_file(&ws, &deep_file).unwrap();
        assert_eq!(embedder_quota.calls.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn relaxed_chinese_retrieval_recovers_multi_term_and_demotes_test_fixtures() {
        let temp = TempDir::new("relaxed-cn");
        let root = temp.path.join("ws");
        std::fs::create_dir_all(root.join("docs")).unwrap();
        std::fs::create_dir_all(root.join("pkg")).unwrap();

        write(
            &root.join("docs/ahp.md"),
            "# 专题一：评价类模型\n层次分析法（AHP）通过构造判断矩阵完成权重计算。\n",
        );
        write(
            &root.join("docs/cleaning.md"),
            "# 数据预处理笔记\n数据清洗时需针对空值缺失与离群点异常值进行填补与剔除预处理。\n",
        );
        write(
            &root.join("pkg/ahp.test.ts"),
            "test('层次分析法 AHP 权重矩阵 一致性检验', () => {});\n",
        );

        let catalog = Arc::new(
            SqliteCatalog::open_in_memory(Arc::new(SecurityPolicy::default())).unwrap(),
        );
        let ws = WorkspaceRoot {
            workspace_id: "ws_cn".to_string(),
            root_path: root,
            visibility: "ws:cn".to_string(),
        };
        catalog
            .register_workspace(&ws, ProcessingDepth::DeepIndex)
            .unwrap();
        let index = SqliteIndex::new(Arc::clone(&catalog)).unwrap();
        scan_and_index(&catalog, &index, &ws);

        // 1) 多词中文查询：真实文档仅含部分词（不含“一致性检验”），仍通过 AND->OR 降级召回且排在测试文件前或成功命中。
        let ahp_hits = index
            .search(
                &["ws:cn".to_string()],
                None,
                "层次分析法 AHP 权重矩阵 一致性检验",
                SearchMode::Lexical,
                5,
            )
            .unwrap();
        assert!(
            ahp_hits.iter().any(|e| e.locator.path.as_deref() == Some("docs/ahp.md")),
            "expected docs/ahp.md in relaxed hits, got: {ahp_hits:?}"
        );

        // 2) 中文自然语言问句：通过停用词切分 + 二元组 OR 召回预处理文档。
        let clean_hits = index
            .search(
                &["ws:cn".to_string()],
                None,
                "数据表里有很多空值和离群点该怎么预处理",
                SearchMode::Lexical,
                5,
            )
            .unwrap();
        assert_eq!(
            clean_hits.first().and_then(|e| e.locator.path.as_deref()),
            Some("docs/cleaning.md")
        );

        // 3) 库外无关问句保持 0 命中。
        let ooc_hits = index
            .search(
                &["ws:cn".to_string()],
                None,
                "南极冰盖钻孔古气候氧同位素年代测定",
                SearchMode::Lexical,
                5,
            )
            .unwrap();
        assert!(ooc_hits.is_empty(), "expected 0 out-of-corpus hits, got: {ooc_hits:?}");
    }

    #[test]
    fn adjacent_windows_only_collapse_equal_passages_and_refill_from_the_same_candidates() {
        let fixture = Fixture::new(None, DEFAULT_MAX_SLICE_LINES);
        let root = &fixture.public_ws.root_path;
        // 标题和长段各自命中，同一篇文档扩展后应只占一个位置。
        write(
            &root.join("first.md"),
            &format!("# orbit\n\norbit {}", "context ".repeat(170)),
        );
        write(&root.join("second.md"), "orbit backup");
        scan_and_index(&fixture.catalog, &fixture.index, &fixture.public_ws);
        let mut chunks = fixture
            .index
            .search_lexical(&["blog-public".to_string()], None, "orbit", 10, 0)
            .unwrap();
        chunks.sort_by_key(|chunk| (chunk.rel_path.clone(), chunk.start_line));
        assert_eq!(chunks.len(), 3);
        let first = chunks[0].clone();
        let second = chunks[1].clone();
        assert_eq!(first.doc_id, second.doc_id);
        assert_ne!(first.doc_id, chunks[2].doc_id);

        // 迁移前的旧库可能整篇都为 0，仍须按 id 找对相邻块。
        let set_position = |position: i64| {
            fixture
                .catalog
                .conn()
                .unwrap()
                .execute(
                    "UPDATE chunks SET chunk_index = ? WHERE id = ?",
                    params![position, second.chunk_id],
                )
                .unwrap();
        };
        let search = |radius| {
            fixture
                .index
                .fuse(
                    "orbit",
                    chunks.clone(),
                    Vec::new(),
                    2,
                    &SearchOptions {
                        adjacent_chunks: radius,
                        ..Default::default()
                    },
                )
                .unwrap()
        };
        let plain = search(0);
        assert_eq!(plain[0].doc_id, plain[1].doc_id);
        for position in [0, 17] {
            set_position(position);
            let expanded = search(1);
            assert_eq!(expanded.len(), 2);
            assert_eq!(expanded[0].evidence_id, plain[0].evidence_id);
            assert_eq!(
                expanded[0].context_after.as_deref(),
                Some(second.text.as_str())
            );
            assert_eq!(expanded[1].doc_id, chunks[2].doc_id);
            assert!(expanded[1].context_start_line.is_none());
        }
        // 正文和权限均须与第一次命中时一致。
        let mut changed = first.clone();
        changed.content_hash = "old-version".to_string();
        let mut revoked = second.clone();
        revoked.visibility = "owner-private".to_string();
        assert!(
            fixture
                .index
                .load_adjacent_context(&[&changed, &revoked], 1)
                .unwrap()
                .is_empty()
        );

        // 新增第三块后，同一文件的两个命中都有独立上下文，应允许同时返回。
        fixture
            .catalog
            .conn()
            .unwrap()
            .execute(
                "INSERT INTO chunks (file_id, doc_id, workspace_id, rel_path, start_line, end_line,
                                 title, text, content_hash, heading, chunk_index)
             SELECT file_id, doc_id, workspace_id, rel_path, 5, 5,
                    title, 'additional context', content_hash, heading, 21
             FROM chunks WHERE id = ?",
                [second.chunk_id],
            )
            .unwrap();
        let partial = search(1);
        assert_eq!(partial[1].evidence_id, plain[1].evidence_id);
        assert_eq!(
            partial[1].context_after.as_deref(),
            Some("additional context")
        );
        assert!(partial[0].context_end_line < partial[1].context_end_line);
    }
    #[test]
    fn adjacent_chunks_deduplicate_overlap_and_per_doc_cap_works() {
        let temp = TempDir::new("adjacent-rag-options");
        let root = temp.path.join("ws");
        std::fs::create_dir_all(&root).unwrap();

        let mut doc_lines = vec!["# 检索手册".to_string()];
        doc_lines.push("前导背景段落：介绍整体架构与数据面职责边界。".to_string());
        for i in 1..=12 {
            doc_lines.push(format!("背景说明第 {i} 行：用于填充第一段上下文内容。"));
        }
        doc_lines.push(String::new());
        doc_lines.push("## 核心锚点章节".to_string());
        doc_lines.push("关键信号词：QUASAR_ANCHOR_TOKEN 出现在这里用于精确命中。".to_string());
        for i in 1..=10 {
            doc_lines.push(format!("锚点详情第 {i} 行：阐述 QUASAR_ANCHOR_TOKEN 的具体实现细节。"));
        }
        doc_lines.push(String::new());
        doc_lines.push("## 后续结论章节".to_string());
        doc_lines.push("收尾结论段落：给出性能评估指标与部署建议。".to_string());
        for i in 1..=10 {
            doc_lines.push(format!("结论延伸第 {i} 行：补充总结与注意事项。"));
        }
        write(&root.join("manual.md"), &doc_lines.join("\n"));

        let catalog = Arc::new(
            SqliteCatalog::open_in_memory(Arc::new(SecurityPolicy::default())).unwrap(),
        );
        let ws = WorkspaceRoot {
            workspace_id: "ws_adj".to_string(),
            root_path: root,
            visibility: "ws:adj".to_string(),
        };
        catalog
            .register_workspace(&ws, ProcessingDepth::DeepIndex)
            .unwrap();

        let index = SqliteIndex::new(Arc::clone(&catalog))
            .unwrap()
            .with_chunking_config(ChunkingConfig {
                smart_chunk: true,
                chunk_size_chars: 260,
                chunk_overlap_chars: 60,
                chunk_separator: String::new(),
                max_lines_per_chunk: 40,
            });
        scan_and_index(&catalog, &index, &ws);

        let detailed = index
            .search_detailed(
                &["ws:adj".to_string()],
                None,
                "QUASAR_ANCHOR_TOKEN",
                SearchMode::Lexical,
                5,
                &SearchOptions {
                    source_path: None,
                    adjacent_chunks: 1,
                    parent_child_enabled: false,
                    rrf_vector_weight: 1.5,
                    vector_min_score: None,
                    max_chunks_per_doc: 1,
                    include_diagnostics: true,
                },
            )
            .unwrap();

        assert_eq!(detailed.hits.len(), 1, "max_chunks_per_doc=1 应限制单文档最多 1 条");
        let hit = &detailed.hits[0];
        assert!(hit.text.contains("QUASAR_ANCHOR_TOKEN"));
        let before = hit.context_before.as_deref().unwrap_or("");
        let after = hit.context_after.as_deref().unwrap_or("");
        assert!(!before.is_empty(), "adjacent_chunks=1 应附带前文相邻块");
        assert!(!after.is_empty(), "adjacent_chunks=1 应附带后文相邻块");
        // 严格去重：前文与锚点之间不能重复同一行。
        let first_anchor_line = hit.text.lines().next().unwrap_or("");
        assert!(!before.lines().any(|l| l == first_anchor_line));
        assert!(hit.context_start_line.unwrap() < hit.locator.start_line.unwrap());
        assert!(hit.context_end_line.unwrap() > hit.locator.end_line.unwrap());
        assert!(hit.score_breakdown.is_some());
        let diag = detailed.diagnostics.expect("应返回检索诊断元信息");
        assert!(diag.lexical_hits >= 1);
        assert_eq!(diag.effective_mode, SearchMode::Lexical);
    }
}

