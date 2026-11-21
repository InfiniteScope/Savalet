/**
 * 安全的 Markdown 解析器。
 *
 * 只把纯文本转换为一棵 React 可渲染的抽象语法树，从不生成 HTML 字符串，
 * 也不认识原始 HTML：`<script>` 之类会作为普通文本显示。引用角标 `[ev_xxx]`
 * 被解析为独立 token，交给渲染层变成可交互胶囊。
 */

export type InlineToken =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; tokens: InlineToken[] }
  | { kind: "em"; tokens: InlineToken[] }
  | { kind: "link"; text: string; href: string }
  | { kind: "citation"; evidenceId: string };

export type MarkdownBlock =
  | { kind: "heading"; level: number; tokens: InlineToken[] }
  | { kind: "paragraph"; tokens: InlineToken[] }
  | { kind: "code"; lang: string; code: string }
  | { kind: "list"; ordered: boolean; items: InlineToken[][] }
  | { kind: "quote"; tokens: InlineToken[] }
  | { kind: "divider" };

const CITATION = /^\[(ev_[A-Za-z0-9_.:-]{1,128})\]/;
const LINK = /^\[([^\]\n]{1,200})\]\(([^)\s]{1,500})\)/;
const HEADING = /^(#{1,6})\s+(.+)$/;
const UNORDERED = /^[-*+]\s+(.+)$/;
const ORDERED = /^\d{1,3}[.)]\s+(.+)$/;
const DIVIDER = /^(?:-{3,}|\*{3,}|_{3,})$/;
const FENCE = /^(`{3,}|~{3,})\s*([A-Za-z0-9_+-]{0,24})\s*$/;
const MAX_INLINE_DEPTH = 3;

function isSafeHref(href: string): boolean {
  if (href.length === 0) return false;
  if (href.startsWith("#") || href.startsWith("/")) return true;
  if (!/^https?:\/\//i.test(href)) return false;
  try {
    const parsed = new URL(href);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/** 解析行内语法；嵌套深度有限，避免恶意输入制造超深递归。 */
export function parseInline(source: string, depth = 0): InlineToken[] {
  const tokens: InlineToken[] = [];
  let text = "";
  let index = 0;

  const flushText = (): void => {
    if (text.length > 0) {
      tokens.push({ kind: "text", text });
      text = "";
    }
  };

  while (index < source.length) {
    const rest = source.slice(index);

    if (rest.startsWith("`")) {
      const fence = /^`+/.exec(rest)?.[0] ?? "`";
      const close = source.indexOf(fence, index + fence.length);
      if (close > index + fence.length) {
        flushText();
        tokens.push({ kind: "code", text: source.slice(index + fence.length, close).trim() });
        index = close + fence.length;
        continue;
      }
    }

    const citation = CITATION.exec(rest);
    if (citation) {
      flushText();
      tokens.push({ kind: "citation", evidenceId: citation[1] });
      index += citation[0].length;
      continue;
    }

    if (rest.startsWith("**") || rest.startsWith("__")) {
      const marker = rest.slice(0, 2);
      const close = source.indexOf(marker, index + 2);
      if (close > index + 2) {
        flushText();
        const inner = source.slice(index + 2, close);
        tokens.push({
          kind: "strong",
          tokens: depth < MAX_INLINE_DEPTH ? parseInline(inner, depth + 1) : [{ kind: "text", text: inner }],
        });
        index = close + 2;
        continue;
      }
    }

    if (rest.startsWith("[")) {
      const link = LINK.exec(rest);
      if (link && isSafeHref(link[2])) {
        flushText();
        tokens.push({ kind: "link", text: link[1], href: link[2] });
        index += link[0].length;
        continue;
      }
    }

    if (rest.startsWith("*") && !rest.startsWith("**")) {
      const close = source.indexOf("*", index + 1);
      if (close > index + 1) {
        flushText();
        const inner = source.slice(index + 1, close);
        tokens.push({
          kind: "em",
          tokens: depth < MAX_INLINE_DEPTH ? parseInline(inner, depth + 1) : [{ kind: "text", text: inner }],
        });
        index = close + 1;
        continue;
      }
    }

    text += source[index];
    index += 1;
  }

  flushText();
  return tokens;
}

function stripIndent(line: string): string {
  return line.replace(/^ {0,3}/, "");
}

function startsBlock(line: string): boolean {
  const trimmed = stripIndent(line);
  return (
    FENCE.test(trimmed) ||
    HEADING.test(trimmed) ||
    UNORDERED.test(trimmed) ||
    ORDERED.test(trimmed) ||
    DIVIDER.test(trimmed) ||
    trimmed.startsWith(">")
  );
}

/** 把 Markdown 文本解析为块级语法树。 */
export function parseMarkdown(source: string): MarkdownBlock[] {
  const normalized = typeof source === "string" ? source.replace(/\r\n?/g, "\n") : "";
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const rawLine = lines[index];
    const line = stripIndent(rawLine);

    if (line.trim().length === 0) {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      const lang = fence[2] ?? "";
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length) {
        const candidate = stripIndent(lines[index]);
        if (candidate.startsWith(marker)) {
          index += 1;
          break;
        }
        codeLines.push(lines[index]);
        index += 1;
      }
      blocks.push({ kind: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: Math.min(6, heading[1].length),
        tokens: parseInline(heading[2].trim()),
      });
      index += 1;
      continue;
    }

    if (DIVIDER.test(line)) {
      blocks.push({ kind: "divider" });
      index += 1;
      continue;
    }

    if (line.startsWith(">")) {
      const quoteLines: string[] = [];
      while (index < lines.length) {
        const candidate = stripIndent(lines[index]);
        if (!candidate.startsWith(">")) break;
        quoteLines.push(candidate.replace(/^>\s?/, ""));
        index += 1;
      }
      blocks.push({ kind: "quote", tokens: parseInline(quoteLines.join(" ")) });
      continue;
    }

    const firstUnordered = UNORDERED.exec(line);
    const firstOrdered = ORDERED.exec(line);
    if (firstUnordered || firstOrdered) {
      const ordered = Boolean(firstOrdered) && !firstUnordered;
      const items: InlineToken[][] = [];
      while (index < lines.length) {
        const candidate = stripIndent(lines[index]);
        if (candidate.trim().length === 0) break;
        const unordered = UNORDERED.exec(candidate);
        const orderedMatch = ORDERED.exec(candidate);
        if (ordered) {
          if (!orderedMatch) break;
          items.push(parseInline(orderedMatch[1]));
        } else {
          if (!unordered) break;
          items.push(parseInline(unordered[1]));
        }
        index += 1;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    const paragraphLines: string[] = [line.trim()];
    index += 1;
    while (index < lines.length) {
      const candidate = lines[index];
      if (candidate.trim().length === 0) break;
      if (startsBlock(candidate)) break;
      paragraphLines.push(stripIndent(candidate).trim());
      index += 1;
    }
    blocks.push({ kind: "paragraph", tokens: parseInline(paragraphLines.join("\n")) });
  }

  return blocks;
}
