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

/// 渐进降级（AND -> 强词项 OR -> 中文二元组 OR）词法检索所需的查询结构。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelaxedFtsQuery {
    /// 第二阶段：仅包含高辨识度完整词项的 `OR` 表达式（毫秒级，避免展开泛化二元组拖慢大代码仓）。
    pub strong_fts_expr: Option<String>,
    /// 第三阶段兜底：包含中文二元组的 `OR` 表达式（仅在第二阶段命中不足时触发）。
    pub fts_expr: String,
    /// 去重后的全部检索词/中文二元组，用于覆盖度打分与过滤假阳性。
    pub match_terms: Vec<String>,
    /// 较强辨识度词项（英文/数字词或 2–5 字中文短词），命中时权重更高。
    pub strong_terms: Vec<String>,
}

const CN_STOP_PHRASES: &[&str] = &[
    "有哪些", "有什么", "怎么做", "怎么用", "是什么", "能不能", "是不是", "为什么",
    "该如何", "怎么", "怎样", "如何", "什么", "很多", "大量", "里面", "里的", "里有",
    "以及", "或者", "可以", "应该", "帮我", "请问", "一下", "这个", "那个", "进行",
    "关于", "一个", "一些", "比较", "非常", "是否", "用于", "的话", "还是", "但是",
    "而且", "并且", "如果", "然后", "通过", "使用", "其中",
];

const EN_STOP_WORDS: &[&str] = &[
    "the", "a", "an", "of", "in", "to", "for", "and", "or", "is", "are", "was", "were",
    "be", "been", "how", "what", "why", "where", "when", "with", "on", "at", "by", "from",
    "can", "does", "do", "this", "that", "these", "those", "into", "about",
];

fn is_cn_stop_char(ch: char) -> bool {
    matches!(
        ch,
        '的' | '了' | '吗' | '呢' | '啊' | '吧' | '呀' | '哦' | '嘛' | '里' | '把' | '被'
            | '给' | '让' | '很' | '都' | '也' | '挺' | '咱' | '您' | '谁' | '哪' | '啥'
            | '咋' | '么' | '哈' | '该' | '和' | '与' | '或' | '跟' | '及' | '在' | '找'
            | '有' | '多' | '是' | '用'
    )
}

fn split_cjk_segments(run: &[char]) -> Vec<String> {
    let raw: String = run.iter().collect();
    let mut masked = raw;
    for phrase in CN_STOP_PHRASES {
        if masked.contains(phrase) {
            masked = masked.replace(phrase, " ");
        }
    }

    let mut segments: Vec<String> = Vec::new();
    let mut cur = String::new();
    for ch in masked.chars() {
        if ch.is_whitespace() || is_cn_stop_char(ch) {
            if !cur.is_empty() {
                segments.push(std::mem::take(&mut cur));
            }
        } else {
            cur.push(ch);
        }
    }
    if !cur.is_empty() {
        segments.push(cur);
    }
    segments
}

fn cjk_phrase_fts(segment: &str) -> String {
    let phrase = segment
        .chars()
        .map(|ch| ch.to_string())
        .collect::<Vec<_>>()
        .join(" ");
    format!("\"{phrase}\"")
}

/// 把用户查询转成安全的 FTS5 严格表达式（第一阶段：精确短语 AND）。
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

/// 构造第二阶段渐进降级查询（中文停用词切分 + 二元组 + 英文词项 `OR`）。
///
/// 解决多词查询与中文自然语言问句在严格 `AND` 下 0 命中的问题；
/// 返回的 `match_terms` 与 `strong_terms` 供索引层做词项覆盖度重排与噪声过滤。
pub fn build_fts_relaxed_query(query: &str) -> Option<RelaxedFtsQuery> {
    let mut strong_fts_terms: Vec<String> = Vec::new();
    let mut fts_terms: Vec<String> = Vec::new();
    let mut match_terms: Vec<String> = Vec::new();
    let mut strong_terms: Vec<String> = Vec::new();

    let push_unique = |list: &mut Vec<String>, item: String| {
        if !item.is_empty() && !list.contains(&item) {
            list.push(item);
        }
    };

    let is_pure_year_or_digits = |s: &str| s.chars().all(|c| c.is_ascii_digit());

    let mut word = String::new();
    let mut cjk_run: Vec<char> = Vec::new();

    let flush_ascii = |w: &mut String,
                       strong_fts: &mut Vec<String>,
                       fts: &mut Vec<String>,
                       matches: &mut Vec<String>,
                       strong: &mut Vec<String>| {
        if w.is_empty() {
            return;
        }
        let token = std::mem::take(w);
        if token.len() >= 2 && !EN_STOP_WORDS.contains(&token.as_str()) {
            let quoted = format!("\"{token}\"");
            if !is_pure_year_or_digits(&token) && !strong_fts.contains(&quoted) {
                strong_fts.push(quoted.clone());
            }
            if !fts.contains(&quoted) {
                fts.push(quoted);
            }
            if !matches.contains(&token) {
                matches.push(token.clone());
            }
            if !strong.contains(&token) {
                strong.push(token);
            }
        }
    };

    let flush_cjk = |run: &mut Vec<char>,
                     strong_fts: &mut Vec<String>,
                     fts: &mut Vec<String>,
                     matches: &mut Vec<String>,
                     strong: &mut Vec<String>| {
        if run.is_empty() {
            return;
        }
        let segments = split_cjk_segments(run);
        run.clear();
        for seg in segments {
            let chars: Vec<char> = seg.chars().collect();
            if chars.len() < 2 {
                continue;
            }
            if chars.len() <= 5 {
                let expr = cjk_phrase_fts(&seg);
                if !strong_fts.contains(&expr) {
                    strong_fts.push(expr.clone());
                }
                if !fts.contains(&expr) {
                    fts.push(expr);
                }
                if !matches.contains(&seg) {
                    matches.push(seg.clone());
                }
                if !strong.contains(&seg) {
                    strong.push(seg.clone());
                }
            }
            if chars.len() >= 3 {
                for pair in chars.windows(2) {
                    let bigram: String = pair.iter().collect();
                    let expr = cjk_phrase_fts(&bigram);
                    if !fts.contains(&expr) {
                        fts.push(expr);
                    }
                    if !matches.contains(&bigram) {
                        matches.push(bigram);
                    }
                }
            }
        }
    };

    for ch in query.chars() {
        if is_cjk(ch) {
            flush_ascii(&mut word, &mut strong_fts_terms, &mut fts_terms, &mut match_terms, &mut strong_terms);
            cjk_run.push(ch);
        } else if ch.is_alphanumeric() || ch == '_' {
            flush_cjk(&mut cjk_run, &mut strong_fts_terms, &mut fts_terms, &mut match_terms, &mut strong_terms);
            word.extend(ch.to_lowercase());
        } else {
            flush_ascii(&mut word, &mut strong_fts_terms, &mut fts_terms, &mut match_terms, &mut strong_terms);
            flush_cjk(&mut cjk_run, &mut strong_fts_terms, &mut fts_terms, &mut match_terms, &mut strong_terms);
        }
    }
    flush_ascii(&mut word, &mut strong_fts_terms, &mut fts_terms, &mut match_terms, &mut strong_terms);
    flush_cjk(&mut cjk_run, &mut strong_fts_terms, &mut fts_terms, &mut match_terms, &mut strong_terms);

    // 兜底：若去停用词后没有任何词（例如单字查询），退回原始词项。
    if fts_terms.is_empty() {
        let fallback = build_fts_query(query)?;
        push_unique(&mut fts_terms, fallback);
    }

    // 按词项长度降序保留高辨识度强词项，控制单次 OR 子句数确保 160k 分块仍保持毫秒级。
    strong_fts_terms.sort_by(|a, b| b.len().cmp(&a.len()));
    strong_fts_terms.truncate(8);
    let strong_fts_expr = if strong_fts_terms.is_empty() {
        None
    } else {
        Some(strong_fts_terms.join(" OR "))
    };

    fts_terms.truncate(14);

    Some(RelaxedFtsQuery {
        strong_fts_expr,
        fts_expr: fts_terms.join(" OR "),
        match_terms,
        strong_terms,
    })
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
    fn relaxed_fts_query_segments_multi_term_and_natural_chinese() {
        let multi = build_fts_relaxed_query("层次分析法 AHP 权重矩阵 一致性检验").unwrap();
        assert!(multi.fts_expr.contains(" OR "));
        assert!(multi.strong_terms.iter().any(|t| t == "层次分析法"));
        assert!(multi.strong_terms.iter().any(|t| t == "ahp"));
        assert!(multi.strong_terms.iter().any(|t| t == "权重矩阵"));
        assert!(multi.strong_terms.iter().any(|t| t == "一致性检验"));

        let natural = build_fts_relaxed_query("数据表里有很多空值和离群点该怎么预处理").unwrap();
        assert!(natural.match_terms.iter().any(|t| t == "空值"));
        assert!(natural.match_terms.iter().any(|t| t == "离群"));
        assert!(natural.match_terms.iter().any(|t| t == "预处理"));
        assert!(!natural.match_terms.iter().any(|t| t.contains("怎么")));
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
