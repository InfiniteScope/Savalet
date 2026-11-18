//! Savalet 文件系统监听与对账模块（`savalet-watcher`）。
//!
//! 职责边界：
//! - 接收 OS 文件变更事件并做去抖（debounce）；
//! - 只标记受影响目录及其祖先为脏子树，不直接触发全站重算；
//! - 提供“手动全量对账”所需的语义：`savaletd` 的 `workspace.scan`
//!   使用 `mode: "full"` 即可在重启或漏事件后把索引与磁盘重新对齐。

mod debounce;
mod native;

pub use debounce::DebounceAggregator;
pub use native::{start_watcher, WatcherHandle};

use savalet_security::WorkspaceRoot;
use thiserror::Error;

/// 脏子树更新事件（交由控制面按需重编译目录画像）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirtySubtreeEvent {
    pub workspace_id: String,
    pub dirty_rel_dirs: Vec<String>,
}

/// 监听配置。
#[derive(Debug, Clone)]
pub struct WatcherConfig {
    pub debounce_ms: u64,
    /// 周期对账间隔；0 表示关闭自动对账，仍可用 IPC 手动触发 full 扫描。
    pub reconcile_interval_secs: u64,
    pub workspaces: Vec<WorkspaceRoot>,
}

/// 提取某相对文件路径受影响的目录及其所有祖先目录（用于 dirty subtree 失效传播）。
pub fn affected_ancestors(rel_path: &str) -> Vec<String> {
    savalet_security::dirty_ancestors(rel_path)
}

/// 监听器启动错误。
#[derive(Debug, Error)]
pub enum WatcherError {
    #[error("文件监听错误: {0}")]
    Notify(#[from] notify::Error),
    #[error("IO 错误: {0}")]
    Io(#[from] std::io::Error),
    #[error("没有可监听的工作区根目录: {0}")]
    NoWorkspaces(String),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computes_dirty_ancestors_bottom_up() {
        let dirs = affected_ancestors("content/blog/algo/tarjan.md");
        assert_eq!(dirs, vec!["content/blog/algo", "content/blog", "content", "."]);
    }
}
