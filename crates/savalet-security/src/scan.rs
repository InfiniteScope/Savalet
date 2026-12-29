//! 受控目录遍历。
//!
//! 扫描与单次读取使用同一套 `SecurityPolicy` 与词法规范化规则，
//! 避免出现“扫描能收录、读取却被拒绝”或反过来的不一致。
//! 扫描全程不跟随软链接：软链接可能指向工作区外，也可能形成环；
//! 首版工作区不需要软链接内容，跳过是最稳的默认选择。

use crate::path::{
    canonical_workspace_root, deny, normalize_relative_path, path_is_still_canonical, scope_allowed,
    PathCheckOutcome, WorkspaceRoot,
};
use crate::policy::SecurityPolicy;
use crate::SecurityError;
use savalet_protocol::{
    PolicyReasonCode, WorkspaceDirEntry, WorkspaceDirEntryKind, WorkspaceListDirResult,
};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};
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

pub struct WorkspaceWalk {
    pub files: Vec<WorkspaceFile>,
    /// Slash-separated prefixes. A dot covers the entire workspace.
    pub incomplete_dirs: Vec<String>,
}

impl SecurityPolicy {
    pub fn list_dir(
        &self,
        workspace: &WorkspaceRoot,
        visible_scopes: &[String],
        rel_dir: &str,
        limit: usize,
    ) -> Result<WorkspaceListDirResult, PathCheckOutcome> {
        if !scope_allowed(workspace, visible_scopes) {
            return Err(deny(PolicyReasonCode::ScopeForbidden));
        }
        let forbidden = || deny(PolicyReasonCode::PathForbidden);
        let unavailable = || deny(PolicyReasonCode::PolicyError);
        let (relative, rel_dir) = if Path::new(rel_dir)
            .components()
            .all(|part| part == Component::CurDir)
        {
            (PathBuf::new(), ".".to_string())
        } else {
            normalize_relative_path(rel_dir, self)?
        };
        let root = canonical_workspace_root(workspace).map_err(|_| unavailable())?;
        if root != workspace.root_path {
            return Err(forbidden());
        }
        let mut directory = root.clone();
        for part in relative.iter() {
            directory.push(part);
            let info = directory.symlink_metadata().map_err(|_| forbidden())?;
            if !info.is_dir() || info.file_type().is_symlink() || !path_is_still_canonical(&directory) {
                return Err(forbidden());
            }
        }

        let children = directory.read_dir().map_err(|_| unavailable())?;
        let mut entries = BTreeMap::new();
        let mut truncated = false;
        for item in children {
            let item = item.map_err(|_| unavailable())?;
            let path = item.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            let Some(raw_rel) = path.strip_prefix(&root).ok().and_then(Path::to_str) else {
                continue;
            };
            let Ok((_, rel_path)) = normalize_relative_path(raw_rel, self) else {
                continue;
            };
            let Ok(info) = path.symlink_metadata() else {
                continue;
            };
            if info.file_type().is_symlink() || !path_is_still_canonical(&path) {
                continue;
            }
            let (kind, size_bytes) = if info.is_dir() {
                (WorkspaceDirEntryKind::Dir, 0)
            } else if info.is_file() {
                (WorkspaceDirEntryKind::File, info.len())
            } else {
                continue;
            };
            entries.insert(
                name.to_string(),
                WorkspaceDirEntry {
                    rel_path,
                    name: name.to_string(),
                    kind,
                    size_bytes,
                },
            );
            if entries.len() > limit {
                entries.pop_last();
                truncated = true;
            }
        }
        if !path_is_still_canonical(&directory) {
            return Err(forbidden());
        }

        Ok(WorkspaceListDirResult {
            workspace_id: workspace.workspace_id.clone(),
            rel_dir,
            entries: entries.into_values().collect(),
            truncated,
        })
    }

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
        Ok(self.walk_workspace_detailed(workspace)?.files)
    }

    pub fn walk_workspace_detailed(
        &self,
        workspace: &WorkspaceRoot,
    ) -> Result<WorkspaceWalk, SecurityError> {
        Ok(self
            .walk_workspace_while(workspace, || true)?
            .expect("uninterrupted walk"))
    }

    /// Cancellation drops the entire walk. A partial list must never be
    /// interpreted as a set of deleted files by the catalog.
    pub fn walk_workspace_while(
        &self,
        workspace: &WorkspaceRoot,
        current: impl Fn() -> bool,
    ) -> Result<Option<WorkspaceWalk>, SecurityError> {
        let root = canonical_workspace_root(workspace)?;
        let mut files = Vec::new();
        let mut incomplete_dirs = BTreeSet::new();
        let mut failed_dirs = BTreeSet::new();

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
                    let path = entry.path();
                    let rel = scan_prefix(Some(path), &root);
                    if normalize_relative_path(&rel, self).is_err() {
                        return false;
                    }
                    match path.canonicalize() {
                        Ok(canonical) => return canonical == path,
                        Err(_) => {
                            failed_dirs.insert(rel);
                            return false;
                        }
                    }
                }
                true
            });

        for entry in walker {
            if !current() {
                return Ok(None);
            }
            let entry = match entry {
                Ok(entry) => entry,
                Err(err) => {
                    incomplete_dirs.insert(scan_prefix(err.path(), &root));
                    continue;
                }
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
            let canonical = match entry.path().canonicalize() {
                Ok(path) => path,
                Err(_) => {
                    incomplete_dirs.insert(scan_prefix(entry.path().parent(), &root));
                    continue;
                }
            };
            if canonical != entry.path() {
                continue;
            }

            let metadata = match canonical.symlink_metadata() {
                Ok(metadata) => metadata,
                Err(_) => {
                    incomplete_dirs.insert(scan_prefix(entry.path().parent(), &root));
                    continue;
                }
            };
            if !metadata.is_file() {
                continue;
            }

            files.push(WorkspaceFile {
                rel_path,
                abs_path: canonical,
                size_bytes: metadata.len(),
                modified: metadata.modified().ok(),
            });
        }

        incomplete_dirs.extend(failed_dirs);
        Ok(Some(WorkspaceWalk {
            files,
            incomplete_dirs: incomplete_dirs.into_iter().collect(),
        }))
    }
}

fn scan_prefix(path: Option<&Path>, root: &Path) -> String {
    path.and_then(|path| path.strip_prefix(root).ok())
        .and_then(Path::to_str)
        .filter(|path| !path.is_empty())
        .map(|path| path.replace(std::path::MAIN_SEPARATOR, "/"))
        .unwrap_or_else(|| ".".to_string())
}
