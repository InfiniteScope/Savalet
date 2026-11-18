//! Savalet 文件系统监听与对账模块（`savalet-watcher`）。
//!
//! 职责边界：
//! - 接收 OS 文件变更事件并做去抖（debounce）；
//! - 仅标记受影响目录及祖先为脏子树（dirty subtree），不直接触发全站大模型总结；
//! - 提供周期性全量对账接口防止漏事件。

use savalet_security::WorkspaceRoot;
use std::path::PathBuf;

/// 脏子树更新事件（交由控制面按需重编译目录画像）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DirtySubtreeEvent {
    pub workspace_id: String,
    pub dirty_rel_dirs: Vec<String>,
}

/// 监听配置骨架。
#[derive(Debug, Clone)]
pub struct WatcherConfig {
    pub debounce_ms: u64,
    pub reconcile_interval_secs: u64,
    pub workspaces: Vec<WorkspaceRoot>,
}

/// 提取某相对文件路径受影响的目录及其所有祖先目录（用于 dirty subtree 失效传播）。
pub fn affected_ancestors(rel_path: &str) -> Vec<String> {
    let mut dirs = Vec::new();
    let mut current = PathBuf::from(rel_path);
    while let Some(parent) = current.parent() {
        let normalized = parent.to_string_lossy().replace('\\', "/");
        if normalized.is_empty() || normalized == "." {
            dirs.push(".".to_string());
            break;
        }
        dirs.push(normalized);
        current = parent.to_path_buf();
    }
    if dirs.is_empty() {
        dirs.push(".".to_string());
    }
    dirs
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
