//! 受控目录遍历。
//!
//! 扫描与单次读取使用同一套 `SecurityPolicy` 与词法规范化规则，
//! 避免出现“扫描能收录、读取却被拒绝”或反过来的不一致。
//! 扫描全程不跟随软链接：软链接可能指向工作区外，也可能形成环；
//! 首版工作区不需要软链接内容，跳过是最稳的默认选择。

use crate::path::{canonical_workspace_root, normalize_relative_path, WorkspaceRoot};
use crate::policy::SecurityPolicy;
use crate::SecurityError;
use std::path::PathBuf;
use std::time::SystemTime;
use walkdir::WalkDir;

/// 扫描得到的一个普通文件。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceFile {
    /// 相对工作区根目录、使用 `/` 分隔的路径。
    pub rel_path: String,
    /// 已规范化的绝对路径。
    pub abs_path: PathBuf,
    pub size_bytes: u64,
    pub modified: Option<SystemTime>,
}

impl SecurityPolicy {
    /// 遍历工作区内的普通文件。
    ///
    /// 行为约定：
    /// - 不跟随软链接；
    /// - 跳过 `ignored_dirs` 与敏感文件名；
    /// - 单个文件元数据读取失败时跳过该文件，不中断整个扫描；
    /// - 根目录不可用时返回错误，调用方必须当作失败处理。
    pub fn walk_workspace(
        &self,
        workspace: &WorkspaceRoot,
    ) -> Result<Vec<WorkspaceFile>, SecurityError> {
        let root = canonical_workspace_root(workspace)?;
        let mut files = Vec::new();

        let walker = WalkDir::new(&root)
            .follow_links(false)
            .sort_by_file_name()
            .into_iter()
            .filter_entry(|entry| {
                if entry.depth() == 0 {
                    return true;
                }
                let file_type = entry.file_type();
                if file_type.is_symlink() {
                    return false;
                }
                if file_type.is_dir() {
                    return entry
                        .file_name()
                        .to_str()
                        .map(|name| !self.is_ignored_dir(name))
                        .unwrap_or(false);
                }
                true
            });

        for entry in walker {
            let entry = match entry {
                Ok(entry) => entry,
                Err(_) => continue,
            };
            if !entry.file_type().is_file() {
                continue;
            }
            if let Some(name) = entry.file_name().to_str() {
                // 跳过 Office 临时锁文件（~$...）与 macOS AppleDouble 元数据（._...），避免无意义占满索引队列。
                if name.starts_with("~$") || name.starts_with("._") {
                    continue;
                }
            }

            let Ok(raw_rel) = entry.path().strip_prefix(&root) else {
                continue;
            };
            let Some(raw_rel) = raw_rel.to_str() else {
                continue;
            };

            // 复用单次读取的规范化规则：忽略目录、敏感文件、特殊文件名一律不收录。
            let Ok((_, rel_path)) = normalize_relative_path(raw_rel, self) else {
                continue;
            };

            // 第二道防线：真实路径必须仍在工作区内。
            let Ok(canonical) = std::fs::canonicalize(entry.path()) else {
                continue;
            };
            if !canonical.starts_with(&root) || !canonical.is_file() {
                continue;
            }

            let metadata = match entry.metadata() {
                Ok(metadata) => metadata,
                Err(_) => continue,
            };

            files.push(WorkspaceFile {
                rel_path,
                abs_path: canonical,
                size_bytes: metadata.len(),
                modified: metadata.modified().ok(),
            });
        }

        Ok(files)
    }
}
