//! 文本分块、FTS5 词法化与标题提取。
//!
//! 中文没有空格分词，SQLite FTS5 自带的 `unicode61` 会把整段中文当成一个词。
//! 为了让中文也能按词命中，这里在写入 FTS 前把每个 CJK 字符拆成独立 token，
//! 查询时再用短语（相邻 token）还原词序。这样不需要引入额外分词依赖，
//! 代价是索引体积略大，但本地单机场景完全可接受。

use savalet_protocol::EvidenceSourceType;

/// 一个保留原始行号范围的文本块。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextChunk {
    /// 1 基、包含。
    pub start_line: u32,
    /// 1 基、包含。
    pub end_line: u32,
    pub text: String,
}

/// 按行切块，保证 `start_line..=end_line` 能精确定位回原文。
///
/// 不按字符硬切行：一行代码被切成两半后，续读游标与编辑器行号会对不上。
/// 单行超长时允许该块超过 `max_chars`，优先保证行号语义正确。
pub fn chunk_text(text: &str, max_chars: usize, max_lines: usize) -> Vec<TextChunk> {
    let max_chars = max_chars.max(1);
    let max_lines = max_lines.max(1);
    let mut chunks = Vec::new();
    let mut buffer = String::new();
    let mut chunk_start = 1usize;
    let mut chunk_lines = 0usize;

    for (index, line) in text.lines().enumerate() {
        let line_number = index + 1;
        let additional = line.chars().count() + usize::from(!buffer.is_empty());

        let should_flush = chunk_lines > 0
            && (chunk_lines >= max_lines || buffer.chars().count() + additional > max_chars);

        if should_flush {
            push_chunk(&mut chunks, chunk_start, chunk_lines, &mut buffer);
            chunk_start = line_number;
            chunk_lines = 0;
        }

        if !buffer.is_empty() {
            buffer.push('\n');
        }
        buffer.push_str(line);
        chunk_lines += 1;
    }

    push_chunk(&mut chunks, chunk_start, chunk_lines, &mut buffer);
    chunks
}

fn push_chunk(chunks: &mut Vec<TextChunk>, start_line: usize, line_count: usize, buffer: &mut String) {
    if line_count == 0 || buffer.trim().is_empty() {
        buffer.clear();
        return;
    }

    chunks.push(TextChunk {
        start_line: start_line as u32,
        end_line: (start_line + line_count - 1) as u32,
        text: std::mem::take(buffer),
    });
}

/// 把正文转成 FTS5 可检索的 token 串。
pub fn tokenize_for_fts(text: &str) -> String {
    let mut output = String::new();
    let mut word = String::new();

    for ch in text.chars() {
        if is_cjk(ch) {
            flush_word(&mut word, &mut output);
            output.push(ch);
            output.push(' ');
        } else if ch.is_alphanumeric() || ch == '_' {
            word.extend(ch.to_lowercase());
        } else {
            flush_word(&mut word, &mut output);
        }
    }
    flush_word(&mut word, &mut output);
    output
}

fn flush_word(word: &mut String, output: &mut String) {
    if word.is_empty() {
        return;
    }
    output.push_str(word);
    output.push(' ');
    word.clear();
}

pub(crate) fn is_cjk(ch: char) -> bool {
    matches!(
        ch as u32,
        0x3040..=0x30FF      // 日文假名
            | 0x3400..=0x4DBF // CJK 扩展 A
            | 0x4E00..=0x9FFF // CJK 基本区
            | 0xF900..=0xFAFF // CJK 兼容区
    )
}

/// 把用户查询转成安全的 FTS5 表达式。
///
/// 只输出由字母、数字、下划线或 CJK 字符组成的 token，杜绝把用户输入
/// 直接拼进 MATCH 造成语法错误或查询注入。
pub fn build_fts_query(query: &str) -> Option<String> {
    let mut terms: Vec<String> = Vec::new();
    let mut word = String::new();
    let mut cjk_run: Vec<char> = Vec::new();

    for ch in query.chars() {
        if is_cjk(ch) {
            flush_query_word(&mut word, &mut terms);
            cjk_run.push(ch);
        } else if ch.is_alphanumeric() || ch == '_' {
            flush_cjk_run(&mut cjk_run, &mut terms);
            word.extend(ch.to_lowercase());
        } else {
            flush_query_word(&mut word, &mut terms);
            flush_cjk_run(&mut cjk_run, &mut terms);
        }
    }
    flush_query_word(&mut word, &mut terms);
    flush_cjk_run(&mut cjk_run, &mut terms);

    if terms.is_empty() {
        None
    } else {
        Some(terms.join(" AND "))
    }
}

fn flush_query_word(word: &mut String, terms: &mut Vec<String>) {
    if !word.is_empty() {
        terms.push(format!("\"{word}\""));
        word.clear();
    }
}

fn flush_cjk_run(run: &mut Vec<char>, terms: &mut Vec<String>) {
    if run.is_empty() {
        return;
    }
    let phrase = run
        .iter()
        .map(|ch| ch.to_string())
        .collect::<Vec<_>>()
        .join(" ");
    terms.push(format!("\"{phrase}\""));
    run.clear();
}

/// 从正文提取一个人类可读标题。
pub fn extract_title(text: &str, fallback: &str) -> String {
    let mut lines = text.lines().peekable();

    // 跳过 YAML frontmatter，避免把 `title:` 之前的分隔符当标题。
    if lines.peek().map(|line| line.trim()) == Some("---") {
        lines.next();
        for line in lines.by_ref() {
            if line.trim() == "---" || line.trim() == "..." {
                break;
            }
        }
    }

    for line in lines {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let title = trimmed.trim_start_matches('#').trim();
        if title.is_empty() {
            continue;
        }
        return truncate_chars(title, 120);
    }

    truncate_chars(fallback, 120)
}

fn truncate_chars(value: &str, max: usize) -> String {
    if value.chars().count() <= max {
        return value.to_string();
    }
    let mut result: String = value.chars().take(max).collect();
    result.push('…');
    result
}

/// 根据文件类型判断证据来源类型。
pub fn source_type_for(rel_path: &str, mime: &str) -> EvidenceSourceType {
    let extension = rel_path
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(rel_path)
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_lowercase())
        .unwrap_or_default();

    if matches!(
        extension.as_str(),
        "md" | "markdown" | "mdx" | "html" | "htm" | "rst" | "pdf" | "docx" | "pptx" | "xlsx" | "epub"
    ) || mime == "text/markdown"
    {
        return EvidenceSourceType::Article;
    }

    if matches!(
        extension.as_str(),
        "rs" | "ts" | "tsx" | "js" | "jsx" | "mjs" | "cjs" | "py" | "go" | "java" | "c"
            | "h" | "cc" | "cpp" | "cxx" | "hpp" | "cs" | "rb" | "php" | "sh" | "bash"
            | "zsh" | "ps1" | "sql" | "json" | "yaml" | "yml" | "toml" | "xml" | "css"
            | "scss" | "less" | "vue" | "svelte" | "ipynb" | "tex" | "bib" | "m"
    ) {
        return EvidenceSourceType::Code;
    }

    EvidenceSourceType::Note
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks_preserve_line_ranges() {
        let text = "line1\nline2\nline3\nline4\nline5\nline6";
        let chunks = chunk_text(text, 100, 3);

        assert_eq!(chunks.len(), 2);
        assert_eq!((chunks[0].start_line, chunks[0].end_line), (1, 3));
        assert_eq!(chunks[0].text, "line1\nline2\nline3");
        assert_eq!((chunks[1].start_line, chunks[1].end_line), (4, 6));
        assert_eq!(chunks[1].text, "line4\nline5\nline6");
    }

    #[test]
    fn skips_blank_only_chunks() {
        let chunks = chunk_text("\n\n\n", 10, 10);
        assert!(chunks.is_empty());
    }

    #[test]
    fn fts_query_handles_chinese_and_english() {
        assert_eq!(
            build_fts_query("Tarjan 算法").as_deref(),
            Some("\"tarjan\" AND \"算 法\"")
        );
        assert!(build_fts_query("  !!  ").is_none());
    }

    #[test]
    fn tokenization_splits_cjk_but_keeps_words() {
        let tokens = tokenize_for_fts("Tarjan 算法 v2");
        assert!(tokens.contains("tarjan "));
        assert!(tokens.contains("算 "));
        assert!(tokens.contains("法 "));
        assert!(tokens.contains("v2 "));
    }

    #[test]
    fn title_skips_frontmatter_and_prefers_heading() {
        let text = "---\ntitle: 元数据标题\ndate: 2026-01-01\n---\n# 真正的标题\n正文";
        assert_eq!(extract_title(text, "fallback"), "真正的标题");
    }

    #[test]
    fn maps_code_and_article_types() {
        assert_eq!(
            source_type_for("content/post.md", "text/markdown"),
            EvidenceSourceType::Article
        );
        assert_eq!(
            source_type_for("src/main.rs", "text/x-rust"),
            EvidenceSourceType::Code
        );
        assert_eq!(
            source_type_for("notes/todo.txt", "text/plain"),
            EvidenceSourceType::Note
        );
    }
}
