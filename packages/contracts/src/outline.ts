import { IpcClientError, ipcDenialCode } from "./http-client.ts";
import { createHash } from "node:crypto";
import type {
  DocumentOutline,
  DocumentOutlineNode,
  IndexOutlineParams,
  IndexOutlineResult,
  OutlineSourceKind,
  SavaletdClient,
} from "./types.ts";

/**
 * 分层文档导航（L0 概览 → L1 章节树 → L2 行号切片 / D023）。
 *
 * 设计目标：
 * - 100% 确定性 0-LLM 解析，毫秒级为 Markdown、学术 PDF 论文与源码文件构建精确到 1-based 行号的章节树；
 * - 父级节点 `start_line..end_line` 完整覆盖整个子树区间，子节点精准锚定各自小节，方便 Agent 按需 `slice`；
 * - 支持合并按 `(doc_id, content_hash)` 持久化缓存的快模型 L0/L1 一句话摘要，源码变更时自动失效；
 * - 零外部依赖，可在 `sqlite-client.ts`（离线直读）、`apps/cli`、`apps/mcp-server` 与 `apps/server` 共享复用。
 */

export interface BuildOutlineInput {
  doc_id: string;
  file_id: string;
  workspace_id: string;
  rel_path: string;
  title?: string;
  mime?: string;
  visibility: string;
  content_hash: string;
  text: string;
  max_depth?: number;
  max_nodes?: number;
  generated_at?: string;
}

export interface CachedOutlineSummary {
  doc_id: string;
  content_hash: string;
  l0_summary: string;
  /** 按 `node_id` 或 `heading_path` 索引的 L1 章节一句话摘要。 */
  node_summaries: Record<string, string>;
  model?: string;
  updated_at: string;
}

export interface FormatOutlineOptions {
  max_depth?: number;
  include_preview?: boolean;
}

interface RawHeading {
  level: number;
  title: string;
  line: number; // 1-based
}

const DEFAULT_MAX_DEPTH = 4;
const DEFAULT_MAX_NODES = 120;
const FALLBACK_WINDOW_LINES = 150;

const CODE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "rs",
  "py",
  "go",
  "java",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "kt",
  "swift",
]);

const MARKDOWN_EXTENSIONS = new Set(["md", "mdx", "markdown"]);

const ENGLISH_PAPER_SECTIONS =
  /^(?:abstract|introduction|background|related\s+work|preliminaries|overview|problem\s+(?:statement|formulation|definition|setup)|methodology|methods?|proposed\s+method|approach|framework|architecture|system\s+design|design|implementation|experiments?|experimental\s+(?:setup|settings|results)|evaluation|results?(?:\s+and\s+(?:discussion|analysis))?|ablation\s+stud(?:y|ies)|analysis|discussion|limitations?|broader\s+impact|ethics\s+statement|future\s+work|conclusions?(?:\s+and\s+future\s+work)?|acknowledg?ments?|references|bibliography|appendix(?:\s+[A-Z0-9]+)?)$/i;

const CHINESE_PAPER_SECTIONS =
  /^(?:摘\s*要|引\s*言|绪\s*论|前\s*言|研究背景|相关工作|文献综述|问题重述|问题分析|模型假设|符号说明|数据预处理|模型建立(?:与求解)?|模型求解|算法设计|实验(?:设置|结果|分析)|结果分析|灵敏度分析|误差分析|模型的评价(?:与推广)?|模型评价|模型优缺点|结\s*论|总结与展望|参考文献|致\s*谢|附\s*录)$/;

function fileExtension(relPath: string): string {
  const clean = relPath.split(/[?#]/)[0] ?? "";
  const dot = clean.lastIndexOf(".");
  if (dot < 0 || dot === clean.length - 1) return "";
  return clean.slice(dot + 1).toLowerCase();
}

function baseFileName(relPath: string): string {
  const normalized = relPath.replace(/\\/g, "/");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function clipText(value: string, maxChars: number): string {
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function detectSourceKind(relPath: string, mime: string, lines: readonly string[]): OutlineSourceKind {
  const ext = fileExtension(relPath);
  if (ext === "pdf" || mime === "application/pdf") return "paper";
  if (MARKDOWN_EXTENSIONS.has(ext) || mime === "text/markdown") return "markdown";
  if (CODE_EXTENSIONS.has(ext)) return "code";
  // 兼容已转成纯文本但带 `## Page N` 标记的富文档解析产物
  let pageMarkers = 0;
  for (let i = 0; i < Math.min(lines.length, 400); i += 1) {
    if (/^##\s+Page\s+\d+\s*$/i.test(lines[i]!.trim())) {
      pageMarkers += 1;
      if (pageMarkers >= 2) return "paper";
    }
  }
  return "text";
}

function parseAtxHeading(line: string): { level: number; title: string } | null {
  const trimmed = line.trimStart();
  if (!trimmed.startsWith("#")) return null;
  let hashes = 0;
  while (hashes < trimmed.length && trimmed[hashes] === "#") hashes += 1;
  if (hashes === 0 || hashes > 6) return null;
  const rest = trimmed.slice(hashes);
  if (rest.length > 0 && rest[0] !== " " && rest[0] !== "\t") return null;
  const title = rest.trim().replace(/\s+#+\s*$/, "").trim();
  if (title.length === 0) return null;
  return { level: hashes, title: clipText(title, 96) };
}

function isFenceLine(line: string): { marker: "`" | "~"; len: number } | null {
  const trimmed = line.trimStart();
  if (trimmed.length < 3) return null;
  const ch = trimmed[0];
  if (ch !== "`" && ch !== "~") return null;
  let len = 0;
  while (len < trimmed.length && trimmed[len] === ch) len += 1;
  if (len < 3) return null;
  return { marker: ch, len };
}

function extractMarkdownHeadings(lines: readonly string[]): RawHeading[] {
  const headings: RawHeading[] = [];
  let activeFence: { marker: "`" | "~"; len: number } | null = null;
  let inFrontmatter = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (i === 0 && line.trim() === "---") {
      inFrontmatter = true;
      continue;
    }
    if (inFrontmatter) {
      if (line.trim() === "---" || line.trim() === "...") {
        inFrontmatter = false;
      }
      continue;
    }

    const fence = isFenceLine(line);
    if (fence) {
      if (!activeFence) {
        activeFence = fence;
      } else if (activeFence.marker === fence.marker && fence.len >= activeFence.len) {
        activeFence = null;
      }
      continue;
    }
    if (activeFence) continue;

    const parsed = parseAtxHeading(line);
    if (parsed) {
      headings.push({ level: parsed.level, title: parsed.title, line: i + 1 });
    }
  }
  return headings;
}

function looksLikeAcademicHeadingText(title: string): boolean {
  const clean = title.trim();
  if (clean.length < 3 || clean.length > 92) return false;
  // 排除完整句子、目录点引导线（`... 17`）、公式/代码赋值行、纯数字或表格行
  if (/[。；;!?！？,，]$/.test(clean)) return false;
  if (/\.(\s*\.){2,}\s*\d*\s*$/.test(clean)) return false;
  if (/\.\s*$/.test(clean) && clean.length > 32) return false;
  if (/^\d[\d\s.,%+-]*$/.test(clean)) return false;
  if ((clean.match(/\|/g) ?? []).length >= 2) return false;
  if (/[=<>]{1,2}/.test(clean)) return false;
  if (/^(?:table|figure|fig\.|eq\.|equation)\s+\d+/i.test(clean)) return false;
  if (clean.replace(/[^A-Za-z\u4e00-\u9fa5]/g, "").length < 3) return false;
  return true;
}

function parsePaperHeadingLine(line: string): { level: number; title: string; isPage: boolean } | null {
  const trimmed = line.trim();
  if (trimmed.length === 0 || trimmed.length > 100) return null;

  // 1) PDF 解析器写入的 `## Page N` 页标
  const pageMatch = /^##\s+Page\s+(\d+)\s*$/i.exec(trimmed);
  if (pageMatch) {
    return { level: 1, title: `Page ${pageMatch[1]}`, isPage: true };
  }

  // 2) Markdown 标题（MinerU 或整理后的论文常带 `#` 标题）
  const atx = parseAtxHeading(trimmed);
  if (atx) {
    return { level: atx.level, title: atx.title, isPage: false };
  }

  // 3) 英文经典论文无编号节标题（Abstract / Introduction / References 等）
  if (ENGLISH_PAPER_SECTIONS.test(trimmed)) {
    return { level: 1, title: clipText(trimmed, 96), isPage: false };
  }

  // 4) 中文论文/数模无编号节标题（摘要 / 问题重述 / 模型假设 等）
  if (CHINESE_PAPER_SECTIONS.test(trimmed)) {
    return { level: 1, title: clipText(trimmed.replace(/\s+/g, ""), 96), isPage: false };
  }

  // 5) 英文 Chapter / Section / Part 与中文章节标题：第X章 / 第X节 / 一、... / （一）...
  const enChapter = /^(Chapter|Section|Part)\s+(\d{1,2})\s*[:：\-—.]?\s*(.{2,72})$/i.exec(trimmed);
  if (enChapter && looksLikeAcademicHeadingText(enChapter[3]!)) {
    const level = enChapter[1]!.toLowerCase() === "section" ? 2 : 1;
    return { level, title: clipText(trimmed, 96), isPage: false };
  }

  const cnChapter = /^第([一二三四五六七八九十百0-9]+)([章节部分编])[\s:：、]*(.{0,72})$/.exec(trimmed);
  if (cnChapter) {
    const unit = cnChapter[2]!;
    const level = unit === "节" ? 2 : 1;
    if (looksLikeAcademicHeadingText(trimmed)) {
      return { level, title: clipText(trimmed, 96), isPage: false };
    }
  }

  const cnTop = /^([一二三四五六七八九十]+)[、.．]\s*(.{1,72})$/.exec(trimmed);
  if (cnTop && looksLikeAcademicHeadingText(cnTop[2]!)) {
    return { level: 1, title: clipText(trimmed, 96), isPage: false };
  }

  const cnSub = /^(?:（[一二三四五六七八九十]+）|\([一二三四五六七八九十]+\))\s*(.{1,72})$/.exec(trimmed);
  if (cnSub && looksLikeAcademicHeadingText(cnSub[1]!)) {
    return { level: 2, title: clipText(trimmed, 96), isPage: false };
  }

  // 6) 数字编号章节：1 Introduction / 2.1 Attention Mechanism / A.1 Proof Details
  const numbered = /^((?:\d{1,2}(?:\.\d{1,2}){0,3})|(?:[A-Z]\.\d{1,2}(?:\.\d{1,2})?))\.?\s+([A-Z\u4e00-\u9fa5][^\n]{2,88})$/.exec(
    trimmed,
  );
  if (numbered) {
    const numPart = numbered[1]!;
    const restTitle = numbered[2]!.trim();
    const firstRaw = numPart.split(".")[0] ?? "";
    if (/^\d+$/.test(firstRaw)) {
      const firstSegment = Number.parseInt(firstRaw, 10);
      // 排除 0.x 图表刻度小数、年份（如 2024）或超大正整数
      if (!Number.isFinite(firstSegment) || firstSegment < 1 || firstSegment > 25) return null;
    }
    if (!looksLikeAcademicHeadingText(restTitle)) return null;
    // 排除正文编号列表项（如 `3 Image cache thrashing: The cache_level=...`）
    const colonIdx = restTitle.indexOf(":");
    if (colonIdx > 0 && restTitle.length - colonIdx > 32) return null;
    // 排除末尾带页码的目录行（如 `5 Conclusion 9` 但保留 `1 Introduction`）
    if (/\s+\d{1,3}$/.test(restTitle) && !/(?:part|phase|stage|v|version|level)\s+\d{1,3}$/i.test(restTitle)) {
      return null;
    }
    const segments = numPart.split(".").filter((s) => s.length > 0);
    const wordCount = restTitle.split(/\s+/).length;
    if (segments.length === 1 && wordCount > 10) return null;
    const level = Math.min(4, segments.length);
    return { level, title: clipText(`${numPart} ${restTitle}`, 96), isPage: false };
  }

  return null;
}

function extractPaperHeadings(lines: readonly string[]): RawHeading[] {
  const semantic: RawHeading[] = [];
  const pages: RawHeading[] = [];
  let activeFence: { marker: "`" | "~"; len: number } | null = null;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fence = isFenceLine(line);
    if (fence) {
      if (!activeFence) activeFence = fence;
      else if (activeFence.marker === fence.marker && fence.len >= activeFence.len) activeFence = null;
      continue;
    }
    if (activeFence) continue;

    const hit = parsePaperHeadingLine(line);
    if (!hit) continue;
    if (hit.isPage) {
      pages.push({ level: 1, title: hit.title, line: i + 1 });
    } else {
      semantic.push({ level: hit.level, title: hit.title, line: i + 1 });
    }
  }

  // 有明确语义章节（至少 2 个）时优先返回语义章节树；否则退回到 `Page 1..N` 分页大纲。
  if (semantic.length >= 2) {
    return semantic;
  }
  if (pages.length > 0) {
    return semantic.length === 1
      ? [...semantic, ...pages].sort((a, b) => a.line - b.line)
      : pages;
  }
  return semantic;
}

function extractCodeHeadings(relPath: string, lines: readonly string[]): RawHeading[] {
  const ext = fileExtension(relPath);
  const headings: RawHeading[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]!;
    const lineNo = i + 1;

    if (ext === "ts" || ext === "tsx" || ext === "js" || ext === "jsx" || ext === "mjs" || ext === "cjs") {
      const m =
        /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(function|class|interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(
          raw,
        );
      if (m) {
        headings.push({ level: 1, title: `${m[1]} ${m[2]}`, line: lineNo });
        continue;
      }
      const constFn = /^export\s+const\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s*)?\(/.exec(raw);
      if (constFn) {
        headings.push({ level: 1, title: `const ${constFn[1]}()`, line: lineNo });
      }
      continue;
    }

    if (ext === "rs") {
      const m =
        /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(fn|struct|enum|trait|mod)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
          raw,
        );
      if (m) {
        headings.push({ level: 1, title: `${m[1]} ${m[2]}`, line: lineNo });
        continue;
      }
      const implMatch = /^impl(?:<[^>]+>)?\s+([A-Za-z0-9_:<>]+(?:\s+for\s+[A-Za-z0-9_:<>]+)?)/.exec(raw);
      if (implMatch) {
        headings.push({ level: 1, title: clipText(`impl ${implMatch[1]}`, 80), line: lineNo });
      }
      continue;
    }

    if (ext === "py") {
      const topClass = /^class\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(raw);
      if (topClass) {
        headings.push({ level: 1, title: `class ${topClass[1]}`, line: lineNo });
        continue;
      }
      const topDef = /^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(raw);
      if (topDef) {
        headings.push({ level: 1, title: `def ${topDef[1]}()`, line: lineNo });
        continue;
      }
      const methodDef = /^ {4}(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(raw);
      if (methodDef) {
        headings.push({ level: 2, title: `def ${methodDef[1]}()`, line: lineNo });
      }
      continue;
    }

    if (ext === "go") {
      const fn = /^func\s+(?:\([^)]+\)\s+)?([A-Za-z_][A-Za-z0-9_]*)/.exec(raw);
      if (fn) {
        headings.push({ level: 1, title: `func ${fn[1]}()`, line: lineNo });
        continue;
      }
      const typ = /^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(struct|interface)\b/.exec(raw);
      if (typ) {
        headings.push({ level: 1, title: `type ${typ[1]} ${typ[2]}`, line: lineNo });
      }
      continue;
    }

    // Java / C / C++ / C# / Kotlin / Swift 顶层类与结构体
    const generic =
      /^(?:public|private|protected|internal|export)?\s*(?:static\s+)?(?:final\s+)?(?:abstract\s+)?(class|struct|interface|enum|namespace)\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(
        raw,
      );
    if (generic) {
      headings.push({ level: 1, title: `${generic[1]} ${generic[2]}`, line: lineNo });
    }
  }

  return headings;
}

function buildFallbackWindowHeadings(lines: readonly string[]): RawHeading[] {
  if (lines.length === 0) return [];
  const headings: RawHeading[] = [];
  for (let start = 0; start < lines.length; start += FALLBACK_WINDOW_LINES) {
    const end = Math.min(lines.length, start + FALLBACK_WINDOW_LINES);
    let sample = "";
    for (let i = start; i < end; i += 1) {
      const trimmed = lines[i]!.trim();
      if (trimmed.length >= 4 && !/^[-=_*`#]{3,}$/.test(trimmed)) {
        sample = clipText(trimmed, 48);
        break;
      }
    }
    const label = sample.length > 0 ? `L${start + 1}-L${end} · ${sample}` : `L${start + 1}-L${end}`;
    headings.push({ level: 1, title: label, line: start + 1 });
  }
  return headings;
}

function extractBodyPreview(
  lines: readonly string[],
  startLine: number,
  endLine: number,
  skipFirstLine: boolean,
): string {
  const from = skipFirstLine ? startLine : startLine - 1;
  const maxScan = Math.min(endLine, from + 24);
  const picked: string[] = [];
  let charCount = 0;

  for (let idx = from; idx < maxScan; idx += 1) {
    const raw = (lines[idx] ?? "").trim();
    if (raw.length === 0) {
      if (picked.length > 0) break;
      continue;
    }
    if (/^##\s+Page\s+\d+\s*$/i.test(raw)) continue;
    if (/^[-=_*`~]{3,}$/.test(raw)) continue;
    if (/^#+\s+/.test(raw)) {
      if (picked.length > 0) break;
      continue;
    }
    picked.push(raw);
    charCount += raw.length;
    if (charCount >= 140) break;
  }

  return clipText(picked.join(" "), 150);
}

function extractDeterministicL0Summary(
  lines: readonly string[],
  nodes: readonly DocumentOutlineNode[],
  fallbackTitle: string,
): string {
  // 优先寻找 Abstract / 摘要 节点
  const abstractNode = nodes.find((node) => /^(?:abstract|摘\s*要|overview|tl;dr)$/i.test(node.title.trim()));
  if (abstractNode && abstractNode.preview.length >= 20) {
    return clipText(abstractNode.preview, 260);
  }

  // 其次从开头跳过 frontmatter 与纯标题，提取前 2–3 行有效正文
  let idx = 0;
  if (lines[0]?.trim() === "---") {
    idx = 1;
    while (idx < Math.min(lines.length, 40) && lines[idx]!.trim() !== "---") idx += 1;
    idx += 1;
  }

  const collected: string[] = [];
  let total = 0;
  for (; idx < Math.min(lines.length, 80); idx += 1) {
    const trimmed = lines[idx]!.trim();
    if (trimmed.length === 0) {
      if (collected.length > 0 && total >= 40) break;
      continue;
    }
    if (/^#+\s+/.test(trimmed) || /^[-=_*`~]{3,}$/.test(trimmed)) continue;
    collected.push(trimmed);
    total += trimmed.length;
    if (total >= 220) break;
  }

  if (collected.length > 0) {
    return clipText(collected.join(" "), 260);
  }
  return nodes.length > 0
    ? `${fallbackTitle}（共 ${nodes.length} 个结构章节，${lines.length} 行）`
    : `${fallbackTitle}（共 ${lines.length} 行）`;
}

function makeNodeId(docId: string, startLine: number, headingPath: string): string {
  const hash = createHash("sha256")
    .update(`${docId}:${startLine}:${headingPath}`)
    .digest("hex")
    .slice(0, 10);
  return `sec_${hash}`;
}

/**
 * 确定性 0-LLM 构建单篇文档的 L0 概览 + L1 章节大纲树。
 */
export function buildDocumentOutline(input: BuildOutlineInput): DocumentOutline {
  const text = typeof input.text === "string" ? input.text : "";
  const lines = text.length > 0 ? text.split(/\r?\n/) : [];
  const totalLines = lines.length;
  const totalChars = text.length;
  const mime = typeof input.mime === "string" && input.mime.length > 0 ? input.mime : "text/plain";
  const sourceKind = detectSourceKind(input.rel_path, mime, lines);
  const maxDepth = Math.max(1, Math.min(6, Math.floor(input.max_depth ?? DEFAULT_MAX_DEPTH)));
  const maxNodes = Math.max(1, Math.min(300, Math.floor(input.max_nodes ?? DEFAULT_MAX_NODES)));

  let rawHeadings: RawHeading[] = [];
  if (sourceKind === "markdown") {
    rawHeadings = extractMarkdownHeadings(lines);
  } else if (sourceKind === "paper") {
    rawHeadings = extractPaperHeadings(lines);
  } else if (sourceKind === "code") {
    rawHeadings = extractCodeHeadings(input.rel_path, lines);
  } else {
    rawHeadings = extractMarkdownHeadings(lines);
    if (rawHeadings.length === 0) {
      rawHeadings = extractPaperHeadings(lines);
    }
  }

  const usedFallback = rawHeadings.length === 0;
  if (usedFallback) {
    rawHeadings = buildFallbackWindowHeadings(lines);
  }

  // 过滤超过 maxDepth 的深层标题并控制节点上限
  const filtered = rawHeadings
    .filter((item) => item.level <= maxDepth)
    .slice(0, maxNodes);

  // 归一化最小深度为 1，确保缩进整洁
  const minLevel = filtered.reduce((min, item) => Math.min(min, item.level), 6);
  const normalized = filtered.map((item) => ({
    ...item,
    level: Math.max(1, Math.min(6, item.level - minLevel + 1)),
  }));

  // 计算每行累积字符数用于 O(1) 统计每章字数
  const prefixChars = new Array<number>(totalLines + 1);
  prefixChars[0] = 0;
  for (let i = 0; i < totalLines; i += 1) {
    prefixChars[i + 1] = prefixChars[i]! + lines[i]!.length + 1;
  }

  const stack: Array<{ level: number; title: string }> = [];
  const nodes: DocumentOutlineNode[] = [];

  for (let i = 0; i < normalized.length; i += 1) {
    const current = normalized[i]!;
    // 父章节完整跨越其所有子章节，直至下一个同级或更高级标题之前
    let endLine = totalLines;
    for (let j = i + 1; j < normalized.length; j += 1) {
      if (normalized[j]!.level <= current.level) {
        endLine = Math.max(current.line, normalized[j]!.line - 1);
        break;
      }
    }

    while (stack.length > 0 && stack[stack.length - 1]!.level >= current.level) {
      stack.pop();
    }
    stack.push({ level: current.level, title: current.title });
    const headingPath = stack.map((item) => item.title).join(" > ");

    const charCount = Math.max(
      0,
      (prefixChars[Math.min(totalLines, endLine)] ?? totalChars) -
        (prefixChars[Math.max(0, current.line - 1)] ?? 0),
    );
    const preview = extractBodyPreview(lines, current.line, endLine, !usedFallback);

    nodes.push({
      node_id: makeNodeId(input.doc_id, current.line, headingPath),
      level: current.level,
      title: current.title,
      heading_path: headingPath,
      start_line: current.line,
      end_line: Math.max(current.line, endLine),
      char_count: charCount,
      preview,
      summary_source: "deterministic",
    });
  }

  const title =
    typeof input.title === "string" && input.title.trim().length > 0
      ? input.title.trim()
      : normalized[0]?.level === 1 && !usedFallback
        ? normalized[0].title
        : baseFileName(input.rel_path);

  const l0Summary = extractDeterministicL0Summary(lines, nodes, title);

  return {
    schema_version: "savalet.outline.v1",
    doc_id: input.doc_id,
    file_id: input.file_id,
    workspace_id: input.workspace_id,
    rel_path: input.rel_path,
    title,
    mime,
    visibility: input.visibility,
    content_hash: input.content_hash,
    total_lines: totalLines,
    total_chars: totalChars,
    source_kind: sourceKind,
    l0_summary: l0Summary,
    summary_source: "deterministic",
    generated_at: input.generated_at ?? new Date().toISOString(),
    nodes,
  };
}

/**
 * 将已缓存的快模型摘要合并进确定性章节树（仅当 `content_hash` 严格匹配时生效，源文档变更自动失效）。
 */
export function applyCachedOutlineSummaries(
  outline: DocumentOutline,
  cached: CachedOutlineSummary | null | undefined,
): DocumentOutline {
  if (!cached) return outline;
  if (cached.doc_id !== outline.doc_id) return outline;
  if (
    outline.content_hash.length > 0 &&
    cached.content_hash.length > 0 &&
    cached.content_hash !== outline.content_hash
  ) {
    return outline;
  }

  let anyNodeEnhanced = false;
  const nodes = outline.nodes.map((node) => {
    const llmSummary =
      cached.node_summaries[node.node_id] ?? cached.node_summaries[node.heading_path];
    if (typeof llmSummary === "string" && llmSummary.trim().length > 0) {
      anyNodeEnhanced = true;
      return {
        ...node,
        summary: clipText(llmSummary, 200),
        summary_source: "llm" as const,
      };
    }
    return node;
  });

  const hasL0 = typeof cached.l0_summary === "string" && cached.l0_summary.trim().length > 0;
  if (!hasL0 && !anyNodeEnhanced) return outline;

  return {
    ...outline,
    ...(hasL0 ? { l0_summary: clipText(cached.l0_summary, 320) } : {}),
    summary_source: "llm",
    nodes,
  };
}

/**
 * 将分层大纲树渲染为面向人/外部 Agent 的极简紧凑 Markdown（L0 概览 + L1 树 + 行号锚点）。
 */
export function formatOutlineMarkdown(
  outline: DocumentOutline,
  options: FormatOutlineOptions = {},
): string {
  const maxDepth = Math.max(1, Math.min(6, Math.floor(options.max_depth ?? 6)));
  const includePreview = options.include_preview !== false;
  const sourceLabel =
    outline.summary_source === "llm" ? "LLM 章节摘要" : "0-LLM 结构解析";

  const lines: string[] = [
    `# 文档大纲 · ${outline.title}`,
    `- doc_id: \`${outline.doc_id}\` | 路径: \`${outline.rel_path}\` | 类型: \`${outline.source_kind}\` | ${outline.total_lines} 行 / ${outline.total_chars} 字符 | 模式: ${sourceLabel}`,
    ...(outline.next_line ? ["- 此大纲仅覆盖开头部分。请从第 " + outline.next_line + " 行继续读取正文。"] : []),
    `- L0 概览: ${outline.l0_summary}`,
    "",
    "## L1 章节树（按需用 `slice` 精读对应行号区间）",
  ];

  const visibleNodes = outline.nodes.filter((node) => node.level <= maxDepth);
  if (visibleNodes.length === 0) {
    lines.push("- （当前文档未提取到结构章节，可直接按行号切片阅读）");
  } else {
    for (const node of visibleNodes) {
      const indent = "  ".repeat(Math.max(0, node.level - 1));
      const detail =
        typeof node.summary === "string" && node.summary.trim().length > 0
          ? ` — ${node.summary.trim()}`
          : includePreview && node.preview.length > 0
            ? ` — ${clipText(node.preview, 96)}`
            : "";
      lines.push(
        `${indent}- **${node.title}** \`L${node.start_line}-L${node.end_line}\` (${node.char_count} chars)${detail}`,
      );
    }
  }

  return lines.join("\n");
}

/**
 * 兼容任意 `SavaletdClient` 实现的分层大纲获取器：
 * 1. 优先调用 `client.getOutline`（如离线只读 SQLite / 升级后守护进程）；
 * 2. 若底层尚未实现 `getOutline`，通过 `listCatalog` + 逐段 `sliceDocument`（上限 2400 行）安全构建大纲，
 *    全程遵守 `visible_scopes` 边界。
 */
export async function resolveDocumentOutline(
  client: SavaletdClient,
  params: IndexOutlineParams,
  signal?: AbortSignal,
): Promise<IndexOutlineResult> {
  signal?.throwIfAborted();
  if (typeof client.getOutline === "function") {
    const result = await client.getOutline(params, signal);
    signal?.throwIfAborted();
    if (result.outline.doc_id !== params.doc_id || !params.visible_scopes.includes(result.outline.visibility) ||
        (params.workspace_id && result.outline.workspace_id !== params.workspace_id)) {
      throw new IpcClientError("SCOPE_FORBIDDEN", "文档不在可见范围");
    }
    return result;
  }

  const scopes = Array.isArray(params.visible_scopes) ? params.visible_scopes : [];
  let matchedFile: {
    file_id: string;
    workspace_id: string;
    rel_path: string;
    mime: string;
    visibility: string;
    content_hash: string;
  } | null = null;

  try {
    let offset = 0;
    const limit = 200;
    for (let page = 0; page < 10; page += 1) {
      signal?.throwIfAborted();
      const listed = await client.listCatalog({
        visible_scopes: scopes,
        ...(params.workspace_id ? { workspace_id: params.workspace_id } : {}),
        limit,
        offset,
      }, signal);
      const files = Array.isArray(listed.files) ? listed.files : [];
      const found = files.find((item) => item.doc_id === params.doc_id && scopes.includes(item.visibility) &&
        (!params.workspace_id || item.workspace_id === params.workspace_id));
      if (found) {
        matchedFile = found;
        break;
      }
      offset += files.length;
      if (files.length < limit || offset >= listed.total) break;
    }
  } catch (error) {
    signal?.throwIfAborted();
    if (ipcDenialCode(error)) throw error;
    // 忽略目录元数据获取异常，后续仍由 sliceDocument 执行严格作用域校验。
  }

  const collectedLines: string[] = [];
  let nextLine: number | undefined;
  let startLine = 1;
  let lastEvidence: {
    title: string;
    visibility: string;
    content_version: string;
    workspace_id: string;
    rel_path: string;
  } | null = null;

  const MAX_FALLBACK_SLICES = 12;
  const SLICE_STEP = 200;

  for (let i = 0; i < MAX_FALLBACK_SLICES; i += 1) {
    signal?.throwIfAborted();
    const res = await client.sliceDocument({
      visible_scopes: scopes,
      ...(params.workspace_id ? { workspace_id: params.workspace_id } : {}),
      doc_id: params.doc_id,
      start_line: startLine,
      end_line: startLine + SLICE_STEP - 1,
    }, signal);
    signal?.throwIfAborted();
    const ev = res.evidence;
    if (ev.doc_id !== params.doc_id || !scopes.includes(ev.visibility) ||
        (params.workspace_id && ev.locator.workspace_id !== params.workspace_id)) {
      throw new IpcClientError("SCOPE_FORBIDDEN", "文档不在可见范围");
    }
    const prior = lastEvidence ?? matchedFile;
    if (prior && ((("content_hash" in prior ? prior.content_hash : prior.content_version) !== ev.content_version) ||
        (ev.locator.workspace_id && prior.workspace_id !== ev.locator.workspace_id) ||
        (ev.locator.path && prior.rel_path !== ev.locator.path) || prior.visibility !== ev.visibility)) {
      throw new IpcClientError("INDEX_STALE", "文档已变更，无法拼接多版本正文");
    }
    lastEvidence = {
      title: ev.title,
      visibility: ev.visibility,
      content_version: ev.content_version,
      workspace_id: ev.locator.workspace_id ?? matchedFile?.workspace_id ?? "unknown",
      rel_path: ev.locator.path ?? matchedFile?.rel_path ?? params.doc_id,
    };
    if (typeof ev.text === "string" && ev.text.length > 0) {
      collectedLines.push(ev.text);
    }
    const cursorMatch = typeof res.next_cursor === "string" ? /^line:(\d+)$/.exec(res.next_cursor) : null;
    nextLine = undefined;
    if (!cursorMatch) break;
    const nextStart = Number.parseInt(cursorMatch[1]!, 10);
    if (!Number.isFinite(nextStart) || nextStart <= startLine) break;
    nextLine = startLine = nextStart;
  }

  const fullText = collectedLines.join("\n");
  const outline = buildDocumentOutline({
    doc_id: params.doc_id,
    file_id: matchedFile?.file_id ?? params.doc_id,
    workspace_id: matchedFile?.workspace_id ?? lastEvidence?.workspace_id ?? "unknown",
    rel_path: matchedFile?.rel_path ?? lastEvidence?.rel_path ?? params.doc_id,
    title: lastEvidence?.title,
    mime: matchedFile?.mime ?? "text/plain",
    visibility: matchedFile?.visibility ?? lastEvidence?.visibility ?? scopes[0] ?? "unknown",
    content_hash: matchedFile?.content_hash ?? lastEvidence?.content_version ?? "",
    text: fullText,
    ...(params.max_depth !== undefined ? { max_depth: params.max_depth } : {}),
    ...(params.max_nodes !== undefined ? { max_nodes: params.max_nodes } : {}),
  });

  if (nextLine) outline.next_line = nextLine;
  return { outline };
}
