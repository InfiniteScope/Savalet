//! Savalet Rust 核心安全边界（`savalet-security`）。
//!
//! 职责：
//! 1. 路径规范化与工作区边界校验（防 `..` 穿越与软链接逃逸）；
//! 2. 敏感文件与忽略目录硬阻断（如 `.env`、`*.key`、`.git`）；
//! 3. 可见作用域（`visible_scopes`）兼容性校验，异常时默认拒绝。

use savalet_protocol::PolicyReasonCode;
use std::path::{Component, Path, PathBuf};

/// 默认拒绝的敏感文件名或后缀关键字（供工作包 A 完善为完整通配策略）。
const DEFAULT_FORBIDDEN_NAMES: &[&str] = &[".env", "credentials.json"];

/// 工作区边界定义。
#[derive(Debug, Clone)]
pub struct WorkspaceRoot {
    pub workspace_id: String,
    pub root_path: PathBuf,
    pub visibility: String,
}

/// 路径校验结果。
#[derive(Debug, Clone)]
pub struct PathCheckOutcome {
    pub allowed: bool,
    pub resolved_rel_path: Option<String>,
    pub reason_code: PolicyReasonCode,
}

/// 在不接触真实磁盘前的词法级路径检查（工作包 A 需补充 `canonicalize` 真实软链接解析）。
pub fn check_lexical_boundary(
    workspace: &WorkspaceRoot,
    visible_scopes: &[String],
    rel_path: &str,
) -> PathCheckOutcome {
    if !visible_scopes.iter().any(|s| s == &workspace.visibility) {
        return PathCheckOutcome {
            allowed: false,
            resolved_rel_path: None,
            reason_code: PolicyReasonCode::ScopeForbidden,
        };
    }

    let candidate = Path::new(rel_path);
    if candidate.is_absolute() {
        return PathCheckOutcome {
            allowed: false,
            resolved_rel_path: None,
            reason_code: PolicyReasonCode::PathForbidden,
        };
    }

    let mut normalized = PathBuf::new();
    for comp in candidate.components() {
        match comp {
            Component::Normal(part) => normalized.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return PathCheckOutcome {
                    allowed: false,
                    resolved_rel_path: None,
                    reason_code: PolicyReasonCode::PathForbidden,
                };
            }
        }
    }

    if let Some(name) = normalized.file_name().and_then(|n| n.to_str()) {
        if DEFAULT_FORBIDDEN_NAMES.contains(&name) || name.starts_with(".env.") || name.ends_with(".key") || name.ends_with(".pem") {
            return PathCheckOutcome {
                allowed: false,
                resolved_rel_path: None,
                reason_code: PolicyReasonCode::PathForbidden,
            };
        }
    }

    PathCheckOutcome {
        allowed: true,
        resolved_rel_path: Some(normalized.to_string_lossy().replace('\\', "/")),
        reason_code: PolicyReasonCode::Allowed,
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
}
