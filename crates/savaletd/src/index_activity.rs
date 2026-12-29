//! Ephemeral, content-free progress for the local owner's desktop. Polling
//! this registry never waits for a scan lock, an embedding call or SQLite.
use savalet_catalog::now_iso;
use savalet_protocol::{IndexActivity, IndexJob, IndexJobIssue};
use std::collections::{BTreeMap, VecDeque};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

const RECENT_LIMIT: usize = 16;

#[derive(Clone, Default)]
pub(super) struct IndexActivities(Arc<Mutex<Registry>>);

#[derive(Default)]
struct Registry {
    next: u64,
    active: BTreeMap<u64, IndexJob>,
    recent: VecDeque<(Instant, IndexJob)>,
}

pub(super) struct Activity {
    registry: IndexActivities,
    id: u64,
    start: Instant,
}

impl IndexActivities {
    fn lock(&self) -> MutexGuard<'_, Registry> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn begin(&self) -> Activity {
        let mut state = self.lock();
        state.next += 1;
        let id = state.next;
        let job = IndexJob {
            id,
            started_at: now_iso(),
            finished_at: None,
            files_done: 0,
            files_total: 0,
            embedding: false,
            chunks_done: 0,
            chunks_total: 0,
            issue: None,
        };
        state.active.insert(id, job);
        Activity {
            registry: self.clone(),
            id,
            start: Instant::now(),
        }
    }

    pub fn snapshot(&self) -> IndexActivity {
        let mut state = self.lock();
        state.recent.retain(|(when, row)| {
            when.elapsed() < Duration::from_secs(if row.issue.is_some() { 60 } else { 15 })
        });
        let jobs = state
            .active
            .values()
            .chain(state.recent.iter().map(|(_, row)| row))
            .cloned()
            .collect();
        IndexActivity { jobs }
    }
}

impl Activity {
    fn update(&self, change: impl FnOnce(&mut IndexJob)) {
        if let Some(row) = self.registry.lock().active.get_mut(&self.id) {
            change(row);
        }
    }

    pub fn set_total(&self, total: usize) {
        self.update(|job| job.files_total = total as u64);
    }

    pub fn file_processed(&self, failed: bool) {
        self.update(|job| {
            job.files_done += 1;
            job.chunks_done = 0;
            job.chunks_total = 0;
            if failed {
                job.issue = Some(IndexJobIssue::FailedFiles);
            }
        });
    }

    pub fn embedding(&self, done: usize, total: usize, incomplete: bool) {
        self.update(|job| {
            job.embedding = true;
            job.chunks_done = done as u64;
            job.chunks_total = total as u64;
            if incomplete && job.issue.is_none() {
                job.issue = Some(IndexJobIssue::IncompleteVectors);
            }
        });
    }

    // A scan that handed its work to another owner is not a finished import.
    pub fn discard(&self) {
        self.registry.lock().active.remove(&self.id);
    }
}

impl Drop for Activity {
    fn drop(&mut self) {
        let mut state = self.registry.lock();
        let Some(mut job) = state.active.remove(&self.id) else {
            return;
        };
        if job.files_total == 0 || job.files_done < job.files_total || std::thread::panicking() {
            job.issue = Some(IndexJobIssue::FailedFiles);
        }
        // Skip successful short-lived watcher updates. Never leave a
        // dropped/panicking worker visible as an indefinitely running job.
        if job.issue.is_none() && self.start.elapsed() < Duration::from_millis(300) {
            return;
        }
        job.finished_at = Some(now_iso());
        state.recent.push_front((Instant::now(), job));
        state.recent.truncate(RECENT_LIMIT);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tracks_overlapping_batches_without_exposing_identifiers() {
        let tasks = IndexActivities::default();
        let mut a = tasks.begin();
        a.start -= Duration::from_secs(1);
        a.set_total(2);
        let b = tasks.begin();
        b.set_total(7);
        a.embedding(16, 30, false);
        b.file_processed(false);
        let active = tasks.snapshot();
        assert_eq!(active.jobs.len(), 2);
        assert_eq!(active.jobs[0].chunks_done, 16);
        assert_eq!(active.jobs[1].files_done, 1);
        assert_ne!(active.jobs[0].id, active.jobs[1].id);
        assert!(!active.jobs[1].embedding);
        a.file_processed(false);
        assert_eq!(tasks.snapshot().jobs[0].chunks_total, 0);
        a.file_processed(false);
        drop(a);
        drop(b);
        let rows = tasks.snapshot().jobs;
        assert_eq!(rows[0].issue, Some(IndexJobIssue::FailedFiles));
        assert!(rows.iter().all(|row| row.finished_at.is_some()));
        assert_eq!(rows[1].issue, None);
        assert_eq!(rows[1].files_done, 2);
        assert!(rows[1].embedding);
        for (when, _) in tasks.lock().recent.iter_mut() {
            *when -= Duration::from_secs(16);
        }
        assert_eq!(tasks.snapshot().jobs.len(), 1);
        tasks.lock().recent[0].0 -= Duration::from_secs(60);
        assert!(tasks.snapshot().jobs.is_empty());
    }

    #[test]
    fn vector_gaps_are_not_silently_reported_as_success() {
        let tasks = IndexActivities::default();
        tasks.begin().discard();
        assert!(tasks.snapshot().jobs.is_empty());
        for _ in 0..50 {
            let job = tasks.begin();
            job.set_total(1);
            job.embedding(0, 10, true);
            job.file_processed(false);
        }
        let rows = tasks.snapshot().jobs;
        assert_eq!(rows.len(), RECENT_LIMIT);
        assert_eq!(rows[0].issue, Some(IndexJobIssue::IncompleteVectors));
    }
}
