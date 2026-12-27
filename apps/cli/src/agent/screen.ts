import { printable } from "./guard.ts";

export type Tone = "accent" | "faint" | "warning" | "body" | "success" | "strong";
export interface Line { tone: Tone; text: string; compact?: string; quoted?: true }
export interface Frame {
  title: string;
  scope: string;
  status: string;
  transcript: Line[];
  draft: string;
  caret: number;
  hint: string | string[];
  scroll: number;
  busy: boolean;
  approval: boolean;
}
export const line = (tone: Tone, text: string, compact?: string): Line => ({ tone, text, compact });
export const quoted = (text: string): Line => ({ tone: "body", text, quoted: true });

const segments = new Intl.Segmenter(undefined, { granularity: "grapheme" });
const emoji = /\p{Emoji_Presentation}|\ufe0f/u;
function cells(text: string) {
  const n = text.codePointAt(0)!;
  if (n < 0x1100) return text.includes("\ufe0f") ? 2 : 1;
  return (n <= 0x115f || n === 0x2329 || n === 0x232a || (n >= 0x2e80 && n <= 0xa4cf) ||
    (n >= 0xac00 && n <= 0xd7a3) || (n >= 0xf900 && n <= 0xfaff) ||
    (n >= 0xfe10 && n <= 0xfe6f) || (n >= 0xff01 && n <= 0xff60) ||
    (n >= 0xffe0 && n <= 0xffe6) || n >= 0x20000 || emoji.test(text)) ? 2 : 1;
}

export function adjacent(value: string, pos: number, right: boolean) {
  const part = segments.segment(value).containing(right ? pos : pos - 1);
  return part ? part.index + (right ? part.segment.length : 0) : pos;
}

// Keep the existing UTF-16 budgets while making truncation visible and
// preserving whole graphemes at both ends of a preview.
export function excerpt(value: string, limit: number, tail = false) {
  if (value.length <= limit) return value;
  const part = segments.segment(value).containing(tail ? value.length - limit : limit - 1)!;
  return tail ? "…" + value.slice(part.index + part.segment.length) : value.slice(0, part.index) + "…";
}

const opening = /^[「『（【《〈〔“‘({\[]/u;
const closing = /^[，。；：？！、…」』）】》〉〕”’,.!?:;%％)\]}]/u;
const word = /^[\p{Script=Latin}\p{N}_./@+-]/u;

export function wrap(text: string, width: number, caret = -1, single = false) {
  const rows = [""];
  let col = 0, x = 0, y = 0;
  let previous = "", split = 0, splitCol = 0, fallback = 0, fallbackCol = 0;
  const source = printable(text);
  for (const { segment, index } of segments.segment(source)) {
    const token = segment === "\t" ? "  " : segment;
    const size = token === "\n" ? 0 : segment === "\t" ? 2 : cells(token);
    const row = rows[rows.length - 1]!;
    // Reflow prose at word and CJK boundaries. The editor uses fixed cells
    // so typing one more letter never moves the preceding word or the caret.
    if (caret < 0 && !single && col && !opening.test(previous) && !closing.test(token) && token[0] !== " ") {
      fallback = row.length;
      fallbackCol = col;
      if (!word.test(previous) || !word.test(token)) {
        split = fallback;
        splitCol = col;
      }
    }
    if (col + size > width) {
      if (single) {
        rows[0] = (col === width ? row.slice(0, -previous.length) : row) + "…";
        break;
      }
      const natural = split && col + size - splitCol <= width;
      const at = natural ? split : fallback;
      const shift = natural ? splitCol : fallbackCol;
      if (at && at < row.length && col + size - shift <= width && token[0] !== " " && row.slice(0, at).trim()) {
        rows[rows.length - 1] = row.slice(0, at);
        rows.push(row.slice(at));
        col -= shift;
        // A word moved intact may still be followed by closing punctuation.
        // Retain the last usable grapheme boundary in the moved portion.
        fallback -= at;
        fallbackCol -= shift;
      } else {
        rows.push("");
        col = 0;
        fallback = 0;
      }
      split = 0;
    }
    if (index === caret) { x = col; y = rows.length - 1; }
    if (token === "\n") {
      if (single) break;
      rows.push("");
      col = 0;
      split = fallback = 0;
    } else {
      rows[rows.length - 1] += token;
      col += size;
    }
    previous = token;
  }
  if (caret >= source.length) {
    if (col === width) { rows.push(""); col = 0; }
    x = col;
    y = rows.length - 1;
  }
  return { rows, x, y };
}

function footer(hint: Frame["hint"], scroll: number, width: number) {
  let text = scroll ? "↑ " + scroll : "";
  const choices = typeof hint === "string" ? [hint] : hint;
  let remaining = width - text.length;
  for (const label of choices) {
    let used = text ? 2 : 0;
    for (const part of segments.segment(label)) used += cells(part.segment);
    if (used > remaining) continue;
    remaining -= used;
    text += (text ? "  " : "") + label;
  }
  return text || choices[0] || "";
}

const colors = { accent: "1;36", faint: "2", warning: "1;33", success: "32", body: "0", strong: "1" };
const cursor = (row: number, col = 0) => "\x1b[" + (row + 1) + ";" + (col + 1) + "H";

// Paint only changed rows in the alternate screen. Cache wrapped transcript
// entries, leaving just the active preview / editor to reflow on each tick.
export class Screen {
  private previous: string[] = [];
  private cache = new WeakMap<Line, Line[]>();
  private size = "";
  page = 1;

  draw(frame: Frame, columns: number, rows: number, color: boolean) {
    const width = Math.max(4, columns - 1);
    const size = width + "/" + rows;
    const reset = size !== this.size;
    if (reset) {
      this.cache = new WeakMap();
      this.previous = [];
      this.size = size;
    }
    const lines: Line[] = [];
    const clipped = (tone: Tone, text: string) => lines.push(line(tone, wrap(text, width, -1, true).rows[0]!));
    const large = rows >= 11;
    const prefix = frame.approval ? "? " : "> ";
    const editor = wrap(frame.draft, width - 2, frame.caret);
    const height = Math.min(editor.rows.length, Math.max(1, Math.min(6, Math.floor(rows / 3))));
    const from = Math.max(0, editor.y - height + 1);
    if (large) {
      clipped("accent", frame.title);
      clipped("faint", frame.scope);
    }
    if (rows >= 6) clipped(frame.approval ? "warning" : "strong", frame.status);
    const separator = rows >= 9;
    this.page = Math.max(1, rows - lines.length - height - (separator ? 1 : 0) - 1);
    const recent: Line[] = [];
    const limit = frame.scroll + this.page;
    for (let i = frame.transcript.length - 1; i >= 0 && recent.length < limit; i--) {
      const entry = frame.transcript[i]!;
      let wrapped = this.cache.get(entry);
      if (!wrapped) {
        // Prefix every wrapped row, so neither pasted/model text nor an
        // external report can paint unquoted controls in the transcript.
        const prefix = entry.quoted ? "│ " : "";
        const text = columns < 55 ? entry.compact ?? entry.text : entry.text;
        wrapped = wrap(text, width - prefix.length).rows.map(row => line(entry.tone, prefix + row));
        this.cache.set(entry, wrapped);
      }
      for (let j = wrapped.length - 1; j >= 0 && recent.length < limit; j--) recent.push(wrapped[j]!);
    }
    frame.scroll = Math.max(0, recent.length - this.page);
    const visible = recent.slice(frame.scroll).reverse();
    lines.push(...visible);
    for (let i = visible.length; i < this.page; i++) lines.push(line("body", ""));
    if (separator) lines.push(line(frame.approval ? "warning" : "faint", "─".repeat(width)));
    const top = lines.length;
    for (let i = 0; i < height; i++) lines.push(line(frame.approval ? "warning" : "body",
      (i === 0 ? prefix : "  ") + editor.rows[from + i]));
    clipped("faint", footer(frame.hint, frame.scroll, width));
    let output = reset ? "\x1b[2J" : "";
    lines.slice(0, rows).forEach(({ text, tone }, i) => {
      const row = color ? "\x1b[" + colors[tone] + "m" + text + "\x1b[0m" : text;
      if (row !== this.previous[i]) output += cursor(i) + "\x1b[2K" + row;
      this.previous[i] = row;
    });
    return "\x1b[?25l" + output +
      (frame.busy ? "" : cursor(top + editor.y - from, 2 + editor.x) + "\x1b[?25h");
  }
}
