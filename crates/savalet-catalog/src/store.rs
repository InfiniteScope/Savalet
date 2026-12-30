//! SQLite 编目实现。

use crate::meta::{classify_mime, is_indexable_mime, is_rich_document_mime, source_time_for_file};
use crate::time::{mtime_nanos, normalize_datetime, now_iso};
use crate::{
    depth_from_str, depth_to_str, CatalogConfig, CatalogError, CatalogStore, RecentChanges,
    ScanOutcome, DEFAULT_MAX_INDEXABLE_BYTES, DEFAULT_MAX_RICH_BYTES,
};
use rusqlite::types::{Value, ValueRef};
use rusqlite::{params, params_from_iter, Connection, OpenFlags, OptionalExtension, Row, Transaction};
use savalet_protocol::{
    CatalogCount, CatalogFilters, CatalogSetExcludedParams, CatalogSummary, CatalogSummaryParams,
    ChangeRecord, ChangeType, ChangesRecentParams, ChangesRecentResult, FileRecord, IndexState,
    ProcessingDepth, ScanMode, WorkspaceActivity, WorkspaceScanResult, WorkspaceSetActivityParams,
};
use savalet_security::{
    dirty_ancestors, path_is_still_canonical, SecurityError, SecurityPolicy, WorkspaceRoot,
    WorkspaceWalk,
};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const FILE_COLUMNS: &str = "file_id, doc_id, workspace_id, rel_path, mime, size_bytes, \
     content_hash, processing_depth, visibility, index_state, source_updated_at, indexed_at, \
     error_message";

const CHANGE_COLUMNS: &str = "change_id, workspace_id, file_id, rel_path, change_type, old_hash, \
     new_hash, source_time, detected_at, visibility";

const MAX_QUERY_LIMIT: u32 = 1000;

// This is a separate predicate from visibility. Several workspaces may share a
// grant, so deriving it from the user's scope list would suppress too much.
const ACTIVE: &str =
    "workspace_id NOT IN (SELECT workspace_id FROM workspace_activity WHERE frozen = 1)";

/// 扫描时从数据库读出的旧记录，额外保留 mtime 用于增量跳过。
#[derive(Debug, Clone)]
struct PriorFile {
    record: FileRecord,
    mtime_ns: i64,
}

/// 待写入的文件行。
#[derive(Debug, Clone)]
struct FileWrite {
    record: FileRecord,
    mtime_ns: i64,
}

/// 基于 SQLite 的编目存储。
///
/// 编目与索引共享一个写连接，文件数据库的查询使用独立的 WAL 读连接。
pub struct SqliteCatalog {
    conn: Mutex<Connection>,
    reader: Option<Mutex<Connection>>,
    last_vector_read: Mutex<Option<Instant>>,
    policy: Arc<SecurityPolicy>,
    max_indexable_bytes: u64,
    max_rich_bytes: u64,
    scan_lock: Mutex<()>,
}

impl SqliteCatalog {
    /// 打开文件数据库。
    pub fn open(config: CatalogConfig, policy: Arc<SecurityPolicy>) -> Result<Self, CatalogError> {
        if let Some(parent) = config.db_path.parent() {
            if !parent.as_os_str().is_empty() {
                std::fs::create_dir_all(parent)?;
            }
        }
        let conn = Connection::open(&config.db_path)?;
        Self::from_connection(conn, policy, config.max_indexable_bytes, config.max_rich_bytes)
    }

    /// 打开内存数据库（测试与临时运行使用）。
    pub fn open_in_memory(policy: Arc<SecurityPolicy>) -> Result<Self, CatalogError> {
        let conn = Connection::open_in_memory()?;
        Self::from_connection(
            conn,
            policy,
            DEFAULT_MAX_INDEXABLE_BYTES,
            DEFAULT_MAX_RICH_BYTES,
        )
    }

    fn from_connection(
        conn: Connection,
        policy: Arc<SecurityPolicy>,
        max_indexable_bytes: u64,
        max_rich_bytes: u64,
    ) -> Result<Self, CatalogError> {
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA synchronous = NORMAL;
             PRAGMA foreign_keys = ON;
             PRAGMA temp_store = MEMORY;",
        )?;
        migrate(&conn)?;

        let reader = if let Some(path) = conn.path().filter(|path| !path.is_empty()) {
            let reader = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
            reader.busy_timeout(std::time::Duration::from_secs(5))?;
            reader.execute_batch("PRAGMA temp_store = MEMORY;")?;
            Some(Mutex::new(reader))
        } else {
            None
        };

        Ok(Self {
            conn: Mutex::new(conn),
            reader,
            last_vector_read: Mutex::new(None),
            policy,
            max_indexable_bytes,
            max_rich_bytes: max_rich_bytes.max(max_indexable_bytes),
            scan_lock: Mutex::new(()),
        })
    }

    /// 供 `savalet-index` 共享同一连接。
    pub fn conn(&self) -> Result<MutexGuard<'_, Connection>, CatalogError> {
        self.conn
            .lock()
            .map_err(|_| CatalogError::InvalidData("catalog 连接锁已损坏".to_string()))
    }

    pub fn read_conn(&self) -> Result<MutexGuard<'_, Connection>, CatalogError> {
        match &self.reader {
            Some(reader) => reader
                .lock()
                .map_err(|_| CatalogError::InvalidData("catalog 读连接锁已损坏".to_string())),
            None => self.conn(),
        }
    }

    /// 只对向量扫描按需映射最多 64 MiB 只读数据库页，保留 WAL 快照语义。
    /// 不支持 mmap 的 SQLite 或文件系统仍然走普通读取。
    pub fn vector_read_conn(&self) -> Result<MutexGuard<'_, Connection>, CatalogError> {
        let conn = self.read_conn()?;
        if self.reader.is_some()
            && let Ok(mut last) = self.last_vector_read.lock()
        {
            if last.is_none() {
                let _ = conn.execute_batch("PRAGMA mmap_size = 67108864;");
            }
            *last = Some(Instant::now());
        }
        Ok(conn)
    }

    /// 不阻塞正在执行的读取，也不让词法查询维持不必要的向量工作集。
    pub fn release_idle_vector_pages(&self, idle: Duration) {
        if let Some(reader) = &self.reader
            && let Ok(conn) = reader.try_lock()
            && let Ok(mut last) = self.last_vector_read.try_lock()
            && last.is_some_and(|time| time.elapsed() >= idle)
            && conn.execute_batch("PRAGMA mmap_size = 0;").is_ok()
        {
            *last = None;
        }
    }

    pub fn policy(&self) -> &Arc<SecurityPolicy> {
        &self.policy
    }

    pub fn max_indexable_bytes(&self) -> u64 {
        self.max_indexable_bytes
    }

    pub fn max_rich_bytes(&self) -> u64 {
        self.max_rich_bytes
    }

    /// 按 MIME 返回对应的最大可索引体积：富文档允许 64 MiB，纯文本默认 4 MiB。
    pub fn max_bytes_for_mime(&self, mime: &str) -> u64 {
        if is_rich_document_mime(mime) {
            self.max_rich_bytes.max(self.max_indexable_bytes)
        } else {
            self.max_indexable_bytes
        }
    }

    /// 检查工作区是否已有编目记录。
    pub fn workspace_has_files(&self, workspace_id: &str) -> Result<bool, CatalogError> {
        let conn = self.read_conn()?;
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM files WHERE workspace_id = ?1)",
            [workspace_id],
            |row| row.get(0),
        )?)
    }

    /// 注册或更新工作区。根目录必须真实存在。
    pub fn register_workspace(
        &self,
        workspace: &WorkspaceRoot,
        default_depth: ProcessingDepth,
    ) -> Result<(), CatalogError> {
        let canonical = std::fs::canonicalize(&workspace.root_path).map_err(|err| {
            CatalogError::Security(SecurityError::RootUnavailable(format!(
                "{}: {err}",
                workspace.root_path.display()
            )))
        })?;
        if !canonical.is_dir() {
            return Err(CatalogError::Security(SecurityError::RootUnavailable(
                format!("{} 不是目录", workspace.root_path.display()),
            )));
        }

        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        tx.execute(
            "INSERT INTO workspaces (workspace_id, root_path, visibility, default_depth, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(workspace_id) DO UPDATE SET
               root_path = excluded.root_path,
               visibility = excluded.visibility,
               default_depth = excluded.default_depth,
               updated_at = excluded.updated_at",
            params![
                workspace.workspace_id,
                canonical.to_string_lossy().to_string(),
                workspace.visibility,
                depth_to_str(default_depth),
                now_iso(),
            ],
        )?;

        // Revoke the old snapshot in the same transaction that changes its
        // audience. A private OCR layer must not become a public search hit
        // before the next scan. Force reclassification even with identical bytes.
        tx.execute(
            "UPDATE files SET index_state = 'skipped', indexed_at = NULL,
                 processing_depth = 'catalog-only', error_message = NULL, mtime_ns = -1
             WHERE workspace_id = ?1 AND index_state <> 'deleted' AND (
               (?3 = 'catalog-only' AND processing_depth <> 'catalog-only') OR
               ((visibility = 'blog-public') <> (?2 = 'blog-public')
                 AND mime IN ('application/pdf', 'image/png', 'image/jpeg',
                              'application/msword', 'application/vnd.ms-powerpoint'))
             )",
            params![workspace.workspace_id, workspace.visibility, depth_to_str(default_depth)],
        )?;
        // 工作区可见性变更后，已有文件必须跟着变，否则范围过滤会使用旧标签。
        tx.execute(
            "UPDATE files SET visibility = ?1 WHERE workspace_id = ?2",
            params![workspace.visibility, workspace.workspace_id],
        )?;
        // 历史变更记录也跟随当前工作区可见性，避免“工作区已转私有但旧记录仍公开”。
        tx.execute(
            "UPDATE changes SET visibility = ?1 WHERE workspace_id = ?2",
            params![workspace.visibility, workspace.workspace_id],
        )?;
        tx.commit()?;
        Ok(())
    }

    /// Missing settings are the historical defaults. Registering a workspace
    /// again (including on restart) never resets either preference.
    pub fn workspace_activity(
        &self,
        id: Option<&str>,
    ) -> Result<Vec<WorkspaceActivity>, CatalogError> {
        let conn = self.read_conn()?;
        let mut stmt = conn.prepare(
            "SELECT w.workspace_id, COALESCE(a.frozen,0), COALESCE(a.auto_update,1)
             FROM workspaces w LEFT JOIN workspace_activity a ON a.workspace_id=w.workspace_id
             WHERE ?1 IS NULL OR w.workspace_id=?1 ORDER BY w.workspace_id",
        )?;
        let rows = stmt.query_map([id], |row| {
            Ok(WorkspaceActivity {
                workspace_id: row.get(0)?,
                frozen: row.get(1)?,
                auto_update: row.get(2)?,
            })
        })?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    pub fn frozen_ids(&self) -> Result<HashSet<String>, CatalogError> {
        let conn = self.read_conn()?;
        let mut stmt =
            conn.prepare("SELECT workspace_id FROM workspace_activity WHERE frozen = 1")?;
        let rows = stmt.query_map([], |row| row.get(0))?;
        Ok(rows.collect::<Result<_, _>>()?)
    }

    /// Atomic field-level updates also protect against concurrent clients
    /// submitting different switches from the same initial state.
    pub fn set_workspace_activity(
        &self,
        patch: &WorkspaceSetActivityParams,
    ) -> Result<WorkspaceActivity, CatalogError> {
        if patch.frozen.is_none() && patch.auto_update.is_none() {
            return Err(CatalogError::InvalidData("缺少工作区状态".into()));
        }
        let conn = self.conn()?;
        let row = conn.query_row(
            "INSERT INTO workspace_activity(workspace_id, frozen, auto_update)
             SELECT workspace_id, COALESCE(?2,0), COALESCE(?3,1) FROM workspaces WHERE workspace_id=?1
             ON CONFLICT(workspace_id) DO UPDATE SET
               frozen=COALESCE(?2, frozen), auto_update=COALESCE(?3, auto_update)
             RETURNING workspace_id, frozen, auto_update",
            params![patch.workspace_id, patch.frozen, patch.auto_update],
            |row| Ok(WorkspaceActivity {
                workspace_id: row.get(0)?,
                frozen: row.get(1)?,
                auto_update: row.get(2)?,
            }),
        ).optional()?;
        row.ok_or_else(|| CatalogError::WorkspaceNotFound(patch.workspace_id.clone()))
    }

    /// 找不到工作区时返回 `None`。
    pub fn find_workspace(&self, workspace_id: &str) -> Result<Option<WorkspaceRoot>, CatalogError> {
        let conn = self.read_conn()?;
        let row = conn
            .query_row(
                "SELECT root_path, visibility FROM workspaces WHERE workspace_id = ?1",
                [workspace_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;

        Ok(row.map(|(root_path, visibility)| WorkspaceRoot {
            workspace_id: workspace_id.to_string(),
            root_path: PathBuf::from(root_path),
            visibility,
        }))
    }

    pub fn list_workspaces(&self) -> Result<Vec<WorkspaceRoot>, CatalogError> {
        let conn = self.read_conn()?;
        let mut stmt =
            conn.prepare("SELECT workspace_id, root_path, visibility FROM workspaces ORDER BY workspace_id")?;
        let rows = stmt.query_map([], |row| {
            Ok(WorkspaceRoot {
                workspace_id: row.get(0)?,
                root_path: PathBuf::from(row.get::<_, String>(1)?),
                visibility: row.get(2)?,
            })
        })?;

        let mut workspaces = Vec::new();
        for row in rows {
            workspaces.push(row?);
        }
        Ok(workspaces)
    }

    /// 删除某工作区的全部编目与变更记录，返回被删除的文件 ID。
    ///
    /// 用于启动时清理“已经从配置白名单移除”的工作区。调用方应再按返回的
    /// 文件 ID 删除索引分块；即使索引清理失败，分块也会因为编目行不存在
    /// 而无法被检索到。
    pub fn purge_workspace(&self, workspace_id: &str) -> Result<Vec<String>, CatalogError> {
        let mut conn = self.conn()?;
        let file_ids = {
            let mut stmt = conn.prepare("SELECT file_id FROM files WHERE workspace_id = ?1")?;
            let rows = stmt.query_map([workspace_id], |row| row.get::<_, String>(0))?;
            let mut ids = Vec::new();
            for row in rows {
                ids.push(row?);
            }
            ids
        };

        let tx = conn.transaction()?;
        tx.execute("DELETE FROM changes WHERE workspace_id = ?1", [workspace_id])?;
        tx.execute(
            "DELETE FROM catalog_exclusions WHERE file_id IN
             (SELECT file_id FROM files WHERE workspace_id = ?1)",
            [workspace_id],
        )?;
        tx.execute("DELETE FROM files WHERE workspace_id = ?1", [workspace_id])?;
        tx.execute(
            "DELETE FROM workspace_activity WHERE workspace_id = ?1",
            [workspace_id],
        )?;
        tx.execute(
            "DELETE FROM workspaces WHERE workspace_id = ?1",
            [workspace_id],
        )?;
        tx.commit()?;

        Ok(file_ids)
    }

    /// A missing file and an explicitly excluded path both leave a tombstone,
    /// but only the latter should stay out of the next scan.
    pub fn set_file_excluded(
        &self,
        workspace: &WorkspaceRoot,
        request: &CatalogSetExcludedParams,
    ) -> Result<bool, CatalogError> {
        if request.workspace_id != workspace.workspace_id
            || !request.visible_scopes.contains(&workspace.visibility)
        {
            return Ok(false);
        }
        let _scan = self
            .scan_lock
            .lock()
            .map_err(|_| CatalogError::InvalidData("扫描锁已损坏".to_string()))?;
        let mut conn = self.conn()?;
        let tx = conn.transaction()?;
        let matched = tx.execute(
            "UPDATE files SET index_state = 'deleted', indexed_at = NULL, error_message = NULL
             WHERE file_id = ?1 AND workspace_id = ?2 AND visibility = ?3
               AND doc_id = ?4 AND rel_path = ?5
               AND workspace_id NOT IN (SELECT workspace_id FROM workspace_activity WHERE frozen = 1)
               AND ((?6 AND index_state <> 'deleted')
                    OR file_id IN (SELECT file_id FROM catalog_exclusions))",
            params![
                request.file_id,
                workspace.workspace_id,
                workspace.visibility,
                request.doc_id,
                request.rel_path,
                request.excluded,
            ],
        )?;
        if matched == 0 {
            return Ok(false);
        }
        if request.excluded {
            tx.execute(
                "INSERT OR IGNORE INTO catalog_exclusions(file_id) VALUES (?1)",
                [&request.file_id],
            )?;
        } else {
            tx.execute("DELETE FROM catalog_exclusions WHERE file_id = ?1", [&request.file_id])?;
        }
        tx.commit()?;
        Ok(true)
    }

    /// 执行扫描并返回需要重新索引的文件与需要删除的索引项。
    pub fn scan_workspace_detailed(
        &self,
        workspace: &WorkspaceRoot,
        mode: ScanMode,
    ) -> Result<ScanOutcome, CatalogError> {
        self.scan_inner(workspace, mode, || true, true)
    }

    /// The predicate checks a registration token and must not acquire locks.
    pub fn scan_workspace_while(
        &self,
        workspace: &WorkspaceRoot,
        mode: ScanMode,
        current: impl Fn() -> bool,
    ) -> Result<ScanOutcome, CatalogError> {
        // Managed scans must never recreate a workspace unregistered in flight.
        self.scan_inner(workspace, mode, current, false)
    }

    fn scan_inner(
        &self,
        workspace: &WorkspaceRoot,
        mode: ScanMode,
        current: impl Fn() -> bool,
        allow_registration: bool,
    ) -> Result<ScanOutcome, CatalogError> {
        let _scan_guard = self
            .scan_lock
            .lock()
            .map_err(|_| CatalogError::InvalidData("扫描锁已损坏".to_string()))?;

        if !current() || self.frozen_ids()?.contains(&workspace.workspace_id) {
            return Err(CatalogError::ScanCancelled);
        }
        let (visibility, depth) = self.ensure_workspace(workspace, allow_registration)?;
        let scan_workspace = WorkspaceRoot {
            workspace_id: workspace.workspace_id.clone(),
            root_path: workspace.root_path.clone(),
            visibility: visibility.clone(),
        };

        let mut walk = self
            .policy
            .walk_workspace_while(&scan_workspace, &current)?
            .ok_or(CatalogError::ScanCancelled)?;
        let excluded = {
            let conn = self.read_conn()?;
            let mut stmt = conn.prepare(
                // Drive the lookup from the usually empty exclusion table.
                "SELECT f.rel_path FROM catalog_exclusions e CROSS JOIN files f
                 WHERE f.file_id = e.file_id AND f.workspace_id = ?1",
            )?;
            stmt.query_map([&workspace.workspace_id], |row| row.get::<_, String>(0))?
                .collect::<Result<HashSet<_>, _>>()?
        };
        if !excluded.is_empty() {
            walk.files.retain(|file| !excluded.contains(&file.rel_path));
        }
        self.sync_workspace_files(workspace, mode, visibility, depth, walk, current)
    }

    fn sync_workspace_files(
        &self,
        workspace: &WorkspaceRoot,
        mode: ScanMode,
        visibility: String,
        depth: ProcessingDepth,
        walk: WorkspaceWalk,
        current: impl Fn() -> bool,
    ) -> Result<ScanOutcome, CatalogError> {
        let catalog_only = depth == ProcessingDepth::CatalogOnly;
        let WorkspaceWalk {
            files: walked,
            incomplete_dirs,
        } = walk;
        let incomplete: HashSet<_> = incomplete_dirs.iter().map(String::as_str).collect();
        let was_observed = |rel_path: &str| {
            !incomplete.contains(".")
                && !incomplete.contains(rel_path)
                && rel_path.match_indices('/').all(|(end, _)| !incomplete.contains(&rel_path[..end]))
        };
        let prior = self.load_prior_files(&workspace.workspace_id)?;
        let current_paths: HashSet<String> = walked.iter().map(|f| f.rel_path.clone()).collect();

        // 重命名识别：旧路径消失、新路径出现，且内容哈希相同。
        // 同哈希文件可能不止一个，按旧路径排序后取第一个，保证结果可复现。
        let mut rename_candidates: HashMap<String, Vec<PriorFile>> = HashMap::new();
        for prior_file in prior.values() {
            if prior_file.record.index_state != IndexState::Deleted
                && !current_paths.contains(&prior_file.record.rel_path)
                && was_observed(&prior_file.record.rel_path)
            {
                rename_candidates
                    .entry(prior_file.record.content_hash.clone())
                    .or_default()
                    .push(prior_file.clone());
            }
        }
        for candidates in rename_candidates.values_mut() {
            candidates.sort_by(|a, b| a.record.rel_path.cmp(&b.record.rel_path));
        }

        let detected_at = now_iso();
        let mut writes: Vec<FileWrite> = Vec::new();
        let mut changes: Vec<ChangeRecord> = Vec::new();
        let mut consumed_paths: HashSet<String> = HashSet::new();

        for file in &walked {
            if !current() {
                return Err(CatalogError::ScanCancelled);
            }
            let prior_at_path = prior.get(&file.rel_path).cloned();
            let mtime = mtime_nanos(file.modified);
            let mime = classify_mime(&file.rel_path);
            let max_bytes = self.max_bytes_for_mime(mime);
            // An upgrade must not silently publish text inside previously opaque media.
            let metadata_only = catalog_only || (visibility == "blog-public" && matches!(
                mime, "image/png" | "image/jpeg" | "application/msword" | "application/vnd.ms-powerpoint"
            ));
            let indexable = !metadata_only && is_indexable_mime(mime) && file.size_bytes <= max_bytes;

            // 增量快速路径：大小与 mtime 都没变就不读文件内容。
            // 若旧版本曾因未知 MIME（如 application/octet-stream）或旧体积上限跳过，
            // 而新版本已支持该格式/体积，则强制退出快速路径以自动升级进入待索引队列。
            if let Some(prior_file) = &prior_at_path {
                let upgraded_from_skip = prior_file.record.index_state == IndexState::Skipped
                    && indexable
                    && (prior_file.record.mime != mime
                        || prior_file.record.processing_depth == ProcessingDepth::CatalogOnly
                        || prior_file
                            .record
                            .error_message
                            .as_deref()
                            .is_some_and(|msg| msg.contains("超过索引上限")));
                let quick_unchanged = mode == ScanMode::Incremental
                    && prior_file.record.index_state != IndexState::Deleted
                    && (!metadata_only || prior_file.record.index_state == IndexState::Skipped)
                    && !upgraded_from_skip
                    && prior_file.record.size_bytes == file.size_bytes
                    && prior_file.mtime_ns == mtime;
                if quick_unchanged {
                    continue;
                }
            }

            // 读失败的文件本轮跳过，不能贸然当作删除：可能是权限抖动或临时占用。
            let Ok(content_hash) = hash_file(&file.abs_path) else {
                continue;
            };

            let source_time = source_time_for_file(&file.abs_path, mime, file.modified);
            let (state, error_message) = if metadata_only {
                (IndexState::Skipped, None)
            } else {
                desired_index_state(indexable, mime, file.size_bytes, max_bytes)
            };

            let (file_id, doc_id, old_hash, change_type) = match prior_at_path {
                Some(prior_file) => {
                    let prior_record = prior_file.record;

                    if prior_record.index_state == IndexState::Deleted {
                        // 同一路径删除后重新出现：复用 ID，按新增记录处理。
                        (prior_record.file_id, prior_record.doc_id, None, ChangeType::Added)
                    } else if prior_record.content_hash == content_hash {
                        // 内容哈希没变，只是时间戳/大小等元数据变化：更新行，不产生变更记录。
                        // Full 模式用于切换 Embedding 模型或刷新分词索引，需强制重新入队索引。
                        let unchanged_state = if indexable {
                            if mode == ScanMode::Full {
                                IndexState::Pending
                            } else if prior_record.index_state == IndexState::Indexed {
                                IndexState::Indexed
                            } else {
                                // pending / failed / skipped 在配置变化后都应重试索引。
                                IndexState::Pending
                            }
                        } else {
                            IndexState::Skipped
                        };
                        // A full refresh can serve the previous snapshot until the atomic chunk swap.
                        // Changed, removed and previously failed files have no such snapshot.
                        let keep_indexed_at = indexable
                            && matches!(prior_record.index_state, IndexState::Indexed | IndexState::Pending);

                        writes.push(FileWrite {
                            record: FileRecord {
                                mime: mime.to_string(),
                                size_bytes: file.size_bytes,
                                processing_depth: if indexable {
                                    depth
                                } else {
                                    ProcessingDepth::CatalogOnly
                                },
                                source_updated_at: Some(source_time),
                                index_state: unchanged_state,
                                indexed_at: if keep_indexed_at {
                                    prior_record.indexed_at
                                } else {
                                    None
                                },
                                error_message: error_message.clone(),
                                ..prior_record
                            },
                            mtime_ns: mtime,
                        });
                        continue;
                    } else {
                        (
                            prior_record.file_id,
                            prior_record.doc_id,
                            Some(prior_record.content_hash),
                            ChangeType::Modified,
                        )
                    }
                }
                None => {
                    if let Some(candidate) =
                        take_rename_candidate(&mut rename_candidates, &content_hash, &visibility)
                    {
                        consumed_paths.insert(candidate.record.rel_path.clone());
                        (
                            candidate.record.file_id,
                            candidate.record.doc_id,
                            Some(candidate.record.content_hash),
                            ChangeType::Renamed,
                        )
                    } else {
                        (
                            self.new_file_id()?,
                            self.new_doc_id()?,
                            None,
                            ChangeType::Added,
                        )
                    }
                }
            };

            let record = FileRecord {
                file_id: file_id.clone(),
                doc_id,
                workspace_id: workspace.workspace_id.clone(),
                rel_path: file.rel_path.clone(),
                mime: mime.to_string(),
                size_bytes: file.size_bytes,
                content_hash: content_hash.clone(),
                processing_depth: if indexable {
                    depth
                } else {
                    ProcessingDepth::CatalogOnly
                },
                visibility: visibility.clone(),
                index_state: state,
                source_updated_at: Some(source_time.clone()),
                indexed_at: None,
                error_message: error_message.clone(),
            };

            changes.push(ChangeRecord {
                change_id: new_change_id(),
                workspace_id: workspace.workspace_id.clone(),
                file_id: file_id.clone(),
                rel_path: file.rel_path.clone(),
                change_type,
                old_hash,
                new_hash: Some(content_hash),
                source_time: Some(source_time),
                detected_at: detected_at.clone(),
                visibility: visibility.clone(),
            });

            writes.push(FileWrite {
                record,
                mtime_ns: mtime,
            });
        }

        // 删除识别：旧清单里存在、当前磁盘不存在、也没有被当作重命名目标。
        let mut deleted_ids = Vec::new();
        let mut prior_values: Vec<&PriorFile> = prior.values().collect();
        prior_values.sort_by(|a, b| a.record.rel_path.cmp(&b.record.rel_path));

        for prior_file in prior_values {
            let record = &prior_file.record;
            if record.index_state == IndexState::Deleted
                || current_paths.contains(&record.rel_path)
                || consumed_paths.contains(&record.rel_path)
                || !was_observed(&record.rel_path)
            {
                continue;
            }

            deleted_ids.push(record.file_id.clone());
            changes.push(ChangeRecord {
                change_id: new_change_id(),
                workspace_id: record.workspace_id.clone(),
                file_id: record.file_id.clone(),
                rel_path: record.rel_path.clone(),
                change_type: ChangeType::Deleted,
                old_hash: Some(record.content_hash.clone()),
                new_hash: None,
                source_time: record.source_updated_at.clone(),
                detected_at: detected_at.clone(),
                visibility: record.visibility.clone(),
            });
        }

        {
            let mut conn = self.conn()?;
            let tx = conn.transaction()?;

            // Discard a scan started before the access policy changed.
            if !current() {
                return Err(CatalogError::ScanCancelled);
            }
            if !tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM workspaces
                 WHERE workspace_id = ?1 AND visibility = ?2 AND default_depth = ?3
                   AND workspace_id NOT IN (SELECT workspace_id FROM workspace_activity WHERE frozen = 1))",
                params![workspace.workspace_id, visibility, depth_to_str(depth)],
                |row| row.get::<_, bool>(0),
            )? {
                return Err(CatalogError::InvalidData("扫描期间工作区配置已变更".into()));
            }
            for write in &writes {
                upsert_file(&tx, write)?;
            }
            for file_id in &deleted_ids {
                tx.execute(
                    "UPDATE files SET index_state = 'deleted' WHERE file_id = ?1",
                    [file_id],
                )?;
            }
            for change in &changes {
                insert_change(&tx, change)?;
            }

            tx.commit()?;
        }

        let changed_files = self.list_pending_files(&workspace.workspace_id)?;
        let mut dirty_dirs = BTreeSet::new();
        for change in &changes {
            for dir in dirty_ancestors(&change.rel_path) {
                dirty_dirs.insert(dir);
            }
        }

        let mut removed_file_ids = deleted_ids;
        // A revoked document can retain its catalog entry, but has no body.
        removed_file_ids.extend(prior.values().filter_map(|file| {
            ((file.mtime_ns == -1 || (catalog_only
                && !matches!(file.record.index_state, IndexState::Deleted | IndexState::Skipped)))
                && (current_paths.contains(&file.record.rel_path)
                    || consumed_paths.contains(&file.record.rel_path)))
                .then(|| file.record.file_id.clone())
        }));

        Ok(ScanOutcome {
            result: WorkspaceScanResult {
                scanned_files: walked.len() as u64,
                changes_count: changes.len() as u64,
                dirty_dirs: dirty_dirs.into_iter().collect(),
            },
            changes,
            changed_files,
            removed_file_ids,
        })
    }

    pub fn get_file_by_doc_id(&self, doc_id: &str) -> Result<Option<FileRecord>, CatalogError> {
        let conn = self.read_conn()?;
        let sql = format!("SELECT {FILE_COLUMNS} FROM files WHERE doc_id = ?1 AND {ACTIVE}");
        Ok(conn
            .query_row(&sql, [doc_id], row_to_file)
            .optional()?)
    }

    pub fn get_file_by_rel_path(
        &self,
        workspace_id: &str,
        rel_path: &str,
    ) -> Result<Option<FileRecord>, CatalogError> {
        let conn = self.read_conn()?;
        let sql = format!("SELECT {FILE_COLUMNS} FROM files WHERE workspace_id = ?1 AND rel_path = ?2 AND {ACTIVE}");
        Ok(conn.query_row(&sql, [workspace_id, rel_path], row_to_file).optional()?)
    }

    pub fn get_file_by_id(&self, file_id: &str) -> Result<Option<FileRecord>, CatalogError> {
        let conn = self.read_conn()?;
        let sql = format!("SELECT {FILE_COLUMNS} FROM files WHERE file_id = ?1 AND {ACTIVE}");
        Ok(conn
            .query_row(&sql, [file_id], row_to_file)
            .optional()?)
    }

    /// 列出某工作区所有等待索引的文件。
    pub fn list_pending_files(&self, workspace_id: &str) -> Result<Vec<FileRecord>, CatalogError> {
        let conn = self.read_conn()?;
        let sql = format!(
            "SELECT {FILE_COLUMNS} FROM files \
             WHERE workspace_id = ?1 AND index_state = 'pending' AND {ACTIVE} ORDER BY rel_path"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([workspace_id], row_to_file)?;

        let mut files = Vec::new();
        for row in rows {
            files.push(row?);
        }
        Ok(files)
    }

    /// Update the pending version captured by the indexing worker.
    pub fn set_index_state(
        &self,
        file: &FileRecord,
        state: IndexState,
        indexed_at: Option<&str>,
        error_message: Option<&str>,
    ) -> Result<(), CatalogError> {
        let conn = self.conn()?;
        conn.execute(
            "UPDATE files SET index_state = ?2, indexed_at = ?3, error_message = ?4 \
             WHERE file_id = ?1 AND content_hash = ?5 AND rel_path = ?6
               AND visibility = ?7 AND index_state = 'pending'
               AND workspace_id NOT IN (SELECT workspace_id FROM workspace_activity WHERE frozen = 1)",
            params![
                file.file_id,
                index_state_to_str(state),
                indexed_at,
                error_message,
                file.content_hash,
                file.rel_path,
                file.visibility,
            ],
        )?;
        Ok(())
    }

    /// 统计可见范围内待索引文件数（对应 `changes.recent.pending_count`）。
    pub fn count_pending(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
    ) -> Result<u64, CatalogError> {
        if visible_scopes.is_empty() {
            return Ok(0);
        }

        let mut sql = format!(
            "SELECT COUNT(*) FROM files WHERE visibility IN ({}) AND index_state = 'pending' AND {ACTIVE}",
            placeholders(visible_scopes.len())
        );
        let mut values: Vec<Value> = visible_scopes
            .iter()
            .map(|scope| Value::Text(scope.clone()))
            .collect();

        if let Some(workspace_id) = workspace_id {
            sql.push_str(" AND workspace_id = ?");
            values.push(Value::Text(workspace_id.to_string()));
        }

        let conn = self.read_conn()?;
        let count: i64 = conn.query_row(&sql, params_from_iter(values.iter()), |row| row.get(0))?;
        Ok(count.max(0) as u64)
    }

    /// 统计所有工作区的待索引数量（`system.health` 使用）。
    pub fn count_pending_all(&self) -> Result<u64, CatalogError> {
        let conn = self.read_conn()?;
        let count: i64 = conn.query_row(
            &format!("SELECT COUNT(*) FROM files WHERE index_state = 'pending' AND {ACTIVE}"),
            [],
            |row| row.get(0),
        )?;
        Ok(count.max(0) as u64)
    }

    fn ensure_workspace(
        &self,
        workspace: &WorkspaceRoot,
        allow_registration: bool,
    ) -> Result<(String, ProcessingDepth), CatalogError> {
        let existing = {
            let conn = self.read_conn()?;
            conn.query_row(
                "SELECT visibility, default_depth FROM workspaces WHERE workspace_id = ?1",
                [&workspace.workspace_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?
        };

        match existing {
            Some((visibility, depth)) => Ok((
                visibility,
                depth_from_str(&depth).unwrap_or(ProcessingDepth::DeepIndex),
            )),
            None => {
                if !allow_registration {
                    return Err(CatalogError::ScanCancelled);
                }
                self.register_workspace(workspace, ProcessingDepth::DeepIndex)?;
                Ok((workspace.visibility.clone(), ProcessingDepth::DeepIndex))
            }
        }
    }

    fn load_prior_files(
        &self,
        workspace_id: &str,
    ) -> Result<HashMap<String, PriorFile>, CatalogError> {
        let conn = self.read_conn()?;
        let sql = format!(
            "SELECT {FILE_COLUMNS}, mtime_ns FROM files WHERE workspace_id = ?1"
        );
        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map([workspace_id], |row| {
            Ok(PriorFile {
                record: row_to_file(row)?,
                mtime_ns: row.get(13)?,
            })
        })?;

        let mut files = HashMap::new();
        for row in rows {
            let prior = row?;
            files.insert(prior.record.rel_path.clone(), prior);
        }
        Ok(files)
    }

    fn new_file_id(&self) -> Result<String, CatalogError> {
        for _ in 0..8 {
            let id = format!("fl_{}", random_hex(16));
            let conn = self.read_conn()?;
            let exists = conn
                .query_row("SELECT 1 FROM files WHERE file_id = ?1", [&id], |_| Ok(()))
                .optional()?
                .is_some();
            if !exists {
                return Ok(id);
            }
        }
        Err(CatalogError::InvalidData("无法生成唯一 file_id".to_string()))
    }

    /// Count visible active files without materializing file metadata. When checking a
    /// corpus profile, compute its existing SHA-256 fingerprint in the same read snapshot.
    pub fn summary(&self, params: &CatalogSummaryParams) -> Result<CatalogSummary, CatalogError> {
        if params.visible_scopes.is_empty() {
            return Ok(CatalogSummary::default());
        }
        let mut filter = format!(
            "visibility IN ({}) AND index_state <> 'deleted' AND {ACTIVE}",
            placeholders(params.visible_scopes.len())
        );
        let mut values: Vec<&str> = params.visible_scopes.iter().map(String::as_str).collect();
        if let Some(id) = params.workspace_id.as_deref() {
            filter.push_str(" AND workspace_id = ?");
            values.push(id);
        }
        let conn = self.read_conn()?;
        let tx = conn.unchecked_transaction()?;
        let workspaces = {
            let mut stmt = tx.prepare(&format!(
                "SELECT workspace_id, visibility, COUNT(*), SUM(index_state = 'indexed')
                 FROM files WHERE {filter} GROUP BY workspace_id, visibility"
            ))?;
            stmt.query_map(params_from_iter(&values), |row| {
                Ok(CatalogCount {
                    workspace_id: row.get(0)?,
                    visibility: row.get(1)?,
                    file_count: row.get::<_, i64>(2)? as u64,
                    indexed_count: row.get::<_, i64>(3)? as u64,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?
        };
        let source_snapshot = if params.include_snapshot {
            let mut digest = Sha256::new();
            let mut stmt = tx.prepare(&format!(
                "SELECT doc_id, content_hash FROM files WHERE {filter} ORDER BY doc_id"
            ))?;
            let mut rows = stmt.query(params_from_iter(&values))?;
            let mut first = true;
            while let Some(row) = rows.next()? {
                if !first {
                    digest.update(b"\n");
                }
                first = false;
                let (ValueRef::Text(id), ValueRef::Text(hash)) = (row.get_ref(0)?, row.get_ref(1)?)
                else {
                    return Err(CatalogError::InvalidData("文档指纹字段无效".into()));
                };
                digest.update(id);
                digest.update(b":");
                digest.update(hash);
            }
            use std::fmt::Write;
            let mut encoded = String::with_capacity(71);
            encoded.push_str("sha256:");
            for byte in digest.finalize() {
                write!(encoded, "{byte:02x}").expect("writing hex to String cannot fail");
            }
            Some(encoded)
        } else {
            None
        };
        tx.commit()?;
        Ok(CatalogSummary {
            workspaces,
            source_snapshot,
        })
    }
    fn new_doc_id(&self) -> Result<String, CatalogError> {
        for _ in 0..8 {
            let id = format!("d_{}", random_hex(8));
            let conn = self.read_conn()?;
            let exists = conn
                .query_row("SELECT 1 FROM files WHERE doc_id = ?1", [&id], |_| Ok(()))
                .optional()?
                .is_some();
            if !exists {
                return Ok(id);
            }
        }
        Err(CatalogError::InvalidData("无法生成唯一 doc_id".to_string()))
    }
}

impl CatalogStore for SqliteCatalog {
    fn scan_workspace(
        &self,
        workspace: &WorkspaceRoot,
        mode: ScanMode,
    ) -> Result<ScanOutcome, CatalogError> {
        self.scan_workspace_detailed(workspace, mode)
    }

    fn list_files(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        limit: u32,
        offset: u32,
    ) -> Result<(Vec<FileRecord>, u64), CatalogError> {
        self.list_files_filtered(visible_scopes, workspace_id, None, limit, offset)
    }

    fn list_files_filtered(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        filters: Option<&CatalogFilters>,
        limit: u32,
        offset: u32,
    ) -> Result<(Vec<FileRecord>, u64), CatalogError> {
        if visible_scopes.is_empty() {
            return Ok((Vec::new(), 0));
        }

        let mut where_clause = format!(
            "visibility IN ({}) AND {ACTIVE}",
            placeholders(visible_scopes.len())
        );
        if filters.and_then(|f| f.index_state) == Some(IndexState::Deleted) {
            where_clause.push_str(" AND file_id IN (SELECT file_id FROM catalog_exclusions)");
        } else {
            where_clause.push_str(" AND index_state <> 'deleted'");
        }
        let mut values: Vec<Value> = visible_scopes
            .iter()
            .map(|scope| Value::Text(scope.clone()))
            .collect();

        if let Some(workspace_id) = workspace_id {
            where_clause.push_str(" AND workspace_id = ?");
            values.push(Value::Text(workspace_id.to_string()));
        }

        if let Some(filters) = filters {
            if let Some(depth) = filters.processing_depth {
                where_clause.push_str(" AND processing_depth = ?");
                values.push(Value::Text(depth_to_str(depth).to_string()));
            }
            if let Some(state) = filters.index_state {
                where_clause.push_str(" AND index_state = ?");
                values.push(Value::Text(index_state_to_str(state).to_string()));
            }
            add_extension_filter(&mut where_clause, &mut values, filters.extension.as_deref());
            if let Some(prefix) = filters.path_prefix.as_deref() {
                let normalized = prefix.replace('\\', "/");
                if !normalized.is_empty() {
                    let escaped = normalized
                        .replace('\\', "\\\\")
                        .replace('%', "\\%")
                        .replace('_', "\\_");
                    where_clause.push_str(" AND rel_path LIKE ? ESCAPE '\\'");
                    values.push(Value::Text(format!("{escaped}%")));
                }
            }
            if let Some(needle) = filters.name_contains.as_deref().filter(|s| !s.is_empty()) {
                where_clause.push_str(" AND instr(lower(rel_path), lower(?)) > 0");
                values.push(Value::Text(needle.replace('\\', "/")));
            }
        }

        let conn = self.read_conn()?;
        let count_sql = format!("SELECT COUNT(*) FROM files WHERE {where_clause}");
        let total: i64 =
            conn.query_row(&count_sql, params_from_iter(values.iter()), |row| row.get(0))?;

        let sql = format!(
            "SELECT {FILE_COLUMNS} FROM files WHERE {where_clause} \
             ORDER BY rel_path ASC, file_id ASC LIMIT ? OFFSET ?"
        );
        let mut page_values = values;
        page_values.push(Value::Integer(i64::from(limit.min(MAX_QUERY_LIMIT))));
        page_values.push(Value::Integer(i64::from(offset)));

        let mut stmt = conn.prepare(&sql)?;
        let rows = stmt.query_map(params_from_iter(page_values.iter()), row_to_file)?;

        let mut files = Vec::new();
        for row in rows {
            files.push(row?);
        }

        Ok((files, total.max(0) as u64))
    }

    fn list_recent_changes(
        &self,
        visible_scopes: &[String],
        workspace_id: Option<&str>,
        since: Option<&str>,
        limit: u32,
    ) -> Result<RecentChanges, CatalogError> {
        let result = self.recent_filtered(&ChangesRecentParams {
            visible_scopes: visible_scopes.to_vec(),
            workspace_id: workspace_id.map(str::to_owned),
            since: since.map(str::to_owned),
            until: None,
            change_type: None,
            extension: None,
            include_total: false,
            limit,
        })?;
        Ok(RecentChanges { changes: result.changes, pending_count: result.pending_count })
    }
}

fn add_extension_filter(sql: &mut String, values: &mut Vec<Value>, extension: Option<&str>) {
    if let Some(ext) = extension.filter(|s| !s.is_empty()) {
        sql.push_str(" AND lower(substr(rel_path, -length(?))) = lower(?)");
        let suffix = format!(".{}", ext.trim_start_matches('.'));
        values.push(Value::Text(suffix.clone()));
        values.push(Value::Text(suffix));
    }
}

impl SqliteCatalog {
    pub fn recent_filtered(&self, params: &ChangesRecentParams) -> Result<ChangesRecentResult, CatalogError> {
        let visible_scopes = &params.visible_scopes;
        let workspace_id = params.workspace_id.as_deref();
        let since = params.since.as_deref();
        let limit = params.limit;
        if visible_scopes.is_empty() {
            return Ok(ChangesRecentResult {
                total: params.include_total.then_some(0),
                file_count: params.include_total.then_some(0),
                changes: Vec::new(),
                pending_count: 0,
            });
        }

        let pending_count = self.count_pending(visible_scopes, workspace_id)?;

        let mut where_clause = format!(
            "visibility IN ({}) AND {ACTIVE}",
            placeholders(visible_scopes.len())
        );
        let mut values: Vec<Value> = visible_scopes
            .iter()
            .map(|scope| Value::Text(scope.clone()))
            .collect();

        if let Some(workspace_id) = workspace_id {
            where_clause.push_str(" AND workspace_id = ?");
            values.push(Value::Text(workspace_id.to_string()));
        }
        if let Some(since) = since.filter(|value| !value.trim().is_empty()) {
            // 排序与过滤使用同一时间口径：优先 source_time，缺失时回退 detected_at。
            // 调用方可能传 +08:00 的时间，先归一化成 UTC 再比较，避免字典序错位。
            let since = normalize_datetime(since).unwrap_or_else(|| since.to_string());
            where_clause.push_str(" AND COALESCE(source_time, detected_at) >= ?");
            values.push(Value::Text(since));
        }

        if let Some(until) = params.until.as_deref().filter(|s| !s.is_empty()) {
            where_clause.push_str(" AND COALESCE(source_time, detected_at) < ?");
            values.push(Value::Text(normalize_datetime(until).unwrap_or_else(|| until.to_string())));
        }
        if let Some(kind) = params.change_type {
            where_clause.push_str(" AND change_type = ?");
            values.push(Value::Text(change_type_to_str(kind).to_owned()));
        }
        add_extension_filter(&mut where_clause, &mut values, params.extension.as_deref());
        let conn = self.read_conn()?;
        let snapshot = conn.unchecked_transaction()?;
        let (total, file_count) = if params.include_total {
            snapshot.query_row(
                &format!("SELECT COUNT(*), COUNT(DISTINCT file_id) FROM changes WHERE {where_clause}"),
                params_from_iter(values.iter()),
                |row| Ok((Some(row.get::<_, i64>(0)? as u64), Some(row.get::<_, i64>(1)? as u64))),
            )?
        } else {
            (None, None)
        };
        let sql = format!(
            "SELECT {CHANGE_COLUMNS} FROM changes WHERE {where_clause} \
             ORDER BY COALESCE(source_time, detected_at) DESC, detected_at DESC, rowid DESC \
             LIMIT ?"
        );
        values.push(Value::Integer(i64::from(limit.min(MAX_QUERY_LIMIT))));

        let changes = snapshot.prepare(&sql)?
            .query_map(params_from_iter(values.iter()), row_to_change)?
            .collect::<Result<Vec<_>, _>>()?;
        snapshot.commit()?;
        Ok(ChangesRecentResult {
            changes,
            total,
            file_count,
            pending_count,
        })
    }
}

fn migrate(conn: &Connection) -> Result<(), rusqlite::Error> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS workspaces (
            workspace_id TEXT PRIMARY KEY,
            root_path TEXT NOT NULL,
            visibility TEXT NOT NULL,
            default_depth TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS workspace_activity (
            workspace_id TEXT PRIMARY KEY NOT NULL,
            frozen INTEGER NOT NULL DEFAULT 0 CHECK (frozen IN (0, 1)),
            auto_update INTEGER NOT NULL DEFAULT 1 CHECK (auto_update IN (0, 1))
        );

        CREATE TABLE IF NOT EXISTS files (
            file_id TEXT PRIMARY KEY,
            doc_id TEXT NOT NULL UNIQUE,
            workspace_id TEXT NOT NULL,
            rel_path TEXT NOT NULL,
            mime TEXT NOT NULL,
            size_bytes INTEGER NOT NULL,
            content_hash TEXT NOT NULL,
            processing_depth TEXT NOT NULL,
            visibility TEXT NOT NULL,
            index_state TEXT NOT NULL,
            source_updated_at TEXT,
            indexed_at TEXT,
            error_message TEXT,
            mtime_ns INTEGER NOT NULL DEFAULT 0,
            UNIQUE(workspace_id, rel_path)
        );

        CREATE INDEX IF NOT EXISTS idx_files_scope
            ON files(visibility, index_state);
        CREATE INDEX IF NOT EXISTS idx_files_workspace
            ON files(workspace_id, rel_path);

        CREATE TABLE IF NOT EXISTS catalog_exclusions (
            file_id TEXT PRIMARY KEY
        );

        CREATE TABLE IF NOT EXISTS changes (
            change_id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            file_id TEXT NOT NULL,
            rel_path TEXT NOT NULL,
            change_type TEXT NOT NULL,
            old_hash TEXT,
            new_hash TEXT,
            source_time TEXT,
            detected_at TEXT NOT NULL,
            visibility TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_changes_recent
            ON changes(visibility, source_time, detected_at);
        CREATE INDEX IF NOT EXISTS idx_changes_workspace
            ON changes(workspace_id, detected_at);

        PRAGMA user_version = 1;",
    )
}

fn upsert_file(tx: &Transaction<'_>, write: &FileWrite) -> Result<(), rusqlite::Error> {
    let record = &write.record;
    tx.execute(
        "INSERT INTO files (
            file_id, doc_id, workspace_id, rel_path, mime, size_bytes, content_hash,
            processing_depth, visibility, index_state, source_updated_at, indexed_at,
            error_message, mtime_ns
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
        ON CONFLICT(file_id) DO UPDATE SET
            doc_id = excluded.doc_id,
            workspace_id = excluded.workspace_id,
            rel_path = excluded.rel_path,
            mime = excluded.mime,
            size_bytes = excluded.size_bytes,
            content_hash = excluded.content_hash,
            processing_depth = excluded.processing_depth,
            visibility = excluded.visibility,
            index_state = excluded.index_state,
            source_updated_at = excluded.source_updated_at,
            indexed_at = excluded.indexed_at,
            error_message = excluded.error_message,
            mtime_ns = excluded.mtime_ns",
        params![
            record.file_id,
            record.doc_id,
            record.workspace_id,
            record.rel_path,
            record.mime,
            i64::try_from(record.size_bytes).unwrap_or(i64::MAX),
            record.content_hash,
            depth_to_str(record.processing_depth),
            record.visibility,
            index_state_to_str(record.index_state),
            record.source_updated_at,
            record.indexed_at,
            record.error_message,
            write.mtime_ns,
        ],
    )?;
    Ok(())
}

fn insert_change(tx: &Transaction<'_>, change: &ChangeRecord) -> Result<(), rusqlite::Error> {
    tx.execute(
        "INSERT INTO changes (
            change_id, workspace_id, file_id, rel_path, change_type,
            old_hash, new_hash, source_time, detected_at, visibility
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)",
        params![
            change.change_id,
            change.workspace_id,
            change.file_id,
            change.rel_path,
            change_type_to_str(change.change_type),
            change.old_hash,
            change.new_hash,
            change.source_time,
            change.detected_at,
            change.visibility,
        ],
    )?;
    Ok(())
}

fn row_to_file(row: &Row<'_>) -> Result<FileRecord, rusqlite::Error> {
    let depth_raw: String = row.get(7)?;
    let state_raw: String = row.get(9)?;

    Ok(FileRecord {
        file_id: row.get(0)?,
        doc_id: row.get(1)?,
        workspace_id: row.get(2)?,
        rel_path: row.get(3)?,
        mime: row.get(4)?,
        size_bytes: row.get::<_, i64>(5)?.max(0) as u64,
        content_hash: row.get(6)?,
        processing_depth: depth_from_str(&depth_raw)
            .ok_or_else(|| invalid_text(7, "未知 processing_depth"))?,
        visibility: row.get(8)?,
        index_state: index_state_from_str(&state_raw)
            .ok_or_else(|| invalid_text(9, "未知 index_state"))?,
        source_updated_at: row.get(10)?,
        indexed_at: row.get(11)?,
        error_message: row.get(12)?,
    })
}

fn row_to_change(row: &Row<'_>) -> Result<ChangeRecord, rusqlite::Error> {
    let change_raw: String = row.get(4)?;

    Ok(ChangeRecord {
        change_id: row.get(0)?,
        workspace_id: row.get(1)?,
        file_id: row.get(2)?,
        rel_path: row.get(3)?,
        change_type: change_type_from_str(&change_raw)
            .ok_or_else(|| invalid_text(4, "未知 change_type"))?,
        old_hash: row.get(5)?,
        new_hash: row.get(6)?,
        source_time: row.get(7)?,
        detected_at: row.get(8)?,
        visibility: row.get(9)?,
    })
}

fn invalid_text(column: usize, message: &str) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        column,
        rusqlite::types::Type::Text,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            message.to_string(),
        )),
    )
}

fn index_state_to_str(state: IndexState) -> &'static str {
    match state {
        IndexState::Pending => "pending",
        IndexState::Indexed => "indexed",
        IndexState::Skipped => "skipped",
        IndexState::Failed => "failed",
        IndexState::Deleted => "deleted",
    }
}

fn index_state_from_str(raw: &str) -> Option<IndexState> {
    match raw {
        "pending" => Some(IndexState::Pending),
        "indexed" => Some(IndexState::Indexed),
        "skipped" => Some(IndexState::Skipped),
        "failed" => Some(IndexState::Failed),
        "deleted" => Some(IndexState::Deleted),
        _ => None,
    }
}

fn change_type_to_str(change_type: ChangeType) -> &'static str {
    match change_type {
        ChangeType::Added => "added",
        ChangeType::Modified => "modified",
        ChangeType::Renamed => "renamed",
        ChangeType::Deleted => "deleted",
    }
}

fn change_type_from_str(raw: &str) -> Option<ChangeType> {
    match raw {
        "added" => Some(ChangeType::Added),
        "modified" => Some(ChangeType::Modified),
        "renamed" => Some(ChangeType::Renamed),
        "deleted" => Some(ChangeType::Deleted),
        _ => None,
    }
}

fn desired_index_state(
    indexable: bool,
    mime: &str,
    size_bytes: u64,
    max_indexable_bytes: u64,
) -> (IndexState, Option<String>) {
    if indexable {
        return (IndexState::Pending, None);
    }
    if is_indexable_mime(mime) {
        return (
            IndexState::Skipped,
            Some(format!(
                "文件大小 {size_bytes} 字节超过索引上限 {max_indexable_bytes} 字节"
            )),
        );
    }
    (IndexState::Skipped, None)
}

fn take_rename_candidate(
    candidates: &mut HashMap<String, Vec<PriorFile>>,
    content_hash: &str,
    visibility: &str,
) -> Option<PriorFile> {
    let list = candidates.get_mut(content_hash)?;
    let position = list
        .iter()
        .position(|candidate| candidate.record.visibility == visibility)?;
    Some(list.remove(position))
}

fn hash_file(path: &Path) -> Result<String, std::io::Error> {
    if !path_is_still_canonical(path) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "路径在扫描期间不再是规范化路径",
        ));
    }

    let mut file = std::fs::File::open(path)?;
    let mut hasher = blake3::Hasher::new();
    let mut buffer = [0u8; 64 * 1024];

    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }

    // 读取后再复核一次，避免读取期间路径被替换成软链接。
    if !path_is_still_canonical(path) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "路径在读取期间被替换",
        ));
    }

    Ok(format!("blake3:{}", hasher.finalize().to_hex()))
}

fn placeholders(count: usize) -> String {
    std::iter::repeat_n("?", count).collect::<Vec<_>>().join(",")
}

fn random_hex(bytes: usize) -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);

    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or_default();
    let mut hasher = blake3::Hasher::new();
    hasher.update(&nanos.to_le_bytes());
    hasher.update(&std::process::id().to_le_bytes());
    hasher.update(&COUNTER.fetch_add(1, Ordering::Relaxed).to_le_bytes());

    let hex = hasher.finalize().to_hex().to_string();
    hex[..bytes.min(hex.len())].to_string()
}

fn new_change_id() -> String {
    format!("chg_{}", random_hex(16))
}

#[cfg(test)]
mod tests {
    use super::*;
    use savalet_security::SecurityPolicy;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(tag: &str) -> Self {
            let unique = format!(
                "savalet-catalog-{tag}-{}-{}-{}",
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

        fn path(&self) -> &Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn write(path: &Path, content: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
    }

    fn workspace(root: &Path, visibility: &str) -> WorkspaceRoot {
        std::fs::create_dir_all(root).unwrap();
        WorkspaceRoot {
            workspace_id: "ws_test".to_string(),
            root_path: root.to_path_buf(),
            visibility: visibility.to_string(),
        }
    }

    fn open_catalog() -> SqliteCatalog {
        SqliteCatalog::open_in_memory(Arc::new(SecurityPolicy::default())).unwrap()
    }

    #[test]
    fn cancelled_walk_cannot_mark_unseen_files_deleted_or_resurrect_a_detached_root() {
        let temp = TempDir::new("cancelled-scan");
        let ws = workspace(temp.path(), "owner-private");
        for id in 0..8 {
            write(&ws.root_path.join(format!("note-{id}.md")), "original");
        }
        let catalog = open_catalog();
        let first = catalog
            .scan_workspace_detailed(&ws, ScanMode::Full)
            .unwrap();
        let removed = &first.changed_files[0];
        std::fs::remove_file(ws.root_path.join(&removed.rel_path)).unwrap();
        let checks = std::cell::Cell::new(0);
        let scan = catalog.scan_workspace_while(&ws, ScanMode::Incremental, || {
            checks.set(checks.get() + 1);
            checks.get() < 5
        });
        assert!(matches!(scan, Err(CatalogError::ScanCancelled)));
        assert_eq!(
            catalog.list_pending_files(&ws.workspace_id).unwrap().len(),
            8
        );
        let next = catalog
            .scan_workspace_while(&ws, ScanMode::Incremental, || true)
            .unwrap();
        assert_eq!(next.removed_file_ids, vec![removed.file_id.clone()]);
        catalog.purge_workspace(&ws.workspace_id).unwrap();
        assert!(matches!(
            catalog.scan_workspace_while(&ws, ScanMode::Full, || true),
            Err(CatalogError::ScanCancelled)
        ));
        assert!(catalog.list_workspaces().unwrap().is_empty());
    }

    #[test]
    fn explicit_exclusions_survive_restart_and_are_cleared_on_unlink() {
        let temp = TempDir::new("exclusions");
        let ws = workspace(&temp.path().join("notes"), "owner-private");
        let open = || {
            let catalog = SqliteCatalog::open(
                CatalogConfig {
                    db_path: temp.path().join("catalog.sqlite"),
                    max_indexable_bytes: DEFAULT_MAX_INDEXABLE_BYTES,
                    max_rich_bytes: DEFAULT_MAX_RICH_BYTES,
                },
                Arc::new(SecurityPolicy::default()),
            ).unwrap();
            catalog.register_workspace(&ws, ProcessingDepth::DeepIndex).unwrap();
            catalog
        };
        write(&ws.root_path.join("keep.md"), "keep");
        write(&ws.root_path.join("gone.md"), "gone");
        let catalog = open();
        let scan = catalog.scan_workspace_detailed(&ws, ScanMode::Full).unwrap();
        let keep = scan.changed_files.iter().find(|f| f.rel_path == "keep.md").unwrap();
        let request = CatalogSetExcludedParams {
            visible_scopes: vec![ws.visibility.clone()],
            workspace_id: ws.workspace_id.clone(),
            file_id: keep.file_id.clone(),
            doc_id: keep.doc_id.clone(),
            rel_path: keep.rel_path.clone(),
            excluded: true,
        };
        assert!(catalog.set_file_excluded(&ws, &request).unwrap());
        drop(catalog);

        std::fs::remove_file(ws.root_path.join("gone.md")).unwrap();
        write(&ws.root_path.join("keep.md"), "edited outside the app");
        let catalog = open();
        let scan = catalog.scan_workspace_detailed(&ws, ScanMode::Full).unwrap();
        assert!(scan.changed_files.is_empty());
        let filters = CatalogFilters {
            index_state: Some(IndexState::Deleted),
            ..Default::default()
        };
        let (rows, total) = catalog.list_files_filtered(
            &request.visible_scopes, None, Some(&filters), 10, 0,
        ).unwrap();
        assert_eq!(total, 1);
        assert_eq!(rows[0].file_id, keep.file_id);
        catalog.purge_workspace(&ws.workspace_id).unwrap();
        assert_eq!(catalog.conn().unwrap().query_row(
            "SELECT COUNT(*) FROM catalog_exclusions", [], |row| row.get::<_, i64>(0)
        ).unwrap(), 0);
        assert_eq!(std::fs::read_to_string(ws.root_path.join("keep.md")).unwrap(), "edited outside the app");
    }

    #[test]
    fn incomplete_walk_preserves_unobserved_files() {
        let temp = TempDir::new("partial-scan");
        let ws = workspace(temp.path(), "blog-public");
        let catalog = open_catalog();
        let depth = ProcessingDepth::DeepIndex;
        catalog.register_workspace(&ws, depth).unwrap();
        write(&temp.path().join("blocked/nested/keep.md"), "same content");
        write(&temp.path().join("blocked-other/remove.md"), "deleted");
        let initial = catalog
            .scan_workspace_detailed(&ws, ScanMode::Full)
            .unwrap();
        let kept = initial
            .changed_files
            .iter()
            .find(|file| file.rel_path == "blocked/nested/keep.md")
            .unwrap();
        let removed = initial
            .changed_files
            .iter()
            .find(|file| file.rel_path == "blocked-other/remove.md")
            .unwrap();
        let sync = |walk| {
            catalog
                .sync_workspace_files(
                    &ws,
                    ScanMode::Full,
                    ws.visibility.clone(),
                    depth,
                    walk,
                    || true,
                )
                .unwrap()
        };

        // Inject the read_dir failure instead of relying on platform ACLs in tests.
        let root_failed = sync(WorkspaceWalk { files: vec![], incomplete_dirs: vec![".".into()] });
        assert!(root_failed.changes.is_empty());

        write(&temp.path().join("copy.md"), "same content");
        let mut walk = catalog.policy.walk_workspace_detailed(&ws).unwrap();
        walk.files.retain(|file| file.rel_path == "copy.md");
        walk.incomplete_dirs.push("blocked".into());
        let partial = sync(walk);
        assert_eq!(partial.removed_file_ids, [removed.file_id.clone()]);
        assert_eq!(partial.changes.len(), 2);
        assert!(partial.changes.iter().any(|change| {
            change.change_type == ChangeType::Added && change.rel_path == "copy.md"
        }));
        assert_ne!(catalog.get_file_by_id(&kept.file_id).unwrap().unwrap().index_state, IndexState::Deleted);
    }

    #[test]
    fn stale_index_failures_preserve_the_current_file_version() {
        let temp = TempDir::new("stale-failure");
        let ws = workspace(temp.path(), "blog-public");
        let catalog = open_catalog();
        catalog.register_workspace(&ws, ProcessingDepth::DeepIndex).unwrap();
        let path = temp.path().join("note.md");
        let scan = || catalog.scan_workspace_detailed(&ws, ScanMode::Full).unwrap();
        write(&path, "initial");
        let old = scan().changed_files.pop().unwrap();
        write(&path, "replacement");
        let current = scan().changed_files.pop().unwrap();
        let load = || catalog.get_file_by_id(&old.file_id).unwrap().unwrap();

        for state in [IndexState::Failed, IndexState::Pending, IndexState::Skipped] {
            catalog.set_index_state(&old, state, None, Some("stale")).unwrap();
            assert_eq!(load().index_state, IndexState::Pending);
            assert_eq!(load().error_message, None);
        }
        catalog.set_index_state(&current, IndexState::Indexed, Some("2026-11-18T10:05:00Z"), None).unwrap();
        catalog.set_index_state(&current, IndexState::Failed, None, Some("late")).unwrap();
        assert_eq!(load().index_state, IndexState::Indexed);

        std::fs::remove_file(&path).unwrap();
        scan();
        catalog.set_index_state(&current, IndexState::Failed, None, Some("late")).unwrap();
        assert_eq!(load().index_state, IndexState::Deleted);
        assert_eq!(load().error_message, None);
    }

    #[test]
    fn vector_mapping_is_lazy_and_released_only_when_idle() {
        let temp = TempDir::new("vector-reader");
        let catalog = SqliteCatalog::open(
            CatalogConfig {
                db_path: temp.path().join("catalog.sqlite"),
                max_indexable_bytes: DEFAULT_MAX_INDEXABLE_BYTES,
                max_rich_bytes: DEFAULT_MAX_RICH_BYTES,
            },
            Arc::new(SecurityPolicy::default()),
        )
        .unwrap();
        let active = || catalog.last_vector_read.lock().unwrap().is_some();
        assert!(!active());
        for _ in 0..2 {
            let reader = catalog.vector_read_conn().unwrap();
            assert!(active());
            catalog.release_idle_vector_pages(Duration::ZERO);
            assert!(active(), "a running query must keep its mapping");
            drop(reader);
            catalog.release_idle_vector_pages(Duration::from_secs(60));
            assert!(active());
            catalog.release_idle_vector_pages(Duration::ZERO);
            assert!(!active());
        }
    }

    #[test]
    fn file_backed_reads_use_the_last_commit_during_a_write() {
        let temp = TempDir::new("reader");
        let catalog = Arc::new(SqliteCatalog::open(
            CatalogConfig {
                db_path: temp.path().join("catalog.sqlite"),
                max_indexable_bytes: DEFAULT_MAX_INDEXABLE_BYTES,
                max_rich_bytes: DEFAULT_MAX_RICH_BYTES,
            },
            Arc::new(SecurityPolicy::default()),
        ).unwrap());
        let ws = workspace(temp.path(), "blog-public");
        catalog.register_workspace(&ws, ProcessingDepth::DeepIndex).unwrap();

        let mut writer = catalog.conn().unwrap();
        let tx = writer.transaction().unwrap();
        tx.execute("UPDATE workspaces SET visibility = 'owner-private'", []).unwrap();

        let (send, receive) = std::sync::mpsc::channel();
        let reader = Arc::clone(&catalog);
        let thread = std::thread::spawn(move || {
            let _ = send.send(reader.list_workspaces());
        });
        let result = receive.recv_timeout(std::time::Duration::from_secs(3));
        tx.commit().unwrap();
        drop(writer);
        thread.join().unwrap();
        assert_eq!(result.unwrap().unwrap()[0].visibility, "blog-public");
        assert_eq!(catalog.list_workspaces().unwrap()[0].visibility, "owner-private");
    }

    #[test]
    fn lifecycle_add_modify_rename_delete_with_dual_time() {
        let temp = TempDir::new("lifecycle");
        let root = temp.path().join("workspace");
        let ws = workspace(&root, "blog-public");
        let catalog = open_catalog();
        catalog
            .register_workspace(&ws, ProcessingDepth::DeepIndex)
            .unwrap();

        let article = root.join("content/blog/tarjan.md");
        write(
            &article,
            "---\ntitle: Tarjan\ndate: 2026-10-12\nupdated: 2026-10-30T08:00:00+08:00\n---\n# Tarjan\n第一版\n",
        );

        let first = catalog
            .scan_workspace_detailed(&ws, ScanMode::Incremental)
            .unwrap();
        assert_eq!(first.result.scanned_files, 1);
        assert_eq!(first.result.changes_count, 1);
        assert_eq!(first.changes[0].change_type, ChangeType::Added);
        assert_eq!(
            first.changes[0].source_time.as_deref(),
            Some("2026-10-30T00:00:00Z")
        );
        assert!(first.changes[0].detected_at.ends_with('Z'));
        assert_eq!(first.changes[0].visibility, "blog-public");
        assert_eq!(first.changed_files.len(), 1);

        let file = first.changed_files[0].clone();
        assert_eq!(file.index_state, IndexState::Pending);
        assert!(file.content_hash.len() > "blake3:".len());
        assert_eq!(file.processing_depth, ProcessingDepth::DeepIndex);

        catalog
            .set_index_state(
                &file,
                IndexState::Indexed,
                Some("2026-11-18T10:00:00Z"),
                None,
            )
            .unwrap();

        let second = catalog
            .scan_workspace_detailed(&ws, ScanMode::Incremental)
            .unwrap();
        assert_eq!(second.result.changes_count, 0);
        assert!(second.changed_files.is_empty());

        // 修改内容：应产生 modified，并更新 source_time。
        write(
            &article,
            "---\ntitle: Tarjan\ndate: 2026-10-12\nupdated: 2026-11-01T12:00:00+08:00\n---\n# Tarjan\n第二版内容更长一些\n",
        );
        let modified = catalog
            .scan_workspace_detailed(&ws, ScanMode::Incremental)
            .unwrap();
        assert_eq!(modified.result.changes_count, 1);
        assert_eq!(modified.changes[0].change_type, ChangeType::Modified);
        assert_ne!(modified.changes[0].old_hash, modified.changes[0].new_hash);
        assert_eq!(
            modified.changes[0].source_time.as_deref(),
            Some("2026-11-01T04:00:00Z")
        );
        assert_eq!(modified.changed_files[0].file_id, file.file_id);

        catalog
            .set_index_state(&modified.changed_files[0], IndexState::Indexed, Some("2026-11-18T10:05:00Z"), None)
            .unwrap();

        // 重命名：内容哈希不变，应复用 file_id / doc_id。
        let renamed = root.join("content/blog/tarjan-renamed.md");
        std::fs::rename(&article, &renamed).unwrap();
        let rename_outcome = catalog
            .scan_workspace_detailed(&ws, ScanMode::Incremental)
            .unwrap();
        assert_eq!(rename_outcome.result.changes_count, 1);
        assert_eq!(rename_outcome.changes[0].change_type, ChangeType::Renamed);
        assert_eq!(rename_outcome.changes[0].file_id, file.file_id);
        assert_eq!(
            rename_outcome.changes[0].rel_path,
            "content/blog/tarjan-renamed.md"
        );
        assert_eq!(
            rename_outcome.changed_files[0].doc_id,
            file.doc_id,
            "重命名后 doc_id 必须保持稳定"
        );

        catalog
            .set_index_state(&rename_outcome.changed_files[0], IndexState::Indexed, Some("2026-11-18T10:10:00Z"), None)
            .unwrap();

        // 删除：状态标为 deleted，活跃清单不再包含，索引侧会收到 file_id。
        std::fs::remove_file(&renamed).unwrap();
        let deleted = catalog
            .scan_workspace_detailed(&ws, ScanMode::Incremental)
            .unwrap();
        assert_eq!(deleted.result.changes_count, 1);
        assert_eq!(deleted.changes[0].change_type, ChangeType::Deleted);
        assert_eq!(deleted.changes[0].new_hash, None);
        assert_eq!(deleted.removed_file_ids, vec![file.file_id.clone()]);

        let (files, total) = catalog
            .list_files(&["blog-public".to_string()], None, 10, 0)
            .unwrap();
        assert_eq!(total, 0);
        assert!(files.is_empty());
        assert_eq!(
            catalog
                .get_file_by_doc_id(&file.doc_id)
                .unwrap()
                .unwrap()
                .index_state,
            IndexState::Deleted
        );
    }

    #[test]
    fn scope_filter_and_sensitive_files() {
        let temp = TempDir::new("scope");
        let root = temp.path().join("workspace");
        let ws = workspace(&root, "owner-private");
        let catalog = open_catalog();
        catalog
            .register_workspace(&ws, ProcessingDepth::DeepIndex)
            .unwrap();

        write(&root.join("notes/plan.md"), "# 计划\n");
        write(&root.join(".env"), "SECRET=1\n");
        write(&root.join("node_modules/pkg/index.js"), "x\n");

        let outcome = catalog
            .scan_workspace_detailed(&ws, ScanMode::Incremental)
            .unwrap();
        assert_eq!(outcome.result.scanned_files, 1);

        let public_scopes = vec!["blog-public".to_string()];
        let (public_files, public_total) =
            catalog.list_files(&public_scopes, None, 10, 0).unwrap();
        assert!(public_files.is_empty());
        assert_eq!(public_total, 0);

        let public_changes = catalog
            .list_recent_changes(&public_scopes, None, None, 10)
            .unwrap();
        assert!(public_changes.changes.is_empty());
        assert_eq!(public_changes.pending_count, 0);

        let owner_scopes = vec!["owner-private".to_string()];
        let (files, total) = catalog.list_files(&owner_scopes, None, 10, 0).unwrap();
        assert_eq!(total, 1);
        assert_eq!(files[0].rel_path, "notes/plan.md");
        assert_eq!(files[0].visibility, "owner-private");

        let recent = catalog
            .list_recent_changes(&owner_scopes, None, None, 10)
            .unwrap();
        assert_eq!(recent.changes.len(), 1);
        assert_eq!(recent.pending_count, 1);
    }

    #[test]
    fn recent_changes_prefers_source_time_over_detected_time() {
        let temp = TempDir::new("order");
        let root = temp.path().join("workspace");
        let ws = workspace(&root, "blog-public");
        let catalog = open_catalog();
        catalog
            .register_workspace(&ws, ProcessingDepth::DeepIndex)
            .unwrap();

        // 先写“新文章”，再写“旧文章”；两次 detected_at 几乎相同，
        // 排序必须由 source_time 决定，不能被扫描顺序污染。
        write(
            &root.join("content/new.md"),
            "---\ndate: 2026-01-01\n---\n# 新文章\n",
        );
        write(
            &root.join("content/old.md"),
            "---\ndate: 2020-01-01\n---\n# 旧文章\n",
        );

        catalog
            .scan_workspace_detailed(&ws, ScanMode::Incremental)
            .unwrap();

        let recent = catalog
            .list_recent_changes(&["blog-public".to_string()], None, None, 10)
            .unwrap();
        assert_eq!(recent.changes.len(), 2);
        assert_eq!(recent.changes[0].rel_path, "content/new.md");
        assert_eq!(recent.changes[1].rel_path, "content/old.md");

        let mut params = ChangesRecentParams {
            visible_scopes: vec![ws.visibility.clone()],
            workspace_id: Some(ws.workspace_id.clone()),
            since: Some("2020-01-01T00:00:00Z".into()),
            until: Some("2026-01-01T00:00:00Z".into()),
            change_type: Some(ChangeType::Added),
            extension: Some(".MD".into()),
            include_total: true,
            limit: 1,
        };
        let page = catalog.recent_filtered(&params).unwrap();
        assert_eq!(page.changes[0].rel_path, "content/old.md");
        assert_eq!((page.total, page.file_count), (Some(1), Some(1)));
        params.until = None;
        let page = catalog.recent_filtered(&params).unwrap();
        assert_eq!(page.changes.len(), 1);
        assert_eq!((page.total, page.file_count), (Some(2), Some(2)));
        params.visible_scopes = vec!["owner-private".into()];
        assert_eq!(catalog.recent_filtered(&params).unwrap().total, Some(0));
    }

    #[test]
    fn purge_workspace_removes_catalog_and_changes() {
        let temp = TempDir::new("purge");
        let keep_root = temp.path().join("keep");
        let drop_root = temp.path().join("drop");
        std::fs::create_dir_all(&keep_root).unwrap();
        std::fs::create_dir_all(&drop_root).unwrap();

        let keep = WorkspaceRoot {
            workspace_id: "ws_keep".to_string(),
            root_path: keep_root.clone(),
            visibility: "blog-public".to_string(),
        };
        let drop = WorkspaceRoot {
            workspace_id: "ws_drop".to_string(),
            root_path: drop_root.clone(),
            visibility: "blog-public".to_string(),
        };
        let catalog = open_catalog();
        catalog
            .register_workspace(&keep, ProcessingDepth::DeepIndex)
            .unwrap();
        catalog
            .register_workspace(&drop, ProcessingDepth::DeepIndex)
            .unwrap();

        write(&keep_root.join("keep.md"), "# keep\n");
        write(&drop_root.join("drop.md"), "# drop\n");
        catalog
            .scan_workspace_detailed(&keep, ScanMode::Incremental)
            .unwrap();
        catalog
            .scan_workspace_detailed(&drop, ScanMode::Incremental)
            .unwrap();

        let removed_ids = catalog.purge_workspace("ws_drop").unwrap();
        assert_eq!(removed_ids.len(), 1);

        let remaining = catalog.list_workspaces().unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].workspace_id, "ws_keep");

        let (files, total) = catalog
            .list_files(&["blog-public".to_string()], None, 10, 0)
            .unwrap();
        assert_eq!(total, 1);
        assert_eq!(files[0].workspace_id, "ws_keep");

        let recent = catalog
            .list_recent_changes(&["blog-public".to_string()], None, None, 10)
            .unwrap();
        assert_eq!(recent.changes.len(), 1);
        assert_eq!(recent.changes[0].workspace_id, "ws_keep");
    }

    #[test]
    fn opaque_files_are_not_promoted_to_public_text_or_indexed_in_catalog_only_roots() {
        for (scope, depth) in [
            ("blog-public", ProcessingDepth::DeepIndex),
            ("owner-private", ProcessingDepth::CatalogOnly),
        ] {
            let temp = TempDir::new("opaque");
            let root = temp.path().join("workspace");
            let ws = workspace(&root, scope);
            let catalog = open_catalog();
            catalog.register_workspace(&ws, depth).unwrap();
            for name in ["notice.doc", "contract.ppt", "screen.png", "archive.jpeg"] {
                write(&root.join(name), "opaque bytes");
            }
            let batch = catalog.scan_workspace_detailed(&ws, ScanMode::Full).unwrap();
            assert!(batch.changed_files.is_empty());
            let (files, total) = catalog
                .list_files_filtered(&[scope.to_string()], None, None, 10, 0)
                .unwrap();
            assert_eq!(total, 4);
            assert!(files.iter().all(|f| f.index_state == IndexState::Skipped));
            catalog.scan_workspace_detailed(&ws, ScanMode::Incremental).unwrap();
            assert!(catalog.list_pending_files(&ws.workspace_id).unwrap().is_empty());
        }
    }

    #[test]
    fn since_filter_uses_content_time() {
        let temp = TempDir::new("since");
        let root = temp.path().join("workspace");
        let ws = workspace(&root, "blog-public");
        let catalog = open_catalog();
        catalog
            .register_workspace(&ws, ProcessingDepth::DeepIndex)
            .unwrap();

        write(
            &root.join("content/new.md"),
            "---\ndate: 2026-01-01\n---\n# 新文章\n",
        );
        write(
            &root.join("content/old.md"),
            "---\ndate: 2020-01-01\n---\n# 旧文章\n",
        );
        catalog
            .scan_workspace_detailed(&ws, ScanMode::Incremental)
            .unwrap();

        let recent = catalog
            .list_recent_changes(
                &["blog-public".to_string()],
                None,
                Some("2025-01-01T00:00:00Z"),
                10,
            )
            .unwrap();
        assert_eq!(recent.changes.len(), 1);
        assert_eq!(recent.changes[0].rel_path, "content/new.md");
    }

    #[test]
    fn catalog_summary_matches_visible_files_and_snapshot() {
        let temp = TempDir::new("summary");
        let public = workspace(&temp.path().join("public"), "blog-public");
        let mut private = workspace(&temp.path().join("notes"), "ws:private");
        private.workspace_id = "ws_notes".to_string();
        let catalog = open_catalog();
        for ws in [&public, &private] {
            catalog
                .register_workspace(ws, ProcessingDepth::DeepIndex)
                .unwrap();
            write(&ws.root_path.join("second.md"), "second");
            write(&ws.root_path.join("first.md"), "first");
            catalog
                .scan_workspace_detailed(ws, ScanMode::Incremental)
                .unwrap();
        }
        let mut query = CatalogSummaryParams {
            visible_scopes: vec!["blog-public".into()],
            workspace_id: None,
            include_snapshot: false,
        };
        let (mut files, _) = catalog
            .list_files(&query.visible_scopes, None, 10, 0)
            .unwrap();
        files.sort_by(|a, b| a.doc_id.cmp(&b.doc_id));
        catalog
            .set_index_state(&files[0], IndexState::Indexed, None, None)
            .unwrap();
        let before = catalog.summary(&query).unwrap();
        assert_eq!(before.workspaces.len(), 1);
        assert_eq!(before.workspaces[0].file_count, 2);
        assert_eq!(before.workspaces[0].indexed_count, 1);
        assert!(before.source_snapshot.is_none());
        query.include_snapshot = true;
        let content = format!(
            "{}:{}\n{}:{}",
            files[0].doc_id, files[0].content_hash, files[1].doc_id, files[1].content_hash
        );
        let actual = catalog.summary(&query).unwrap().source_snapshot.unwrap();
        let expected = Sha256::digest(content);
        for (i, byte) in expected.iter().enumerate() {
            assert_eq!(&actual[7 + i * 2..9 + i * 2], format!("{byte:02x}"));
        }
        std::fs::remove_file(public.root_path.join("second.md")).unwrap();
        catalog
            .scan_workspace_detailed(&public, ScanMode::Incremental)
            .unwrap();
        let after = catalog.summary(&query).unwrap();
        assert_eq!(after.workspaces[0].file_count, 1);
        assert_ne!(after.source_snapshot.unwrap(), actual);
        query.workspace_id = Some(private.workspace_id);
        assert!(catalog.summary(&query).unwrap().workspaces.is_empty());
        query.visible_scopes.clear();
        assert_eq!(catalog.summary(&query).unwrap(), CatalogSummary::default());
    }
    #[test]
    fn list_files_filtered_applies_optional_filters() {
        let temp = TempDir::new("filters");
        let root = temp.path().join("workspace");
        let ws = workspace(&root, "blog-public");
        let catalog = open_catalog();
        catalog
            .register_workspace(&ws, ProcessingDepth::DeepIndex)
            .unwrap();

        write(&root.join("content/blog/a.md"), "# A\n");
        write(&root.join("assets/logo.png"), "png-bytes");
        catalog
            .scan_workspace_detailed(&ws, ScanMode::Incremental)
            .unwrap();

        let filters = CatalogFilters {
            processing_depth: Some(ProcessingDepth::DeepIndex),
            index_state: Some(IndexState::Pending),
            path_prefix: Some("content/blog/".to_string()),
            name_contains: Some("BLOG\\A.".to_string()),
            extension: Some("md".to_string()),
        };
        let (files, total) = catalog
            .list_files_filtered(&["blog-public".to_string()], None, Some(&filters), 10, 0)
            .unwrap();
        assert_eq!(total, 1);
        assert_eq!(files[0].rel_path, "content/blog/a.md");
    }
}

