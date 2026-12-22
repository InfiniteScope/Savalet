//! Wake the supervised workbench on changes to explicitly selected sources.
//! No transcripts, paths or file contents cross the private control pipe.
#[cfg(test)]
mod tests;
use super::Runner;
use notify::{Config, RecommendedWatcher, RecursiveMode, Watcher};
use savalet_protocol::{AgentHistorySource as Source, RuntimeRequest};
use savalet_security::path_is_still_canonical;
use std::{
    collections::{BTreeMap, BTreeSet, hash_map::DefaultHasher},
    fs,
    hash::{Hash, Hasher},
    path::{Component, Path, PathBuf},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
        mpsc::{Receiver, RecvTimeoutError, Sender},
    },
    time::{Duration, Instant, SystemTime},
};

const DEBOUNCE: Duration = Duration::from_millis(220);
const RECONCILE: Duration = Duration::from_secs(180);

pub(super) enum Signal {
    Watch(u64, BTreeSet<Source>),
    Sleeping(u64),
    Changed(Source),
    Stop,
}

pub(super) fn parse_sources(json: &str) -> BTreeSet<Source> {
    if json.len() > 1024 {
        return BTreeSet::new();
    }
    serde_json::from_str(json).unwrap_or_default()
}

// Patterns match one component at a time. They only select wake hints.
// The reader still enforces its own exact layout, permissions and time limits.
struct Layout {
    folder: &'static str,
    dirs: Vec<regex::Regex>,
    file: regex::Regex,
}

fn layout(source: Source) -> &'static Layout {
    use Source::*;
    const PROJECT: &str = r"[^./\\:\x00][^/\\:\x00]{0,254}";
    const UUID: &str = r"(?i:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})";
    macro_rules! spec {
        ($folder:literal, [$($dir:expr),*], $file:expr) => {{
            static LAYOUT: std::sync::LazyLock<Layout> = std::sync::LazyLock::new(|| {
                let pattern = |s: &str| regex::Regex::new(&format!("^(?:{s})$")).unwrap();
                Layout {
                    folder: $folder,
                    dirs: vec![$(pattern($dir)),*],
                    file: pattern($file),
                }
            });
            &*LAYOUT
        }}
    }
    match source {
        Codex => spec!(
            ".codex/sessions",
            [r"[0-9]{4}", r"[0-9]{2}", r"[0-9]{2}"],
            r"rollout-.*\.jsonl"
        ),
        Opencode => spec!(
            ".local/share/opencode",
            [],
            r"opencode\.db(?:-wal|-journal)?"
        ),
        Dsh => spec!(".dsh/sessions", [".+", ".+"], r"session\.v4\.jsonl\.zstd"),
        Claude => spec!(".claude/projects", [".+"], r".*\.jsonl"),
        Antigravity => spec!(
            ".gemini/antigravity/brain",
            [UUID, r"\.system_generated", "logs"],
            r"transcript\.jsonl"
        ),
        AntigravityCli => spec!(
            ".gemini/antigravity-cli/brain",
            [UUID, r"\.system_generated", "logs"],
            r"transcript\.jsonl"
        ),
        WorkbuddyHistory => spec!(".workbuddy/projects", [PROJECT], &format!(r"{UUID}\.jsonl")),
        QoderHistory => spec!(
            ".qoder/projects",
            [PROJECT, "transcript"],
            &format!(r"{UUID}\.jsonl")
        ),
        GeminiCli => spec!(
            ".gemini/tmp",
            [PROJECT, "chats"],
            r"session-[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}-[0-9]{2}-(?:[0-9]+-)?[a-zA-Z0-9_-]{1,8}\.jsonl?"
        ),
        QwenCode => spec!(
            ".qwen/projects",
            [PROJECT, "chats"],
            &format!(r"{UUID}\.jsonl")
        ),
        KimiCode => spec!(
            ".kimi-code/sessions",
            [PROJECT, &format!("(?:session_)?{UUID}"), "agents", "main"],
            r"wire\.jsonl"
        ),
        CopilotCli => spec!(".copilot/session-state", [UUID], r"events\.jsonl"),
        Cline => spec!(
            ".cline/data/sessions",
            ["[a-zA-Z0-9_-]{1,128}"],
            r"[a-zA-Z0-9_-]{1,128}(?:\.messages)?\.json"
        ),
        RooCode => spec!(
            ".vscode-mock/global-storage/tasks",
            [UUID],
            r"(?:ui_messages|history_item)\.json"
        ),
    }
}

impl Layout {
    fn accepts(&self, relative: &Path) -> bool {
        let mut parts = relative.components();
        let mut next = || match parts.next()? {
            Component::Normal(name) => name.to_str(),
            _ => None,
        };
        let dirs = if self.accepts_inline() && relative.components().count() == 2 {
            &self.dirs[..1]
        } else {
            self.dirs.as_slice()
        };
        dirs.iter().all(|p| next().is_some_and(|n| p.is_match(n)))
            && next().is_some_and(|n| self.file.is_match(n))
            && parts.next().is_none()
    }

    fn accepts_inline(&self) -> bool {
        self.folder == ".qoder/projects"
    }
    fn roots(&self, home: &Path) -> Vec<PathBuf> {
        let other = match self.folder {
            ".workbuddy/projects" => Some(".workbuddy-ai/projects"),
            ".qoder/projects" => Some(".qoder-cn/projects"),
            _ => None,
        };
        std::iter::once(self.folder)
            .chain(other)
            .filter_map(|folder| Self::directory(home, folder))
            .collect()
    }
    fn directory(home: &Path, folder: &str) -> Option<PathBuf> {
        let mut path = home.to_owned();
        for name in folder.split('/') {
            path.push(name);
            if !real_directory(&path) {
                return None;
            }
        }
        Some(path)
    }
}

fn real_directory(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| m.is_dir() && !m.is_symlink())
        && path_is_still_canonical(path)
}

fn relevant(source: Source, root: &Path, event: &notify::Result<notify::Event>) -> bool {
    let Ok(event) = event else { return true };
    if event.need_rescan() {
        return true;
    }
    if event.kind.is_access() || event.kind.is_remove() {
        return false;
    }
    event.paths.iter().any(|path| {
        if !path
            .strip_prefix(root)
            .is_ok_and(|r| layout(source).accepts(r))
        {
            return false;
        }
        // A read-only SQLite connection can create an empty WAL. Do not
        // turn that into a wake loop when checking the database.
        source != Source::Opencode
            || fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() != 0)
    })
}

// Best-effort recovery from missing directories, dropped native events and
// denied OS watcher resources. No content reads and no unbounded tree walk.
fn stamp(root: &Path, layout: &Layout) -> (u64, Option<SystemTime>) {
    let mut remaining = 8192;
    let mut todo = vec![(root.to_owned(), 0)];
    let mut stamp = 0;
    let mut newest = None;
    while let Some((dir, depth)) = todo.pop() {
        if remaining == 0 {
            break;
        }
        if !real_directory(&dir) {
            continue;
        }
        let Ok(entries) = fs::read_dir(dir) else {
            continue;
        };
        for entry in entries.take(remaining).flatten() {
            remaining -= 1;
            let name = entry.file_name();
            let Some(name) = name.to_str() else { continue };
            if let Some(pattern) = layout.dirs.get(depth) {
                if pattern.is_match(name) && entry.file_type().is_ok_and(|t| t.is_dir()) {
                    todo.push((entry.path(), depth + 1));
                }
            }
            if (depth == layout.dirs.len() || (depth == 1 && layout.accepts_inline()))
                && layout.file.is_match(name)
                && let Ok(meta) = entry.metadata()
                && meta.is_file()
                && meta.len() > 0
            {
                let mut hasher = DefaultHasher::new();
                let modified = meta.modified().ok();
                newest = newest.max(modified);
                (entry.path(), meta.len(), modified).hash(&mut hasher);
                stamp ^= hasher.finish();
            }
        }
    }
    (stamp, newest)
}

#[derive(Default)]
struct SourceWatch {
    watcher: Option<RecommendedWatcher>,
    queued: Arc<AtomicBool>,
    previous: Option<u64>,
    due: Option<Instant>,
    delivered: Option<(Instant, SystemTime)>,
    roots: Vec<(PathBuf, Option<SystemTime>)>,
}

impl SourceWatch {
    fn mark(&mut self) {
        // Fixed windows coalesce bursts without starving a streaming session.
        self.due.get_or_insert_with(|| Instant::now() + DEBOUNCE);
    }

    fn reconcile(&mut self, home: &Path, client: Source, tx: &Sender<Signal>, initial: bool) {
        let layout = layout(client);
        let roots = layout.roots(home);
        let current_roots = roots
            .iter()
            .map(|path| {
                (
                    path.clone(),
                    fs::symlink_metadata(path).and_then(|m| m.created()).ok(),
                )
            })
            .collect::<Vec<_>>();
        if current_roots != self.roots {
            self.watcher = None;
            self.roots = current_roots;
        }
        if roots.is_empty() {
            self.previous = None;
            return;
        }
        if self.watcher.is_none() {
            let paths = roots.clone();
            let queued = self.queued.clone();
            let tx = tx.clone();
            let mode = if layout.dirs.is_empty() {
                RecursiveMode::NonRecursive
            } else {
                RecursiveMode::Recursive
            };
            let callback = move |result| {
                if queued.load(Ordering::Acquire)
                    || !paths.iter().any(|path| relevant(client, path, &result))
                {
                    return;
                }
                if !queued.swap(true, Ordering::AcqRel) {
                    let _ = tx.send(Signal::Changed(client));
                }
            };
            let config = Config::default().with_follow_symlinks(false);
            if let Ok(mut watcher) = RecommendedWatcher::new(callback, config)
                && roots.iter().all(|root| watcher.watch(root, mode).is_ok())
            {
                self.watcher = Some(watcher);
            }
        }
        let (current, newest) = roots
            .iter()
            .map(|root| stamp(root, layout))
            .fold((0u64, None), |(stamp, time), (hash, updated)| {
                (stamp ^ hash, time.max(updated))
            });
        // Do not wake a sleeping workbench twice for a single write.
        let delivered = self.delivered.filter(|(at, _)| at.elapsed() < RECONCILE);
        if !initial
            && self.previous != Some(current)
            && current != 0
            && (self.previous.is_none()
                || newest.is_none()
                || delivered.is_none_or(|(_, wall)| newest > Some(wall)))
        {
            self.mark();
        }
        self.previous = Some(current);
    }
}

pub(super) fn monitor(home: PathBuf, runner: Weak<Runner>, events: Receiver<Signal>) {
    let mut sources = BTreeMap::<Source, SourceWatch>::new();
    let mut next_check = Instant::now() + RECONCILE;
    loop {
        let signal = if sources.is_empty() {
            next_check = Instant::now() + RECONCILE;
            events.recv().map_err(|_| RecvTimeoutError::Disconnected)
        } else {
            let until = sources
                .values()
                .filter_map(|s| s.due)
                .min()
                .unwrap_or(next_check);
            events.recv_timeout(
                until
                    .min(next_check)
                    .saturating_duration_since(Instant::now()),
            )
        };
        let Some(host) = runner.upgrade() else { break };
        let Some(tx) = &host.history else { break };
        let generation = host.generation.load(Ordering::Acquire);
        match signal {
            Ok(Signal::Watch(epoch, selected)) if epoch == generation => {
                sources.retain(|client, _| selected.contains(client));
                for client in selected {
                    sources.entry(client).or_insert_with(|| {
                        let mut watch = SourceWatch::default();
                        watch.reconcile(&home, client, tx, true);
                        watch
                    });
                }
            }
            Ok(Signal::Sleeping(epoch)) if epoch == generation => {
                // The last write may have reached stdin after the child's idle
                // check. Re-arm only events in that short transition window.
                for source in sources.values_mut() {
                    if source
                        .delivered
                        .is_some_and(|(t, _)| t.elapsed() < Duration::from_secs(1))
                    {
                        source.mark();
                    }
                }
            }
            Ok(Signal::Changed(client)) => {
                if let Some(source) = sources.get_mut(&client) {
                    source.mark();
                }
            }
            Err(RecvTimeoutError::Disconnected) | Ok(Signal::Stop) => break,
            _ => {}
        }
        if Instant::now() >= next_check {
            for (&client, watch) in &mut sources {
                watch.reconcile(&home, client, tx, false);
            }
            next_check = Instant::now() + RECONCILE;
        }
        for (&client, watch) in &mut sources {
            if watch.due.is_some_and(|at| at <= Instant::now()) {
                watch.due = None;
                watch.queued.store(false, Ordering::Release);
                if layout(client).roots(&home).is_empty() {
                    watch.watcher = None;
                    continue;
                }
                let sent = (Instant::now(), SystemTime::now());
                match host.control(&RuntimeRequest::Wake, Some(client)) {
                    Ok(_) => watch.delivered = Some(sent),
                    Err("RUNTIME_EXITING") => watch.mark(),
                    // Retry on a new change or a new check, not on a timer
                    // which could repeatedly launch a broken workbench.
                    Err(_) => {}
                }
            }
        }
    }
}
