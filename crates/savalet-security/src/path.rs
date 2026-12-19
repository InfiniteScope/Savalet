//! 工作区路径规范化与边界校验。
//!
//! 安全目标：任何相对路径、软链接、Windows 特殊文件名都不能让读取越过
//! `WorkspaceRoot.root_path`。所有异常（无法规范化、元数据读取失败等）
//! 一律返回拒绝，而不是“放行后再说”。
//!
//! 重要边界说明：
//! 1. 先做词法检查（拒绝绝对路径、`..`、盘符、保留设备名），再做真实
//!    `canonicalize`，两者缺一不可。只做词法检查挡不住软链接；只做
//!    `canonicalize` 则会在文件不存在时失去判断依据。
//! 2. `resolve_path` 返回的是**规范化后的绝对路径**。调用方必须使用这个
//!    路径去读写，不能再拿原始 `rel_path` 重新拼路径，否则会重新引入
//!    “检查后被替换为软链接”的竞态窗口。

use crate::policy::SecurityPolicy;
use crate::SecurityError;
use savalet_protocol::{PathOperation, PolicyReasonCode};
use std::path::{Component, Path, PathBuf};

/// 受控工作区根目录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceRoot {
    pub workspace_id: String,
    pub root_path: PathBuf,
    pub visibility: String,
}

/// 路径校验结果（对应 IPC `security.check_path` 的返回核心字段）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PathCheckOutcome {
    pub allowed: bool,
    pub resolved_rel_path: Option<String>,
    pub reason_code: PolicyReasonCode,
}

/// 通过校验后的真实绝对路径与规范化相对路径。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedPath {
    /// 已解析软链接的绝对路径。读写必须使用此路径。
    pub abs_path: PathBuf,
    /// 使用 `/` 分隔、已去除多余 `.` 的相对路径。
    pub rel_path: String,
}

pub(crate) fn deny(reason: PolicyReasonCode) -> PathCheckOutcome {
    PathCheckOutcome {
        allowed: false,
        resolved_rel_path: None,
        reason_code: reason,
    }
}

pub(crate) fn scope_allowed(workspace: &WorkspaceRoot, visible_scopes: &[String]) -> bool {
    !visible_scopes.is_empty() && visible_scopes.iter().any(|s| s == &workspace.visibility)
}

/// 规范化工作区根目录。根目录不存在或不可访问时默认拒绝。
pub fn canonical_workspace_root(workspace: &WorkspaceRoot) -> Result<PathBuf, SecurityError> {
    let root = std::fs::canonicalize(&workspace.root_path).map_err(|err| {
        SecurityError::RootUnavailable(format!("{}: {err}", workspace.root_path.display()))
    })?;
    if !root.is_dir() {
        return Err(SecurityError::RootUnavailable(format!(
            "{} 不是目录",
            workspace.root_path.display()
        )));
    }
    Ok(root)
}

/// 词法规范化：只处理字符串，不访问磁盘。
///
/// 返回错误时已经包含标准的拒绝原因，调用方直接透传即可。
pub fn normalize_relative_path(
    rel_path: &str,
    policy: &SecurityPolicy,
) -> Result<(PathBuf, String), PathCheckOutcome> {
    if rel_path.trim().is_empty() || rel_path.contains('\0') {
        return Err(deny(PolicyReasonCode::PathForbidden));
    }

    let candidate = Path::new(rel_path);
    if candidate.is_absolute() {
        return Err(deny(PolicyReasonCode::PathForbidden));
    }

    let mut normalized = PathBuf::new();
    let mut parts: Vec<String> = Vec::new();

    for component in candidate.components() {
        match component {
            Component::Normal(part) => {
                let Some(text) = part.to_str() else {
                    // 非 UTF-8 路径无法安全地写入 JSON 协议，直接拒绝。
                    return Err(deny(PolicyReasonCode::PathForbidden));
                };
                if !is_safe_component(text) {
                    return Err(deny(PolicyReasonCode::PathForbidden));
                }
                normalized.push(text);
                parts.push(text.to_string());
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(deny(PolicyReasonCode::PathForbidden));
            }
        }
    }

    if parts.is_empty() {
        return Err(deny(PolicyReasonCode::PathForbidden));
    }

    let rel = parts.join("/");
    if policy.has_ignored_component(&rel) {
        return Err(deny(PolicyReasonCode::PathForbidden));
    }
    if rel.split(['/', '\\']).any(|part| policy.is_forbidden_filename(part)) {
        return Err(deny(PolicyReasonCode::PathForbidden));
    }

    Ok((normalized, rel))
}

fn is_safe_component(part: &str) -> bool {
    if part.is_empty() || part.len() > 255 {
        return false;
    }
    if part
        .chars()
        .any(|c| c == '\0' || c.is_control() || c == ':')
    {
        return false;
    }
    // Windows 会忽略文件名末尾的点和空格，容易绕过扩展名检测。
    if part.ends_with('.') || part.ends_with(' ') {
        return false;
    }
    !is_windows_reserved_name(part)
}

fn is_windows_reserved_name(part: &str) -> bool {
    // 设备名在 Windows 上无论扩展名都会命中（`CON.txt` 仍是 CON 设备）。
    const RESERVED: &[&str] = &[
        "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7",
        "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9",
    ];
    let stem = part.split('.').next().unwrap_or("").trim_end_matches([' ', '.']);
    RESERVED.iter().any(|name| stem.eq_ignore_ascii_case(name))
}

fn is_safe_writable_extension(path: &Path) -> bool {
    const EXTENSIONS: &[&str] = &[
        "md", "markdown", "txt", "py", "ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "go",
        "c", "h", "cpp", "hpp", "java", "json", "yaml", "yml", "toml", "csv", "tsv", "sql",
        "html", "css", "scss", "xml", "svg", "tex", "ini", "cfg", "sh", "ps1", "bat",
        // Create only. The local writer builds these packages from checked data, never raw bytes.
        "xlsx", "docx", "pptx",
    ];
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| {
            EXTENSIONS
                .iter()
                .any(|allowed| extension.eq_ignore_ascii_case(allowed))
        })
}

/// 纯词法边界检查（不接触磁盘，供不需要真实文件存在的调用方使用）。
pub fn check_lexical_boundary(
    workspace: &WorkspaceRoot,
    visible_scopes: &[String],
    rel_path: &str,
) -> PathCheckOutcome {
    if !scope_allowed(workspace, visible_scopes) {
        return deny(PolicyReasonCode::ScopeForbidden);
    }

    let policy = SecurityPolicy::default();
    match normalize_relative_path(rel_path, &policy) {
        Ok((_, rel)) => PathCheckOutcome {
            allowed: true,
            resolved_rel_path: Some(rel),
            reason_code: PolicyReasonCode::Allowed,
        },
        Err(outcome) => outcome,
    }
}

/// 解析并验证路径，成功时返回可直接用于读写的绝对路径。
pub fn resolve_path(
    policy: &SecurityPolicy,
    workspace: &WorkspaceRoot,
    visible_scopes: &[String],
    rel_path: &str,
    op: PathOperation,
) -> Result<ResolvedPath, PathCheckOutcome> {
    // 先查可见范围，避免向无权调用方泄露路径是否存在、是否敏感。
    if !scope_allowed(workspace, visible_scopes) {
        return Err(deny(PolicyReasonCode::ScopeForbidden));
    }

    let (normalized, rel) = normalize_relative_path(rel_path, policy)?;
    if op == PathOperation::WriteNote {
        // 仅允许主人私有或工作区作用域，限制为文本和受控的 Office 格式。
        let writable_scope =
            workspace.visibility == "owner-private" || workspace.visibility.starts_with("ws:");
        if !writable_scope || !is_safe_writable_extension(&normalized) {
            return Err(deny(PolicyReasonCode::PathForbidden));
        }
    }

    let root = canonical_workspace_root(workspace)
        .map_err(|_| deny(PolicyReasonCode::PolicyError))?;
    let candidate = root.join(&normalized);

    if op == PathOperation::WriteNote {
        let mut current = root.clone();
        for part in normalized.iter() {
            current.push(part);
            match std::fs::symlink_metadata(&current) {
                Ok(info) if info.file_type().is_symlink() => {
                    return Err(deny(PolicyReasonCode::PathForbidden));
                }
                Ok(_) => {}
                Err(err) if err.kind() == std::io::ErrorKind::NotFound => break,
                Err(_) => return Err(deny(PolicyReasonCode::PolicyError)),
            }
        }
    }

    // 用 symlink_metadata 区分“不存在”和“损坏的软链接”。
    match std::fs::symlink_metadata(&candidate) {
        Ok(meta) => {
            let is_symlink = meta.file_type().is_symlink();

            if is_symlink && op == PathOperation::WriteNote {
                // 写入软链接目标等于把控制权交给链接创建者，直接拒绝。
                return Err(deny(PolicyReasonCode::PathForbidden));
            }

            let canonical = std::fs::canonicalize(&candidate)
                .map_err(|_| deny(PolicyReasonCode::PolicyError))?;

            // 软链接是否指向工作区外，只能靠规范化后的真实路径判断。
            if !canonical.starts_with(&root) {
                return Err(deny(PolicyReasonCode::PathForbidden));
            }
            if !canonical.is_file() {
                return Err(deny(PolicyReasonCode::PathForbidden));
            }

            // 软链接可能指向工作区内的敏感文件（如 safe.md -> .env）。
            // 只检查用户传入的名字会漏掉这种情况，必须再按真实路径检查一次。
            let canonical_rel = canonical
                .strip_prefix(&root)
                .ok()
                .and_then(|path| path.to_str())
                .map(|path| path.replace('\\', "/"))
                .ok_or_else(|| deny(PolicyReasonCode::PathForbidden))?;
            if policy.has_ignored_component(&canonical_rel)
                || policy.is_forbidden_rel_path(&canonical_rel)
            {
                return Err(deny(PolicyReasonCode::PathForbidden));
            }

            Ok(ResolvedPath {
                abs_path: canonical,
                rel_path: rel,
            })
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            // 先验证最近存在的父目录。不可把越界链接下的路径是否存在透露给调用方。
            let mut existing_parent = candidate
                .parent()
                .ok_or_else(|| deny(PolicyReasonCode::PathForbidden))?;
            let canonical_parent = loop {
                match std::fs::canonicalize(existing_parent) {
                    Ok(path) => break path,
                    Err(parent_err) if parent_err.kind() == std::io::ErrorKind::NotFound => {
                        // Broken links are not evidence of an absent file in this workspace.
                        if !existing_parent.starts_with(&root)
                            || existing_parent == root
                            || !matches!(std::fs::symlink_metadata(existing_parent),
                                Err(error) if error.kind() == std::io::ErrorKind::NotFound)
                        {
                            return Err(deny(PolicyReasonCode::PathForbidden));
                        }
                        existing_parent = existing_parent
                            .parent()
                            .ok_or_else(|| deny(PolicyReasonCode::PathForbidden))?;
                    }
                    Err(_) => return Err(deny(PolicyReasonCode::PolicyError)),
                }
            };

            if !canonical_parent.starts_with(&root) || !canonical_parent.is_dir() {
                return Err(deny(PolicyReasonCode::PathForbidden));
            }
            if op == PathOperation::Read {
                return Err(deny(if canonical_parent == existing_parent {
                    PolicyReasonCode::PathNotFound
                } else {
                    PolicyReasonCode::PathForbidden
                }));
            }

            let tail = candidate
                .strip_prefix(existing_parent)
                .map_err(|_| deny(PolicyReasonCode::PolicyError))?;
            let abs_path = canonical_parent.join(tail);

            Ok(ResolvedPath {
                abs_path,
                rel_path: rel,
            })
        }
        Err(_) => Err(deny(PolicyReasonCode::PolicyError)),
    }
}

/// 读取后复核：路径必须仍然规范化到自身。
///
/// `canonicalize` 只能证明“检查那一刻”的目标在工作区内；如果文件在读取期间
/// 被替换成软链接，仅凭返回值无法发现。读取完成后再比较一次，可以收窄这个
/// 竞态窗口。它不能替代操作系统级 openat/O_NOFOLLOW，但能挡住常见的替换攻击。
pub fn path_is_still_canonical(path: &Path) -> bool {
    std::fs::canonicalize(path)
        .map(|current| current == path)
        .unwrap_or(false)
}

/// 提取某相对文件路径受影响的目录及其全部祖先目录。
///
/// 用于脏子树标记：文件变化只让所在目录及上级目录失效，
/// 不触发全站重算。返回顺序由近到远，最后是 `.`。
pub fn dirty_ancestors(rel_path: &str) -> Vec<String> {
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

/// 对外统一入口：只返回判定结果，不暴露真实绝对路径。
pub fn check_path(    policy: &SecurityPolicy,
    workspace: &WorkspaceRoot,
    visible_scopes: &[String],
    rel_path: &str,
    op: PathOperation,
) -> PathCheckOutcome {
    match resolve_path(policy, workspace, visible_scopes, rel_path, op) {
        Ok(resolved) => PathCheckOutcome {
            allowed: true,
            resolved_rel_path: Some(resolved.rel_path),
            reason_code: PolicyReasonCode::Allowed,
        },
        Err(outcome) => outcome,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_ws() -> WorkspaceRoot {
        WorkspaceRoot {
            workspace_id: "ws_blog_public".to_string(),
            root_path: PathBuf::from("/var/www/infblog"),
            visibility: "blog-public".to_string(),
        }
    }

    #[test]
    fn blocks_parent_traversal_and_sensitive_files() {
        let ws = sample_ws();
        let scopes = vec!["blog-public".to_string()];

        let escape = check_lexical_boundary(&ws, &scopes, "../secrets.txt");
        assert!(!escape.allowed);
        assert_eq!(escape.reason_code, PolicyReasonCode::PathForbidden);

        let env_file = check_lexical_boundary(&ws, &scopes, ".env.local");
        assert!(!env_file.allowed);
        assert_eq!(env_file.reason_code, PolicyReasonCode::PathForbidden);
    }

    #[test]
    fn blocks_out_of_scope_access() {
        let ws = sample_ws();
        let scopes = vec!["other-scope".to_string()];

        let res = check_lexical_boundary(&ws, &scopes, "content/blog/tarjan.md");
        assert!(!res.allowed);
        assert_eq!(res.reason_code, PolicyReasonCode::ScopeForbidden);
    }

    #[test]
    fn normalizes_dot_segments_and_separators() {
        let policy = SecurityPolicy::default();
        let (_, rel) = normalize_relative_path("./content//blog/./tarjan.md", &policy).unwrap();
        assert_eq!(rel, "content/blog/tarjan.md");
    }

    #[test]
    fn rejects_windows_device_names_and_trailing_dots() {
        let policy = SecurityPolicy::default();
        assert!(normalize_relative_path("CON.txt", &policy).is_err());
        assert!(normalize_relative_path("notes/aux", &policy).is_err());
        assert!(normalize_relative_path("notes/secret.md.", &policy).is_err());
        assert!(normalize_relative_path("notes/secret.md ", &policy).is_err());
    }

    #[test]
    fn rejects_stream_style_colon() {
        let policy = SecurityPolicy::default();
        assert!(normalize_relative_path("notes/a.md:hidden", &policy).is_err());
    }
}
