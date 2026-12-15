/**
 * 安全的 Markdown 解析器。
 *
 * 只把纯文本转换为一棵 React 可渲染的抽象语法树，从不生成 HTML 字符串，
 * 也不认识原始 HTML：`<script>` 之类会作为普通文本显示。引用角标 `[ev_xxx]`
 * 被解析为独立 token，交给渲染层变成可交互胶囊。
 *
 * 支持：标题、段落、引用、分割线、围栏代码块、有序/无序列表（含嵌套）、
 * GFM 表格；行内支持粗体、斜体、删除线、行内代码、安全链接与引用角标。
 */

export type InlineToken =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong"; tokens: InlineToken[] }
  | { kind: "em"; tokens: InlineToken[] }
  | { kind: "strike"; tokens: InlineToken[] }
  | { kind: "link"; text: string; href: string }
  | { kind: "citation"; evidenceId: string };

export type TableAlign = "left" | "center" | "right";

export interface MarkdownListItem {
  tokens: InlineToken[];
  /** 嵌套在列表项内的子块（通常是下一级列表）。 */
  children?: MarkdownBlock[];
}

export type MarkdownBlock =
  | { kind: "heading"; level: number; tokens: InlineToken[] }
  | { kind: "paragraph"; tokens: InlineToken[] }
  | { kind: "code"; lang: string; code: string }
  | { kind: "list"; ordered: boolean; items: MarkdownListItem[] }
  | { kind: "quote"; tokens: InlineToken[] }
  | { kind: "table"; header: InlineToken[][]; align: TableAlign[]; rows: InlineToken[][][] }
  | { kind: "divider" };

const CITATION = /^\[(ev_[A-Za-z0-9_.:-]{1,128})\]/;
const LINK = /^\[([^\]\n]{1,200})\]\(([^)\s]{1,500})\)/;
const HEADING = /^(#{1,6})\s+(.+)$/;
const LIST_ITEM = /^([ \t]*)([-*+]|\d{1,3}[.)])[ \t]+(.*)$/;
const DIVIDER = /^(?:-{3,}|\*{3,}|_{3,})$/;
const FENCE = /^(`{3,}|~{3,})\s*(?:\{\.)?([A-Za-z0-9_+#.-]{0,64})\}?(?:[ \t:]+[^`\n]*)?$/;
const ESCAPE = /^\\([\\`*_{}[\]()#+\-.!~>|])/;
const MAX_INLINE_DEPTH = 4;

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

function nested(tokens: string, depth: number): InlineToken[] {
  return depth < MAX_INLINE_DEPTH
    ? parseInline(tokens, depth + 1)
    : [{ kind: "text", text: tokens }];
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

    if (rest.startsWith("\\")) {
      const escaped = ESCAPE.exec(rest);
      if (escaped) {
        text += escaped[1];
        index += escaped[0].length;
        continue;
      }
    }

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

    if (rest.startsWith("[")) {
      const link = LINK.exec(rest);
      if (link && isSafeHref(link[2])) {
        flushText();
        tokens.push({ kind: "link", text: link[1], href: link[2] });
        index += link[0].length;
        continue;
      }
      const citation = CITATION.exec(rest);
      if (citation) {
        flushText();
        tokens.push({ kind: "citation", evidenceId: citation[1] });
        index += citation[0].length;
        continue;
      }
    }

    if (rest.startsWith("***") || rest.startsWith("___")) {
      const marker = rest.slice(0, 3);
      const close = source.indexOf(marker, index + 3);
      if (close > index + 3) {
        flushText();
        tokens.push({
          kind: "strong",
          tokens: [
            {
              kind: "em",
              tokens: nested(source.slice(index + 3, close), depth),
            },
          ],
        });
        index = close + 3;
        continue;
      }
    }

    if (rest.startsWith("**") || rest.startsWith("__")) {
      const marker = rest.slice(0, 2);
      const close = source.indexOf(marker, index + 2);
      if (close > index + 2) {
        flushText();
        tokens.push({ kind: "strong", tokens: nested(source.slice(index + 2, close), depth) });
        index = close + 2;
        continue;
      }
    }

    if (rest.startsWith("~~")) {
      const close = source.indexOf("~~", index + 2);
      if (close > index + 2) {
        flushText();
        tokens.push({ kind: "strike", tokens: nested(source.slice(index + 2, close), depth) });
        index = close + 2;
        continue;
      }
    }

    if (
      (rest.startsWith("*") && !rest.startsWith("**")) ||
      (rest.startsWith("_") && !rest.startsWith("__"))
    ) {
      const marker = rest[0];
      const close = source.indexOf(marker, index + 1);
      if (close > index + 1) {
        flushText();
        tokens.push({ kind: "em", tokens: nested(source.slice(index + 1, close), depth) });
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

function indentWidth(line: string): number {
  let width = 0;
  for (const character of line) {
    if (character === " ") width += 1;
    else if (character === "\t") width += 4;
    else break;
  }
  return width;
}

interface ListMarker {
  indent: number;
  ordered: boolean;
  content: string;
}

function matchList(line: string): ListMarker | null {
  const match = LIST_ITEM.exec(line);
  if (!match) return null;
  return {
    indent: indentWidth(match[1]),
    ordered: /\d/.test(match[2]),
    content: match[3],
  };
}

function splitTableRow(line: string): string[] {
  let value = line.trim();
  if (value.startsWith("|")) value = value.slice(1);
  if (value.endsWith("|") && !value.endsWith("\\|")) value = value.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let index = 0; index < value.length; index += 1) {
    const character = value[index];
    if (character === "\\" && value[index + 1] === "|") {
      current += "|";
      index += 1;
      continue;
    }
    if (character === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += character;
  }
  cells.push(current.trim());
  return cells;
}

function delimiterAlign(cell: string): TableAlign {
  const value = cell.trim();
  if (value.startsWith(":") && value.endsWith(":")) return "center";
  if (value.endsWith(":")) return "right";
  return "left";
}

function isTableStart(lines: string[], index: number): boolean {
  const header = lines[index];
  const delimiter = lines[index + 1];
  if (typeof header !== "string" || typeof delimiter !== "string") return false;
  if (!header.includes("|") || !delimiter.includes("|")) return false;
  const headerCells = splitTableRow(header);
  const delimiterCells = splitTableRow(delimiter);
  return (
    headerCells.length === delimiterCells.length &&
    headerCells.length > 0 &&
    delimiterCells.every((cell) => /^:?-{1,}:?$/.test(cell.trim()))
  );
}

function parseTable(
  lines: string[],
  start: number,
): { block: MarkdownBlock; next: number } {
  const headerCells = splitTableRow(lines[start]);
  const delimiterCells = splitTableRow(lines[start + 1]);
  const align = delimiterCells.map(delimiterAlign);
  const rows: InlineToken[][][] = [];
  let index = start + 2;
  while (index < lines.length) {
    const line = lines[index];
    if (line.trim().length === 0 || !line.includes("|")) break;
    const cells = splitTableRow(line);
    const normalized: InlineToken[][] = [];
    for (let column = 0; column < headerCells.length; column += 1) {
      normalized.push(parseInline(cells[column] ?? ""));
    }
    rows.push(normalized);
    index += 1;
  }
  return {
    block: {
      kind: "table",
      header: headerCells.map((cell) => parseInline(cell)),
      align,
      rows,
    },
    next: index,
  };
}

function parseList(
  lines: string[],
  start: number,
  baseIndent: number,
  ordered: boolean,
): { block: MarkdownBlock; next: number } {
  const items: MarkdownListItem[] = [];
  let index = start;

  while (index < lines.length) {
    const marker = matchList(lines[index]);
    if (!marker) break;
    if (marker.indent < baseIndent) break;

    if (marker.indent > baseIndent) {
      if (items.length === 0) break;
      const nestedList = parseList(lines, index, marker.indent, marker.ordered);
      if (nestedList.next === index) break;
      const last = items[items.length - 1];
      last.children = [...(last.children ?? []), nestedList.block];
      index = nestedList.next;
      continue;
    }

    if (marker.ordered !== ordered) break;

    const contentLines: string[] = [marker.content];
    index += 1;

    while (index < lines.length) {
      const candidate = lines[index];

      if (candidate.trim().length === 0) {
        let lookahead = index + 1;
        while (lookahead < lines.length && lines[lookahead].trim().length === 0) {
          lookahead += 1;
        }
        if (lookahead >= lines.length) {
          index = lookahead;
          break;
        }
        const nextMarker = matchList(lines[lookahead]);
        if (nextMarker) {
          index = lookahead;
          break;
        }
        if (indentWidth(lines[lookahead]) > baseIndent) {
          contentLines.push("");
          index = lookahead;
          continue;
        }
        index = lookahead;
        break;
      }

      const nextMarker = matchList(candidate);
      if (nextMarker) break;

      if (indentWidth(candidate) > baseIndent) {
        contentLines.push(candidate.trim());
        index += 1;
        continue;
      }
      break;
    }

    items.push({ tokens: parseInline(contentLines.join("\n")) });
  }

  return { block: { kind: "list", ordered, items }, next: index };
}

/** 把 Markdown 文本解析为块级语法树。 */
export function parseMarkdown(source: string): MarkdownBlock[] {
  const normalized = typeof source === "string" ? source.replace(/\r\n?/g, "\n") : "";
  const lines = normalized.split("\n");
  const blocks: MarkdownBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = stripIndent(lines[index]);

    if (line.trim().length === 0) {
      index += 1;
      continue;
    }

    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1];
      const info = (fence[2] ?? "").replace(/^language-/i, "");
      const lang = info.split(".").pop() ?? "";
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length) {
        const candidate = stripIndent(lines[index]);
        if (candidate.startsWith(marker) && /^[`~]+\s*$/.test(candidate)) {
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

    if (isTableStart(lines, index)) {
      const table = parseTable(lines, index);
      blocks.push(table.block);
      index = table.next;
      continue;
    }

    const marker = matchList(line);
    if (marker) {
      const list = parseList(lines, index, marker.indent, marker.ordered);
      blocks.push(list.block);
      index = list.next;
      continue;
    }

    const paragraphLines: string[] = [line.trim()];
    index += 1;
    while (index < lines.length) {
      const candidate = lines[index];
      if (candidate.trim().length === 0) break;
      if (FENCE.test(stripIndent(candidate))) break;
      if (HEADING.test(stripIndent(candidate))) break;
      if (DIVIDER.test(stripIndent(candidate))) break;
      if (stripIndent(candidate).startsWith(">")) break;
      if (isTableStart(lines, index)) break;
      if (matchList(candidate)) break;
      paragraphLines.push(stripIndent(candidate).trim());
      index += 1;
    }
    blocks.push({ kind: "paragraph", tokens: parseInline(paragraphLines.join("\n")) });
  }

  return blocks;
}

function decodeJsonStringFragment(raw: string): string {
  return raw.replace(
    /\\u([0-9a-fA-F]{4})|\\(["\\/bfnrt])/g,
    (whole, hex: unknown, escaped: unknown) => {
      if (typeof hex === "string" && hex.length === 4) {
        return String.fromCharCode(Number.parseInt(hex, 16));
      }
      switch (escaped) {
        case '"':
          return '"';
        case "\\":
          return "\\";
        case "/":
          return "/";
        case "b":
          return "\b";
        case "f":
          return "\f";
        case "n":
          return "\n";
        case "r":
          return "\r";
        case "t":
          return "\t";
        default:
          return whole;
      }
    },
  );
}

/**
 * 渲染前兜底：旧缓存或异常链路可能把整个 `{"answer":"…"}` 当成正文缓存下来。
 * 这里安全地抽出 `answer` 字段并反转义 `\n`，绝不把 JSON 花括号与字面量换行暴露给用户。
 */
export function normalizeMarkdownSource(source: unknown): string {
  if (typeof source !== "string" || source.length === 0) return "";
  const trimmed = source.trim();
  if (!trimmed.startsWith("{")) return source;

  if (!/"answer"\s*:/.test(trimmed)) return source;

  try {
    const parsed = JSON.parse(trimmed) as { answer?: unknown };
    if (typeof parsed.answer === "string") return parsed.answer;
  } catch {
    /* 截断的 JSON 走下面的宽松提取。 */
  }

  const fragment = /"answer"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(trimmed);
  if (fragment) return decodeJsonStringFragment(fragment[1]);

  // 明确是 answer 包装但已损坏到无法提取字段时，宁可留空也不展示原始 JSON。
  return "";
}
