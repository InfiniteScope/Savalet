//! 极简通配符匹配（只支持 `*` 与 `?`）。
//!
//! 安全策略只需要常见的文件名通配（如 `.env.*`、`*.pem`、`*id_rsa*`），
//! 因此这里刻意不引入完整 glob 库，减少依赖面并让匹配行为完全可审计。
//! 匹配统一忽略大小写：在 Windows 上 `.ENV` 与 `.env` 是同一个文件，
//! 安全规则必须按同一口径拦截；在 Linux 上多拦截几个大小写变体是可接受的收紧。

/// 判断 `text` 是否匹配 `pattern`。`*` 匹配任意长度（含空串），`?` 匹配单个字符。
pub fn wildcard_match(pattern: &str, text: &str) -> bool {
    let pattern: Vec<char> = pattern.to_lowercase().chars().collect();
    let text: Vec<char> = text.to_lowercase().chars().collect();

    let mut p = 0usize;
    let mut t = 0usize;
    let mut star: Option<usize> = None;
    let mut star_text = 0usize;

    while t < text.len() {
        if p < pattern.len() && (pattern[p] == '?' || pattern[p] == text[t]) {
            p += 1;
            t += 1;
        } else if p < pattern.len() && pattern[p] == '*' {
            star = Some(p);
            star_text = t;
            p += 1;
        } else if let Some(star_pos) = star {
            // 回溯：让上一个 `*` 多吃一个字符。
            star_text += 1;
            t = star_text;
            p = star_pos + 1;
        } else {
            return false;
        }
    }

    while p < pattern.len() && pattern[p] == '*' {
        p += 1;
    }
    p == pattern.len()
}

#[cfg(test)]
mod tests {
    use super::wildcard_match;

    #[test]
    fn matches_common_secret_patterns() {
        assert!(wildcard_match(".env.*", ".env.local"));
        assert!(wildcard_match("*.pem", "server.PEM"));
        assert!(wildcard_match("*id_rsa*", "backup_id_rsa_old"));
        assert!(wildcard_match("secrets.*", "Secrets.json"));
        assert!(wildcard_match("note?.md", "note1.md"));
    }

    #[test]
    fn does_not_over_match() {
        assert!(!wildcard_match("*.pem", "pem"));
        assert!(!wildcard_match(".env", ".env.local"));
        assert!(!wildcard_match("note?.md", "note10.md"));
    }
}
