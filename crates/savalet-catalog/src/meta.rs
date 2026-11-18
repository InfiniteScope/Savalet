//! 文件元信息：MIME 分类与 Markdown frontmatter 时间提取。

use crate::time::{normalize_datetime, now_iso, system_time_to_iso};
use std::io::Read;
use std::path::Path;
use std::time::SystemTime;

/// 只读取文件头部，避免为了拿发布日期把大文件整个读进内存。
const FRONTMATTER_HEAD_BYTES: u64 = 64 * 1024;

/// 文件扩展名到 MIME 的保守映射。
pub fn classify_mime(rel_path: &str) -> &'static str {
    let file_name = rel_path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(rel_path)
        .to_lowercase();

    if matches!(
        file_name.as_str(),
        "cargo.lock" | "makefile" | "dockerfile" | "readme" | "license"
    ) {
        return "text/plain";
    }

    let extension = file_name.rsplit_once('.').map(|(_, ext)| ext).unwrap_or("");
    match extension {
        "md" | "markdown" | "mdx" => "text/markdown",
        "txt" | "log" => "text/plain",
        "rst" => "text/x-rst",
        "rs" => "text/x-rust",
        "ts" | "tsx" => "text/x-typescript",
        "js" | "jsx" | "mjs" | "cjs" => "text/javascript",
        "py" => "text/x-python",
        "go" => "text/x-go",
        "java" => "text/x-java",
        "c" | "h" => "text/x-c",
        "cc" | "cpp" | "cxx" | "hpp" | "hh" => "text/x-c++",
        "cs" => "text/x-csharp",
        "rb" => "text/x-ruby",
        "php" => "text/x-php",
        "sh" | "bash" | "zsh" => "text/x-shellscript",
        "ps1" => "text/x-powershell",
        "sql" => "application/sql",
        "json" => "application/json",
        "yaml" | "yml" => "application/yaml",
        "toml" => "application/toml",
        "xml" => "application/xml",
        "html" | "htm" => "text/html",
        "css" | "scss" | "less" => "text/css",
        "vue" | "svelte" => "text/plain",
        _ => "application/octet-stream",
    }
}

/// 首版只索引纯文本类内容；PDF、图片、音视频按元数据收录但不做正文索引。
pub fn is_indexable_mime(mime: &str) -> bool {
    mime.starts_with("text/")
        || matches!(
            mime,
            "application/json"
                | "application/yaml"
                | "application/toml"
                | "application/xml"
                | "application/sql"
        )
}

pub fn is_markdown_mime(mime: &str) -> bool {
    mime == "text/markdown"
}

/// frontmatter 中与时间有关的原始值。
#[derive(Debug, Default, Clone, PartialEq, Eq)]
pub struct FrontmatterTimes {
    pub updated: Option<String>,
    pub date: Option<String>,
}

/// 解析文件头部的 frontmatter 时间字段。
///
/// 只识别 YAML frontmatter（首行 `---` 到下一个 `---` / `...`）。
/// 这不是完整 YAML 解析器：我们只需要 `date` / `updated` 两个标量，
/// 保持实现简单且不会因为复杂 YAML 结构而误判权限或内容。
pub fn parse_frontmatter_times(head: &str) -> FrontmatterTimes {
    let mut times = FrontmatterTimes::default();
    let head = head.strip_prefix('\u{feff}').unwrap_or(head);
    let mut lines = head.lines();

    match lines.next().map(str::trim) {
        Some("---") => {}
        _ => return times,
    }

    for line in lines {
        let line = line.trim();
        if line == "---" || line == "..." {
            break;
        }
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some((key, value)) = line.split_once(':') else {
            continue;
        };
        let key = key.trim().to_lowercase();
        let value = value.trim();
        if value.is_empty() {
            continue;
        }

        match key.as_str() {
            "updated" | "lastmod" | "last_modified" | "modified" => {
                if times.updated.is_none() {
                    times.updated = Some(value.to_string());
                }
            }
            "date" | "published" | "created" => {
                if times.date.is_none() {
                    times.date = Some(value.to_string());
                }
            }
            _ => {}
        }
    }

    times
}

/// 计算文件的内容来源时间：
/// 1. frontmatter 的 `updated`；
/// 2. frontmatter 的 `date`；
/// 3. 文件真实 mtime；
/// 4. 兜底当前时间（正常文件不会走到这里）。
pub fn source_time_for_file(path: &Path, mime: &str, modified: Option<SystemTime>) -> String {
    if is_markdown_mime(mime) {
        if let Some(head) = read_head(path) {
            let times = parse_frontmatter_times(&head);
            for raw in [times.updated, times.date].into_iter().flatten() {
                if let Some(normalized) = normalize_datetime(&raw) {
                    return normalized;
                }
            }
        }
    }

    modified
        .map(system_time_to_iso)
        .unwrap_or_else(now_iso)
}

fn read_head(path: &Path) -> Option<String> {
    let file = std::fs::File::open(path).ok()?;
    let mut buffer = Vec::new();
    file.take(FRONTMATTER_HEAD_BYTES)
        .read_to_end(&mut buffer)
        .ok()?;
    Some(String::from_utf8_lossy(&buffer).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extracts_updated_before_date() {
        let head = "---\ntitle: Tarjan\ndate: 2026-10-12\nupdated: 2026-10-30T08:00:00+08:00\n---\n正文";
        let times = parse_frontmatter_times(head);
        assert_eq!(times.date.as_deref(), Some("2026-10-12"));
        assert_eq!(
            times.updated.as_deref(),
            Some("2026-10-30T08:00:00+08:00")
        );
    }

    #[test]
    fn ignores_non_frontmatter_text() {
        let times = parse_frontmatter_times("date: 2026-10-12\n正文");
        assert_eq!(times, FrontmatterTimes::default());
    }

    #[test]
    fn classifies_text_and_binary() {
        assert_eq!(classify_mime("content/post.md"), "text/markdown");
        assert_eq!(classify_mime("src/main.rs"), "text/x-rust");
        assert_eq!(classify_mime("assets/photo.png"), "application/octet-stream");
        assert!(is_indexable_mime("text/markdown"));
        assert!(!is_indexable_mime("application/octet-stream"));
    }
}
