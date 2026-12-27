/**
 * Savalet 运行时配置加载。
 *
 * 为避免引入 YAML 第三方依赖，这里实现一个只覆盖 `config/savalet.example.yaml`
 * 所用子集的缩进解析器：嵌套映射、映射数组、标量、内联数组与注释。
 * 不支持锚点、别名、多行折叠块等高级 YAML 特性；遇到结构错误会直接拒绝启动，
 * 不会带着半份配置运行。
 */

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

// ---------- YAML 子集解析 ----------

interface YamlLine {
  indent: number;
  content: string;
  number: number;
}

function stripComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === "\\" && quote === '"') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === "#" && (index === 0 || /\s/.test(line[index - 1] ?? ""))) {
      return line.slice(0, index);
    }
  }
  return line;
}

function tokenizeYaml(text: string): YamlLine[] {
  const lines: YamlLine[] = [];
  const rawLines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  rawLines.forEach((rawLine, index) => {
    const withoutComment = stripComment(rawLine).replace(/\s+$/, "");
    if (withoutComment.trim().length === 0) return;
    if (withoutComment.trim() === "---") return;
    const indentMatch = /^[ ]*/.exec(withoutComment);
    const indent = indentMatch ? indentMatch[0].length : 0;
    if (/^[ ]*\t/.test(withoutComment)) {
      throw new ConfigError(`第 ${index + 1} 行缩进包含 Tab，请改用空格`);
    }
    lines.push({ indent, content: withoutComment.slice(indent), number: index + 1 });
  });
  return lines;
}

function findKeyColon(text: string): number {
  let quote: string | null = null;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === "\\" && quote === '"') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ":" && (index + 1 === text.length || /\s/.test(text[index + 1] ?? ""))) {
      return index;
    }
  }
  return -1;
}

function parseScalar(text: string): unknown {
  const value = text.trim();
  if (value.length === 0) return null;
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value.startsWith("[") && value.endsWith("]")) {
    const inner = value.slice(1, -1).trim();
    if (inner.length === 0) return [];
    return splitInlineList(inner).map((item) => parseScalar(item));
  }
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === "true";
  if (/^(null|~)$/i.test(value)) return null;
  if (/^[-+]?\d+$/.test(value)) return Number.parseInt(value, 10);
  if (/^[-+]?\d*\.\d+$/.test(value)) return Number.parseFloat(value);
  return value;
}

function splitInlineList(text: string): string[] {
  const items: string[] = [];
  let quote: string | null = null;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === "\\" && quote === '"') {
        index += 1;
        continue;
      }
      if (char === quote) quote = null;
      continue;
    }
    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }
    if (char === ",") {
      items.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  items.push(text.slice(start).trim());
  return items.filter((item) => item.length > 0);
}

function isSequenceLine(content: string): boolean {
  return content === "-" || content.startsWith("- ");
}

function parseMapping(
  lines: YamlLine[],
  start: number,
  indent: number,
): [Record<string, unknown>, number] {
  const result: Record<string, unknown> = {};
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (!line || line.indent < indent) break;
    if (line.indent > indent) {
      throw new ConfigError(`第 ${line.number} 行缩进不合法`);
    }
    if (isSequenceLine(line.content)) break;
    const colon = findKeyColon(line.content);
    if (colon <= 0) {
      throw new ConfigError(`第 ${line.number} 行缺少键值分隔符`);
    }
    const key = line.content.slice(0, colon).trim();
    const rest = line.content.slice(colon + 1).trim();
    if (rest.length === 0) {
      const next = lines[index + 1];
      if (next && next.indent > indent) {
        const [child, nextIndex] = parseBlock(lines, index + 1, next.indent);
        result[key] = child;
        index = nextIndex;
      } else {
        result[key] = null;
        index += 1;
      }
      continue;
    }
    result[key] = parseScalar(rest);
    index += 1;
  }
  return [result, index];
}

function parseSequence(
  lines: YamlLine[],
  start: number,
  indent: number,
): [unknown[], number] {
  const result: unknown[] = [];
  let index = start;
  while (index < lines.length) {
    const line = lines[index];
    if (!line || line.indent !== indent || !isSequenceLine(line.content)) break;
    const rest = line.content === "-" ? "" : line.content.slice(2).trim();

    if (rest.length === 0) {
      const next = lines[index + 1];
      if (next && next.indent > indent) {
        const [child, nextIndex] = parseBlock(lines, index + 1, next.indent);
        result.push(child);
        index = nextIndex;
      } else {
        result.push(null);
        index += 1;
      }
      continue;
    }

    const colon = findKeyColon(rest);
    if (colon <= 0) {
      result.push(parseScalar(rest));
      index += 1;
      continue;
    }

    const item: Record<string, unknown> = {};
    const key = rest.slice(0, colon).trim();
    const valueText = rest.slice(colon + 1).trim();
    if (valueText.length === 0) {
      const next = lines[index + 1];
      if (next && next.indent > indent) {
        const [child, nextIndex] = parseBlock(lines, index + 1, next.indent);
        item[key] = child;
        index = nextIndex;
      } else {
        item[key] = null;
        index += 1;
      }
    } else {
      item[key] = parseScalar(valueText);
      index += 1;
    }

    const nextLine = lines[index];
    if (nextLine && nextLine.indent > indent) {
      const [continuation, nextIndex] = parseMapping(lines, index, nextLine.indent);
      Object.assign(item, continuation);
      index = nextIndex;
    }
    result.push(item);
  }
  return [result, index];
}

function parseBlock(lines: YamlLine[], start: number, indent: number): [unknown, number] {
  const first = lines[start];
  if (!first) return [{}, start];
  if (isSequenceLine(first.content)) {
    return parseSequence(lines, start, indent);
  }
  return parseMapping(lines, start, indent);
}

/** 解析受支持的 YAML 子集。空文本返回空对象。 */
export function parseConfigYaml(text: string): Record<string, unknown> {
  const lines = tokenizeYaml(text);
  if (lines.length === 0) return {};
  const [value, next] = parseBlock(lines, 0, lines[0]?.indent ?? 0);
  if (next < lines.length) {
    throw new ConfigError(`第 ${lines[next]?.number ?? 0} 行无法解析`);
  }
  if (!isRecord(value)) {
    throw new ConfigError("配置文件根节点必须是映射");
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
