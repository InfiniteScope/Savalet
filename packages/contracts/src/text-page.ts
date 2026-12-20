// Shared by Work, research tools and MCP. Slice only after redaction.
const JSON_TEXT_BUDGET = 4200;

/**
 * Read a page of already redacted lines. Prefer complete lines. If a single
 * line is too long, retain a 1-based UTF-16 cursor into it for the next call.
 * Reserve room for the tool envelope even when the text needs JSON escaping.
 */
export function textPage(lines: string[], start: number, column: number, maxChars: number) {
  const first = lines[0] ?? "";
  if (column > first.length + 1 || column < 1 || !Number.isSafeInteger(column) ||
      /[\uDC00-\uDFFF]/.test(first.charAt(column - 1))) return;
  const parts: string[] = [];
  let remaining = maxChars;
  let jsonRoom = JSON_TEXT_BUDGET;
  for (let i = 0; i < lines.length; i++) {
    const line = i === 0 ? first.slice(column - 1) : lines[i]!;
    const size = line.length > remaining ? Infinity : JSON.stringify(line).length - 2;
    if (size > jsonRoom) {
      if (i > 0) {
        return { text: parts.join("\n"), end: start + i - 1, next: `line:${start + i}` };
      }
      let used = 0;
      for (const ch of line) {
        jsonRoom -= JSON.stringify(ch).length - 2;
        if (jsonRoom < 0 || used + ch.length > remaining) break;
        used += ch.length;
      }
      if (used === 0) return;
      return { text: line.slice(0, used), end: start, next: `line:${start}:column:${column + used}` };
    }
    parts.push(line);
    remaining -= line.length + 1;
    jsonRoom -= size + 2;
  }
  return { text: parts.join("\n"), end: start + lines.length - 1 };
}

/** Keep the end of the last line even when a log or minified file has no line breaks. */
export function tailPage(lines: string[], count: number, maxChars: number) {
  const start = Math.max(0, lines.length - count);
  const parts: string[] = [];
  let remaining = maxChars;
  let jsonRoom = JSON_TEXT_BUDGET;
  let column = 1;
  for (let i = lines.length - 1; i >= start; i--) {
    const line = lines[i]!;
    const size = line.length > remaining ? Infinity : JSON.stringify(line).length - 2;
    if (size > jsonRoom) {
      if (!parts.length) {
        const suffix = Array.from(line.slice(-Math.min(maxChars, JSON_TEXT_BUDGET))).reverse();
        let used = 0;
        for (const ch of suffix) {
          jsonRoom -= JSON.stringify(ch).length - 2;
          if (jsonRoom < 0 || /[\uDC00-\uDFFF]/.test(ch[0]!)) break;
          used += ch.length;
        }
        if (!used) return;
        parts.push(line.slice(-used));
        column = line.length - used + 1;
      }
      break;
    }
    parts.push(line);
    remaining -= line.length + 1;
    jsonRoom -= size + 2;
  }
  return {
    text: parts.reverse().join("\n"), start: lines.length - parts.length + 1,
    column, clipped: parts.length < lines.length - start || column > 1,
  };
}
