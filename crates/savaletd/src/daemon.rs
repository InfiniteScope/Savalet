//! 数据面服务层：装配编目、索引与安全策略，并实现 IPC v1 方法分发。

use crate::config::{is_local_embedding_base_url, RuntimeConfig, WorkspaceSettings};
use crate::index_activity::{Activity, IndexActivities};
use savalet_catalog::{
    is_rich_document_mime, CatalogConfig, CatalogError, CatalogStore, SqliteCatalog,
    DEFAULT_MAX_INDEXABLE_BYTES,
};
use savalet_index::{
    DEFAULT_MAX_SLICE_LINES, DocumentParser, EmbeddingProvider, HashingEmbedding, IndexError,
    LoopbackHttpEmbedding, SearchEngine, SearchOptions, SqliteIndex,
};
use savalet_protocol::{
    CatalogListParams, CatalogListResult, CatalogSetExcludedParams, CatalogSetExcludedResult,
    CatalogOriginalParams, CatalogOriginalResult,
    CatalogSummaryParams, ChangesRecentParams, EmbeddingRuntime, FileRecord, HealthParams,
    HealthResult, IPC_PROTOCOL_VERSION, IndexConfigureParams, IndexConfigureResult,
    IndexSearchParams, IndexSliceParams, IndexSliceResult, IndexState, IpcRequest, IpcResponse,
    PathOperation, PolicyReasonCode, ScanMode, SecurityCheckPathParams, SecurityCheckPathResult,
    WorkspaceActivity, WorkspaceActivityParams, WorkspaceActivityResult, WorkspaceListDirParams,
    WorkspaceListDirResult, WorkspaceRegisterParams, WorkspaceRegisterResult, WorkspaceScanParams,
    WorkspaceScanResult, WorkspaceSetActivityParams, WorkspaceUnregisterParams,
    WorkspaceUnregisterResult,
};
use savalet_security::{check_path, SecurityPolicy, WorkspaceRoot};
use savalet_watcher::WatcherHandle;
use serde::de::DeserializeOwned;
use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use thiserror::Error;

const SYNC_INDEX_THRESHOLD: usize = 25;
const INITIAL_SYNC_BATCH: usize = 10;

fn index_changed_files(
    catalog: &Arc<SqliteCatalog>,
    index: &Arc<SqliteIndex>,
    root: &WorkspaceRoot,
    files: &[FileRecord],
    log_progress: bool,
    activity: &Activity,
    permit: &ScanPermit,
) -> Result<(usize, usize, usize), DaemonError> {
    let total = files.len();
    let mut indexed_ok = 0usize;
    let mut skipped = 0usize;
    let mut failed = 0usize;

    let current = || permit.current();
    let results = index.index_files_while(root, files, current, |done, total, incomplete| {
        activity.embedding(done, total, incomplete);
    });
    for (idx, (file, result)) in results.enumerate() {
        if !current() {
            break;
        }
        let before_failures = failed;
        match result {
            Ok(_) => {
                indexed_ok += 1;
            }
            Err(err) => {
                let (state, message) = index_failure_state(&err);
                if state == IndexState::Skipped {
                    skipped += 1;
                } else {
                    failed += 1;
                }
                if let Err(db_err) =
                    catalog.set_index_state(file, state, None, Some(&message))
                {
                    if log_progress {
                        activity.file_processed(true);
                        eprintln!(
                            "savaletd: 更新索引状态失败 {}（{}）：{}",
                            file.rel_path, file.doc_id, db_err
                        );
                        continue;
                    }
                    return Err(DaemonError::Catalog(db_err));
                }

                // 文件在扫描后又被修改属于正常的并发情况，不刷错误日志；
                // 二进制/超大文件跳过属于预期降级，批量后台索引时不逐条刷屏。
                if !matches!(err, IndexError::StaleContent(_))
                    && (!log_progress || state != IndexState::Skipped)
                {
                    eprintln!(
                        "savaletd: 索引失败 {}（{}）：{}",
                        file.rel_path, file.doc_id, err
                    );
                }
            }
        }

        activity.file_processed(failed != before_failures);
        let progress_step = if total <= 20 { 1 } else { 20 };
        if log_progress && ((idx + 1) % progress_step == 0 || idx + 1 == total) {
            eprintln!(
                "savaletd: 后台索引进度 [{}] {}/{}（成功 {}，跳过 {}，失败 {}）",
                root.workspace_id,
                idx + 1,
                total,
                indexed_ok,
                skipped,
                failed
            );
        }
    }

    Ok((indexed_ok, skipped, failed))
}

#[derive(Debug, Clone)]
struct WorkspaceEntry {
    root: WorkspaceRoot,
    allow_owner_write: bool,
    scan: Arc<Mutex<ScanState>>,
    activity: WorkspaceActivity,
    active: Arc<AtomicBool>,
    automatic: Arc<AtomicBool>,
    repair_due: Arc<AtomicBool>,
}

// A freeze revokes every scan. Pausing auto-update revokes only work
// started by the watcher, reconciler, initial mount or automatic resume.
#[derive(Debug, Clone)]
struct ScanPermit {
    active: Arc<AtomicBool>,
    automatic: Option<Arc<AtomicBool>>,
}

impl ScanPermit {
    fn current(&self) -> bool {
        self.active.load(Ordering::Acquire)
            && self
                .automatic
                .as_ref()
                .is_none_or(|token| token.load(Ordering::Acquire))
    }
}

// One queue per registration. Catalog scans already persist all pending work.
// Coalesce incremental requests without retaining another copy of a large catalog.
#[derive(Default, Debug)]
enum ScanState {
    #[default]
    Idle,
    Running,
    Refresh(ScanPermit),
    Full(Vec<FileRecord>, ScanPermit),
    Retired,
}

impl ScanState {
    fn enqueue(
        &mut self,
        mode: ScanMode,
        files: Vec<FileRecord>,
        removed: &[String],
        mut permit: ScanPermit,
    ) {
        // Never let a subsequent watcher event cancel a queued manual refresh.
        if let Self::Full(_, previous) | Self::Refresh(previous) = self {
            if previous.automatic.is_none() {
                permit = previous.clone();
            }
        }
        if mode == ScanMode::Full {
            // A full rebuild may be switching embedding spaces. Even files completed
            // by the old provider after this request must run with the new settings.
            *self = Self::Full(files, permit);
        } else if let Self::Full(previous, prior_permit) = self {
            *prior_permit = permit;
            // Incremental scans return all still pending rows. Keep work already
            // finished by the old worker but prefer the latest revision on conflicts.
            let removed: HashSet<_> = removed.iter().collect();
            let by_id: BTreeMap<_, _> = previous
                .drain(..)
                .filter(|file| !removed.contains(&file.file_id))
                .chain(files)
                .map(|file| (file.file_id.clone(), file))
                .collect();
            previous.extend(by_id.into_values());
        } else {
            *self = Self::Refresh(permit);
        }
    }
}

struct BgScanGuard {
    queue: Arc<Mutex<ScanState>>,
    armed: bool,
}

impl Drop for BgScanGuard {
    fn drop(&mut self) {
        if self.armed {
            let mut state = self.queue.lock().unwrap_or_else(|e| e.into_inner());
            if !matches!(*state, ScanState::Retired) {
                *state = ScanState::Idle;
            }
        }
    }
}

/// A control-plane model change never supplies a new hostname or port.
pub fn managed_provider(
    profile: &EmbeddingRuntime,
    endpoint: &str,
) -> Result<Option<Arc<dyn EmbeddingProvider>>, DaemonError> {
    let dimensions = match profile {
        EmbeddingRuntime::Disabled => return Ok(None),
        EmbeddingRuntime::Hashing { dimensions } | EmbeddingRuntime::Bridge { dimensions, .. } => {
            if !(1..=8192).contains(dimensions) {
                return Err(DaemonError::InvalidParams("向量维度超出范围".into()));
            }
            *dimensions as usize
        }
    };
    if let EmbeddingRuntime::Bridge {
        space_id, local, ..
    } = profile
    {
        if endpoint.is_empty() {
            return Err(DaemonError::InvalidParams("启动时未开启向量桥".into()));
        }
        let mut bridge =
            LoopbackHttpEmbedding::new(endpoint, dimensions)?.with_space(space_id, *local)?;
        // Never negotiate partial results with a standalone/configured upstream.
        if std::env::var("SAVALET_EMBED_BRIDGE_ENDPOINT").as_deref() == Ok(endpoint) {
            if let Ok(token) = std::env::var("SAVALET_EMBED_PARTIAL_V1") {
                bridge = bridge.with_partial_batch_token(token)?;
            }
        }
        Ok(Some(Arc::new(bridge)))
    } else {
        Ok(Some(Arc::new(HashingEmbedding::new(dimensions)?)))
    }
}

fn allow_local_limits(profile: &EmbeddingRuntime) -> bool {
    matches!(profile, EmbeddingRuntime::Bridge { local: true, .. })
}

/// 常驻数据面状态。
#[derive(Clone)]
pub struct Daemon {
    catalog: Arc<SqliteCatalog>,
    activities: IndexActivities,
    index: Arc<SqliteIndex>,
    policy: Arc<SecurityPolicy>,
    workspaces: Arc<RwLock<BTreeMap<String, WorkspaceEntry>>>,
    watcher: Arc<OnceLock<Arc<WatcherHandle>>>,
    deferred_startup_workspaces: Vec<String>,
    managed_bridge: Option<String>,
}

impl Daemon {
    /// 打开数据库并注册工作区。空工作区先扫描，已有编目数据的工作区在启动后增量对账。
    #[allow(dead_code)]
    pub fn new(
        config: &RuntimeConfig,
        policy: Arc<SecurityPolicy>,
        embedder: Option<Arc<dyn EmbeddingProvider>>,
    ) -> Result<Self, DaemonError> {
        Self::new_with_parser(config, policy, embedder, None)
    }

    pub fn new_with_parser(
        config: &RuntimeConfig,
        policy: Arc<SecurityPolicy>,
        embedder: Option<Arc<dyn EmbeddingProvider>>,
        parser: Option<Arc<dyn DocumentParser>>,
    ) -> Result<Self, DaemonError> {
        let max_rich_bytes = config
            .document_parser_max_file_mb
            .clamp(4, 256)
            .saturating_mul(1024 * 1024);
        let catalog = Arc::new(SqliteCatalog::open(
            CatalogConfig {
                db_path: config.db_path.clone(),
                max_indexable_bytes: DEFAULT_MAX_INDEXABLE_BYTES,
                max_rich_bytes,
            },
            Arc::clone(&policy),
        )?);
        let index = Arc::new(
            SqliteIndex::with_options_and_parser(
                Arc::clone(&catalog),
                embedder,
                parser,
                DEFAULT_MAX_SLICE_LINES,
            )?
            .with_local_embedding(config.managed_embedding.as_ref().map_or_else(
                || is_local_embedding_base_url(&config.embedding_base_url),
                allow_local_limits,
            ))
            .with_initial_settings(&config.initial_index)?,
        );

        let mut workspaces = BTreeMap::new();
        let mut saved: BTreeMap<_, _> = catalog
            .workspace_activity(None)?
            .into_iter()
            .map(|row| (row.workspace_id.clone(), row))
            .collect();
        for settings in &config.workspaces {
            match register(&catalog, settings) {
                Ok(root) => {
                    let activity =
                        saved
                            .remove(&root.workspace_id)
                            .unwrap_or_else(|| WorkspaceActivity {
                                workspace_id: root.workspace_id.clone(),
                                frozen: false,
                                auto_update: true,
                            });
                    workspaces.insert(
                        settings.root.workspace_id.clone(),
                        WorkspaceEntry {
                            root,
                            allow_owner_write: settings.allow_owner_write,
                            scan: Arc::default(),
                            active: Arc::new(AtomicBool::new(!activity.frozen)),
                            automatic: Arc::new(AtomicBool::new(activity.automatic())),
                            repair_due: Arc::new(AtomicBool::new(!activity.automatic())),
                            activity,
                        },
                    );
                }
                Err(err) => eprintln!(
                    "savaletd: 跳过工作区 {}：{err}",
                    settings.root.workspace_id
                ),
            }
        }

        // 配置白名单是唯一事实来源：从配置中删除的工作区不能继续被检索。
        // 配置了但根目录暂时不可用的工作区保留旧数据（它仍在白名单内）。
        // 额外保护：若配置里列出了工作区但全部加载失败（常见于配置文件异常或磁盘未挂载），
        // 拒绝清空已有 SQLite 索引，避免误把历史入库内容一键抹掉。
        if !config.workspaces.is_empty() && workspaces.is_empty() {
            eprintln!(
                "savaletd: 警告 — 配置中的 {} 个工作区全部加载失败，已跳过自动清理以保护已有 SQLite 索引，请检查 config/savalet.local.yaml",
                config.workspaces.len()
            );
        } else {
            let configured_ids: HashSet<String> = config
                .workspaces
                .iter()
                .map(|settings| settings.root.workspace_id.clone())
                .collect();
            for workspace in catalog.list_workspaces()? {
                if configured_ids.contains(&workspace.workspace_id) {
                    continue;
                }
                // 编目清理失败必须阻止启动：否则已移出白名单的内容仍可被检索。
                let file_ids = catalog.purge_workspace(&workspace.workspace_id)?;
                for file_id in file_ids {
                    if let Err(err) = index.remove_file(&file_id) {
                        // 编目行已删除，孤儿分块不会被检索到；记录警告即可。
                        eprintln!(
                            "savaletd: 清理未配置工作区 {} 的索引失败：{err}",
                            workspace.workspace_id
                        );
                    }
                }
                eprintln!(
                    "savaletd: 已清理未配置工作区 {}",
                    workspace.workspace_id
                );
            }
        }

        let (mut cold_workspaces, mut deferred_startup_workspaces) = (Vec::new(), Vec::new());
        for (workspace_id, entry) in &workspaces {
            if !entry.activity.automatic() {
                continue;
            }
            index.schedule_chunk_repair(workspace_id)?;
            if catalog.workspace_has_files(workspace_id)? {
                deferred_startup_workspaces.push(workspace_id.clone());
            } else {
                cold_workspaces.push(workspace_id.clone());
            }
        }
        let daemon = Self {
            catalog,
            activities: IndexActivities::default(),
            index,
            policy,
            workspaces: Arc::new(RwLock::new(workspaces)),
            watcher: Arc::new(OnceLock::new()),
            deferred_startup_workspaces,
            managed_bridge: config
                .managed_embedding
                .as_ref()
                .map(|_| config.embedding_bridge_endpoint.clone()),
        };
        daemon.scan_on_start(&cold_workspaces);
        Ok(daemon)
    }

    pub fn deferred_startup_workspaces(&self) -> &[String] {
        &self.deferred_startup_workspaces
    }

    pub fn scan_on_start(&self, ids: &[String]) {
        for workspace_id in ids {
            match self.scan_automatic(workspace_id) {
                Ok(result) if result.changes_count > 0 => eprintln!(
                    "savaletd: 工作区 {workspace_id} 启动扫描完成：{} 个文件，{} 条变更",
                    result.scanned_files, result.changes_count
                ),
                Ok(_) => {}
                Err(err) => eprintln!("savaletd: 工作区 {workspace_id} 启动扫描失败：{err}"),
            }
        }
    }

    pub fn health(&self) -> Result<HealthResult, DaemonError> {
        let queue_depth = self.catalog.count_pending_all()?;
        let ready = self.workspaces.read().map(|map| map.len()).unwrap_or(0);
        Ok(HealthResult {
            version: env!("CARGO_PKG_VERSION").to_string(),
            workspaces_ready: u32::try_from(ready).unwrap_or(u32::MAX),
            index_queue_depth: u32::try_from(queue_depth).unwrap_or(u32::MAX),
        })
    }

    pub fn workspace_roots(&self) -> Vec<WorkspaceRoot> {
        self.workspaces
            .read()
            .map(|map| {
                map.values()
                    .filter(|entry| !entry.activity.frozen)
                    .map(|entry| entry.root.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    pub fn attach_watcher(&self, watcher: Arc<WatcherHandle>) {
        let _ = self.watcher.set(watcher);
    }

    pub fn automatic_roots(&self) -> Vec<WorkspaceRoot> {
        self.workspaces
            .read()
            .map(|map| {
                map.values()
                    .filter(|entry| entry.activity.automatic())
                    .map(|entry| entry.root.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    fn workspace_activity(&self, params: WorkspaceActivityParams) -> WorkspaceActivityResult {
        let map = self
            .workspaces
            .read()
            .unwrap_or_else(|err| err.into_inner());
        let workspaces = map
            .values()
            .filter(|entry| {
                params
                    .workspace_id
                    .as_ref()
                    .is_none_or(|id| *id == entry.root.workspace_id)
            })
            .map(|entry| entry.activity.clone())
            .collect();
        WorkspaceActivityResult { workspaces }
    }

    fn set_workspace_activity(
        &self,
        patch: WorkspaceSetActivityParams,
    ) -> Result<WorkspaceActivity, DaemonError> {
        if patch.frozen.is_none() && patch.auto_update.is_none() {
            return Err(DaemonError::InvalidParams("缺少工作区状态".into()));
        }
        let mut map = self.workspaces.write().unwrap_or_else(|e| e.into_inner());
        let entry = map
            .get_mut(&patch.workspace_id)
            .ok_or_else(|| DaemonError::UnknownWorkspace(patch.workspace_id.clone()))?;
        let next = self.catalog.set_workspace_activity(&patch)?;
        let was_automatic = entry.activity.automatic();
        if entry.activity.frozen != next.frozen {
            // Old workers keep the old token and queue. No stale parser or
            // queued rebuild may publish into a newly thawed registration.
            entry.active.store(false, Ordering::Release);
            entry.scan = Arc::default();
            entry.active = Arc::new(AtomicBool::new(!next.frozen));
        }
        entry.activity = next.clone();
        if was_automatic != next.automatic() {
            entry.automatic.store(false, Ordering::Release);
            entry.automatic = Arc::new(AtomicBool::new(next.automatic()));
            self.sync_watch(entry);
        }
        drop(map);
        if !was_automatic && next.automatic() {
            // Catch changes missed while suspended without turning a preference
            // save into a blocking full-directory walk.
            let daemon = self.clone();
            let id = patch.workspace_id;
            if std::thread::Builder::new()
                .name("savalet-resume".into())
                .spawn(move || {
                    daemon.scan_on_start(&[id]);
                })
                .is_err()
            {
                eprintln!("savaletd: 恢复自动更新后未能启动增量对账");
            }
        }
        Ok(next)
    }

    fn sync_watch(&self, entry: &WorkspaceEntry) {
        if let Some(watcher) = self.watcher.get() {
            let result = if entry.activity.automatic() {
                watcher.register(&entry.root)
            } else {
                watcher.unregister(&entry.root.workspace_id)
            };
            if let Err(err) = result {
                eprintln!("savaletd: 文件监听警告 {}: {err}", entry.root.workspace_id);
            }
        }
    }

    pub fn release_idle_vector_pages(&self, idle: std::time::Duration) {
        self.catalog.release_idle_vector_pages(idle);
    }

    /// 扫描工作区，并把新增/修改/重命名的文件写入索引。
    ///
    /// 变更数量不大（<= 25）时同步完成索引；大目录（如数千文件的本地目录）先完成编目落库与首批索引，
    /// 剩余文件转入后台线程持续索引，避免动态注册或扫描触发 IPC 超时。
    pub fn scan_workspace(
        &self,
        workspace_id: &str,
        mode: ScanMode,
    ) -> Result<WorkspaceScanResult, DaemonError> {
        self.scan(workspace_id, mode, false)
    }

    pub fn scan_automatic(&self, workspace_id: &str) -> Result<WorkspaceScanResult, DaemonError> {
        self.scan(workspace_id, ScanMode::Incremental, true)
    }

    fn scan(
        &self,
        workspace_id: &str,
        mode: ScanMode,
        background: bool,
    ) -> Result<WorkspaceScanResult, DaemonError> {
        let workspaces = self.workspaces.read().unwrap_or_else(|e| e.into_inner());
        let entry = workspaces
            .get(workspace_id)
            .cloned()
            .ok_or_else(|| DaemonError::UnknownWorkspace(workspace_id.to_string()))?;
        if background && !entry.activity.automatic() {
            return Ok(WorkspaceScanResult {
                scanned_files: 0,
                changes_count: 0,
                dirty_dirs: vec![],
            });
        }
        if entry.activity.frozen {
            return Err(DaemonError::WorkspaceFrozen);
        }
        let mut permit = ScanPermit {
            active: Arc::clone(&entry.active),
            automatic: background.then(|| Arc::clone(&entry.automatic)),
        };
        drop(workspaces);
        let mut state = entry.scan.lock().unwrap_or_else(|e| e.into_inner());
        let mut activity = self.activities.begin();
        if permit.current() && entry.repair_due.load(Ordering::Acquire) {
            self.index.schedule_chunk_repair(workspace_id)?;
            if permit.current() {
                entry.repair_due.store(false, Ordering::Release);
            }
        }
        let outcome = match self
            .catalog
            .scan_workspace_while(&entry.root, mode, || permit.current())
        {
            Ok(outcome) if permit.current() => outcome,
            Err(err) if permit.current() && !matches!(err, CatalogError::ScanCancelled) => {
                return Err(err.into());
            }
            _ => {
                activity.discard();
                if background {
                    return Ok(WorkspaceScanResult {
                        scanned_files: 0,
                        changes_count: 0,
                        dirty_dirs: vec![],
                    });
                }
                return Err(DaemonError::WorkspaceFrozen);
            }
        };
        for file_id in &outcome.removed_file_ids {
            if !permit.current() {
                activity.discard();
                return Ok(outcome.result);
            }
            self.index.remove_file_while(file_id, || permit.current())?;
        }
        if !matches!(*state, ScanState::Idle) {
            state.enqueue(
                mode,
                outcome.changed_files,
                &outcome.removed_file_ids,
                permit,
            );
            activity.discard();
            return Ok(outcome.result);
        }
        if outcome.changed_files.is_empty() {
            activity.discard();
            return Ok(outcome.result);
        }
        activity.set_total(outcome.changed_files.len());

        let has_rich_docs = outcome
            .changed_files
            .iter()
            .any(|file| is_rich_document_mime(&file.mime));

        if outcome.changed_files.len() <= SYNC_INDEX_THRESHOLD && !has_rich_docs {
            index_changed_files(
                &self.catalog,
                &self.index,
                &entry.root,
                &outcome.changed_files,
                false,
                &activity,
                &permit,
            )?;
            if !permit.current() {
                activity.discard();
            }
        } else {
            // 富文档（PDF/Office 等）解析与远程向量化耗时较高：全部立即转入后台线程，
            // 确保 savaletd 启动和 workspace.scan 永不超时；纯文本大目录则先同步索引首批。
            let (sync_batch, async_rest) = if has_rich_docs {
                outcome.changed_files.split_at(0)
            } else {
                outcome.changed_files.split_at(INITIAL_SYNC_BATCH)
            };
            if !sync_batch.is_empty() {
                index_changed_files(
                    &self.catalog,
                    &self.index,
                    &entry.root,
                    sync_batch,
                    false,
                    &activity,
                    &permit,
                )?;
                if !permit.current() {
                    activity.discard();
                    return Ok(outcome.result);
                }
            }

            let bg_catalog = Arc::clone(&self.catalog);
            let activities = self.activities.clone();
            let bg_index = Arc::clone(&self.index);
            let queue = Arc::clone(&entry.scan);
            let bg_root = entry.root.clone();
            let mut bg_files = async_rest.to_vec();
            // 优先索引体积较小的笔记/文档，避免单个超大 PDF 或表格阻塞其余数百个文件。
            bg_files.sort_by_key(|f| f.size_bytes);
            let bg_count = bg_files.len();
            eprintln!(
                "savaletd: 工作区 {} 发现 {} 个待索引文件（含富文档：{}），已同步处理 {} 个，剩余 {} 个转入后台线程持续索引",
                bg_root.workspace_id,
                outcome.changed_files.len(),
                if has_rich_docs { "是" } else { "否" },
                sync_batch.len(),
                bg_count
            );
            let thread_name = format!("savalet-idx-{}", bg_root.workspace_id);
            std::thread::Builder::new()
                .name(thread_name)
                .spawn(move || {
                    let mut guard = BgScanGuard {
                        queue: Arc::clone(&queue),
                        armed: true,
                    };
                    loop {
                        match index_changed_files(
                            &bg_catalog,
                            &bg_index,
                            &bg_root,
                            &bg_files,
                            true,
                            &activity,
                            &permit,
                        ) {
                            Ok((ok, skipped, failed)) => eprintln!(
                                "savaletd: 工作区 {} 后台索引完成：成功 {}，跳过 {}，失败 {}",
                                bg_root.workspace_id, ok, skipped, failed
                            ),
                            Err(err) => eprintln!(
                                "savaletd: 工作区 {} 后台索引异常中止：{}",
                                bg_root.workspace_id, err
                            ),
                        }
                        if !permit.current() {
                            activity.discard();
                        }
                        // Test for queued work and release ownership under the same lock.
                        let mut next = queue.lock().unwrap_or_else(|e| e.into_inner());
                        match &mut *next {
                            ScanState::Refresh(queued) if queued.current() => {
                                permit = queued.clone();
                                bg_files =
                                    match bg_catalog.list_pending_files(&bg_root.workspace_id) {
                                        Ok(files) => files,
                                        Err(err) => {
                                            eprintln!("savaletd: 读取待处理索引失败：{err}");
                                            *next = ScanState::Idle;
                                            guard.armed = false;
                                            return;
                                        }
                                    };
                            }
                            ScanState::Full(files, queued) if queued.current() => {
                                permit = queued.clone();
                                bg_files = std::mem::take(files);
                            }
                            _ => {
                                if !matches!(*next, ScanState::Retired) {
                                    *next = ScanState::Idle;
                                }
                                guard.armed = false;
                                return;
                            }
                        }
                        if bg_files.is_empty() {
                            *next = ScanState::Idle;
                            guard.armed = false;
                            return;
                        }
                        *next = ScanState::Running;
                        drop(next);
                        activity = activities.begin();
                        activity.set_total(bg_files.len());
                        bg_files.sort_by_key(|file| file.size_bytes);
                    }
                })
                .map_err(IndexError::Io)?;
            *state = ScanState::Running;
        }

        Ok(outcome.result)
    }

    /// 处理一个 IPC v1 请求。
    pub fn handle_ipc(&self, request: IpcRequest<Value>) -> IpcResponse<Value> {
        let request_id = request.request_id.clone();

        if request.protocol_version != IPC_PROTOCOL_VERSION {
            return IpcResponse::failure(
                request_id,
                "PROTOCOL_VERSION_MISMATCH",
                format!(
                    "仅支持协议版本 {IPC_PROTOCOL_VERSION}，收到 {}",
                    request.protocol_version
                ),
                None,
            );
        }

        match self.dispatch(&request.method, request.params) {
            Ok(result) => IpcResponse::success(request_id, result),
            Err(err) => IpcResponse::failure(
                request_id,
                err.code(),
                err.to_string(),
                err.reason_code(),
            ),
        }
    }

    fn dispatch(&self, method: &str, params: Value) -> Result<Value, DaemonError> {
        match method {
            "system.health" => {
                let _: HealthParams = parse_params(params)?;
                to_value(self.health()?)
            }
            "workspace.scan" => {
                let params: WorkspaceScanParams = parse_params(params)?;
                let result = if params.background {
                    self.scan(&params.workspace_id, params.mode, true)?
                } else {
                    self.scan_workspace(&params.workspace_id, params.mode)?
                };
                to_value(result)
            }
            "workspace.activity" => to_value(self.workspace_activity(parse_params(params)?)),
            "workspace.set_activity" => {
                to_value(self.set_workspace_activity(parse_params(params)?)?)
            }
            "workspace.register" => {
                let params: WorkspaceRegisterParams = parse_params(params)?;
                let result = self.register_workspace(params)?;
                to_value(result)
            }
            "workspace.unregister" | "workspace.remove" => {
                let params: WorkspaceUnregisterParams = parse_params(params)?;
                let result = self.unregister_workspace(params)?;
                to_value(result)
            }
            "workspace.list_dir" => to_value(self.list_workspace_dir(parse_params(params)?)?),
            "catalog.original" => to_value(self.read_original(parse_params(params)?)?),
            "catalog.summary" => {
                let params: CatalogSummaryParams = parse_params(params)?;
                to_value(self.catalog.summary(&params)?)
            }
            "catalog.set_excluded" => to_value(self.set_catalog_excluded(parse_params(params)?)?),
            "catalog.list" => {
                let params: CatalogListParams = parse_params(params)?;
                let (files, total) = self.catalog.list_files_filtered(
                    &params.visible_scopes,
                    params.workspace_id.as_deref(),
                    params.filters.as_ref(),
                    params.limit,
                    params.offset,
                )?;
                to_value(CatalogListResult { files, total })
            }
            "changes.recent" => {
                let params: ChangesRecentParams = parse_params(params)?;
                to_value(self.catalog.recent_filtered(&params)?)
            }
            "index.search" => {
                let params: IndexSearchParams = parse_params(params)?;
                let options = SearchOptions {
                    source_path: params.source_path,
                    adjacent_chunks: params.adjacent_chunks.unwrap_or(0).min(3),
                    parent_child_enabled: params.parent_child_enabled.unwrap_or(false),
                    rrf_vector_weight: params.rrf_vector_weight.unwrap_or(1.0),
                    vector_min_score: params.vector_min_score,
                    max_chunks_per_doc: params.max_chunks_per_doc.unwrap_or(0),
                    include_diagnostics: params.include_diagnostics.unwrap_or(false),
                };
                let result = self.index.search_detailed(
                    &params.visible_scopes,
                    params.workspace_id.as_deref(),
                    &params.query,
                    params.mode,
                    params.top_k,
                    &options,
                )?;
                to_value(result)
            }
            "index.activity" => {
                let _: HealthParams = parse_params(params)?;
                to_value(self.activities.snapshot())
            }
            "index.embedding_status" => {
                let params = parse_params(params)?;
                to_value(self.index.embedding_status(&params)?)
            }
            "index.configure" => {
                let params: IndexConfigureParams = parse_params(params)?;
                if let Some(profile) = &params.embedding {
                    let endpoint = self.managed_bridge.as_deref().ok_or_else(|| {
                        DaemonError::InvalidParams("独立数据面使用启动配置".into())
                    })?;
                    let provider = managed_provider(profile, endpoint)?;
                    self.index
                        .replace_embedding(provider, allow_local_limits(profile))?;
                }
                let applied_workspaces = self.index.configure(&params)?;
                to_value(IndexConfigureResult {
                    ok: true,
                    applied_workspaces,
                    embedding: params.embedding,
                })
            }
            "index.slice" => {
                let params: IndexSliceParams = parse_params(params)?;
                if let Some(id) = params.workspace_id.as_deref() {
                    let file = self.catalog.get_file_by_doc_id(&params.doc_id)?;
                    if !file.is_some_and(|f| f.workspace_id == id && params.visible_scopes.contains(&f.visibility)) {
                        return Err(IndexError::DocumentUnavailable(params.doc_id).into());
                    }
                }
                let result = self.index.slice(
                    &params.visible_scopes,
                    &params.doc_id,
                    params.start_line,
                    params.end_line,
                )?;
                to_value::<IndexSliceResult>(result)
            }
            "security.check_path" => {
                let params: SecurityCheckPathParams = parse_params(params)?;
                let result = self.security_check_path(params);
                to_value(result)
            }
            other => Err(DaemonError::UnknownMethod(other.to_string())),
        }
    }

    fn read_original(&self, params: CatalogOriginalParams) -> Result<CatalogOriginalResult, DaemonError> {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        use savalet_security::{canonical_workspace_root, path_is_still_canonical, resolve_path};
        use std::io::Read;
        let unavailable = || IndexError::DocumentUnavailable("original".into());
        let workspaces = self.workspaces.read().unwrap_or_else(|e| e.into_inner());
        let entry = workspaces.get(&params.workspace_id).ok_or_else(unavailable)?;
        let root = &entry.root;
        if entry.activity.frozen || root.visibility.starts_with("blog-public")
            || !params.visible_scopes.contains(&root.visibility)
        {
            return Err(unavailable().into());
        }
        let file = match (&params.doc_id, &params.path) {
            (Some(id), None) => self.catalog.get_file_by_doc_id(id)?,
            (None, Some(path)) => self.catalog.get_file_by_rel_path(&params.workspace_id, path)?,
            _ => return Err(DaemonError::InvalidParams("expected doc_id or path".into())),
        }.ok_or_else(unavailable)?;
        if file.index_state == IndexState::Deleted || file.workspace_id != params.workspace_id
            || file.visibility != root.visibility
            || params.verify_hash.as_ref().is_some_and(|hash| hash != &file.content_hash)
        {
            return Err(unavailable().into());
        }
        let limit: u64 = match file.mime.as_str() {
            "application/pdf" => 16 * 1024 * 1024,
            "text/plain" | "text/html" | "text/markdown" | "text/csv" => 1024 * 1024,
            _ => return Err(unavailable().into()),
        };
        let target = resolve_path(&self.policy, root, &params.visible_scopes, &file.rel_path, PathOperation::Read)
            .map_err(|_| unavailable())?;
        let path = &target.abs_path;
        let matches_registration = || canonical_workspace_root(root)
            .is_ok_and(|folder| folder.join(&file.rel_path) == *path && path_is_still_canonical(path));
        if target.rel_path != file.rel_path || file.size_bytes > limit
            || !matches_registration() || !path.is_file()
        {
            return Err(unavailable().into());
        }
        let handle = std::fs::File::open(path).map_err(|_| unavailable())?;
        let meta = handle.metadata().map_err(|_| unavailable())?;
        if !meta.is_file() || meta.len() != file.size_bytes {
            return Err(unavailable().into());
        }
        let mut bytes = Vec::with_capacity(meta.len() as usize);
        handle.take(limit + 1).read_to_end(&mut bytes).map_err(|_| unavailable())?;
        if bytes.len() as u64 != file.size_bytes || !matches_registration()
            || format!("blake3:{}", blake3::hash(&bytes).to_hex()) != file.content_hash
            || !self.catalog.get_file_by_doc_id(&file.doc_id)?.is_some_and(|latest|
                latest.index_state != IndexState::Deleted && latest.workspace_id == file.workspace_id
                    && latest.rel_path == file.rel_path && latest.content_hash == file.content_hash
                    && latest.visibility == file.visibility)
        {
            return Err(unavailable().into());
        }
        Ok(CatalogOriginalResult {
            file,
            bytes_base64: params.verify_hash.is_none().then(|| STANDARD.encode(&bytes)),
        })
    }

    fn list_workspace_dir(
        &self,
        params: WorkspaceListDirParams,
    ) -> Result<WorkspaceListDirResult, DaemonError> {
        let workspaces = self.workspaces.read().unwrap();
        let entry = workspaces
            .get(&params.workspace_id)
            .ok_or_else(|| DaemonError::UnknownWorkspace(params.workspace_id.clone()))?;
        self.policy
            .list_dir(
                &entry.root,
                &params.visible_scopes,
                params.rel_dir.as_deref().unwrap_or("."),
                params.limit.unwrap_or(200).min(1000),
            )
            .map_err(|outcome| DaemonError::ListDirDenied(outcome.reason_code))
    }

    fn register_workspace(
        &self,
        params: WorkspaceRegisterParams,
    ) -> Result<WorkspaceRegisterResult, DaemonError> {
        let workspace_id = params.workspace_id.trim().to_string();
        if workspace_id.is_empty()
            || workspace_id.len() > 64
            || !workspace_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
        {
            return Err(DaemonError::InvalidParams("workspace_id 格式不合法".to_string()));
        }
        let visibility = params.visibility.trim().to_string();
        if visibility.is_empty() || visibility.len() > 128 {
            return Err(DaemonError::InvalidParams("visibility 不能为空".to_string()));
        }

        let raw_path = PathBuf::from(params.root_path.trim());
        if !raw_path.is_dir() {
            return Err(DaemonError::InvalidParams(format!(
                "工作区目录不存在或不是文件夹: {}",
                params.root_path
            )));
        }
        let canonical = std::fs::canonicalize(&raw_path)
            .map_err(|err| DaemonError::InvalidParams(format!("无法规范化目录路径: {err}")))?;

        // 遵循 D002：禁止托管磁盘根目录或整个用户家目录。
        if canonical.parent().is_none() {
            return Err(DaemonError::InvalidParams(
                "禁止直接托管磁盘/文件系统根目录".to_string(),
            ));
        }
        for env_key in ["USERPROFILE", "HOME"] {
            if let Ok(home) = std::env::var(env_key) {
                if let Ok(canonical_home) = std::fs::canonicalize(&home) {
                    if canonical == canonical_home {
                        return Err(DaemonError::InvalidParams(
                            "禁止直接托管整个用户家目录，请选择具体子目录".to_string(),
                        ));
                    }
                }
            }
        }

        let root = WorkspaceRoot {
            workspace_id: workspace_id.clone(),
            root_path: canonical,
            visibility,
        };
        {
            let mut map = self.workspaces.write().unwrap();
            self.catalog
                .register_workspace(&root, params.default_depth)?;
            let activity = self
                .catalog
                .workspace_activity(Some(&workspace_id))?
                .pop()
                .ok_or_else(|| DaemonError::UnknownWorkspace(workspace_id.clone()))?;
            if let Some(old) = map.get(&workspace_id) {
                old.active.store(false, Ordering::Release);
                *old.scan.lock().unwrap_or_else(|e| e.into_inner()) = ScanState::Retired;
            }
            let entry = WorkspaceEntry {
                root,
                allow_owner_write: params.allow_owner_write,
                scan: Arc::default(),
                active: Arc::new(AtomicBool::new(!activity.frozen)),
                automatic: Arc::new(AtomicBool::new(activity.automatic())),
                repair_due: Arc::new(AtomicBool::new(true)),
                activity,
            };
            self.sync_watch(&entry);
            map.insert(workspace_id.clone(), entry);
        }
        let scanned = self.scan_automatic(&workspace_id)?;
        Ok(WorkspaceRegisterResult {
            workspace_id,
            scanned_files: scanned.scanned_files,
            changes_count: scanned.changes_count,
        })
    }

    fn set_catalog_excluded(
        &self,
        params: CatalogSetExcludedParams,
    ) -> Result<CatalogSetExcludedResult, DaemonError> {
        {
            let workspaces = self.workspaces.read().unwrap_or_else(|e| e.into_inner());
            let entry = workspaces.get(&params.workspace_id)
                .ok_or_else(|| DaemonError::UnknownWorkspace(params.workspace_id.clone()))?;
            if entry.activity.frozen {
                return Err(DaemonError::WorkspaceFrozen);
            }
            let _state = entry.scan.lock().unwrap_or_else(|e| e.into_inner());
            if entry.root.visibility == "blog-public"
                || entry.root.visibility.starts_with("blog-public:")
                || !self.catalog.set_file_excluded(&entry.root, &params)?
            {
                return Err(IndexError::DocumentUnavailable(params.doc_id).into());
            }
            // The tombstone prevents stale background indexing from undoing this.
            if params.excluded {
                self.index.remove_file(&params.file_id)?;
                return Ok(CatalogSetExcludedResult { excluded: true, in_catalog: false });
            }
        }
        // Recheck the actual file under the normal security and indexing policy.
        self.scan_workspace(&params.workspace_id, ScanMode::Incremental)?;
        let in_catalog = self.catalog.get_file_by_id(&params.file_id)?.is_some_and(|file| {
            file.index_state != IndexState::Deleted && file.rel_path == params.rel_path
        });
        Ok(CatalogSetExcludedResult { excluded: false, in_catalog })
    }

    fn unregister_workspace(
        &self,
        params: WorkspaceUnregisterParams,
    ) -> Result<WorkspaceUnregisterResult, DaemonError> {
        let workspace_id = params.workspace_id.trim().to_string();
        if workspace_id.is_empty() {
            return Err(DaemonError::InvalidParams("workspace_id 不能为空".to_string()));
        }
        let file_ids = {
            let mut map = self.workspaces.write().unwrap();
            let file_ids = self.catalog.purge_workspace(&workspace_id)?;
            if let Some(old) = map.remove(&workspace_id) {
                old.active.store(false, Ordering::Release);
                *old.scan.lock().unwrap_or_else(|e| e.into_inner()) = ScanState::Retired;
            }
            if let Some(watcher) = self.watcher.get() {
                if let Err(err) = watcher.unregister(&workspace_id) {
                    eprintln!("savaletd: 停止文件监听失败 {workspace_id}: {err}");
                }
            }
            file_ids
        };
        let removed_files = u64::try_from(file_ids.len()).unwrap_or(u64::MAX);
        for file_id in file_ids {
            let _ = self.index.remove_file(&file_id);
        }
        Ok(WorkspaceUnregisterResult {
            workspace_id,
            removed_files,
        })
    }

    fn security_check_path(&self, params: SecurityCheckPathParams) -> SecurityCheckPathResult {
        let Some(entry) = self
            .workspaces
            .read()
            .ok()
            .and_then(|map| map.get(&params.workspace_id).cloned())
        else {
            return SecurityCheckPathResult {
                allowed: false,
                resolved_rel_path: None,
                reason_code: PolicyReasonCode::PolicyError,
            };
        };

        // 工作区级开关也要在 Rust 侧兜底，不能只依赖控制面的 policy-core。
        if params.op == PathOperation::WriteNote && !entry.allow_owner_write {
            return SecurityCheckPathResult {
                allowed: false,
                resolved_rel_path: None,
                reason_code: PolicyReasonCode::PathForbidden,
            };
        }

        let outcome = check_path(
            self.policy.as_ref(),
            &entry.root,
            &params.visible_scopes,
            &params.rel_path,
            params.op,
        );
        SecurityCheckPathResult {
            allowed: outcome.allowed,
            resolved_rel_path: outcome.resolved_rel_path,
            reason_code: outcome.reason_code,
        }
    }
}

fn register(
    catalog: &SqliteCatalog,
    settings: &WorkspaceSettings,
) -> Result<WorkspaceRoot, CatalogError> {
    let mut root = settings.root.clone();
    root.root_path = savalet_security::canonical_workspace_root(&root)?;
    catalog.register_workspace(&root, settings.default_depth)?;
    Ok(root)
}

fn parse_params<T: DeserializeOwned>(params: Value) -> Result<T, DaemonError> {
    serde_json::from_value(params).map_err(|err| DaemonError::InvalidParams(err.to_string()))
}

fn to_value<T: Serialize>(value: T) -> Result<Value, DaemonError> {
    serde_json::to_value(value).map_err(|err| DaemonError::Serialization(err.to_string()))
}

fn index_failure_state(err: &IndexError) -> (IndexState, String) {
    match err {
        IndexError::Unsupported(message) => (IndexState::Skipped, message.clone()),
        IndexError::StaleContent(message) => {
            // 保持 pending：下一轮扫描会自动重试，不把可恢复问题标成 failed。
            (IndexState::Pending, format!("内容已变化: {message}"))
        }
        other => (IndexState::Failed, other.to_string()),
    }
}

/// 数据面错误。
#[derive(Debug, Error)]
pub enum DaemonError {
    #[error("工作区已冻结，请解冻后刷新")]
    WorkspaceFrozen,
    #[error("工作区不存在: {0}")]
    UnknownWorkspace(String),
    #[error("未知 IPC 方法: {0}")]
    UnknownMethod(String),
    #[error("参数无效: {0}")]
    InvalidParams(String),
    #[error("无法列出工作区目录")]
    ListDirDenied(PolicyReasonCode),
    #[error("编目错误: {0}")]
    Catalog(#[from] CatalogError),
    #[error("索引错误: {0}")]
    Index(#[from] IndexError),
    #[error("序列化错误: {0}")]
    Serialization(String),
}

impl DaemonError {
    fn code(&self) -> &'static str {
        match self {
            DaemonError::WorkspaceFrozen => "WORKSPACE_FROZEN",
            DaemonError::UnknownWorkspace(_) => "WORKSPACE_NOT_FOUND",
            DaemonError::UnknownMethod(_) => "METHOD_NOT_FOUND",
            DaemonError::InvalidParams(_) => "INVALID_PARAMS",
            DaemonError::ListDirDenied(PolicyReasonCode::ScopeForbidden) => "SCOPE_FORBIDDEN",
            DaemonError::ListDirDenied(_) => "PATH_FORBIDDEN",
            DaemonError::Catalog(CatalogError::WorkspaceNotFound(_)) => "WORKSPACE_NOT_FOUND",
            DaemonError::Catalog(_) => "CATALOG_ERROR",
            DaemonError::Index(IndexError::DocumentUnavailable(_)) => "DOCUMENT_UNAVAILABLE",
            DaemonError::Index(IndexError::InvalidRange(_)) => "INVALID_RANGE",
            DaemonError::Index(IndexError::StaleContent(_)) => "INDEX_STALE",
            DaemonError::Index(IndexError::PathForbidden(PolicyReasonCode::PathNotFound)) => {
                "PATH_NOT_FOUND"
            }
            DaemonError::Index(IndexError::PathForbidden(_)) => "PATH_FORBIDDEN",
            DaemonError::Index(IndexError::Unsupported(_)) => "UNSUPPORTED_CONTENT",
            DaemonError::Index(_) => "INDEX_ERROR",
            DaemonError::Serialization(_) => "SERIALIZATION_ERROR",
        }
    }

    fn reason_code(&self) -> Option<PolicyReasonCode> {
        match self {
            DaemonError::WorkspaceFrozen => None,
            DaemonError::UnknownWorkspace(_) => Some(PolicyReasonCode::PolicyError),
            DaemonError::UnknownMethod(_) => None,
            DaemonError::InvalidParams(_) => Some(PolicyReasonCode::PolicyError),
            DaemonError::ListDirDenied(reason) => Some(*reason),
            DaemonError::Catalog(_) => Some(PolicyReasonCode::PolicyError),
            DaemonError::Index(IndexError::DocumentUnavailable(_)) => {
                Some(PolicyReasonCode::ScopeForbidden)
            }
            DaemonError::Index(IndexError::PathForbidden(reason)) => Some(*reason),
            DaemonError::Index(_) => Some(PolicyReasonCode::PolicyError),
            DaemonError::Serialization(_) => Some(PolicyReasonCode::PolicyError),
        }
    }
}

#[cfg(test)]
mod overlap_tests {
    use super::*;
    use savalet_index::ParsedContent;
    use std::{
        fs,
        sync::mpsc,
        time::{Duration, Instant},
    };

    struct HeldParser(mpsc::Sender<()>, Mutex<mpsc::Receiver<()>>);

    impl DocumentParser for HeldParser {
        fn fingerprint(&self) -> &str {
            "test:overlap"
        }
        fn parse(&self, _: &str, _: &str, _: &[u8], _: bool) -> Result<ParsedContent, IndexError> {
            self.0.send(()).unwrap();
            self.1
                .lock()
                .unwrap()
                .recv_timeout(Duration::from_secs(10))
                .unwrap();
            Ok(ParsedContent {
                text: "held text".into(),
                parser_used: "test".into(),
                warnings: vec![],
            })
        }
    }

    fn paused_index() -> (Daemon, PathBuf, mpsc::Sender<()>, mpsc::Receiver<()>) {
        let temp =
            std::env::temp_dir().join(format!("savalet-overlap-{}", getrandom::u64().unwrap()));
        let docs = temp.join("docs");
        fs::create_dir_all(&docs).unwrap();
        fs::write(docs.join("ready.md"), "ready").unwrap();
        fs::write(docs.join("hold.pdf"), vec![b'x'; 256]).unwrap();
        let path = temp.join("config.yaml");
        fs::write(
            &path,
            format!(
                r#"
ipc:
  endpoint: http://127.0.0.1:0
storage:
  sqlite_path: '{}/store.db'
workspaces:
  - id: demo
    path: '{}'
    visibility: 'ws:demo'
    default_depth: deep-index
"#,
                temp.display(),
                docs.display()
            ),
        )
        .unwrap();
        let config = crate::config::load(&path, None).unwrap();
        let (paused, wait) = mpsc::channel();
        let (release, held) = mpsc::channel();
        let daemon = Daemon::new_with_parser(
            &config,
            Arc::new(SecurityPolicy::default()),
            None,
            Some(Arc::new(HeldParser(paused, Mutex::new(held)))),
        )
        .unwrap();
        wait.recv_timeout(Duration::from_secs(5)).unwrap();
        (daemon, temp, release, wait)
    }

    fn wait_for_idle(queue: &Mutex<ScanState>) {
        let started = Instant::now();
        while !matches!(*queue.lock().unwrap(), ScanState::Idle) {
            assert!(started.elapsed() < Duration::from_secs(5));
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    #[test]
    fn original_is_scoped_and_versioned_even_during_first_indexing() {
        let (daemon, temp, release, _) = paused_index();
        let req = CatalogOriginalParams {
            workspace_id: "demo".into(), visible_scopes: vec!["ws:demo".into()],
            path: Some("hold.pdf".into()), doc_id: None, verify_hash: None,
        };
        let reply = daemon.read_original(req.clone()).unwrap();
        assert!(reply.bytes_base64.is_some());
        let verify = CatalogOriginalParams {
            path: None, doc_id: Some(reply.file.doc_id), verify_hash: Some(reply.file.content_hash),
            ..req.clone()
        };
        assert!(daemon.read_original(verify.clone()).unwrap().bytes_base64.is_none());
        for invalid in [
            CatalogOriginalParams { visible_scopes: vec!["blog-public".into()], ..req.clone() },
            CatalogOriginalParams { path: Some("../config.yaml".into()), ..req.clone() },
            CatalogOriginalParams { doc_id: verify.doc_id.clone(), ..req.clone() },
            CatalogOriginalParams { verify_hash: Some("stale".into()), ..req.clone() },
        ] {
            assert!(daemon.read_original(invalid).is_err());
        }
        fs::write(temp.join("docs/hold.pdf"), vec![b'y'; 256]).unwrap();
        assert!(daemon.read_original(verify).is_err());
        daemon.set_workspace_activity(WorkspaceSetActivityParams {
            workspace_id: "demo".into(), frozen: Some(true), auto_update: None,
        }).unwrap();
        assert!(daemon.read_original(CatalogOriginalParams { path: Some("ready.md".into()), ..req }).is_err());
        release.send(()).unwrap();
    }

    #[test]
    fn freeze_and_quick_thaw_cannot_revive_old_parser_or_queued_work() {
        let (daemon, temp, release, wait) = paused_index();
        let old = daemon.workspaces.read().unwrap()["demo"].scan.clone();
        daemon.scan_workspace("demo", ScanMode::Full).unwrap();
        for frozen in [true, false] {
            daemon
                .set_workspace_activity(WorkspaceSetActivityParams {
                    workspace_id: "demo".into(),
                    frozen: Some(frozen),
                    auto_update: frozen.then_some(false),
                })
                .unwrap();
        }
        release.send(()).unwrap();
        wait_for_idle(&old);
        assert!(
            daemon
                .activities
                .snapshot()
                .jobs
                .iter()
                .all(|job| job.issue.is_none())
        );
        assert_eq!(daemon.catalog.list_pending_files("demo").unwrap().len(), 2);
        daemon
            .scan_workspace("demo", ScanMode::Incremental)
            .unwrap();
        wait.recv_timeout(Duration::from_secs(5)).unwrap();
        release.send(()).unwrap();
        wait_for_idle(&daemon.workspaces.read().unwrap()["demo"].scan);
        assert!(
            daemon
                .catalog
                .list_pending_files("demo")
                .unwrap()
                .is_empty()
        );
        drop(daemon);
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn pausing_automatic_indexing_preserves_a_queued_manual_refresh() {
        let (daemon, temp, release, wait) = paused_index();
        daemon
            .scan_workspace("demo", ScanMode::Incremental)
            .unwrap();
        daemon.scan_automatic("demo").unwrap();
        daemon
            .set_workspace_activity(WorkspaceSetActivityParams {
                workspace_id: "demo".into(),
                frozen: None,
                auto_update: Some(false),
            })
            .unwrap();
        release.send(()).unwrap();
        wait.recv_timeout(Duration::from_secs(5)).unwrap();
        assert_eq!(daemon.catalog.list_pending_files("demo").unwrap().len(), 1);
        release.send(()).unwrap();
        wait_for_idle(&daemon.workspaces.read().unwrap()["demo"].scan);
        assert!(
            daemon
                .catalog
                .list_pending_files("demo")
                .unwrap()
                .is_empty()
        );
        assert!(
            daemon
                .activities
                .snapshot()
                .jobs
                .iter()
                .all(|job| job.issue.is_none())
        );
        drop(daemon);
        fs::remove_dir_all(temp).unwrap();
    }

    #[test]
    fn overlapping_full_and_incremental_scans_drain_without_a_manual_rescan() {
        let (daemon, temp, release, _wait) = paused_index();
        let docs = temp.join("docs");
        let pending = || daemon.catalog.list_pending_files("demo").unwrap();
        assert_eq!(pending().len(), 1);
        let running = daemon.activities.snapshot().jobs;
        assert_eq!(running.len(), 1);
        assert!(running[0].finished_at.is_none());
        assert!(running[0].files_done < running[0].files_total);
        daemon.scan_workspace("demo", ScanMode::Full).unwrap();
        assert_eq!(pending().len(), 2);
        assert_eq!(daemon.activities.snapshot().jobs, running);
        fs::write(docs.join("late.md"), "late").unwrap();
        daemon
            .scan_workspace("demo", ScanMode::Incremental)
            .unwrap();
        release.send(()).unwrap();
        let queue = daemon.workspaces.read().unwrap()["demo"].scan.clone();
        wait_for_idle(&queue);
        assert!(pending().is_empty());
        drop(daemon);
        fs::remove_dir_all(temp).unwrap();
    }
}
