//! 安全策略：忽略目录与敏感文件模式。
//!
//! 策略只能“收紧”，不能“放松”：`with_additional` 永远从内置默认值出发追加规则，
//! 配置文件无法删除 `.git`、`.savalet`、`.env` 这类硬性拦截。
//! 这是 `docs/init/decisions.md` 中“安全核心不可被插件或配置关闭”的代码落地。

use crate::glob::wildcard_match;

/// 无论配置怎么写都不可扫描的目录。
pub const MANDATORY_IGNORED_DIRS: &[&str] = &[".git", ".savalet"];

/// 默认忽略目录（对应 `config/policy.default.yaml`）。
pub const DEFAULT_IGNORED_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    ".savalet",
    "__pycache__",
    "__MACOSX",
    ".venv",
    ".idea",
    ".vscode",
    ".pytest_cache",
    ".mypy_cache",
    ".ruff_cache",
    ".turbo",
    ".cache",
    "coverage",
    ".gradle",
];

/// 默认敏感文件模式（对应 `config/policy.default.yaml`）。
pub const DEFAULT_FORBIDDEN_PATTERNS: &[&str] = &[
    ".env",
    ".env.*",
    "*.pem",
    "*.key",
    "*.p12",
    "*.pfx",
    "*id_rsa*",
    "*id_ed25519*",
    "credentials.json",
    "secrets.*",
];

/// 工作区扫描与路径校验使用的安全策略。
#[derive(Debug, Clone)]
pub struct SecurityPolicy {
    ignored_dirs: Vec<String>,
    forbidden_patterns: Vec<String>,
}

impl Default for SecurityPolicy {
    fn default() -> Self {
        Self {
            ignored_dirs: DEFAULT_IGNORED_DIRS.iter().map(|s| s.to_string()).collect(),
            forbidden_patterns: DEFAULT_FORBIDDEN_PATTERNS
                .iter()
                .map(|s| s.to_string())
                .collect(),
        }
    }
}

impl SecurityPolicy {
    /// 在内置默认规则之上追加配置规则。
    ///
    /// 传入空列表时仍然保留全部默认规则；重复项会被去重。
    pub fn with_additional<I, J>(ignored_dirs: I, forbidden_patterns: J) -> Self
    where
        I: IntoIterator,
        J: IntoIterator,
        I::Item: Into<String>,
        J::Item: Into<String>,
    {
        let mut policy = Self::default();

        for dir in MANDATORY_IGNORED_DIRS {
            policy.push_ignored_dir((*dir).to_string());
        }
        for dir in ignored_dirs {
            policy.push_ignored_dir(dir.into());
        }
        for pattern in forbidden_patterns {
            policy.push_forbidden_pattern(pattern.into());
        }

        policy
    }

    fn push_ignored_dir(&mut self, dir: String) {
        let dir = normalize_rule(&dir);
        if !dir.is_empty() && !self.ignored_dirs.contains(&dir) {
            self.ignored_dirs.push(dir);
        }
    }

    fn push_forbidden_pattern(&mut self, pattern: String) {
        let pattern = normalize_rule(&pattern);
        if !pattern.is_empty() && !self.forbidden_patterns.contains(&pattern) {
            self.forbidden_patterns.push(pattern);
        }
    }

    /// 当前生效的忽略目录（小写，便于审计）。
    pub fn ignored_dirs(&self) -> &[String] {
        &self.ignored_dirs
    }

    /// 当前生效的敏感文件模式（小写，便于审计）。
    pub fn forbidden_patterns(&self) -> &[String] {
        &self.forbidden_patterns
    }

    /// 目录名是否必须跳过。支持 `*` / `?` 通配。
    pub fn is_ignored_dir(&self, name: &str) -> bool {
        let name = normalize_rule(name);
        !name.is_empty()
            && self
                .ignored_dirs
                .iter()
                .any(|pattern| wildcard_match(pattern, &name))
    }

    /// 文件名是否属于敏感文件。
    ///
    /// Windows 会悄悄去掉文件名末尾的点和空格（`secret.env.` 等价于 `secret.env`），
    /// 因此匹配前先按 Windows 实际语义裁剪，避免用尾点绕过扩展名规则。
    pub fn is_forbidden_filename(&self, name: &str) -> bool {
        let mut cleaned = name.trim().to_lowercase();
        cleaned = cleaned.trim_end_matches(['.', ' ']).to_string();
        !cleaned.is_empty()
            && self
                .forbidden_patterns
                .iter()
                .any(|pattern| wildcard_match(pattern, &cleaned))
    }

    /// 相对路径中是否包含任意被忽略的目录组件。
    pub fn has_ignored_component(&self, rel_path: &str) -> bool {
        rel_path
            .split(['/', '\\'])
            .filter(|part| !part.is_empty() && *part != ".")
            .any(|part| self.is_ignored_dir(part))
    }

    /// 相对路径是否为敏感文件（只检查最后一段文件名）。
    pub fn is_forbidden_rel_path(&self, rel_path: &str) -> bool {
        let file_name = rel_path
            .rsplit(['/', '\\'])
            .find(|part| !part.is_empty() && *part != ".");
        match file_name {
            Some(name) => self.is_forbidden_filename(name),
            None => true,
        }
    }
}

fn normalize_rule(raw: &str) -> String {
    raw.trim().trim_matches('"').to_lowercase()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_block_secrets_and_ignored_dirs() {
        let policy = SecurityPolicy::default();

        assert!(policy.is_forbidden_filename(".env"));
        assert!(policy.is_forbidden_filename(".env.production"));
        assert!(policy.is_forbidden_filename("id_rsa"));
        assert!(policy.is_forbidden_filename("server.KEY"));
        assert!(policy.is_forbidden_filename("secrets.yaml"));
        assert!(!policy.is_forbidden_filename("notes.md"));

        assert!(policy.is_ignored_dir("node_modules"));
        assert!(policy.is_ignored_dir(".Git"));
        assert!(!policy.is_ignored_dir("content"));
    }

    #[test]
    fn windows_trailing_dot_cannot_bypass_pattern() {
        let policy = SecurityPolicy::default();
        assert!(policy.is_forbidden_filename("credentials.json."));
        assert!(policy.is_forbidden_filename("server.pem "));
    }

    #[test]
    fn config_can_only_tighten_rules() {
        let policy = SecurityPolicy::with_additional(
            vec!["my-cache".to_string()],
            vec!["*.backup".to_string()],
        );

        // 追加规则生效
        assert!(policy.is_ignored_dir("my-cache"));
        assert!(policy.is_forbidden_filename("db.backup"));
        // 默认规则仍然存在
        assert!(policy.is_ignored_dir("node_modules"));
        assert!(policy.is_forbidden_filename(".env"));
        // 硬性规则始终存在
        assert!(policy.is_ignored_dir(".git"));
        assert!(policy.is_ignored_dir(".savalet"));
    }
}
