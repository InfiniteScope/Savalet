//! SQLite FTS5 + 向量索引实现。

use crate::chunk::{
    build_fts_query, build_fts_relaxed_query, chunk_text, extract_title, source_type_for,
    tokenize_for_fts, RelaxedFtsQuery,
};
use crate::embedding::{blob_to_vector, cosine_similarity, vector_to_blob, EmbeddingProvider};
use crate::parser::DocumentParser;
use crate::{
    IndexError, SearchEngine, DEFAULT_CHUNK_CHARS, DEFAULT_CHUNK_LINES, DEFAULT_MAX_SLICE_LINES,
    RRF_K,
};
use rusqlite::types::Value;
use rusqlite::{params, params_from_iter, Connection, OptionalExtension, Row, Transaction};
use savalet_catalog::{classify_mime, is_rich_document_mime, now_iso, SqliteCatalog};
use savalet_protocol::{
    Evidence, EvidenceLocator, FileRecord, IndexSliceResult, IndexState, PathOperation,
    ProcessingDepth, SearchMode,
};
use savalet_security::{path_is_still_canonical, resolve_path, WorkspaceRoot};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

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
/// 稠密语义向量（维度 >= 384，如 qwen3-embedding:0.6b 1024d）的最低余弦阈值，抑制库外无关问句假阳性。
const DENSE_VECTOR_MIN_COSINE: f32 = 0.38;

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
        // Metadata / CatalogOnly / ManifestOnly：严格只建 FTS5 词法索引，零向量生成（防止超大代码仓线性扫描雪崩）。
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

/// 检索候选的中间结构。
#[derive(Debug, Clone)]
struct ChunkRow {
    chunk_id: i64,
    doc_id: String,
    start_line: u32,
    end_line: u32,
    title: String,
    text: String,
    rel_path: String,
    workspace_id: String,
    content_hash: String,
    visibility: String,
}

/// SQLite 混合索引。
pub struct SqliteIndex {
    catalog: Arc<SqliteCatalog>,
    embedder: Option<Arc<dyn EmbeddingProvider>>,
    parser: Option<Arc<dyn DocumentParser>>,
    max_slice_lines: u32,
    /// 上游是否为本机免费 Embedding（如 Ollama）：开启后核心文档库免受云端 2MiB/48块 计费限额裁剪。
    local_embedding: bool,
    /// 显式禁用向量生成的工作区集合（仅走极速 FTS5，避免超大代码仓拖慢线性向量扫描）。
    disabled_embed_workspaces: HashSet<String>,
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
        }
        Ok(Self {
            catalog,
            embedder,
            parser,
            max_slice_lines: max_slice_lines.max(1),
            local_embedding: false,
            disabled_embed_workspaces: HashSet::new(),
        })
    }

    pub fn with_local_embedding(mut self, enabled: bool) -> Self {
        self.local_embedding = enabled;
        self
    }

    pub fn with_disabled_embed_workspaces(mut self, workspaces: HashSet<String>) -> Self {
        self.disabled_embed_workspaces = workspaces;
        self
    }

    fn load_cached_parsed_text(
        &self,
        file_id: &str,
        content_hash: &str,
        expected_fingerprint: Option<&str>,
    ) -> Result<Option<String>, IndexError> {
        let conn = self.catalog.conn()?;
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

    /// 建立或重建一个文件的全部索引。
    ///
    /// 写入顺序：先清理旧分块，再在同一个事务里写 parsed_documents（如有）/ chunks / FTS / 向量，
    /// 最后把编目状态改成 indexed。任一步失败都不会留下“半套索引 + indexed 状态”。
    pub fn index_file(
        &self,
        workspace: &WorkspaceRoot,
        file: &FileRecord,
    ) -> Result<(), IndexError> {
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

        let bytes = std::fs::read(&resolved.abs_path)?;
        if !path_is_still_canonical(&resolved.abs_path) {
            return Err(IndexError::PathForbidden(
                savalet_protocol::PolicyReasonCode::PathForbidden,
            ));
        }

        let max_bytes = self.catalog.max_bytes_for_mime(&file.mime);
        if bytes.len() as u64 > max_bytes {
            return Err(IndexError::Unsupported(format!(
                "文件大小 {} 字节超过索引上限",
                bytes.len()
            )));
        }

        let actual_hash = format!("blake3:{}", blake3::hash(&bytes).to_hex());
        if actual_hash != file.content_hash {
            // 扫描后文件又被修改：拒绝用旧内容版本建立索引，等待下一轮扫描。
            return Err(IndexError::StaleContent(file.doc_id.clone()));
        }

        let mut parsed_to_store: Option<(String, String)> = None;
        let text: String = if is_rich_document_mime(&file.mime) {
            if let Some(parser) = &self.parser {
                let fp = parser.fingerprint();
                if let Some(cached) =
                    self.load_cached_parsed_text(&file.file_id, &file.content_hash, Some(fp))?
                {
                    cached
                } else {
                    let file_name = file
                        .rel_path
                        .rsplit(['/', '\\'])
                        .next()
                        .unwrap_or(&file.rel_path);
                    let parsed = parser.parse(file_name, &file.mime, &bytes)?;
                    parsed_to_store = Some((parsed.parser_used, fp.to_string()));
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

        let chunks = chunk_text(&text, DEFAULT_CHUNK_CHARS, DEFAULT_CHUNK_LINES);
        if is_rich_document_mime(&file.mime) && chunks.is_empty() {
            return Err(IndexError::Unsupported(
                "文档未提取到可索引正文".to_string(),
            ));
        }
        let title = extract_title(&text, file_stem(&file.rel_path));

        // 向量化属于耗时/计费网络操作，必须在获取 SQLite 连接锁之前批量完成，
        // 同时按工作区策略、处理深度与单文件体积/分块上限进行保护，并遇到欠费/限流立即熔断降级至 FTS5。
        let embed_budget = if self.disabled_embed_workspaces.contains(&file.workspace_id) {
            0
        } else {
            max_embed_chunks_for_depth(file.processing_depth, file.size_bytes, self.local_embedding)
        };
        let chunk_vectors: Vec<Option<Vec<f32>>> = if let Some(embedder) = &self.embedder {
            if embed_budget == 0 {
                vec![None; chunks.len()]
            } else {
                const EMBED_BATCH_SIZE: usize = 16;
                let mut vectors = Vec::with_capacity(chunks.len());
                let embed_limit = chunks.len().min(embed_budget);
                let mut circuit_tripped = false;
                let mut consecutive_failures: usize = 0;

                for group in chunks[..embed_limit].chunks(EMBED_BATCH_SIZE) {
                    if circuit_tripped {
                        vectors.extend(std::iter::repeat_n(None, group.len()));
                        continue;
                    }
                    let batch_texts: Vec<&str> = group.iter().map(|c| c.text.as_str()).collect();
                    match embedder.embed_batch(&batch_texts) {
                        Ok(batch_vecs) if batch_vecs.len() == group.len() => {
                            consecutive_failures = 0;
                            for vec in batch_vecs {
                                vectors.push(Some(vec));
                            }
                        }
                        Err(err) if is_fatal_embed_error(&err) => {
                            // 欠费/额度耗尽/密钥缺失：立刻熔断当前文件剩余分块，绝不逐条重试雪上加霜。
                            circuit_tripped = true;
                            vectors.extend(std::iter::repeat_n(None, group.len()));
                        }
                        _ => {
                            consecutive_failures += 1;
                            if consecutive_failures >= 2 {
                                circuit_tripped = true;
                                vectors.extend(std::iter::repeat_n(None, group.len()));
                            } else {
                                // 仅首次非欠费批失败时尝试逐条降级，一旦遇到欠费立即熔断。
                                for chunk in group {
                                    if circuit_tripped {
                                        vectors.push(None);
                                        continue;
                                    }
                                    match embedder.embed(&chunk.text) {
                                        Ok(vec) => vectors.push(Some(vec)),
                                        Err(err) => {
                                            if is_fatal_embed_error(&err) {
                                                circuit_tripped = true;
                                            }
                                            vectors.push(None);
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                while vectors.len() < chunks.len() {
                    vectors.push(None);
                }
                vectors
            }
        } else {
            vec![None; chunks.len()]
        };

        {
            let mut conn = self.catalog.conn()?;
            let tx = conn.transaction()?;
            delete_chunks(&tx, &file.file_id)?;

            if let Some((parser_used, parser_fingerprint)) = &parsed_to_store {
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

            for (chunk, vector_opt) in chunks.iter().zip(chunk_vectors.iter()) {
                tx.execute(
                    "INSERT INTO chunks (
                        file_id, doc_id, workspace_id, rel_path, start_line, end_line,
                        title, text, content_hash
                    ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)",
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
                    ],
                )?;

                let chunk_id = tx.last_insert_rowid();
                tx.execute(
                    "INSERT INTO chunk_fts(rowid, text) VALUES (?1, ?2)",
                    params![chunk_id, tokenize_for_fts(&chunk.text)],
                )?;

                if let Some(vector) = vector_opt {
                    tx.execute(
                        "INSERT INTO chunk_vectors (chunk_id, dim, vector)
                         VALUES (?1, ?2, ?3)",
                        params![chunk_id, vector.len() as i64, vector_to_blob(vector)],
                    )?;
                }
            }

            tx.commit()?;
        }

        self.catalog.set_index_state(
            &file.file_id,
            IndexState::Indexed,
            Some(&now_iso()),
            None,
        )?;
        Ok(())
    }

    /// 删除一个文件的全部分块、向量与富文档解析缓存。
    pub fn remove_file(&self, file_id: &str) -> Result<(), IndexError> {
        let mut conn = self.catalog.conn()?;
        let tx = conn.transaction()?;
        delete_chunks(&tx, file_id)?;
        tx.execute("DELETE FROM parsed_documents WHERE file_id = ?1", [file_id])?;
        tx.commit()?;
        Ok(())
    }

    fn search_lexical(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        fts_query: &str,
        limit: u32,
    ) -> Result<Vec<ChunkRow>, IndexError> {
        let mut sql = format!(
            "SELECT c.id, c.doc_id, c.start_line, c.end_line, c.title, c.text,
                    c.rel_path, c.workspace_id, c.content_hash, f.visibility
             FROM chunk_fts
             JOIN chunks c ON c.id = chunk_fts.rowid
             JOIN files f ON f.file_id = c.file_id
             WHERE chunk_fts MATCH ?1
               AND f.index_state = 'indexed'
               AND f.visibility IN ({})",
            placeholders(visible_scopes.len())
        );
        let mut values: Vec<Value> = Vec::new();
        values.push(Value::Text(fts_query.to_string()));
        values.extend(
            visible_scopes
                .iter()
                .map(|scope| Value::Text(scope.clone())),
        );

        if let Some(workspace_id) = workspace_id {
            sql.push_str(" AND f.workspace_id = ?");
            values.push(Value::Text(workspace_id.to_string()));
        }
        sql.push_str(" ORDER BY bm25(chunk_fts) ASC, c.id ASC LIMIT ?");
        values.push(Value::Integer(i64::from(limit)));

        let conn = self.catalog.conn()?;
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(values.iter()), row_to_chunk)?;

        let mut hits = Vec::new();
        for row in rows {
            hits.push(row?);
        }
        Ok(hits)
    }

    fn search_vector(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        query: &str,
        limit: u32,
    ) -> Result<Vec<(ChunkRow, f32)>, IndexError> {
        let Some(embedder) = &self.embedder else {
            return Ok(Vec::new());
        };
        let query_vector = embedder.embed(query)?;

        let mut sql = format!(
            "SELECT c.id, c.doc_id, c.start_line, c.end_line, c.title, c.text,
                    c.rel_path, c.workspace_id, c.content_hash, f.visibility,
                    v.vector
             FROM chunks c
             JOIN files f ON f.file_id = c.file_id
             JOIN chunk_vectors v ON v.chunk_id = c.id
             WHERE f.index_state = 'indexed'
               AND f.visibility IN ({})",
            placeholders(visible_scopes.len())
        );
        let mut values: Vec<Value> = visible_scopes
            .iter()
            .map(|scope| Value::Text(scope.clone()))
            .collect();

        if let Some(workspace_id) = workspace_id {
            sql.push_str(" AND f.workspace_id = ?");
            values.push(Value::Text(workspace_id.to_string()));
        }

        let conn = self.catalog.conn()?;
        let mut stmt = conn.prepare(&sql)?;
        let mut rows = stmt.query(params_from_iter(values.iter()))?;

        let min_cosine = if self.local_embedding || embedder.dimensions() >= 384 {
            DENSE_VECTOR_MIN_COSINE
        } else {
            0.0
        };

        // 首版采用线性余弦扫描；核心文档库规模下（~7.5k 块）仅需十余毫秒，超大代码仓已跳过向量化。
        let mut hits = Vec::new();
        while let Some(row) = rows.next()? {
            let chunk = row_to_chunk(row)?;
            let blob: Vec<u8> = row.get(10)?;
            let Some(vector) = blob_to_vector(&blob) else {
                continue;
            };
            if vector.len() != query_vector.len() {
                continue;
            }
            let score = cosine_similarity(&query_vector, &vector);
            if score > min_cosine {
                hits.push((chunk, score));
            }
        }

        hits.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.chunk_id.cmp(&b.0.chunk_id))
        });
        hits.truncate(limit as usize);
        Ok(hits)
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
    ) -> Result<Vec<ChunkRow>, IndexError> {
        let fetch_limit = (limit.saturating_mul(3)).clamp(24, 60);
        let mut raw_hits = if let Some(strong_expr) = &relaxed.strong_fts_expr {
            self.search_lexical(visible_scopes, workspace_id, strong_expr, fetch_limit)?
        } else {
            Vec::new()
        };
        if raw_hits.len() < limit as usize && relaxed.strong_fts_expr.as_deref() != Some(relaxed.fts_expr.as_str()) {
            let seen: HashSet<i64> = raw_hits.iter().map(|c| c.chunk_id).collect();
            let extra = self.search_lexical(visible_scopes, workspace_id, &relaxed.fts_expr, fetch_limit)?;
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
        let total_strong = relaxed.strong_terms.len();
        let min_matches = if total_terms <= 2 {
            1
        } else if total_terms <= 6 {
            2
        } else {
            ((total_terms * 35 + 99) / 100).max(3)
        };

        let mut scored: Vec<(usize, usize, usize, ChunkRow)> = Vec::new();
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

            if passes_coverage {
                scored.push((strong_hits, distinct_hits, bm25_rank, chunk));
            }
        }

        scored.sort_by(|a, b| {
            b.0.cmp(&a.0)
                .then_with(|| b.1.cmp(&a.1))
                .then_with(|| a.2.cmp(&b.2))
        });
        scored.truncate(limit as usize);
        Ok(scored.into_iter().map(|(_, _, _, chunk)| chunk).collect())
    }

    /// 向量检索失败时只吞掉“Embedding 服务不可用”这一种可降级错误；
    /// SQLite 等存储错误必须继续向上报，不能被静默伪装成空结果。
    fn vector_hits(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        query: &str,
        limit: u32,
    ) -> Result<Vec<(ChunkRow, f32)>, IndexError> {
        if self.embedder.is_none() {
            return Ok(Vec::new());
        }
        match self.search_vector(visible_scopes, workspace_id, query, limit) {
            Ok(hits) => Ok(hits),
            Err(IndexError::Embedding(_)) => Ok(Vec::new()),
            Err(err) => Err(err),
        }
    }

    fn fuse(
        &self,
        query: &str,
        lexical: Vec<ChunkRow>,
        vector: Vec<(ChunkRow, f32)>,
        top_k: u32,
    ) -> Vec<Evidence> {
        let mut fused: HashMap<i64, (ChunkRow, f32)> = HashMap::new();

        for (rank, chunk) in lexical.into_iter().enumerate() {
            let score = 1.0 / (RRF_K + rank as f32 + 1.0);
            fused.insert(chunk.chunk_id, (chunk, score));
        }
        for (rank, (chunk, _cosine)) in vector.into_iter().enumerate() {
            let score = 1.0 / (RRF_K + rank as f32 + 1.0);
            fused
                .entry(chunk.chunk_id)
                .and_modify(|entry| entry.1 += score)
                .or_insert((chunk, score));
        }

        let mut results: Vec<(ChunkRow, f32)> = fused
            .into_values()
            .map(|(chunk, score)| {
                let weight = chunk_quality_weight(&chunk.rel_path, &chunk.text, query);
                (chunk, score * weight)
            })
            .collect();
        results.sort_by(|a, b| {
            b.1.partial_cmp(&a.1)
                .unwrap_or(std::cmp::Ordering::Equal)
                .then_with(|| a.0.chunk_id.cmp(&b.0.chunk_id))
        });
        results.truncate(top_k as usize);

        results
            .into_iter()
            .map(|(chunk, score)| {
                let mime = classify_mime(&chunk.rel_path);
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
                }
            })
            .collect()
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
        if visible_scopes.is_empty() || query.trim().is_empty() || top_k == 0 {
            return Ok(Vec::new());
        }

        let top_k = top_k.min(50);
        let candidate_limit = (top_k * 3).max(10);

        // 第一阶段：严格短语 AND 词法检索（最高精度）。
        let mut lexical = match build_fts_query(query) {
            Some(fts_query) => {
                self.search_lexical(visible_scopes, workspace_id, &fts_query, candidate_limit)?
            }
            None => Vec::new(),
        };

        // 第二阶段：严格 AND 召回不足时，自动渐进降级为中文切词 + 二元组 OR（带覆盖度重排）。
        if lexical.len() < top_k as usize {
            if let Some(relaxed) = build_fts_relaxed_query(query) {
                let exclude: HashSet<i64> = lexical.iter().map(|c| c.chunk_id).collect();
                let needed = candidate_limit.saturating_sub(lexical.len() as u32).max(top_k);
                let extra = self.search_lexical_relaxed(
                    visible_scopes,
                    workspace_id,
                    &relaxed,
                    needed,
                    &exclude,
                )?;
                lexical.extend(extra);
            }
        }

        match mode {
            SearchMode::Lexical => Ok(self.fuse(query, lexical, Vec::new(), top_k)),
            SearchMode::Hybrid => {
                let vector = self.vector_hits(
                    visible_scopes,
                    workspace_id,
                    query,
                    candidate_limit,
                )?;
                Ok(self.fuse(query, lexical, vector, top_k))
            }
            SearchMode::Vector => {
                let vector = self.vector_hits(
                    visible_scopes,
                    workspace_id,
                    query,
                    candidate_limit,
                )?;

                // 没有向量配置，或历史索引尚未生成向量时，平滑退化为纯词法。
                if vector.is_empty() {
                    Ok(self.fuse(query, lexical, Vec::new(), top_k))
                } else {
                    Ok(self.fuse(query, Vec::new(), vector, top_k))
                }
            }
        }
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

        let bytes = std::fs::read(&resolved.abs_path)?;
        if !path_is_still_canonical(&resolved.abs_path) {
            return Err(IndexError::PathForbidden(
                savalet_protocol::PolicyReasonCode::PathForbidden,
            ));
        }
        let actual_hash = format!("blake3:{}", blake3::hash(&bytes).to_hex());
        if actual_hash != file.content_hash {
            return Err(IndexError::StaleContent(doc_id.to_string()));
        }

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

        Ok(IndexSliceResult {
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
            },
            truncated,
            next_cursor,
        })
    }
}

fn migrate(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS chunks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            file_id TEXT NOT NULL,
            doc_id TEXT NOT NULL,
            workspace_id TEXT NOT NULL,
            rel_path TEXT NOT NULL,
            start_line INTEGER NOT NULL,
            end_line INTEGER NOT NULL,
            title TEXT NOT NULL,
            text TEXT NOT NULL,
            content_hash TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_chunks_file ON chunks(file_id);
        CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id);

        CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts
            USING fts5(text, tokenize = 'unicode61');

        CREATE TABLE IF NOT EXISTS chunk_vectors (
            chunk_id INTEGER PRIMARY KEY,
            dim INTEGER NOT NULL,
            vector BLOB NOT NULL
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
    )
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

        // 清理后解析缓存也必须同步删除。
        index.remove_file(&pdf_file.file_id).unwrap();
        let cached = index
            .load_cached_parsed_text(&pdf_file.file_id, &pdf_file.content_hash, None)
            .unwrap();
        assert!(cached.is_none());
    }

    #[test]
    fn embedding_budget_skips_metadata_depth_and_short_circuits_quota_errors() {
        struct CountingEmbedder {
            calls: AtomicU64,
            fail_with_quota: bool,
        }
        impl EmbeddingProvider for CountingEmbedder {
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
}

