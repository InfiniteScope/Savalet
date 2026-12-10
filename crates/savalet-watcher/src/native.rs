//! 原生文件监听与事件路径映射。
//!
//! 监听线程只负责“发现哪个工作区的哪个目录脏了”，不做扫描、不读文件内容。
//! 真正的扫描与索引由 `savaletd` 在收到事件后串行执行，避免监听回调里做重活。

use crate::debounce::DebounceAggregator;
use crate::{DirtySubtreeEvent, WatcherError};
use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use savalet_security::{
    canonical_workspace_root, dirty_ancestors, normalize_relative_path, SecurityPolicy,
    WorkspaceRoot,
};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::mpsc::{RecvTimeoutError, TryRecvError};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

struct Events {
    roots: BTreeMap<String, PathBuf>,
    pending: DebounceAggregator,
    stopped: bool,
}

/// Native watches and the coalesced backlog consumed by the scan thread.
pub struct WatcherHandle {
    watcher: Mutex<RecommendedWatcher>,
    events: Arc<(Mutex<Events>, Condvar)>,
    watch_errors: Vec<String>,
}

impl WatcherHandle {
    pub fn register(&self, workspace: &WorkspaceRoot) -> Result<(), WatcherError> {
        let root = canonical_workspace_root(workspace)
            .map_err(|err| notify::Error::generic(&err.to_string()))?;
        let mut watcher = self.watcher.lock().unwrap();
        let (lock, _) = &*self.events;
        let needs_watch = {
            let events = lock.lock().unwrap();
            if events.roots.get(&workspace.workspace_id) == Some(&root) {
                return Ok(());
            }
            !events.roots.values().any(|path| *path == root)
        };
        let result = if needs_watch {
            watcher.watch(&root, RecursiveMode::Recursive)
        } else {
            Ok(())
        };
        let old_root = {
            let mut events = lock.lock().unwrap();
            events.pending.remove(&workspace.workspace_id);
            let old = events.roots.remove(&workspace.workspace_id);
            if result.is_ok() {
                events.roots.insert(workspace.workspace_id.clone(), root);
            }
            old.filter(|path| !events.roots.values().any(|other| other == path))
        };
        if let Some(path) = old_root {
            watcher.unwatch(&path)?;
        }
        result.map_err(Into::into)
    }

    pub fn unregister(&self, workspace_id: &str) -> Result<(), WatcherError> {
        let mut watcher = self.watcher.lock().unwrap();
        let (lock, _) = &*self.events;
        let old_root = {
            let mut events = lock.lock().unwrap();
            events.pending.remove(workspace_id);
            let old = events.roots.remove(workspace_id);
            old.filter(|path| !events.roots.values().any(|other| other == path))
        };
        if let Some(path) = old_root {
            watcher.unwatch(&path)?;
        }
        Ok(())
    }

    pub fn recv(&self) -> Option<DirtySubtreeEvent> {
        self.wait_for_event(None).ok()
    }

    pub fn recv_timeout(&self, timeout: Duration) -> Result<DirtySubtreeEvent, RecvTimeoutError> {
        self.wait_for_event(Instant::now().checked_add(timeout))
    }

    pub fn try_recv(&self) -> Result<DirtySubtreeEvent, TryRecvError> {
        self.recv_timeout(Duration::ZERO).map_err(|err| match err {
            RecvTimeoutError::Timeout => TryRecvError::Empty,
            RecvTimeoutError::Disconnected => TryRecvError::Disconnected,
        })
    }

    fn wait_for_event(
        &self,
        deadline: Option<Instant>,
    ) -> Result<DirtySubtreeEvent, RecvTimeoutError> {
        let (lock, wake) = &*self.events;
        let mut events = lock.lock().unwrap();
        loop {
            if events.stopped {
                return Err(RecvTimeoutError::Disconnected);
            }
            let now = Instant::now();
            if let Some(event) = events.pending.take_ready(now) {
                return Ok(event);
            }
            if deadline.is_some_and(|end| now >= end) {
                return Err(RecvTimeoutError::Timeout);
            }
            let next_wake = deadline
                .into_iter()
                .chain(events.pending.next_deadline())
                .min();
            events = match next_wake {
                Some(end) => wake
                    .wait_timeout(events, end.saturating_duration_since(now))
                    .unwrap()
                    .0,
                None => wake.wait(events).unwrap(),
            };
        }
    }

    pub fn watch_errors(&self) -> &[String] {
        &self.watch_errors
    }

    pub fn stop(&self) {
        let (lock, wake) = &*self.events;
        lock.lock().unwrap().stopped = true;
        wake.notify_all();
    }
}

pub fn start_watcher(
    workspaces: Vec<WorkspaceRoot>,
    policy: Arc<SecurityPolicy>,
    debounce_ms: u64,
) -> Result<WatcherHandle, WatcherError> {
    let events = Arc::new((
        Mutex::new(Events {
            roots: BTreeMap::new(),
            pending: DebounceAggregator::new(Duration::from_millis(debounce_ms)),
            stopped: false,
        }),
        Condvar::new(),
    ));
    let callback_events = Arc::clone(&events);
    let watcher = RecommendedWatcher::new(
        move |result: notify::Result<Event>| {
            let (lock, wake) = &*callback_events;
            let mut events = lock.lock().unwrap();
            let Events { roots, pending, stopped } = &mut *events;
            if *stopped {
                return;
            }

            let now = Instant::now();
            match result {
                Ok(event) if !event.need_rescan() => {
                    if matches!(event.kind, EventKind::Access(_)) {
                        return;
                    }
                    for path in event.paths {
                        for (id, root) in roots.iter() {
                            if let Some(dirs) = map_event_path(root, &policy, &path) {
                                pending.record(id, dirs, now);
                            }
                        }
                    }
                }
                _ => {
                    for id in roots.keys() {
                        pending.record(id, [".".to_string()], now);
                    }
                }
            }
            wake.notify_one();
        },
        Config::default(),
    )?;

    let mut handle = WatcherHandle {
        watcher: Mutex::new(watcher),
        events,
        watch_errors: Vec::new(),
    };
    for workspace in workspaces {
        if let Err(err) = handle.register(&workspace) {
            handle.watch_errors.push(format!("{}: {err}", workspace.root_path.display()));
        }
    }
    Ok(handle)
}

fn map_event_path(root: &Path, policy: &SecurityPolicy, path: &Path) -> Option<Vec<String>> {
    let relative = path.strip_prefix(root).ok()?.to_str()?;
    if relative.is_empty() {
        return Some(vec![".".to_string()]);
    }
    let (_, normalized) = normalize_relative_path(relative, policy).ok()?;
    let mut dirty = dirty_ancestors(&normalized);
    if path.is_dir() {
        dirty.insert(0, normalized);
    }
    Some(dirty)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};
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
        let policy = SecurityPolicy::default();

        let dirs = map_event_path(&root, &policy, &root.join("content/blog/post.md")).unwrap();
        assert_eq!(
            dirs,
            vec![
                "content/blog".to_string(),
                "content".to_string(),
                ".".to_string()
            ]
        );

        assert!(map_event_path(&root, &policy, &root.join(".git/config")).is_none());
        assert!(map_event_path(&root, &policy, &root.join(".env")).is_none());
        assert!(map_event_path(&root, &policy, &temp.path.join("outside.md")).is_none());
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

        let handle = start_watcher(vec![], Arc::new(SecurityPolicy::default()), 100).unwrap();
        handle.register(&workspace).unwrap();

        std::fs::write(root.join("content/post.md"), "# post\n").unwrap();

        let event = handle
            .recv_timeout(Duration::from_secs(10))
            .expect("应在超时前收到文件变更事件");
        assert_eq!(event.workspace_id, "ws_watch");
        assert!(event
            .dirty_rel_dirs
            .iter()
            .any(|dir| dir == "content" || dir == "."));

        handle.unregister(&workspace.workspace_id).unwrap();
        std::fs::write(root.join("content/after-removal.md"), "# removed\n").unwrap();
        assert_eq!(handle.recv_timeout(Duration::from_millis(350)), Err(RecvTimeoutError::Timeout));
    }
}
