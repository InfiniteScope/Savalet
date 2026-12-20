//! 文本分块、FTS5 词法化与标题提取。
//!
//! 中文没有空格分词，SQLite FTS5 自带的 `unicode61` 会把整段中文当成一个词。
//! 为了让中文也能按词命中，这里在写入 FTS 前把每个 CJK 字符拆成独立 token，
//! 查询时再用短语（相邻 token）还原词序。这样不需要引入额外分词依赖，
//! 代价是索引体积略大，但本地单机场景完全可接受。

use savalet_protocol::{ChunkingConfig, EvidenceSourceType};

/// 一个保留原始行号范围与可选标题路径的文本块。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TextChunk {
    /// 1 基、包含。
    pub start_line: u32,
    /// 1 基、包含。
    pub end_line: u32,
    pub text: String,
    /// 该块所属的 Markdown 标题层级路径（如 `检索设计 > 混合排序`）。
    pub heading: Option<String>,
}

/// 按行切块，保证 `start_line..=end_line` 能精确定位回原文（兼容旧调用方）。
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
            push_chunk(&mut chunks, chunk_start, chunk_lines, &mut buffer, None);
            chunk_start = line_number;
            chunk_lines = 0;
        }

        if !buffer.is_empty() {
            buffer.push('\n');
        }
        buffer.push_str(line);
        chunk_lines += 1;
    }

    push_chunk(&mut chunks, chunk_start, chunk_lines, &mut buffer, None);
    chunks
}

#[derive(Debug, Clone)]
struct LineBlock {
    /// 0 基切片起止（左闭右开），对应原始 `lines` 数组下标。
    start_idx: usize,
    end_idx: usize,
    heading: Option<String>,
    heading_level: Option<u8>,
    is_code: bool,
    /// 遇到用户显式指定的自定义分隔符时强制在此块之前断块，绝不跨分隔符合并。
    hard_break: bool,
}

fn decode_separator(raw: &str) -> String {
    raw.replace("\\n", "\n").replace("\\t", "\t")
}

fn parse_atx_heading(line: &str) -> Option<(u8, String)> {
    let trimmed = line.trim_start();
    if !trimmed.starts_with('#') {
        return None;
    }
    let hashes = trimmed.chars().take_while(|c| *c == '#').count();
    if hashes == 0 || hashes > 6 {
        return None;
    }
    let rest = &trimmed[hashes..];
    if !rest.is_empty() && !rest.starts_with(' ') && !rest.starts_with('\t') {
        return None;
    }
    let title = rest.trim().trim_end_matches('#').trim();
    if title.is_empty() {
        return None;
    }
    Some((hashes as u8, truncate_chars(title, 80)))
}

fn parse_fence_marker(line: &str) -> Option<(char, usize, bool)> {
    let leading_spaces = line.chars().take_while(|c| *c == ' ').count();
    if leading_spaces > 3 {
        return None;
    }
    let rest = &line[leading_spaces..];
    let first = rest.chars().next()?;
    if first != '`' && first != '~' {
        return None;
    }
    let len = rest.chars().take_while(|c| *c == first).count();
    if len < 3 {
        return None;
    }
    let trailing = &rest[len..];
    // 反引号围栏开启行的信息字符串内不能包含反引号（CommonMark 规范）。
    if first == '`' && trailing.contains('`') {
        return None;
    }
    Some((first, len, trailing.trim().is_empty()))
}

fn format_heading_path(stack: &[(u8, String)]) -> Option<String> {
    if stack.is_empty() {
        return None;
    }
    let joined = stack
        .iter()
        .map(|(_, title)| title.as_str())
        .collect::<Vec<_>>()
        .join(" > ");
    Some(truncate_chars(&joined, 160))
}

fn line_matches_custom_separator(line: &str, sep: &str) -> bool {
    if sep.is_empty() {
        return false;
    }
    let trimmed_sep = sep.trim();
    if trimmed_sep.is_empty() {
        return line.trim().is_empty();
    }
    line.trim() == trimmed_sep || line.contains(trimmed_sep)
}

/// 按结构与配置切块：
/// - `smart_chunk = true`：沿 Markdown 标题、代码块围栏（不腰斩）、空行段落和可选分隔符切分，
///   同时记录标题层级路径；
/// - `smart_chunk = false`：按自定义分隔符（默认空行 `\n\n`）切分；
/// - 两种模式均严格按完整行对齐并支持行级重叠（`chunk_overlap_chars`），
///   确保每个分块的 `start_line..=end_line` 与原文 100% 一致。
pub fn chunk_text_with_config(text: &str, config: &ChunkingConfig) -> Vec<TextChunk> {
    let cfg = config.clamped();
    let lines: Vec<&str> = text.lines().collect();
    if lines.is_empty() {
        return Vec::new();
    }

    let custom_sep = decode_separator(&cfg.chunk_separator);
    let blocks = if cfg.smart_chunk {
        collect_smart_blocks(&lines, &custom_sep)
    } else {
        collect_delimited_blocks(&lines, if custom_sep.is_empty() { "\n\n" } else { &custom_sep })
    };

    pack_blocks_into_chunks(&lines, &blocks, &cfg)
}

fn collect_smart_blocks(lines: &[&str], custom_sep: &str) -> Vec<LineBlock> {
    let mut blocks: Vec<LineBlock> = Vec::new();
    let mut heading_stack: Vec<(u8, String)> = Vec::new();
    let mut idx = 0usize;

    // 跳过文件开头的 YAML frontmatter，把它保留为一个独立前置块而不误判为标题。
    if lines.first().map(|l| l.trim()) == Some("---") {
        let mut end = 1usize;
        while end < lines.len() {
            let trimmed = lines[end].trim();
            end += 1;
            if trimmed == "---" || trimmed == "..." {
                break;
            }
        }
        blocks.push(LineBlock {
            start_idx: 0,
            end_idx: end,
            heading: None,
            heading_level: None,
            is_code: false,
            hard_break: false,
        });
        idx = end;
    }

    let mut cur_start: Option<usize> = None;
    let mut cur_heading_level: Option<u8> = None;
    let mut active_fence: Option<(char, usize)> = None;
    let mut code_start: Option<usize> = None;
    let mut next_hard_break = false;

    let flush_prose = |start_opt: &mut Option<usize>,
                       level_opt: &mut Option<u8>,
                       hard_break_flag: &mut bool,
                       end_idx: usize,
                       stack: &[(u8, String)],
                       out: &mut Vec<LineBlock>| {
        if let Some(start) = start_opt.take() {
            if start < end_idx {
                out.push(LineBlock {
                    start_idx: start,
                    end_idx,
                    heading: format_heading_path(stack),
                    heading_level: level_opt.take(),
                    is_code: false,
                    hard_break: std::mem::take(hard_break_flag),
                });
            } else {
                *level_opt = None;
            }
        }
    };

    while idx < lines.len() {
        let line = lines[idx];

        if let Some((fence_ch, fence_len)) = active_fence {
            if let Some((ch, len, trailing_empty)) = parse_fence_marker(line) {
                if ch == fence_ch && len >= fence_len && trailing_empty {
                    let start = code_start.take().unwrap_or(idx);
                    blocks.push(LineBlock {
                        start_idx: start,
                        end_idx: idx + 1,
                        heading: format_heading_path(&heading_stack),
                        heading_level: None,
                        is_code: true,
                        hard_break: std::mem::take(&mut next_hard_break),
                    });
                    active_fence = None;
                }
            }
            idx += 1;
            continue;
        }

        if let Some((ch, len, _)) = parse_fence_marker(line) {
            flush_prose(
                &mut cur_start,
                &mut cur_heading_level,
                &mut next_hard_break,
                idx,
                &heading_stack,
                &mut blocks,
            );
            active_fence = Some((ch, len));
            code_start = Some(idx);
            idx += 1;
            continue;
        }

        if let Some((level, title)) = parse_atx_heading(line) {
            flush_prose(
                &mut cur_start,
                &mut cur_heading_level,
                &mut next_hard_break,
                idx,
                &heading_stack,
                &mut blocks,
            );
            while let Some((top_level, _)) = heading_stack.last() {
                if *top_level >= level {
                    heading_stack.pop();
                } else {
                    break;
                }
            }
            heading_stack.push((level, title));
            cur_start = Some(idx);
            cur_heading_level = Some(level);
            idx += 1;
            continue;
        }

        if line.trim().is_empty() {
            flush_prose(
                &mut cur_start,
                &mut cur_heading_level,
                &mut next_hard_break,
                idx,
                &heading_stack,
                &mut blocks,
            );
            idx += 1;
            continue;
        }

        if !custom_sep.is_empty() && line_matches_custom_separator(line, custom_sep) {
            flush_prose(
                &mut cur_start,
                &mut cur_heading_level,
                &mut next_hard_break,
                idx,
                &heading_stack,
                &mut blocks,
            );
            next_hard_break = true;
            // 分隔符行本身若含有效内容则单独成块，否则作为切分边界跳过。
            let trimmed_sep = custom_sep.trim();
            if line.trim() != trimmed_sep && !line.trim().is_empty() {
                blocks.push(LineBlock {
                    start_idx: idx,
                    end_idx: idx + 1,
                    heading: format_heading_path(&heading_stack),
                    heading_level: None,
                    is_code: false,
                    hard_break: std::mem::take(&mut next_hard_break),
                });
                next_hard_break = true;
            }
            idx += 1;
            continue;
        }

        if cur_start.is_none() {
            cur_start = Some(idx);
        }
        idx += 1;
    }

    if let Some(start) = code_start.take() {
        blocks.push(LineBlock {
            start_idx: start,
            end_idx: lines.len(),
            heading: format_heading_path(&heading_stack),
            heading_level: None,
            is_code: true,
            hard_break: std::mem::take(&mut next_hard_break),
        });
    } else {
        flush_prose(
            &mut cur_start,
            &mut cur_heading_level,
            &mut next_hard_break,
            lines.len(),
            &heading_stack,
            &mut blocks,
        );
    }

    blocks
}

fn collect_delimited_blocks(lines: &[&str], sep: &str) -> Vec<LineBlock> {
    let mut blocks: Vec<LineBlock> = Vec::new();
    let blank_split = sep == "\n\n" || sep.trim().is_empty();
    let mut cur_start: Option<usize> = None;
    let mut next_hard_break = false;

    for (idx, line) in lines.iter().enumerate() {
        let is_break = if blank_split {
            line.trim().is_empty()
        } else {
            line_matches_custom_separator(line, sep)
        };
        if is_break {
            if let Some(start) = cur_start.take() {
                if start < idx {
                    blocks.push(LineBlock {
                        start_idx: start,
                        end_idx: idx,
                        heading: None,
                        heading_level: None,
                        is_code: false,
                        hard_break: std::mem::take(&mut next_hard_break),
                    });
                }
            }
            if !blank_split {
                next_hard_break = true;
                // 只丢弃独占一行的分隔符。行内分隔保留整行和原始行号，与智能分段一致。
                if line.trim() != sep.trim() && !line.trim().is_empty() {
                    blocks.push(LineBlock {
                        start_idx: idx,
                        end_idx: idx + 1,
                        heading: None,
                        heading_level: None,
                        is_code: false,
                        hard_break: true,
                    });
                }
            }
        } else if cur_start.is_none() {
            cur_start = Some(idx);
        }
    }

    if let Some(start) = cur_start {
        if start < lines.len() {
            blocks.push(LineBlock {
                start_idx: start,
                end_idx: lines.len(),
                heading: None,
                heading_level: None,
                is_code: false,
                hard_break: next_hard_break,
            });
        }
    }

    blocks
}

fn span_char_count(lines: &[&str], start_idx: usize, end_idx: usize) -> usize {
    if start_idx >= end_idx {
        return 0;
    }
    let text_chars: usize = lines[start_idx..end_idx]
        .iter()
        .map(|l| l.chars().count())
        .sum();
    text_chars + (end_idx - start_idx).saturating_sub(1)
}

fn emit_line_range(
    chunks: &mut Vec<TextChunk>,
    lines: &[&str],
    mut start_idx: usize,
    mut end_idx: usize,
    heading: Option<String>,
) {
    while start_idx < end_idx && lines[start_idx].trim().is_empty() {
        start_idx += 1;
    }
    while end_idx > start_idx && lines[end_idx - 1].trim().is_empty() {
        end_idx -= 1;
    }
    if start_idx >= end_idx {
        return;
    }
    chunks.push(TextChunk {
        start_line: (start_idx + 1) as u32,
        end_line: end_idx as u32,
        text: lines[start_idx..end_idx].join("\n"),
        heading,
    });
}

/// 计算上一块末尾可用于行级重叠的起始行下标（0 基）。
fn compute_overlap_start(
    lines: &[&str],
    prev_start: usize,
    prev_end: usize,
    overlap_chars: usize,
) -> usize {
    if overlap_chars == 0 || prev_end <= prev_start + 1 {
        return prev_end;
    }
    let prev_len = prev_end - prev_start;
    let max_overlap_lines = (prev_len / 2).max(1);
    let mut acc_chars = 0usize;
    let mut taken_lines = 0usize;
    let mut start = prev_end;

    while start > prev_start && taken_lines < max_overlap_lines {
        let candidate = start - 1;
        let line_chars = lines[candidate].chars().count() + usize::from(taken_lines > 0);
        if taken_lines > 0 && acc_chars + line_chars > overlap_chars {
            break;
        }
        acc_chars += line_chars;
        taken_lines += 1;
        start = candidate;
        if acc_chars >= overlap_chars {
            break;
        }
    }
    // 跳过重叠前导纯空行，保持起始行干净。
    while start < prev_end && lines[start].trim().is_empty() {
        start += 1;
    }
    start
}

fn split_oversized_range(
    chunks: &mut Vec<TextChunk>,
    lines: &[&str],
    start_idx: usize,
    end_idx: usize,
    heading: Option<String>,
    cfg: &ChunkingConfig,
) {
    let mut pos = start_idx;
    while pos < end_idx {
        let mut cur_end = pos;
        let mut chars = 0usize;
        let mut count = 0usize;
        while cur_end < end_idx {
            let add = lines[cur_end].chars().count() + usize::from(count > 0);
            if count > 0 && (count >= cfg.max_lines_per_chunk || chars + add > cfg.chunk_size_chars) {
                break;
            }
            chars += add;
            count += 1;
            cur_end += 1;
        }
        if cur_end == pos {
            cur_end = (pos + 1).min(end_idx);
        }
        emit_line_range(chunks, lines, pos, cur_end, heading.clone());
        if cur_end >= end_idx {
            break;
        }
        let next_pos = compute_overlap_start(lines, pos, cur_end, cfg.chunk_overlap_chars);
        pos = if next_pos > pos && next_pos < cur_end {
            next_pos
        } else {
            cur_end
        };
    }
}

fn pack_blocks_into_chunks(
    lines: &[&str],
    blocks: &[LineBlock],
    cfg: &ChunkingConfig,
) -> Vec<TextChunk> {
    let mut chunks: Vec<TextChunk> = Vec::new();
    let mut cur_start: Option<usize> = None;
    let mut cur_end: usize = 0;
    let mut cur_heading: Option<String> = None;

    for block in blocks {
        let block_chars = span_char_count(lines, block.start_idx, block.end_idx);
        let block_lines = block.end_idx.saturating_sub(block.start_idx);

        // 单个超长块（超长段落或超大代码块）：先落盘当前块，再行级滑动窗口拆分。
        if block_chars > cfg.chunk_size_chars || block_lines > cfg.max_lines_per_chunk {
            if let Some(start) = cur_start.take() {
                emit_line_range(&mut chunks, lines, start, cur_end, cur_heading.take());
            }
            split_oversized_range(
                &mut chunks,
                lines,
                block.start_idx,
                block.end_idx,
                block.heading.clone(),
                cfg,
            );
            continue;
        }

        if let Some(start) = cur_start {
            let combined_chars = span_char_count(lines, start, block.end_idx);
            let combined_lines = block.end_idx.saturating_sub(start);
            let cur_chars = span_char_count(lines, start, cur_end);

            let is_major_heading = matches!(block.heading_level, Some(1 | 2));
            let is_new_section_break = block.heading_level.is_some()
                && (is_major_heading || cur_chars >= cfg.chunk_size_chars / 3);
            let exceeds_budget = combined_chars > cfg.chunk_size_chars
                || combined_lines > cfg.max_lines_per_chunk;

            if block.hard_break || exceeds_budget || is_new_section_break {
                emit_line_range(&mut chunks, lines, start, cur_end, cur_heading.clone());

                // 跨一级/二级大标题或显式自定义分隔符时不把上一块尾行重叠进新块；同章内按行级重叠延续语境。
                let overlap_start = if !block.hard_break
                    && !is_major_heading
                    && cfg.chunk_overlap_chars > 0
                {
                    let candidate =
                        compute_overlap_start(lines, start, cur_end, cfg.chunk_overlap_chars);
                    let overlap_plus_block = span_char_count(lines, candidate, block.end_idx);
                    let overlap_plus_lines = block.end_idx.saturating_sub(candidate);
                    if candidate < block.start_idx
                        && overlap_plus_block <= cfg.chunk_size_chars
                        && overlap_plus_lines <= cfg.max_lines_per_chunk
                    {
                        candidate
                    } else {
                        block.start_idx
                    }
                } else {
                    block.start_idx
                };

                cur_start = Some(overlap_start);
                cur_end = block.end_idx;
                cur_heading = block.heading.clone();
            } else {
                cur_end = block.end_idx;
                if cur_heading.is_none() && block.heading.is_some() {
                    cur_heading = block.heading.clone();
                }
            }
        } else {
            cur_start = Some(block.start_idx);
            cur_end = block.end_idx;
            cur_heading = block.heading.clone();
        }
    }

    if let Some(start) = cur_start {
        emit_line_range(&mut chunks, lines, start, cur_end, cur_heading);
    }

    // 兜底：避免非空且全为代码块外孤立文本漏切。
    let _ = blocks.iter().any(|b| b.is_code);
    chunks
}

fn push_chunk(
    chunks: &mut Vec<TextChunk>,
    start_line: usize,
    line_count: usize,
    buffer: &mut String,
    heading: Option<String>,
) {
    if line_count == 0 || buffer.trim().is_empty() {
        buffer.clear();
        return;
    }

    chunks.push(TextChunk {
        start_line: start_line as u32,
        end_line: (start_line + line_count - 1) as u32,
        text: std::mem::take(buffer),
        heading,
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
            | '有' | '多' | '是'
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

    // 只扩展简短的英文自然语言检索；精确阶段、代码标识符、中英混排均不改写。
    // 长句扩展会让同一词的不同形式反复贡献 BM25 分数，反而挤掉稀有术语。
    if match_terms.len() <= 2
        && query
            .bytes()
            .all(|b| b.is_ascii_alphabetic() || b.is_ascii_whitespace())
    {
        for term in &match_terms {
            if let Some(other) = english_number_variant(term) {
                let quoted = format!("\"{other}\"");
                push_unique(&mut strong_fts_terms, quoted.clone());
                push_unique(&mut fts_terms, quoted);
            }
        }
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

fn english_number_variant(term: &str) -> Option<String> {
    if term.len() < 4
        || term.ends_with("ss")
        || term.ends_with("us")
        || term.ends_with("is")
        || matches!(term, "species" | "series")
    {
        return None;
    }
    let takes_es = |word: &str| word.ends_with('x') || word.ends_with("sh") || word.ends_with("ch");
    if takes_es(term) {
        return Some(format!("{term}es"));
    }
    if let Some(base) = term
        .strip_suffix("es")
        .filter(|s| s.len() >= 4 && takes_es(s))
    {
        return Some(base.to_string());
    }
    if let Some(base) = term.strip_suffix("ies").filter(|s| s.len() >= 2) {
        return Some(format!("{base}y"));
    }
    if let Some(base) = term.strip_suffix('s') {
        return (base.len() >= 4).then(|| base.to_string());
    }
    if let Some(base) = term.strip_suffix('y')
        && !base.ends_with(['a', 'e', 'i', 'o', 'u'])
    {
        return Some(format!("{base}ies"));
    }
    Some(format!("{term}s"))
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
    fn relaxed_english_expansion_preserves_identifiers_and_long_queries() {
        for (word, variant) in [
            ("pineapples", "pineapple"),
            ("battery", "batteries"),
            ("batteries", "battery"),
            ("airport scanners", "scanner"),
            ("index", "indexes"),
            ("patches", "patch"),
            ("hash", "hashes"),
        ] {
            assert!(
                build_fts_relaxed_query(word)
                    .unwrap()
                    .fts_expr
                    .contains(&format!("\"{variant}\""))
            );
            assert!(
                !build_fts_query(word)
                    .unwrap()
                    .contains(&format!("\"{variant}\""))
            );
        }
        for query in [
            "status",
            "analysis",
            "process",
            "users_table",
            "v2",
            "species",
            "series",
        ] {
            assert!(
                !build_fts_relaxed_query(query)
                    .unwrap()
                    .fts_expr
                    .contains(" OR ")
            );
        }
        assert!(
            !build_fts_relaxed_query("index.search")
                .unwrap()
                .fts_expr
                .contains("indexs")
        );
        for query in ["battery cells performance", "中文 battery"] {
            assert!(
                !build_fts_relaxed_query(query)
                    .unwrap()
                    .fts_expr
                    .contains("batteries")
            );
        }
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

    #[test]
    fn smart_chunk_preserves_headings_fences_and_exact_line_numbers() {
        let text = [
            "# 第一章 架构",
            "这是第一章的介绍段落。",
            "",
            "## 1.1 代码示例",
            "```rust",
            "fn alpha() {",
            "    println!(\"hello\");",
            "}",
            "```",
            "",
            "# 第二章 检索",
            "这里是第二章的详细内容，包含混合检索与相邻分块拼接说明。",
        ]
        .join("\n");
        let lines: Vec<&str> = text.lines().collect();
        let cfg = ChunkingConfig {
            smart_chunk: true,
            chunk_size_chars: 220,
            chunk_overlap_chars: 0,
            chunk_separator: String::new(),
            max_lines_per_chunk: 50,
        };
        let chunks = chunk_text_with_config(&text, &cfg);
        assert!(chunks.len() >= 2, "应按大标题分离章节");
        for chunk in &chunks {
            let expected = lines[(chunk.start_line - 1) as usize..chunk.end_line as usize].join("\n");
            assert_eq!(chunk.text, expected, "分块原文必须与行号范围 100% 严格一致");
        }
        assert!(
            chunks
                .iter()
                .any(|c| c.text.contains("```rust") && c.text.contains("println!") && c.text.contains("```")),
            "代码块围栏不应被腰斩"
        );
        assert!(
            chunks
                .iter()
                .any(|c| c.heading.as_deref() == Some("第二章 检索")),
            "应保留章节标题路径"
        );
    }

    #[test]
    fn smart_chunk_applies_line_aligned_overlap() {
        let mut raw_lines = vec!["# 长文档".to_string()];
        for i in 1..=30 {
            raw_lines.push(format!("第 {i:02} 行：这是一段用于测试行级重叠切块的示例文字内容。"));
        }
        let text = raw_lines.join("\n");
        let cfg = ChunkingConfig {
            smart_chunk: true,
            chunk_size_chars: 260,
            chunk_overlap_chars: 80,
            chunk_separator: String::new(),
            max_lines_per_chunk: 80,
        };
        let chunks = chunk_text_with_config(&text, &cfg);
        assert!(chunks.len() >= 3);
        let mut saw_overlap = false;
        for pair in chunks.windows(2) {
            if pair[1].start_line <= pair[0].end_line {
                saw_overlap = true;
            }
            assert!(pair[1].start_line > pair[0].start_line, "窗口必须单调前进");
        }
        assert!(saw_overlap, "启用重叠时相邻分块应有行级重叠");
    }

    #[test]
    fn inline_delimiters_preserve_facts_and_exact_line_numbers() {
        let cfg = ChunkingConfig {
            smart_chunk: false, chunk_separator: "---".into(), chunk_overlap_chars: 0,
            ..Default::default()
        };
        let chunks = chunk_text_with_config("标题\n北站---截止 9 月\n---\n南站---截止 10 月\n尾注", &cfg);
        for (line, text) in [(2, "北站---截止 9 月"), (4, "南站---截止 10 月")] {
            let hit = chunks.iter().find(|chunk| chunk.text == text).unwrap();
            assert_eq!((hit.start_line, hit.end_line), (line, line));
        }
    }

    #[test]
    fn delimiter_mode_splits_on_custom_separator() {
        let text = "第一部分内容\n===\n第二部分内容\n===\n第三部分内容";
        let cfg = ChunkingConfig {
            smart_chunk: false,
            chunk_size_chars: 200,
            chunk_overlap_chars: 0,
            chunk_separator: "===".to_string(),
            max_lines_per_chunk: 50,
        };
        let chunks = chunk_text_with_config(text, &cfg);
        assert!(!chunks.is_empty());
        assert!(!chunks.iter().any(|c| c.text.contains("===")));
    }
}
