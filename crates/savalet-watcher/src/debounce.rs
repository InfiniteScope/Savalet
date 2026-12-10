//! 去抖聚合：把短时间内的密集文件事件合并成一次脏子树标记。
//!
//! 编辑器保存一个大文件时，操作系统可能连续产生多个事件；如果每个事件都触发
//! 扫描与索引，CPU 会被无意义地占满。这里以工作区为单位聚合，静默
//! `debounce` 后才发出一次事件；同时设置最大等待时间，防止持续写入导致永不刷新。

use crate::DirtySubtreeEvent;
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};

const MAX_DIRS_PER_WORKSPACE: usize = 256;

#[derive(Debug)]
struct PendingWorkspace {
    dirty_dirs: BTreeSet<String>,
    first_seen: Instant,
    last_event: Instant,
    whole_workspace: bool,
}

/// 去抖聚合器。时间由调用方传入，便于单测使用合成时钟。
#[derive(Debug)]
pub struct DebounceAggregator {
    debounce: Duration,
    max_delay: Duration,
    pending: BTreeMap<String, PendingWorkspace>,
}

impl DebounceAggregator {
    pub fn new(debounce: Duration) -> Self {
        let debounce = debounce.max(Duration::from_millis(50));
        Self {
            debounce,
            // 持续写入时最多等 10 个去抖窗口，避免事件永远不发。
            max_delay: debounce.saturating_mul(10),
            pending: BTreeMap::new(),
        }
    }

    pub fn debounce(&self) -> Duration {
        self.debounce
    }

    /// 记录某工作区的一批脏目录。
    pub fn record<I>(&mut self, workspace_id: &str, dirty_dirs: I, now: Instant)
    where
        I: IntoIterator<Item = String>,
    {
        let entry = self
            .pending
            .entry(workspace_id.to_string())
            .or_insert_with(|| PendingWorkspace {
                dirty_dirs: BTreeSet::new(),
                first_seen: now,
                last_event: now,
                whole_workspace: false,
            });

        for dir in dirty_dirs {
            if entry.whole_workspace {
                break;
            }
            if !dir.is_empty() {
                entry.dirty_dirs.insert(dir);
            }
            if entry.dirty_dirs.len() > MAX_DIRS_PER_WORKSPACE {
                entry.dirty_dirs.clear();
                entry.dirty_dirs.insert(".".to_string());
                entry.whole_workspace = true;
            }
        }
        entry.last_event = now;
    }

    pub(crate) fn remove(&mut self, workspace_id: &str) {
        self.pending.remove(workspace_id);
    }

    pub(crate) fn next_deadline(&self) -> Option<Instant> {
        self.pending.values().filter_map(|pending| {
            [
                pending.last_event.checked_add(self.debounce),
                pending.first_seen.checked_add(self.max_delay),
            ]
            .into_iter()
            .flatten()
            .min()
        }).min()
    }

    pub(crate) fn take_ready(&mut self, now: Instant) -> Option<DirtySubtreeEvent> {
        let workspace_id = self
            .pending
            .iter()
            .filter(|(_, pending)| {
                now.saturating_duration_since(pending.last_event) >= self.debounce
                    || now.saturating_duration_since(pending.first_seen) >= self.max_delay
            })
            .min_by_key(|(_, pending)| pending.first_seen)
            .map(|(id, _)| id.clone())?;
        let pending = self.pending.remove(&workspace_id)?;
        Some(DirtySubtreeEvent {
            workspace_id,
            dirty_rel_dirs: pending.dirty_dirs.into_iter().collect(),
        })
    }

    /// 取出所有已经静默足够久的聚合事件。
    pub fn poll(&mut self, now: Instant) -> Vec<DirtySubtreeEvent> {
        let mut due = Vec::new();
        let mut expired = Vec::new();

        for (workspace_id, pending) in &self.pending {
            let quiet_enough = now.saturating_duration_since(pending.last_event) >= self.debounce;
            let waited_too_long = now.saturating_duration_since(pending.first_seen) >= self.max_delay;
            if quiet_enough || waited_too_long {
                expired.push(workspace_id.clone());
            }
        }

        for workspace_id in expired {
            if let Some(pending) = self.pending.remove(&workspace_id) {
                if !pending.dirty_dirs.is_empty() {
                    due.push(DirtySubtreeEvent {
                        workspace_id,
                        dirty_rel_dirs: pending.dirty_dirs.into_iter().collect(),
                    });
                }
            }
        }

        due
    }

    /// 立即取出全部待发事件（停机或手动对账时使用）。
    pub fn flush(&mut self) -> Vec<DirtySubtreeEvent> {
        let pending = std::mem::take(&mut self.pending);
        pending
            .into_iter()
            .filter(|(_, pending)| !pending.dirty_dirs.is_empty())
            .map(|(workspace_id, pending)| DirtySubtreeEvent {
                workspace_id,
                dirty_rel_dirs: pending.dirty_dirs.into_iter().collect(),
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn emits_only_after_quiet_window() {
        let start = Instant::now();
        let mut aggregator = DebounceAggregator::new(Duration::from_millis(100));

        aggregator.record(
            "ws_blog",
            vec!["content/blog".to_string(), "content".to_string()],
            start,
        );

        assert!(aggregator
            .poll(start + Duration::from_millis(50))
            .is_empty());

        let events = aggregator.poll(start + Duration::from_millis(101));
        assert_eq!(events.len(), 1);
        assert_eq!(events[0].workspace_id, "ws_blog");
        assert_eq!(
            events[0].dirty_rel_dirs,
            vec!["content".to_string(), "content/blog".to_string()]
        );
    }

    #[test]
    fn continuous_events_do_not_postpone_forever() {
        let start = Instant::now();
        let mut aggregator = DebounceAggregator::new(Duration::from_millis(100));

        for step in 0..20 {
            aggregator.record(
                "ws",
                vec!["src".to_string()],
                start + Duration::from_millis(step * 40),
            );
        }

        // 最大等待 1s，合成时钟推进到 1s 后必须发出事件。
        let events = aggregator.poll(start + Duration::from_millis(1_000));
        assert_eq!(events.len(), 1);
    }

    #[test]
    fn flush_returns_all_workspaces() {
        let now = Instant::now();
        let mut aggregator = DebounceAggregator::new(Duration::from_millis(100));
        aggregator.record("ws_a", vec!["a".to_string()], now);
        aggregator.record("ws_b", vec!["b".to_string()], now);

        let events = aggregator.flush();
        assert_eq!(events.len(), 2);
        assert!(events.iter().any(|event| event.workspace_id == "ws_a"));
        assert!(events.iter().any(|event| event.workspace_id == "ws_b"));
    }
}
