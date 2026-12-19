//! Savalet Rust 核心安全边界（`savalet-security`）。
//!
//! 本 crate 是数据面的最底层安全核，负责：
//! 1. 路径规范化与工作区边界校验（防 `..` 穿越、绝对路径与软链接逃逸）；
//! 2. 忽略目录与敏感文件硬阻断（如 `.env`、`*.key`、`.git`）；
//! 3. `visible_scopes` 兼容性校验；
//! 4. 受控目录扫描，保证扫描与读取使用同一套规则。
//!
//! 这些规则不能通过插件或配置关闭：配置只能追加更严格的规则。

mod glob;
mod path;
mod policy;
mod scan;

pub use glob::wildcard_match;
pub use path::{
    canonical_workspace_root, check_lexical_boundary, check_path, dirty_ancestors,
    normalize_relative_path, path_is_still_canonical, resolve_path, PathCheckOutcome, ResolvedPath,
    WorkspaceRoot,
};
pub use policy::{
    SecurityPolicy, DEFAULT_FORBIDDEN_PATTERNS, DEFAULT_IGNORED_DIRS, MANDATORY_IGNORED_DIRS,
};
pub use scan::{WorkspaceFile, WorkspaceWalk};

use thiserror::Error;

/// 安全边界基础设施错误。
#[derive(Debug, Error)]
pub enum SecurityError {
    #[error("工作区根目录不可用: {0}")]
    RootUnavailable(String),
}

#[cfg(test)]
mod tests {
    use super::*;
    use savalet_protocol::{PathOperation, PolicyReasonCode};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    struct TempDir {
        path: PathBuf,
    }

    impl TempDir {
        fn new(tag: &str) -> Self {
            let unique = format!(
                "savalet-security-{tag}-{}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos(),
                COUNTER.fetch_add(1, Ordering::Relaxed)
            );
            let path = std::env::temp_dir().join(unique);
            std::fs::create_dir_all(&path).unwrap();
            Self { path }
        }

        fn path(&self) -> &std::path::Path {
            &self.path
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.path);
        }
    }

    fn write(path: &std::path::Path, content: &str) {
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).unwrap();
        }
        std::fs::write(path, content).unwrap();
    }

    #[test]
    fn real_filesystem_blocks_escape_and_sensitive_files() {
        let temp = TempDir::new("boundary");
        let root = temp.path().join("workspace");
        write(&root.join("content/blog/post.md"), "# 文章\n");
        write(&root.join(".env"), "SECRET=1\n");
        write(&root.join("keys/server.pem"), "pem\n");
        write(&root.join("keys/server.key"), "key\n");
        write(&root.join(".git/config"), "[core]\n");
        write(&root.join("node_modules/pkg/index.js"), "x\n");
        write(&temp.path().join("outside.txt"), "outside\n");

        let workspace = WorkspaceRoot {
            workspace_id: "ws_blog".to_string(),
            root_path: root.clone(),
            visibility: "blog-public".to_string(),
        };
        let policy = SecurityPolicy::default();
        let scopes = vec!["blog-public".to_string()];

        // 正常文章可读
        let ok = check_path(
            &policy,
            &workspace,
            &scopes,
            "content/blog/post.md",
            PathOperation::Read,
        );
        assert!(ok.allowed, "正常文章应允许读取: {ok:?}");
        assert_eq!(ok.resolved_rel_path.as_deref(), Some("content/blog/post.md"));

        // `..` 穿越
        let escape = check_path(
            &policy,
            &workspace,
            &scopes,
            "../outside.txt",
            PathOperation::Read,
        );
        assert!(!escape.allowed);
        assert_eq!(escape.reason_code, PolicyReasonCode::PathForbidden);

        // 敏感文件与忽略目录
        for forbidden in [
            ".env",
            "keys/server.pem",
            "keys/server.key",
            ".git/config",
            "node_modules/pkg/index.js",
        ] {
            let res = check_path(
                &policy,
                &workspace,
                &scopes,
                forbidden,
                PathOperation::Read,
            );
            assert!(!res.allowed, "{forbidden} 应被拒绝");
            assert_eq!(res.reason_code, PolicyReasonCode::PathForbidden);
        }

        // 不存在的文件默认拒绝
        let missing = check_path(
            &policy,
            &workspace,
            &scopes,
            "content/missing.md",
            PathOperation::Read,
        );
        assert!(!missing.allowed);
        assert_eq!(missing.reason_code, PolicyReasonCode::PathNotFound);
        assert!(missing.resolved_rel_path.is_none());
        let nested_missing = check_path(
            &policy,
            &workspace,
            &scopes,
            "new/sub/lost.md",
            PathOperation::Read,
        );
        assert_eq!(nested_missing.reason_code, PolicyReasonCode::PathNotFound);
        let hidden = check_path(
            &policy,
            &workspace,
            &[],
            "new/sub/lost.md",
            PathOperation::Read,
        );
        assert_eq!(hidden.reason_code, PolicyReasonCode::ScopeForbidden);
        // 扫描结果同样跳过敏感文件与忽略目录
        let files = policy.walk_workspace(&workspace).unwrap();
        let rels: Vec<&str> = files.iter().map(|f| f.rel_path.as_str()).collect();
        assert_eq!(rels, vec!["content/blog/post.md"]);
    }

    #[test]
    fn write_note_is_limited_to_private_text_files() {
        let temp = TempDir::new("write");
        let public = temp.path().join("public");
        let private = temp.path().join("private");
        std::fs::create_dir_all(&public).unwrap();
        std::fs::create_dir_all(private.join("notes")).unwrap();

        let policy = SecurityPolicy::default();
        let public_ws = WorkspaceRoot {
            workspace_id: "ws_public".to_string(),
            root_path: public,
            visibility: "blog-public".to_string(),
        };
        let private_ws = WorkspaceRoot {
            workspace_id: "ws_notes".to_string(),
            root_path: private,
            visibility: "owner-private".to_string(),
        };

        // 公开博客禁止 Rust 侧写入
        let denied = check_path(
            &policy,
            &public_ws,
            &["blog-public".to_string()],
            "notes/new.md",
            PathOperation::WriteNote,
        );
        assert!(!denied.allowed);
        assert_eq!(denied.reason_code, PolicyReasonCode::PathForbidden);

        let ws_scoped = WorkspaceRoot {
            workspace_id: "ws_notes".to_string(),
            root_path: private_ws.root_path.clone(),
            visibility: "ws:notes".to_string(),
        };
        for workspace in [&private_ws, &ws_scoped] {
            let scopes = [workspace.visibility.clone()];
            for path in ["notes/new.md", "main.py", "client.TS", "lib.rs", "config.json",
                "table.xlsx", "brief.DOCX", "slides.pptx"] {
                let allowed = check_path(&policy, workspace, &scopes, path, PathOperation::WriteNote);
                assert!(allowed.allowed, "{path}: {allowed:?}");
            }
            for path in [
                "tool.exe", "tool.dll", "lib.so", "installer.msi", "archive.zip", "image.png",
                "report.pdf", "data.xlsm", "note.docm", "deck.pptm", ".env", ".env.local.ts", ".envrc.sh", "secrets.json",
                "CREDENTIALS.JSON", ".git/config", "node_modules/pkg/main.ts", "CON.ts",
            ] {
                let denied = check_path(&policy, workspace, &scopes, path, PathOperation::WriteNote);
                assert!(!denied.allowed, "{path}: {denied:?}");
                assert_eq!(denied.reason_code, PolicyReasonCode::PathForbidden, "{path}");
            }
        }
        let public_source = check_path(
            &policy, &public_ws, &["blog-public".to_string()], "main.py", PathOperation::WriteNote,
        );
        assert_eq!(public_source.reason_code, PolicyReasonCode::PathForbidden);
    }

    #[test]
    fn symlink_escaping_workspace_is_rejected() {
        let temp = TempDir::new("symlink");
        let root = temp.path().join("workspace");
        let outside = temp.path().join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        write(&outside.join("secret.txt"), "outside secret\n");
        write(&root.join("content/post.md"), "# post\n");

        let link = root.join("escape");
        if create_dir_symlink(&outside, &link).is_err() {
            // Windows 未开启开发者模式时普通用户无法创建软链接，跳过该断言。
            return;
        }

        let workspace = WorkspaceRoot {
            workspace_id: "ws".to_string(),
            root_path: root.clone(),
            visibility: "blog-public".to_string(),
        };
        let policy = SecurityPolicy::default();
        let scopes = vec!["blog-public".to_string()];

        let res = check_path(
            &policy,
            &workspace,
            &scopes,
            "escape/secret.txt",
            PathOperation::Read,
        );
        assert!(!res.allowed, "指向工作区外的软链接必须拒绝");
        assert_eq!(res.reason_code, PolicyReasonCode::PathForbidden);
        for path in ["escape/absent.md", "escape/sub/absent.md"] {
            let missing = check_path(&policy, &workspace, &scopes, path, PathOperation::Read);
            assert!(!missing.allowed);
            assert_eq!(missing.reason_code, PolicyReasonCode::PathForbidden);
        }

        // 扫描不跟随软链接
        let files = policy.walk_workspace(&workspace).unwrap();
        assert!(files.iter().all(|f| !f.rel_path.starts_with("escape/")));
    }

    #[cfg(windows)]
    fn create_dir_symlink(target: &std::path::Path, link: &std::path::Path) -> std::io::Result<()> {
        std::os::windows::fs::symlink_dir(target, link)
    }

    #[cfg(unix)]
    fn create_dir_symlink(target: &std::path::Path, link: &std::path::Path) -> std::io::Result<()> {
        std::os::unix::fs::symlink(target, link)
    }

    #[test]
    fn symlink_to_sensitive_file_inside_workspace_is_rejected() {
        let temp = TempDir::new("symlink-sensitive");
        let root = temp.path().join("workspace");
        std::fs::create_dir_all(&root).unwrap();
        write(&root.join(".env"), "SECRET=1\n");

        let link = root.join("safe.md");
        if create_file_symlink(&root.join(".env"), &link).is_err() {
            // 无创建文件软链接权限时跳过。
            return;
        }

        let workspace = WorkspaceRoot {
            workspace_id: "ws".to_string(),
            root_path: root,
            visibility: "blog-public".to_string(),
        };
        let policy = SecurityPolicy::default();
        let res = check_path(
            &policy,
            &workspace,
            &["blog-public".to_string()],
            "safe.md",
            PathOperation::Read,
        );
        assert!(!res.allowed, "指向敏感文件的软链接必须拒绝");
        assert_eq!(res.reason_code, PolicyReasonCode::PathForbidden);
    }

    #[cfg(windows)]
    fn create_file_symlink(target: &std::path::Path, link: &std::path::Path) -> std::io::Result<()> {
        std::os::windows::fs::symlink_file(target, link)
    }

    #[cfg(unix)]
    fn create_file_symlink(target: &std::path::Path, link: &std::path::Path) -> std::io::Result<()> {
        std::os::unix::fs::symlink(target, link)
    }
}
