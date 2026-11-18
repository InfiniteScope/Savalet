//! 原生文件监听与事件路径映射。
//!
//! 监听线程只负责“发现哪个工作区的哪个目录脏了”，不做扫描、不读文件内容。
//! 真正的扫描与索引由 `savaletd` 在收到事件后串行执行，避免监听回调里做重活。

use crate::debounce::DebounceAggregator;
use crate::{DirtySubtreeEvent, WatcherError};
use notify::{Config, Event, RecommendedWatcher, RecursiveMode, Watcher};
use savalet_security::{dirty_ancestors, normalize_relative_path, SecurityPolicy};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

/// 正在运行的监听器句柄。
pub struct WatcherHandle {
    events: Receiver<DirtySubtreeEvent>,
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
    watch_errors: Vec<String>,
}

impl WatcherHandle {
    /// 阻塞等待一个脏子树事件。
    pub fn recv(&self) -> Option<DirtySubtreeEvent> {
        self.events.recv().ok()
    }

    pub fn recv_timeout(&self, timeout: Duration) -> Result<DirtySubtreeEvent, RecvTimeoutError> {
        self.events.recv_timeout(timeout)
    }

    pub fn try_recv(&self) -> Result<DirtySubtreeEvent, mpsc::TryRecvError> {
        self.events.try_recv()
    }

    /// 启动阶段部分工作区监听失败的原因（工作区不存在、系统句柄不足等）。
    pub fn watch_errors(&self) -> &[String] {
        &self.watch_errors
    }

    /// 请求停止监听线程。
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Relaxed);
    }
}

impl Drop for WatcherHandle {
    fn drop(&mut self) {
        self.stop();
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// 启动原生文件监听。
///
/// 至少需要一个可监听的工作区根目录；部分工作区失败只记录在
/// `watch_errors` 中，不阻断其他工作区。监听失败时 `savaletd` 仍可通过
/// `workspace.scan` 手动或定期对账。
pub fn start_watcher(
    workspaces: Vec<savalet_security::WorkspaceRoot>,
    policy: Arc<SecurityPolicy>,
    debounce_ms: u64,
) -> Result<WatcherHandle, WatcherError> {
    let (raw_tx, raw_rx) = mpsc::channel::<notify::Result<Event>>();
    let mut watcher = RecommendedWatcher::new(
        move |result| {
            let _ = raw_tx.send(result);
        },
        Config::default(),
    )?;

    let mut roots: Vec<(String, PathBuf)> = Vec::new();
    let mut watch_errors = Vec::new();

    for workspace in workspaces {
        match std::fs::canonicalize(&workspace.root_path) {
            Ok(root) => match watcher.watch(&root, RecursiveMode::Recursive) {
                Ok(()) => roots.push((workspace.workspace_id, root)),
                Err(err) => watch_errors.push(format!(
                    "{}: 无法监听: {err}",
                    workspace.root_path.display()
                )),
            },
            Err(err) => watch_errors.push(format!(
                "{}: 无法规范化根目录: {err}",
                workspace.root_path.display()
            )),
        }
    }

    if roots.is_empty() {
        return Err(WatcherError::NoWorkspaces(watch_errors.join("; ")));
    }

    // 嵌套工作区时优先匹配更长的根路径。
    roots.sort_by_key(|(_, root)| std::cmp::Reverse(root.as_os_str().len()));

    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop);
    let (event_tx, events) = mpsc::channel();
    let debounce = Duration::from_millis(debounce_ms);

    let thread = thread::Builder::new()
        .name("savalet-watcher".to_string())
        .spawn(move || {
            run(
                watcher,
                raw_rx,
                roots,
                policy,
                debounce,
                thread_stop,
                event_tx,
            );
        })?;

    Ok(WatcherHandle {
        events,
        stop,
        thread: Some(thread),
        watch_errors,
    })
}

fn run(
    _watcher: RecommendedWatcher,
    raw_rx: Receiver<notify::Result<Event>>,
    roots: Vec<(String, PathBuf)>,
    policy: Arc<SecurityPolicy>,
    debounce: Duration,
    stop: Arc<AtomicBool>,
    event_tx: Sender<DirtySubtreeEvent>,
) {
    let mut aggregator = DebounceAggregator::new(debounce);
    let tick = aggregator.debounce().min(Duration::from_millis(100));

    while !stop.load(Ordering::Relaxed) {
        match raw_rx.recv_timeout(tick) {
            Ok(Ok(event)) => {
                let now = Instant::now();
                for path in event.paths {
                    record_event_path(&mut aggregator, &roots, &policy, &path, now);
                }
            }
            Ok(Err(_)) => {
                // 单个系统事件错误不终止监听；漏掉的事件由全量对账兜底。
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => break,
        }

        for event in aggregator.poll(Instant::now()) {
            if event_tx.send(event).is_err() {
                return;
            }
        }
    }

    for event in aggregator.flush() {
        let _ = event_tx.send(event);
    }
}

fn record_event_path(
    aggregator: &mut DebounceAggregator,
    roots: &[(String, PathBuf)],
    policy: &SecurityPolicy,
    path: &Path,
    now: Instant,
) {
    if let Some((workspace_id, dirty_dirs)) = map_event_path(roots, policy, path) {
        aggregator.record(&workspace_id, dirty_dirs, now);
    }
}

/// 把一个绝对事件路径映射为工作区与脏目录集合。
fn map_event_path(
    roots: &[(String, PathBuf)],
    policy: &SecurityPolicy,
    path: &Path,
) -> Option<(String, Vec<String>)> {
    for (workspace_id, root) in roots {
        let Ok(relative) = path.strip_prefix(root) else {
            continue;
        };
        let relative = relative.to_str()?;

        if relative.is_empty() {
            return Some((workspace_id.clone(), vec![".".to_string()]));
        }

        // 与扫描/读取使用同一套词法规则：忽略目录与敏感文件不产生脏事件。
        let Ok((_, normalized)) = normalize_relative_path(relative, policy) else {
            return None;
        };

        let mut dirty = dirty_ancestors(&normalized);
        if path.is_dir() {
            dirty.insert(0, normalized);
        }
        return Some((workspace_id.clone(), dirty));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicU64;
    use std::time::SystemTime;

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(tag: &str) -> Self {
            let unique = format!(
                "savalet-watcher-{tag}-{}-{}-{}",
                std::process::id(),
                SystemTime::now()
                    .duration_since(SystemTime::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            );
            let path = std::env::temp_dir().join(unique);
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    #[test]
    fn maps_event_to_dirty_ancestors_and_filters_ignored() {
        let temp = TempDir::new("map");
        let root = temp.path.join("workspace");
        std::fs::create_dir_all(&root).unwrap();
        let roots = vec![("ws".to_string(), root.clone())];
        let policy = SecurityPolicy::default();

        let (workspace_id, dirs) =
            map_event_path(&roots, &policy, &root.join("content/blog/post.md")).unwrap();
        assert_eq!(workspace_id, "ws");
        assert_eq!(
            dirs,
            vec![
                "content/blog".to_string(),
                "content".to_string(),
                ".".to_string()
            ]
        );

        assert!(map_event_path(&roots, &policy, &root.join(".git/config")).is_none());
        assert!(map_event_path(&roots, &policy, &root.join(".env")).is_none());
        assert!(map_event_path(&roots, &policy, &temp.path.join("outside.md")).is_none());
    }

    #[test]
    fn native_watcher_emits_debounced_event() {
        let temp = TempDir::new("native");
        let root = temp.path.join("workspace");
        std::fs::create_dir_all(root.join("content")).unwrap();

        let workspace = savalet_security::WorkspaceRoot {
            workspace_id: "ws_watch".to_string(),
            root_path: root.clone(),
            visibility: "blog-public".to_string(),
        };

        let handle = start_watcher(
            vec![workspace],
            Arc::new(SecurityPolicy::default()),
            100,
        )
        .unwrap();

        std::fs::write(root.join("content/post.md"), "# post\n").unwrap();

        let event = handle
            .recv_timeout(Duration::from_secs(10))
            .expect("应在超时前收到文件变更事件");
        assert_eq!(event.workspace_id, "ws_watch");
        assert!(event
            .dirty_rel_dirs
            .iter()
            .any(|dir| dir == "content" || dir == "."));
    }
}
